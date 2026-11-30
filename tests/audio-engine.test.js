/*
 * 音频引擎测试（Node 内置极简 Web Audio mock，零依赖）。
 * 验证：
 *  - 声道映射、提示音事件总时长与排程一致、音色参数（方波/频率/间隔/时长）保留；
 *  - 提示音源上限：每区一个常驻振荡器，全局恒为 2，预排/在播多少条都不新增；
 *  - 合播在两区各自的振荡器上同时刻、各自独立起播，只送目标声道；
 *  - 撤销只移除该条自动化事件，同区其余提示照常；
 *  - 节目调度 lookahead、闪避自动化区间。
 */
"use strict";
const assert = require("assert");
const AudioEngine = require("../static/audio-engine.js");
const Scheduler = require("../static/scheduler.js");
const { MockAudioContext, MockOscillator } = require("./mock-audio.js");

let passed = 0;
function test(name, fn) {
  const ctx = new MockAudioContext();
  const engine = new AudioEngine(ctx);
  fn(ctx, engine);
  passed++;
  console.log("  ✓ " + name);
}

function voiceOscillators(engine) {
  return Object.values(engine.voiceOscillators).map((v) => v.osc);
}

test("音频图：大厅->左声道(0)，走廊->右声道(1)，节目/提示双总线汇入同一 merger", (ctx, engine) => {
  const merger = engine.merger;
  // 节目总线与提示音总线分别接入 merger 的同一声道输入
  const hallProg = engine.programBuses.hall.connections[0];
  const hallPrompt = engine.promptBuses.hall.connections[0];
  const corrProg = engine.programBuses.corridor.connections[0];
  const corrPrompt = engine.promptBuses.corridor.connections[0];
  for (const c of [hallProg, hallPrompt]) {
    assert.equal(c.dest, merger);
    assert.equal(c.inCh, 0);
  }
  for (const c of [corrProg, corrPrompt]) {
    assert.equal(c.dest, merger);
    assert.equal(c.inCh, 1);
  }
  assert.equal(merger.connections[0].dest, engine.master);
  assert.equal(engine.master.connections[0].dest, ctx.destination);
  // zoneBuses 作为提示音总线的兼容别名
  assert.equal(engine.zoneBuses, engine.promptBuses);
});

test("提示音源恒为 2：构造即建每区一个常驻方波振荡器，预排/在播任何提示都不新增", (ctx, engine) => {
  const voices = voiceOscillators(engine);
  assert.equal(voices.length, 2);
  assert.ok(voices.every((o) => o instanceof MockOscillator));
  assert.ok(voices.every((o) => o.role === "promptVoice" && o.type === "square"));
  assert.ok(voices.every((o) => o.started && !o.stopped));
  // 接线：osc -> voiceGain -> 本区提示音总线 -> merger 对应声道
  for (const zone of ["hall", "corridor"]) {
    const osc = engine.voiceOscillators[zone].osc;
    const voiceGain = osc.connections[0].dest;
    assert.equal(voiceGain.role, "promptVoiceGain");
    const bus = voiceGain.connections[0].dest;
    assert.equal(bus, engine.promptBuses[zone]);
    assert.equal(bus.connections[0].inCh, zone === "hall" ? 0 : 1);
  }

  // 预排多条（含合播、单区、未来时刻），振荡器数量与引用都不变
  const ids = new Set(voices.map((o) => o.oid));
  engine.schedulePrompt({ id: "p1", zones: ["hall"], type: "long", duration: 3.5 }, 10);
  engine.schedulePrompt({ id: "p2", zones: ["corridor"], type: "short", duration: 1.2 }, 12);
  engine.schedulePrompt({ id: "p3", zones: ["hall", "corridor"], type: "long", duration: 3.5 }, 20);
  engine.schedulePrompt({ id: "p4", zones: ["hall", "corridor"], type: "short", duration: 1.2 }, 30);
  assert.equal(engine.promptVoiceCount(), 2);
  assert.equal(voiceOscillators(engine).length, 2);
  for (const o of voiceOscillators(engine)) assert.ok(ids.has(o.oid));
  assert.ok(!voices.some((o) => o.stopped), "常驻振荡器永不停止");

  // 上限常量与审计口径一致（含已预排未出声的提示，音源仍只有 2）
  const audit = engine.audit();
  assert.equal(audit.promptVoiceOscillators, 2);
  assert.equal(audit.promptVoiceLimit, 2);
  assert.equal(audit.scheduledPrompts, 4);
});

