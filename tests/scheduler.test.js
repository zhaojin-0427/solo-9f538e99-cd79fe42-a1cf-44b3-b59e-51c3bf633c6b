/* 纯逻辑排程规则测试：node tests/scheduler.test.js（零依赖，自带断言） */
"use strict";
const assert = require("assert");
const Scheduler = require("../static/scheduler.js");

let passed = 0;
function test(name, fn) {
  // 每个用例独立的虚拟时钟
  let t = 100;
  const sch = new Scheduler(() => t);
  const advance = (dt) => {
    t += dt;
    sch.tick();
  };
  fn(sch, advance, () => t);
  passed++;
  console.log("  ✓ " + name);
}

test("单区空闲可接单，目标区在播即拒，另一区不受影响", (sch, advance) => {
  const r1 = sch.requestSolo("hall", "short");
  assert.equal(r1.ok, true);
  assert.ok(Math.abs(r1.endAt - (100 + 1.2)) < 1e-9);

  const r2 = sch.requestSolo("hall", "long");
  assert.equal(r2.ok, false);
  assert.match(r2.reason, /大厅有提示在播/);

  // 走廊空闲，照常接单
  const r3 = sch.requestSolo("corridor", "long");
  assert.equal(r3.ok, true);

  // 短提示播完后大厅释放
  advance(1.2);
  assert.equal(sch.snapshot().zones.hall.busy, false);
  assert.equal(sch.snapshot().zones.corridor.busy, true);
});

test("双区皆空时合播立即从头同播，两区同 id", (sch) => {
  const r = sch.requestJoint("short");
  assert.equal(r.ok, true);
  assert.equal(r.state, "active");
  const snap = sch.snapshot();
  assert.equal(snap.zones.hall.prompt.id, r.id);
  assert.equal(snap.zones.corridor.prompt.id, r.id);
  assert.ok(snap.zones.hall.prompt.isJoint);
});

test("合播排队：单区在播时排入，两区腾空瞬间同时开场", (sch, advance) => {
  sch.requestSolo("hall", "long"); // 大厅占用至 103.5
  const j = sch.requestJoint("short");
  assert.equal(j.state, "scheduled");
  assert.ok(Math.abs(j.startAt - 103.5) < 1e-9);

  // 排队期间走廊空闲可接单区，且能在合播前播完
  const solo = sch.requestSolo("corridor", "short"); // 100->101.2 < 103.5
  assert.equal(solo.ok, true);

  advance(1.2); // 走廊短提示播完，大厅仍忙
  assert.equal(sch.snapshot().zones.corridor.busy, false);
  assert.equal(sch.snapshot().pendingJoint.id, j.id);

  advance(2.3); // 大厅长提示播完 -> 合播立即开场
  const snap = sch.snapshot();
  assert.equal(snap.pendingJoint, null);
  assert.equal(snap.zones.hall.prompt.id, j.id);
  assert.equal(snap.zones.corridor.prompt.id, j.id);
  assert.ok(Math.abs(snap.zones.hall.prompt.endAt - (103.5 + 1.2)) < 1e-9);
});

test("合播前插单：播得完就接，播不完报忙且原安排不变", (sch, advance) => {
  sch.requestSolo("hall", "long"); // 至 103.5
  const j = sch.requestJoint("short"); // 开场 103.5
  assert.equal(j.ok, true);

  // 走廊 102.0 时刻：短提示 1.2s -> 103.2，赶得上
  advance(2.0);
  const ok = sch.requestSolo("corridor", "short");
  assert.equal(ok.ok, true);
  advance(1.2); // 至 103.2，走廊腾空

  // 大厅 102.0 仍在播（长提示到 103.5），单区直接拒
  const busy = sch.requestSolo("hall", "short");
  assert.equal(busy.ok, false);

  // 新场景：103.2 走廊空闲，短提示会到 104.4 > 103.5 -> 拒，合播时间不变
  const tooLate = sch.requestSolo("corridor", "short");
  assert.equal(tooLate.ok, false);
  assert.match(tooLate.reason, /晚于待播合播开场/);
  assert.equal(sch.snapshot().pendingJoint.startAt, 103.5);

  advance(0.3); // 103.5 合播准时开场
  assert.equal(sch.snapshot().zones.corridor.prompt.id, j.id);
});

