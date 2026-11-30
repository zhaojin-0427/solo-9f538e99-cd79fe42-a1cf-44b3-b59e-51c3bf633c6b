/*
 * Web Audio 实播引擎。
 *
 * 音频图（左右声道分播，每区两条总线）：
 *   节目振荡器 -> programBus(gain，提示期闪避) ┐
 *                                              ├-> ChannelMerger(2 入) -> master -> destination
 *   提示音振荡器 -> promptBus(gain，恒定) ─────┘
 *   hall     -> merger 输入 0 = 左声道
 *   corridor -> merger 输入 1 = 右声道
 * 提示音不经过闪避总线，保证通知声始终清晰；节目照常播放只是被压低。
 *
 * 后台可靠性：所有发声与节目恢复均以 audioCtx.currentTime 为时间基准，
 * 由音频线程按时渲染，不依赖 setInterval 精度；
 * setInterval 仅用于状态刷新（标签页后台被节流也不影响声音）。
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.AudioEngine = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const ZONE_CHANNEL = { hall: 0, corridor: 1 }; // 0=左, 1=右

  // 节目循环：两个区各一段简易旋律（频率Hz, 拍长s），循环播放
  const MELODIES = {
    hall: {
      name: "大厅循环节目",
      notes: [
        [523.25, 0.45], [659.25, 0.45], [783.99, 0.45], [659.25, 0.45],
        [587.33, 0.45], [698.46, 0.45], [880.0, 0.45], [698.46, 0.45],
      ],
      waveform: "triangle",
      baseGain: 0.16,
    },
    corridor: {
      name: "走廊循环节目",
      notes: [
        [392.0, 0.6], [440.0, 0.6], [523.25, 0.6], [440.0, 0.6],
        [349.23, 0.6], [392.0, 0.6], [466.16, 0.6], [392.0, 0.6],
      ],
      waveform: "sine",
      baseGain: 0.14,
    },
  };

  /**
   * 纯函数：按提示音类型生成 (起播相对秒, 时长秒, 频率Hz) 事件。
   * 事件总时长必须与 Scheduler.PROMPT_TYPES 一致（短1.2s / 长3.5s）。
   */
  function buildToneEvents(type) {
    if (type === "short") {
      // 短：双音叮咚，共 1.2s
      return [
        { at: 0.0, dur: 0.45, freq: 880.0 },
        { at: 0.55, dur: 0.65, freq: 659.25 },
      ];
    }
    if (type === "long") {
      // 长：三音一组、反复两轮（6 音），最后一音结束恰为 3.5s
      const seq = [987.77, 783.99, 587.33];
      const events = [];
      for (let round = 0; round < 2; round++) {
        for (let i = 0; i < 3; i++) {
          events.push({ at: round * 1.75 + i * 0.6, dur: 0.55, freq: seq[i] });
        }
      }
      return events;
    }
    throw new Error("未知提示音类型: " + type);
  }

  function AudioEngine(ctx) {
    this.ctx = ctx;
    this.merger = ctx.createChannelMerger(2);
    this.master = ctx.createGain();
    this.master.gain.value = 0.9;
    this.merger.connect(this.master).connect(ctx.destination);

    this.programBuses = {}; // 节目总线：提示期闪避
    this.promptBuses = {}; // 提示音总线：恒定音量，不被闪避
    for (const zone of Object.keys(ZONE_CHANNEL)) {
      const programBus = ctx.createGain();
      programBus.gain.value = 1;
      programBus.connect(this.merger, 0, ZONE_CHANNEL[zone]);
      this.programBuses[zone] = programBus;

      const promptBus = ctx.createGain();
      promptBus.gain.value = 1;
      promptBus.connect(this.merger, 0, ZONE_CHANNEL[zone]);
      this.promptBuses[zone] = promptBus;
    }

    // 兼容名称：外部（控制器/测试）通过 zoneBuses 访问提示音总线
    this.zoneBuses = this.promptBuses;

    this.program = {}; // zone -> {nextNoteTime, noteIndex, startedAt}
    this.promptNodes = new Map(); // promptId -> {zones, nodes:[], stopAt}
    this._duckTokens = { hall: 0, corridor: 0 };
  }

  AudioEngine.MELODIES = MELODIES;
  AudioEngine.buildToneEvents = buildToneEvents;

  AudioEngine.prototype._melodyDuration = function (zone) {
    return MELODIES[zone].notes.reduce((s, n) => s + n[1], 0);
  };

  /** 启动某区循环节目的调度器（lookahead 200ms，抗后台节流）。 */
  AudioEngine.prototype.startProgram = function (zone) {
    if (this.program[zone]) return;
    const state = {
      nextNoteTime: this.ctx.currentTime + 0.08,
      noteIndex: 0,
      startedAt: this.ctx.currentTime,
      timer: null,
    };
    this.program[zone] = state;

    const scheduleAhead = () => {
      const melody = MELODIES[zone];
      const horizon = this.ctx.currentTime + 0.25;
      while (state.nextNoteTime < horizon) {
        const note = melody.notes[state.noteIndex % melody.notes.length];
        this._playProgramNote(zone, note[0], note[1], state.nextNoteTime);
        state.nextNoteTime += note[1];
        state.noteIndex++;
      }
    };
    scheduleAhead();
    state.timer = setInterval(scheduleAhead, 100);
  };

  AudioEngine.prototype._playProgramNote = function (zone, freq, dur, when) {
    const ctx = this.ctx;
    const osc = ctx.createOscillator();
    const g = ctx.createGain();
    osc.type = MELODIES[zone].waveform;
    osc.frequency.value = freq;
    const peak = MELODIES[zone].baseGain;
    g.gain.setValueAtTime(0.0001, when);
    g.gain.exponentialRampToValueAtTime(peak, when + 0.04);
    g.gain.setValueAtTime(peak, when + dur - 0.06);
    g.gain.exponentialRampToValueAtTime(0.0001, when + dur);
    osc.connect(g).connect(this.programBuses[zone]);
    osc.start(when);
    osc.stop(when + dur + 0.02);
  };

  /** 节目在音频时钟下的循环进度（0..1），用于页面展示"从当时进度接回"。 */
  AudioEngine.prototype.programProgress = function (zone) {
    const st = this.program[zone];
    if (!st) return 0;
    const elapsed = this.ctx.currentTime - st.startedAt;
    const loop = this._melodyDuration(zone);
    return ((elapsed % loop) + loop) % loop / loop;
  };

  /**
   * 预排一条提示音（可立即起播，也可排在未来的合播开场时刻）。
   * 返回所有创建的节点，撤销时可整体取消。
   */
  AudioEngine.prototype.schedulePrompt = function (prompt, startAudioTime) {
    const ctx = this.ctx;
    const events = buildToneEvents(prompt.type);
    const nodes = [];
    for (const zone of prompt.zones) {
      for (const ev of events) {
        const when = startAudioTime + ev.at;
        const osc = ctx.createOscillator();
        const g = ctx.createGain();
        osc.type = "square";
        osc.frequency.value = ev.freq;
        g.gain.setValueAtTime(0.0001, when);
        g.gain.exponentialRampToValueAtTime(0.22, when + 0.02);
        g.gain.setValueAtTime(0.22, when + ev.dur - 0.05);
        g.gain.exponentialRampToValueAtTime(0.0001, when + ev.dur);
        osc.connect(g).connect(this.promptBuses[zone]);
        osc.start(when);
        osc.stop(when + ev.dur + 0.03);
        nodes.push(osc, g);
      }
    }
    const entry = {
      zones: prompt.zones.slice(),
      nodes,
      stopAt: startAudioTime + prompt.duration,
    };
    this.promptNodes.set(prompt.id, entry);
    return entry;
  };

  /** 撤销尚未响起的预排提示：取消全部节点并断开。已响起的不会调用这里。 */
  AudioEngine.prototype.cancelPrompt = function (id) {
    const entry = this.promptNodes.get(id);
    if (!entry) return;
    for (const node of entry.nodes) {
      try {
        if (typeof node.stop === "function") node.stop();
        node.disconnect();
      } catch (_) {
        /* 节点可能已自然结束 */
      }
    }
    this.promptNodes.delete(id);
  };

  /** 清理已播完提示的节点引用。 */
  AudioEngine.prototype.disposePrompt = function (id) {
    const entry = this.promptNodes.get(id);
    if (!entry) return;
    for (const node of entry.nodes) {
      try {
        node.disconnect();
      } catch (_) {
        /* noop */
      }
    }
    this.promptNodes.delete(id);
  };

  /**
   * 按当前全部提示区间，重建某区节目总线的闪避自动化。
   * 区间内压到 0.06（提示盖住节目），区间外恢复 1；区间相接处平滑过渡。
   * 节目振荡器本身照常按音频时钟推进——恢复时自然落在"当时进度"。
   */
  AudioEngine.prototype.applyDucking = function (zone, intervals, nowAudioTime) {
    const bus = this.programBuses[zone];
    const param = bus.gain;
    const token = ++this._duckTokens[zone];
    const DUCK = 0.06;
    const NORMAL = 1;
    const ramp = 0.03;

    param.cancelScheduledValues(nowAudioTime);
    param.setValueAtTime(param.value, nowAudioTime);

    if (!intervals.length) {
      param.linearRampToValueAtTime(NORMAL, nowAudioTime + ramp);
      return;
    }

    let cursor = nowAudioTime;
    for (const iv of intervals) {
      const inAt = Math.max(iv.startAt, nowAudioTime);
      if (inAt > cursor + 0.001) {
        param.linearRampToValueAtTime(NORMAL, Math.min(inAt, cursor + ramp));
      }
      param.setValueAtTime(DUCK, inAt);
      cursor = iv.endAt;
      param.setValueAtTime(DUCK, Math.max(nowAudioTime, iv.endAt - 0.02));
      param.linearRampToValueAtTime(NORMAL, iv.endAt + ramp);
    }
    // token 仅用于调试/测试断言，避免悬空自动化
    this._duckTokens[zone] = token;
  };

  AudioEngine.prototype.suspend = function () {
    for (const zone of Object.keys(this.program)) {
      clearInterval(this.program[zone].timer);
    }
    return this.ctx.suspend();
  };

  return AudioEngine;
});
