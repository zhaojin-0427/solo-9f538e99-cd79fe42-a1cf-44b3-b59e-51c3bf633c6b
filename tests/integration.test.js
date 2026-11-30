/*
 * 集成测试：复刻 app.js 的粘合逻辑（逻辑时钟 -> 音频时钟换算、
 * 事件回调里预排/取消提示、tick 推进、闪避重建），用 mock 音频上下文
 * 验证控制器级行为，重点覆盖"合播前插单 + 撤销"与无心跳后台场景。
 */
"use strict";
const assert = require("assert");
const Scheduler = require("../static/scheduler.js");
const AudioEngine = require("../static/audio-engine.js");
const { MockAudioContext } = require("./mock-audio.js");

let passed = 0;
function test(name, fn) {
  const harness = makeHarness();
  fn(harness);
  passed++;
  console.log("  ✓ " + name);
}

function makeHarness() {
  // 双时钟：逻辑时钟 perf（秒），音频时钟 ctx.currentTime，初始错开 50s
  let perf = 1000;
  const ctx = new MockAudioContext();
  ctx.currentTime = 1050;
  const engine = new AudioEngine(ctx);
  const scheduler = new Scheduler(() => perf);
  const perfBase = perf;
  const audioBase = ctx.currentTime;
  const toAudio = (t) => audioBase + (t - perfBase);
  const calls = [];

  scheduler.onEvent = (ev) => {
    calls.push(ev);
    if (ev.type === "soloAccepted" || ev.type === "jointQueued") {
      const p = scheduler.getPrompt(ev.detail.id);
      engine.schedulePrompt(p, toAudio(p.startAt));
      duck();
    } else if (ev.type === "jointStarted") {
      const p = scheduler.getPrompt(ev.detail.id);
      if (!engine.promptNodes.has(p.id)) engine.schedulePrompt(p, toAudio(p.startAt));
      duck();
    } else if (ev.type === "jointCancelled") {
      engine.cancelPrompt(ev.detail.id);
      duck();
    } else if (ev.type === "promptEnded") {
      engine.disposePrompt(ev.detail.id);
      duck();
    }
  };
  function duck() {
    for (const zone of Scheduler.ZONES) {
      const iv = scheduler.intervalsForZone(zone).map((x) => ({
        startAt: toAudio(x.startAt),
        endAt: toAudio(x.endAt),
      }));
      engine.applyDucking(zone, iv, ctx.currentTime);
    }
  }
  function advance(seconds, withHeartbeat = true) {
    const steps = Math.max(1, Math.round(seconds / 0.1));
    const dt = seconds / steps;
    for (let i = 0; i < steps; i++) {
      perf += dt;
      ctx.currentTime += dt;
      if (withHeartbeat) scheduler.tick();
    }
    if (!withHeartbeat) scheduler.tick(); // 后台场景：恢复时补一次心跳
  }
  return { scheduler, engine, advance, calls, toAudio, ctx, get perf() { return perf; } };
}