test("待播合播最多一条，重复申请报忙", (sch) => {
  sch.requestSolo("hall", "long");
  assert.equal(sch.requestJoint("short").ok, true);
  const again = sch.requestJoint("long");
  assert.equal(again.ok, false);
  assert.match(again.reason, /最多排一条/);
});

test("待播合播可撤，撤销后空闲区恢复自由接单", (sch, advance) => {
  sch.requestSolo("hall", "long");
  const j = sch.requestJoint("short");
  assert.equal(sch.cancelJoint(j.id).ok, true);
  assert.equal(sch.snapshot().pendingJoint, null);

  // 撤销后走廊接单不再受合播窗口限制（长提示 3.5s 也能接）
  const solo = sch.requestSolo("corridor", "long");
  assert.equal(solo.ok, true);
});

test("已响起的合播不可撤，必须播完", (sch, advance) => {
  const j = sch.requestJoint("short"); // 立即开播
  const c = sch.cancelJoint(j.id);
  assert.equal(c.ok, false);
  assert.match(c.reason, /不能撤/);

  advance(1.2);
  const p = sch.getPrompt(j.id);
  assert.equal(p.state, "done");
  assert.equal(sch.snapshot().zones.hall.busy, false);
});

test("到开场时刻的待播合播即便心跳未翻转也不可撤（已响起须播完）", (sch, advance, now) => {
  sch.requestSolo("hall", "short"); // 100-101.2
  const j = sch.requestJoint("short"); // 开场 101.2
  // 只推进虚拟时钟、不调用 tick，模拟 setInterval 在后台被节流的延迟窗口
  // （通过新 Scheduler 共享同一时钟变量做不到，改用 advance 后立刻验证前一时刻）
  // 这里改为：到达前一刻可撤；到点且未 tick 时，用 now 时钟驱动的新调度器复刻
  assert.equal(sch.cancelJoint(j.id).ok, true); // 100.0 时刻未到点，可撤

  // 复刻"到点未 tick"场景
  let t2 = 200;
  const sch2 = new Scheduler(() => t2);
  sch2.requestSolo("hall", "short"); // 200-201.2
  const j2 = sch2.requestJoint("short");
  t2 = 201.2; // 时钟到开场点，故意不 tick
  const c = sch2.cancelJoint(j2.id);
  assert.equal(c.ok, false);
  assert.match(c.reason, /已经响起/);
  sch2.tick(); // 下一 tick 正常开播
  assert.equal(sch2.snapshot().zones.hall.prompt.id, j2.id);
});

test("撤销不存在的合播与错类型 id 均失败", (sch) => {
  assert.equal(sch.cancelJoint("nope").ok, false);
  const s = sch.requestSolo("hall", "short");
  assert.equal(sch.cancelJoint(s.id).ok, false);
});

test("提示区间查询：含在播与待播合播，按时间排序，播完/撤销后移除", (sch, advance) => {
  sch.requestSolo("hall", "short"); // 100-101.2
  const j = sch.requestJoint("long"); // 排队，101.2-104.7
  const iv = sch.intervalsForZone("hall");
  assert.equal(iv.length, 2);
  assert.equal(iv[0].id, sch.snapshot().zones.hall.prompt.id);
  assert.equal(iv[1].id, j.id);

  sch.cancelJoint(j.id);
  assert.equal(sch.intervalsForZone("hall").length, 1);

  advance(1.2);
  assert.equal(sch.intervalsForZone("hall").length, 0);
});