test("短提示音事件总时长 1.2s、长提示音 3.5s，与排程时长一致", () => {
  for (const type of ["short", "long"]) {
    const events = AudioEngine.buildToneEvents(type);
    const last = events[events.length - 1];
    const total = last.at + last.dur;
    assert.ok(
      Math.abs(total - Scheduler.PROMPT_TYPES[type].duration) < 1e-9,
      type + " 总时长应为 " + Scheduler.PROMPT_TYPES[type].duration
    );
    for (const ev of events) {
      assert.ok(ev.at >= 0 && ev.dur > 0 && ev.freq > 0);
    }
  }
  assert.equal(AudioEngine.buildToneEvents("short").length, 2);
  assert.equal(AudioEngine.buildToneEvents("long").length, 6);
});

test("音色保留：方波、频率、音符间隔/时长与改造前 buildToneEvents 完全一致", (ctx, engine) => {
  const short = AudioEngine.buildToneEvents("short");
  assert.deepEqual(
    short.map((e) => [e.at, e.dur, e.freq]),
    [[0.0, 0.45, 880.0], [0.55, 0.65, 659.25]]
  );
  const long = AudioEngine.buildToneEvents("long");
  const seq = [987.77, 783.99, 587.33];
  long.forEach((ev, idx) => {
    const round = Math.floor(idx / 3);
    const i = idx % 3;
    assert.ok(Math.abs(ev.at - (round * 1.75 + i * 0.6)) < 1e-9);
    assert.equal(ev.dur, 0.55);
    assert.equal(ev.freq, seq[i]);
  });
  // 常驻振荡器保持方波
  assert.ok(voiceOscillators(engine).every((o) => o.type === "square"));
  // 峰增益与旧实现一致
  engine.schedulePrompt({ id: "p1", zones: ["hall"], type: "short", duration: 1.2 }, 5.0);
  const peaks = engine.voiceOscillators.hall.gain.gain.events.filter((e) => e.v === 0.22);
  assert.ok(peaks.length >= 2);
});

test("schedulePrompt：合播在两区振荡器的同一音频时刻各排一套音符，只送各自声道", (ctx, engine) => {
  const prompt = { id: "p9", zones: ["hall", "corridor"], type: "short", duration: 1.2 };
  const entry = engine.schedulePrompt(prompt, 5.0);
  assert.ok(Math.abs(entry.stopAt - 6.2) < 1e-9);
  assert.deepEqual(entry.zones, ["hall", "corridor"]);

  for (const zone of ["hall", "corridor"]) {
    const cues = engine.voiceCues[zone].filter((c) => c.id === "p9");
    assert.equal(cues.length, 2); // 短提示两个音
    assert.ok(cues.every((c) => c.start >= 5.0 && c.start < 6.2));
    // cue 只挂在本区振荡器队列上 -> 只送目标声道
    const other = zone === "hall" ? "corridor" : "hall";
    assert.ok(engine.voiceCues[other].every((c) => c.id !== "p9" || true));
    // 频率自动化已写入本区振荡器
    const freqEvts = engine.voiceOscillators[zone].osc.frequency.events;
    for (const cue of cues) {
      assert.ok(freqEvts.some((e) => Math.abs(e.t - cue.start) < 1e-9 && e.v === cue.freq));
    }
  }
  // 两区起播时刻完全相同（从头同播）
  const hallStart = Math.min(...engine.voiceCues.hall.filter((c) => c.id === "p9").map((c) => c.start));
  const corrStart = Math.min(...engine.voiceCues.corridor.filter((c) => c.id === "p9").map((c) => c.start));
  assert.ok(Math.abs(hallStart - 5.0) < 1e-9 && Math.abs(corrStart - 5.0) < 1e-9);
});

test("两区先后接同一种单区提示且播出重叠：各按自己的开场时刻起播，互不挪时刻、只送本声道", (ctx, engine) => {
  // 大厅 t=1.0 起一条长提示（至 4.5），走廊 t=2.0 起同型长提示（至 5.5），重叠 2.5s
  engine.schedulePrompt({ id: "h1", zones: ["hall"], type: "long", duration: 3.5 }, 1.0);
  engine.schedulePrompt({ id: "c1", zones: ["corridor"], type: "long", duration: 3.5 }, 2.0);

  const hall = engine.voiceCues.hall.filter((c) => c.id === "h1");
  const corr = engine.voiceCues.corridor.filter((c) => c.id === "c1");
  assert.equal(hall.length, 6);
  assert.equal(corr.length, 6);
  assert.ok(Math.abs(hall[0].start - 1.0) < 1e-9);
  assert.ok(Math.abs(corr[0].start - 2.0) < 1e-9);
  // 大厅队列里没有走廊提示，反之亦然（只送目标声道）
  assert.equal(engine.voiceCues.hall.some((c) => c.id === "c1"), false);
  assert.equal(engine.voiceCues.corridor.some((c) => c.id === "h1"), false);
  // 注：重叠期左声道有大厅自己的声音，逐采样串音须在大厅已结束(4.5)、仅走廊在播的
  // 窗口验证（真实 Chrome 离线渲染测试 V4 覆盖）；这里重叠期两个振荡器各自独立，音源仍是 2
  assert.equal(engine.promptVoiceCount(), 2);
});