test("合播前插单完整链路：排队->空闲区插单（赶得上）->超时插单被拒->准时同播->播完接回", (h) => {
  const { scheduler, engine, advance } = h;

  // 大厅长提示占用 3.5s
  const soloHall = scheduler.requestSolo("hall", "long");
  assert.equal(soloHall.ok, true);

  // 合播排队，开场 = 大厅腾空时刻
  const joint = scheduler.requestJoint("short");
  assert.equal(joint.state, "scheduled");
  assert.ok(Math.abs(joint.startAt - (1000 + 3.5)) < 1e-9);
  assert.ok(engine.promptNodes.has(joint.id), "合播应已预排音频节点");

  // 走廊插短单（1.2s），在合播前播完 -> 接
  const okSolo = scheduler.requestSolo("corridor", "short");
  assert.equal(okSolo.ok, true);

  advance(1.2);
  assert.equal(scheduler.snapshot().zones.corridor.busy, false);

  // 走廊再插长单会跨过合播开场（1001.2+3.5=1004.7 > 1003.5）-> 拒，安排不变
  const late = scheduler.requestSolo("corridor", "long");
  assert.equal(late.ok, false);
  assert.match(late.reason, /晚于待播合播开场/);
  assert.equal(scheduler.snapshot().pendingJoint.id, joint.id);

  // 短单仍赶得上（1002.4 < 1003.5）-> 接
  const inTime = scheduler.requestSolo("corridor", "short");
  assert.equal(inTime.ok, true);
  advance(1.2); // 至 1002.4，走廊再次腾空

  // 走到合播开场（模拟后台：不做任何中间心跳）
  advance(2.3, false);
  const snap = scheduler.snapshot();
  assert.equal(snap.pendingJoint, null);
  assert.equal(snap.zones.hall.prompt.id, joint.id);
  assert.equal(snap.zones.corridor.prompt.id, joint.id);

  // 合播播完两区同时释放
  advance(1.2);
  assert.equal(scheduler.snapshot().zones.hall.busy, false);
  assert.equal(scheduler.snapshot().zones.corridor.busy, false);
  assert.equal(engine.promptNodes.size, 0, "播完节点已清理");
});

test("撤销待播合播：预排音频节点同步取消，之后合播窗口约束消失", (h) => {
  const { scheduler, engine } = h;
  scheduler.requestSolo("hall", "long");
  const joint = scheduler.requestJoint("long");
  assert.equal(joint.state, "scheduled");
  assert.ok(engine.promptNodes.has(joint.id));

  const cancel = scheduler.cancelJoint(joint.id);
  assert.equal(cancel.ok, true);
  assert.equal(engine.promptNodes.has(joint.id), false, "撤销后音频节点应取消");

  // 走廊可自由接长单（不再受合播窗口限制）
  const free = scheduler.requestSolo("corridor", "long");
  assert.equal(free.ok, true);
});

test("已响起的合播撤不掉：拒绝撤销且节点保留至自然播完", (h) => {
  const { scheduler, engine, advance } = h;
  const joint = scheduler.requestJoint("short");
  assert.equal(joint.state, "active");
  const c = scheduler.cancelJoint(joint.id);
  assert.equal(c.ok, false);
  assert.ok(engine.promptNodes.has(joint.id));
  advance(1.2);
  assert.equal(engine.promptNodes.has(joint.id), false);
});

test("时钟换算正确：音频起播时间 = 音频基准 + 逻辑偏移", (h) => {
  const { scheduler, toAudio } = h;
  const r = scheduler.requestSolo("hall", "short");
  assert.ok(Math.abs(toAudio(r.startAt) - (1050 + 0)) < 1e-9);
  h.advance(2);
  const r2 = scheduler.requestSolo("hall", "short"); // 大厅此前提示已结束
  assert.equal(r2.ok, true);
  assert.ok(Math.abs(toAudio(r2.startAt) - (1052)) < 1e-9);
});

test("闪避区间随接单/结束/撤销动态重建，提示音总线始终不挂自动化", (h) => {
  const { scheduler, engine } = h;
  scheduler.requestSolo("hall", "short");
  assert.ok(engine.programBuses.hall.gain.events.some((e) => e.v === 0.06));
  assert.equal(engine.promptBuses.hall.gain.events.length, 0);
  assert.equal(engine.programBuses.corridor.gain.events.filter((e) => e.v === 0.06).length, 0);

  const j = scheduler.requestJoint("long");
  // 合播覆盖两区
  assert.ok(engine.programBuses.corridor.gain.events.some((e) => e.v === 0.06));
  scheduler.cancelJoint(j.id);
  // 撤销后走廊不再有闪避区间
  const corrDucks = engine.programBuses.corridor.gain.events.filter((e) => e.v === 0.06);
  assert.equal(corrDucks.length, 0);
});