test("事件流完整：接单/排队/开场/结束/拒单/撤销均有记录", (sch, advance) => {
  sch.requestSolo("hall", "short");
  sch.requestSolo("hall", "short"); // 拒
  const j = sch.requestJoint("long");
  sch.cancelJoint(j.id);
  const types = sch.events.map((e) => e.type);
  assert.deepEqual(types, ["soloAccepted", "rejected", "jointQueued", "jointCancelled"]);

  const j2 = sch.requestJoint("short");
  advance(1.2);
  assert.ok(sch.events.some((e) => e.type === "jointStarted"));
  advance(1.2);
  assert.ok(sch.events.some((e) => e.type === "promptEnded"));
  assert.equal(sch.getPrompt(j2.id).state, "done");
});

test("边界：提示结束时刻恰好等于合播开场，可接单且准时同播", (sch, advance) => {
  sch.requestSolo("hall", "short"); // 至 101.2
  const j = sch.requestJoint("short"); // 开场 101.2
  // 同一时刻走廊插一条恰好 1.2s 的短提示（100->101.2）
  const solo = sch.requestSolo("corridor", "short");
  assert.equal(solo.ok, true);
  advance(1.2);
  const snap = sch.snapshot();
  assert.equal(snap.zones.hall.prompt.id, j.id);
  assert.equal(snap.zones.corridor.prompt.id, j.id);
});

test("两区各有一条单区在播时仍可预排一条合播，腾空瞬间从头同播", (sch, advance) => {
  sch.requestSolo("hall", "long"); // 100 -> 103.5
  sch.requestSolo("corridor", "short"); // 100 -> 101.2
  const j = sch.requestJoint("short");
  assert.equal(j.ok, true);
  assert.equal(j.state, "scheduled");
  // 开场取两区最晚腾空时刻（大厅 103.5）
  assert.ok(Math.abs(j.startAt - 103.5) < 1e-9);

  advance(1.2); // 走廊先腾空，合播不提前
  assert.equal(sch.snapshot().zones.corridor.busy, false);
  assert.equal(sch.snapshot().pendingJoint.id, j.id);

  advance(2.3); // 大厅腾空 -> 双区同时从头播
  const snap = sch.snapshot();
  assert.equal(snap.pendingJoint, null);
  assert.equal(snap.zones.hall.prompt.id, j.id);
  assert.equal(snap.zones.corridor.prompt.id, j.id);
  assert.ok(Math.abs(snap.zones.hall.prompt.startAt - 103.5) < 1e-9);
  assert.ok(Math.abs(snap.zones.corridor.prompt.startAt - 103.5) < 1e-9);
});

test("两区先后接同一种单区提示且播出重叠：各自开场时刻不变、只占目标区", (sch, advance) => {
  const hall = sch.requestSolo("hall", "long"); // 100 -> 103.5
  assert.equal(hall.ok, true);
  advance(1.0);
  const corr = sch.requestSolo("corridor", "long"); // 101 -> 104.5，与大厅重叠
  assert.equal(corr.ok, true);
  assert.ok(Math.abs(corr.startAt - 101) < 1e-9);

  const snap = sch.snapshot();
  assert.equal(snap.zones.hall.prompt.id, hall.id);
  assert.equal(snap.zones.corridor.prompt.id, corr.id);
  // 大厅提示未被走廊插单挪动
  assert.ok(Math.abs(snap.zones.hall.prompt.startAt - 100) < 1e-9);
  assert.ok(Math.abs(snap.zones.hall.prompt.endAt - 103.5) < 1e-9);
  assert.ok(Math.abs(snap.zones.corridor.prompt.endAt - 104.5) < 1e-9);

  advance(2.5); // 至 103.5：大厅先结束，走廊继续
  assert.equal(sch.snapshot().zones.hall.busy, false);
  assert.equal(sch.snapshot().zones.corridor.prompt.id, corr.id);
  advance(1.0); // 至 104.5：走廊结束
  assert.equal(sch.snapshot().zones.corridor.busy, false);
});

test("非法入参抛错", () => {
  const sch = new Scheduler(() => 0);
  assert.throws(() => sch.requestSolo("roof", "short"));
  assert.throws(() => sch.requestJoint("loud"));
});

console.log("\nscheduler.test.js: " + passed + " 个用例全部通过\n");