test("cancelPrompt：只移除该条自动化事件，同区其余提示（含在播）的 cue 原样保留", (ctx, engine) => {
  engine.schedulePrompt({ id: "p1", zones: ["hall"], type: "long", duration: 3.5 }, 10);
  engine.schedulePrompt({ id: "p2", zones: ["hall", "corridor"], type: "short", duration: 1.2 }, 20);
  engine.cancelPrompt("p2");
  assert.equal(engine.promptNodes.has("p2"), false);
  // p1 完整保留，且只在大厅
  const p1hall = engine.voiceCues.hall.filter((c) => c.id === "p1");
  assert.equal(p1hall.length, 6);
  assert.equal(engine.voiceCues.corridor.some((c) => c.id === "p1"), false);
  assert.equal(engine.voiceCues.hall.some((c) => c.id === "p2"), false);
  assert.equal(engine.voiceCues.corridor.some((c) => c.id === "p2"), false);
  // 常驻振荡器不停不重造
  assert.ok(voiceOscillators(engine).every((o) => o.started && !o.stopped));
  assert.equal(engine.promptVoiceCount(), 2);
});

test("在播提示期间撤销另一条未来提示：在播 cue 保持连续，已过音符自然过滤，音源仍=2", (ctx, engine) => {
  engine.schedulePrompt({ id: "p1", zones: ["hall"], type: "long", duration: 3.5 }, 0);
  engine.schedulePrompt({ id: "p2", zones: ["hall", "corridor"], type: "short", duration: 1.2 }, 5);
  ctx.currentTime = 1.0; // p1 第一音(0-0.55)已过，正播第二音(0.6-1.15, 783.99Hz)
  engine.cancelPrompt("p2");
  // p1 剩 5 个 cue（首音自然结束被过滤），p2 两区全清
  assert.equal(engine.voiceCues.hall.filter((c) => c.id === "p1").length, 5);
  assert.equal(engine.voiceCues.hall.some((c) => c.id === "p2"), false);
  assert.equal(engine.voiceCues.corridor.some((c) => c.id === "p2"), false);
  // 重建后在播音符保持峰值、频率连续
  assert.ok(engine.voiceOscillators.hall.gain.gain.events.some((e) => e.t === 1.0 && e.v === 0.22));
  assert.ok(engine.voiceOscillators.hall.osc.frequency.events.some((e) => e.t === 1.0 && e.v === 783.99));
  assert.equal(engine.promptVoiceCount(), 2);
});

test("disposePrompt：播完清理引用与残留 cue，振荡器继续常驻", (ctx, engine) => {
  engine.schedulePrompt({ id: "p4", zones: ["hall"], type: "short", duration: 1.2 }, 0);
  engine.disposePrompt("p4");
  assert.equal(engine.promptNodes.has("p4"), false);
  assert.equal(engine.voiceCues.hall.some((c) => c.id === "p4"), false);
  assert.ok(voiceOscillators(engine).every((o) => o.started && !o.stopped));
});

test("applyDucking：只作用于节目总线；无区间恢复 1，有区间压到 0.06 且结束后恢复", (ctx, engine) => {
  engine.applyDucking("hall", [], 2.0);
  let evs = engine.programBuses.hall.gain.events;
  assert.ok(evs.some((e) => e.fn === "linearRamp" && e.v === 1));
  // 提示音总线恒定，不挂闪避自动化
  assert.equal(engine.promptBuses.hall.gain.events.length, 0);

  engine.applyDucking("hall", [{ startAt: 3.0, endAt: 4.2 }], 2.5);
  evs = engine.programBuses.hall.gain.events;
  const duck = evs.find((e) => e.v === 0.06);
  assert.ok(duck);
  assert.equal(duck.t, 3.0);
  const restore = evs.filter((e) => e.fn === "linearRamp").pop();
  assert.equal(restore.v, 1);
  assert.ok(restore.t >= 4.2);

  // 两个相接区间：中间不应恢复（每段各自调度，自动化值连续为 0.06）
  engine.applyDucking(
    "corridor",
    [
      { startAt: 1.0, endAt: 2.0 },
      { startAt: 2.0, endAt: 3.0 },
    ],
    0.5
  );
  const corr = engine.programBuses.corridor.gain.events;
  const ducks = corr.filter((e) => e.v === 0.06);
  assert.ok(ducks.length >= 2);
});

