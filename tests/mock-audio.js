/* 极简 Web Audio mock，供 Node 集成/单元测试注入 AudioEngine。 */
"use strict";

class MockParam {
  constructor(value) {
    this.value = value;
    this.events = [];
  }
  setValueAtTime(v, t) {
    this.events.push({ fn: "setValueAtTime", v, t });
  }
  linearRampToValueAtTime(v, t) {
    this.events.push({ fn: "linearRamp", v, t });
  }
  exponentialRampToValueAtTime(v, t) {
    this.events.push({ fn: "expRamp", v, t });
  }
  cancelScheduledValues(t) {
    // Web Audio 规范：取消 t 及之后的全部自动化事件（保留严格早于 t 的）
    this.events = this.events.filter((e) => e.t < t);
    this.events.push({ fn: "cancel", t });
  }
}

class MockNode {
  constructor(ctx) {
    this.ctx = ctx;
    this.connections = [];
    this.stopped = false;
    this.disconnected = false;
  }
  connect(dest, outCh, inCh) {
    this.connections.push({ dest, outCh, inCh });
    return dest;
  }
  disconnect() {
    this.disconnected = true;
  }
  start(t) {
    this.startTime = t;
    this.started = true;
    this.ctx.active.add(this);
  }
  stop() {
    this.stopped = true;
    // mock 不模拟时间推进，节点保留在 active 中供断言计数
  }
}

class MockOscillator extends MockNode {
  constructor(ctx) {
    super(ctx);
    this.frequency = new MockParam(440);
    this.type = "sine";
    this.oid = "osc-" + (++MockOscillator._seq);
  }
}
MockOscillator._seq = 0;
class MockGain extends MockNode {
  constructor(ctx) {
    super(ctx);
    this.gain = new MockParam(1);
  }
}
class MockMerger extends MockNode {}
class MockDestination extends MockNode {}

class MockAudioContext {
  constructor() {
    this.currentTime = 0;
    this.active = new Set();
    this.destination = new MockDestination(this);
  }
  createOscillator() {
    return new MockOscillator(this);
  }
  createGain() {
    return new MockGain(this);
  }
  createChannelMerger(channels) {
    const m = new MockMerger(this);
    m.inputs = channels;
    return m;
  }
}

module.exports = {
  MockAudioContext,
  MockParam,
  MockNode,
  MockOscillator,
  MockGain,
  MockMerger,
  MockDestination,
};