test("两区在播时预排合播并在开场前撤销：只移除合播声音与闪避，单区提示照常播完", (h) => {
  const { scheduler, engine, advance } = h;

  // 大厅长提示（至 1003.5）、走廊短提示（至 1001.2）同时在播
  const hall = scheduler.requestSolo("hall", "long");
  const corr = scheduler.requestSolo("corridor", "short");
  assert.equal(hall.ok, true);
  assert.equal(corr.ok, true);

  // 两区都忙，合播仍可预排，开场 = 大厅腾空 1003.5
  const joint = scheduler.requestJoint("short");
  assert.equal(joint.state, "scheduled");
  assert.ok(Math.abs(joint.startAt - 1003.5) < 1e-9);
  assert.ok(engine.promptNodes.has(joint.id));
  // 提示音源只有两个常驻振荡器，与排了多少条无关
  assert.equal(engine.promptVoiceCount(), 2);
  // 合播 cue 已在两区队列，开场时刻一致
  assert.equal(engine.voiceCues.hall.some((c) => c.id === joint.id), true);
  assert.equal(engine.voiceCues.corridor.some((c) => c.id === joint.id), true);
  // 两区节目总线都已挂合播区间的闪避
  assert.ok(engine.programBuses.hall.gain.events.some((e) => e.v === 0.06));
  assert.ok(engine.programBuses.corridor.gain.events.some((e) => e.v === 0.06));

  // 开场前撤销合播
  const cancel = scheduler.cancelJoint(joint.id);
  assert.equal(cancel.ok, true);
  assert.equal(engine.promptNodes.has(joint.id), false);
  assert.equal(engine.voiceCues.hall.some((c) => c.id === joint.id), false);
  assert.equal(engine.voiceCues.corridor.some((c) => c.id === joint.id), false);

  // 单区提示的 cue 与闪避都还在，照常播
  assert.equal(engine.voiceCues.hall.some((c) => c.id === hall.id), true);
  assert.ok(engine.programBuses.hall.gain.events.some((e) => e.v === 0.06));
  // 走廊：自己的短单区闪避区间（1000->1001.2）保留，合播区间（1003.5 起）已移除
  const corrDuckTimes = engine.programBuses.corridor.gain.events
    .filter((e) => e.v === 0.06)
    .map((e) => e.t);
  assert.ok(corrDuckTimes.some((t) => Math.abs(t - h.toAudio(1000)) < 1e-9));
  assert.equal(corrDuckTimes.some((t) => t >= h.toAudio(1003.5) - 1e-9), false);
  assert.equal(engine.promptVoiceCount(), 2);

  // 走到合播原定开场时刻之后：没有合播响起，大厅提示照常播完释放
  advance(3.6);
  const snap = scheduler.snapshot();
  assert.equal(snap.pendingJoint, null);
  assert.equal(snap.zones.hall.busy, false);
  assert.equal(snap.zones.corridor.busy, false);
  assert.equal(engine.voiceCues.hall.some((c) => c.id === joint.id), false);
});

test("事件顺序符合规约：accepted/queued -> rejected -> cancelled/started -> ended", (h) => {
  const { scheduler, advance } = h;
  scheduler.requestSolo("hall", "short");
  scheduler.requestSolo("hall", "short"); // rejected
  const j = scheduler.requestJoint("long");
  scheduler.cancelJoint(j.id);
  const types = h.calls.map((e) => e.type);
  assert.deepEqual(types, ["soloAccepted", "rejected", "jointQueued", "jointCancelled"]);

  const j2 = scheduler.requestJoint("short");
  advance(1.2);
  const tail = h.calls.slice(-2).map((e) => e.type);
  // 同一拍内：先结束前一条、再开场合播
  assert.deepEqual(tail, ["promptEnded", "jointStarted"]);
});

console.log("\nintegration.test.js: " + passed + " 个用例全部通过\n");
