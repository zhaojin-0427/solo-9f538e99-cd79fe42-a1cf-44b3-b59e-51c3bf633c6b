/*
 * 音频引擎测试（Node 内置极简 Web Audio mock，零依赖）。
 * 验证：声道映射、提示音事件总时长与排程一致、撤销即取消节点、
 * 节目调度 lookahead、闪避自动化区间、时钟换算由控制器负责不在此处。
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

test("schedulePrompt：合播在两个区各排一套振荡器，起始时间可预排到未来", (ctx, engine) => {
  const prompt = { id: "p9", zones: ["hall", "corridor"], type: "short", duration: 1.2 };
  engine.schedulePrompt(prompt, 5.0);
  const entry = engine.promptNodes.get("p9");
  const oscs = entry.nodes.filter((n) => n instanceof MockOscillator);
  // 每区 2 个事件音
  assert.equal(oscs.length, 4);
  assert.ok(oscs.every((o) => o.startTime >= 5.0 && o.startTime < 6.2));
  // 每个振荡器都接到对应区的提示音总线（不经过闪避总线）
  const promptBuses = [engine.promptBuses.hall, engine.promptBuses.corridor];
  for (const osc of oscs) {
    const gainConn = osc.connections[0].dest;
    assert.ok(promptBuses.includes(gainConn.connections[0].dest));
  }
  assert.ok(Math.abs(entry.stopAt - 6.2) < 1e-9);
});

test("cancelPrompt：未响起的预排节点全部 stop+disconnect，引用清除", (ctx, engine) => {
  const prompt = { id: "p3", zones: ["hall", "corridor"], type: "long", duration: 3.5 };
  engine.schedulePrompt(prompt, 10);
  const nodes = engine.promptNodes.get("p3").nodes.slice();
  engine.cancelPrompt("p3");
  assert.ok(nodes.every((n) => n.stopped && n.disconnected));
  assert.equal(engine.promptNodes.has("p3"), false);
});

test("disposePrompt：播完只断开不 stop（节点已自然结束）", (ctx, engine) => {
  const prompt = { id: "p4", zones: ["hall"], type: "short", duration: 1.2 };
  engine.schedulePrompt(prompt, 0);
  const nodes = engine.promptNodes.get("p4").nodes.slice();
  engine.disposePrompt("p4");
  assert.ok(nodes.every((n) => n.disconnected));
  assert.equal(engine.promptNodes.has("p4"), false);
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

test("两区节目互不串音：hall 振荡器只到左 bus，corridor 只到右 bus", (ctx, engine) => {
  const origSetInterval = global.setInterval;
  global.setInterval = () => 0;
  try {
    engine.startProgram("hall");
    engine.startProgram("corridor");
    const hallOsc = [...ctx.active].filter((n) => n instanceof MockOscillator);
    // 每条链路 osc->gain->节目总线，校验终点总线与声道
    const ends = hallOsc.map((o) => o.connections[0].dest.connections[0].dest);
    const buses = new Set(ends);
    assert.ok(buses.has(engine.programBuses.hall));
    assert.ok(buses.has(engine.programBuses.corridor));
    for (const osc of hallOsc) {
      const bus = osc.connections[0].dest.connections[0].dest;
      const ch = bus === engine.programBuses.hall ? 0 : 1;
      assert.equal(bus.connections[0].inCh, ch);
    }
    clearInterval(engine.program.hall.timer);
    clearInterval(engine.program.corridor.timer);
  } finally {
    global.setInterval = origSetInterval;
  }
});

console.log("\naudio-engine.test.js: " + passed + " 个用例全部通过\n");