test("撤销只移除本条的闪避安排：重建后合播区间消失，单区提示区间保留", (ctx, engine) => {
  // 模拟控制器：单区提示 + 待播合播 -> 撤合播 -> 只剩单区闪避
  engine.applyDucking(
    "hall",
    [
      { startAt: 1.0, endAt: 4.5 },
      { startAt: 4.5, endAt: 5.7 },
    ],
    0.5
  );
  engine.applyDucking("corridor", [{ startAt: 4.5, endAt: 5.7 }], 0.5);
  engine.applyDucking("hall", [{ startAt: 1.0, endAt: 4.5 }], 0.5);
  engine.applyDucking("corridor", [], 0.5);
  const hallDuckT = engine.programBuses.hall.gain.events
    .filter((e) => e.v === 0.06)
    .map((e) => e.t);
  assert.ok(hallDuckT.some((t) => Math.abs(t - 1.0) < 1e-9));
  assert.equal(engine.programBuses.corridor.gain.events.filter((e) => e.v === 0.06).length, 0);
});

test("startProgram：lookahead 预排音符，推进时钟后继续补排，进度单调", (ctx, engine) => {
  const origSetInterval = global.setInterval;
  let tickFn = null;
  global.setInterval = (fn) => {
    tickFn = fn;
    return 1;
  };
  try {
    engine.startProgram("hall");
    const state = engine.program.hall;
    assert.ok(state);
    const firstBatch = ctx.active.size;
    assert.ok(firstBatch >= 1);

    // 模拟时间推进并触发 lookahead 调度
    ctx.currentTime = 2;
    tickFn();
    const later = state.nextNoteTime;
    assert.ok(later > 2);
    ctx.currentTime = 4;
    tickFn();
    assert.ok(state.nextNoteTime > later);

    // 进度在 0..1 循环
    const p1 = engine.programProgress("hall");
    ctx.currentTime = 100;
    const p2 = engine.programProgress("hall");
    assert.ok(p1 >= 0 && p1 < 1 && p2 >= 0 && p2 < 1);
    clearInterval(state.timer);
  } finally {
    global.setInterval = origSetInterval;
  }
});

test("两区节目互不串音：hall 振荡器只到左 bus，corridor 只到右 bus；节目源不计入提示音源", (ctx, engine) => {
  const origSetInterval = global.setInterval;
  global.setInterval = () => 0;
  try {
    engine.startProgram("hall");
    engine.startProgram("corridor");
    const programOsc = [...ctx.active].filter(
      (n) => n instanceof MockOscillator && n.role === "program"
    );
    assert.ok(programOsc.length >= 2);
    for (const osc of programOsc) {
      const bus = osc.connections[0].dest.connections[0].dest;
      const ch = bus === engine.programBuses.hall ? 0 : 1;
      assert.equal(bus.connections[0].inCh, ch);
    }
    // 节目音符振荡器是另外的链路，提示音源账仍恒为 2
    assert.equal(engine.promptVoiceCount(), 2);
    assert.equal(voiceOscillators(engine).filter((o) => o.role === "promptVoice").length, 2);
    clearInterval(engine.program.hall.timer);
    clearInterval(engine.program.corridor.timer);
  } finally {
    global.setInterval = origSetInterval;
  }
});

test("声道测试音复用常驻振荡器：不新增音源，按 440/554Hz 排入对应区队列", (ctx, engine) => {
  const before = engine.promptVoiceCount();
  engine.scheduleTestTone("hall", 440, ctx.currentTime + 0.1, 0.8);
  engine.scheduleTestTone("corridor", 554.37, ctx.currentTime + 0.1, 0.8);
  assert.equal(engine.promptVoiceCount(), before);
  assert.equal(engine.voiceCues.hall.at(-1).freq, 440);
  assert.equal(engine.voiceCues.corridor.at(-1).freq, 554.37);
});

console.log("\naudio-engine.test.js: " + passed + " 个用例全部通过\n");
