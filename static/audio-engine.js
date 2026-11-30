/*
 * Web Audio 实播引擎。
 *
 * 音频图（左右声道分播，每区两条总线 + 一个常驻提示音振荡器）：
 *   节目振荡器 -> programBus(gain，提示期闪避) ┐
 *                                              ├-> ChannelMerger(2 入) -> master -> destination
 *   提示音振荡器 -> promptBus(gain，恒定) ─────┘
 *   hall     -> merger 输入 0 = 左声道
 *   corridor -> merger 输入 1 = 右声道
 * 提示音不经过闪避总线，保证通知声始终清晰；节目照常播放只是被压低。
 *
 * 音源上限：提示音（长短提示，含已预排尚未出声的）全部由每区一个常驻
 * 振荡器发声，全局提示音源恒定为 2（hall/corridor 各一）。预排一条提示
 * 只是往该振荡器的自动化队列里追加 gain/frequency 事件，不再新建振荡器；
 * 撤销即移除该条的全部自动化事件。声道测试音复用同一振荡器，不额外占源。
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
  const PROMPT_PEAK = 0.22; // 提示音峰增益（与改造前一致，音色不变）
  const SILENT = 0; // 常驻振荡器空闲时精确静音（非零底噪会形成跨声道串音）
  const ATTACK = 0.02; // 起音斜坡秒数（与改造前拐点时长一致）
  const RELEASE = 0.05; // 释音斜坡秒数（与改造前拐点时长一致）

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
   * 改造前后音色完全一致：同样的方波、同样的频率、音符间隔与时长、同样的包络。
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
    // 每区一个常驻提示音振荡器：全引擎提示音源总数恒为 2
    this.voiceOscillators = {};
    // 每区待渲染的提示音事件队列：{id, label, start, end, freq, peak, dur}
    this.voiceCues = { hall: [], corridor: [] };

    for (const zone of Object.keys(ZONE_CHANNEL)) {
      const programBus = ctx.createGain();
      programBus.gain.value = 1;
      // 显式单声道：避免默认 2 声道在 ChannelMerger 处上/下混造成跨区串音
      programBus.channelCount = 1;
      programBus.channelCountMode = "explicit";
      programBus.connect(this.merger, 0, ZONE_CHANNEL[zone]);
      this.programBuses[zone] = programBus;

      const promptBus = ctx.createGain();
      promptBus.gain.value = 1;
      promptBus.channelCount = 1;
      promptBus.channelCountMode = "explicit";
      promptBus.connect(this.merger, 0, ZONE_CHANNEL[zone]);
      this.promptBuses[zone] = promptBus;

      // 常驻振荡器：建一次、永不重造；靠 gain 自动化在静音/发声间切换
      const osc = ctx.createOscillator();
      osc.type = "square";
      osc.frequency.value = buildToneEvents("short")[0].freq;
      osc.role = "promptVoice";
      osc.zone = zone;
      const voiceGain = ctx.createGain();
      voiceGain.role = "promptVoiceGain";
      voiceGain.channelCount = 1;
      voiceGain.channelCountMode = "explicit";
      voiceGain.gain.value = SILENT;
      osc.connect(voiceGain).connect(promptBus);
      osc.start();
      this.voiceOscillators[zone] = { osc, gain: voiceGain };
    }

    // 兼容名称：外部（控制器/测试）通过 zoneBuses 访问提示音总线
    this.zoneBuses = this.promptBuses;

    this.program = {}; // zone -> {nextNoteTime, noteIndex, startedAt}
    // 兼容结构：promptId -> {zones, stopAt, cueIds}，不再持有逐提示节点
    this.promptNodes = new Map();
    this._duckTokens = { hall: 0, corridor: 0 };
  }

  AudioEngine.MELODIES = MELODIES;
  AudioEngine.buildToneEvents = buildToneEvents;
  AudioEngine.PROMPT_VOICE_LIMIT = 2; // 提示音源硬上限（含已预排未出声的）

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

  /**
   * 测试/离线渲染用：把某区节目音符一次性预排满 [start,end] 窗口。
   * 生产页面仍由 startProgram 的 lookahead setInterval 逐拍预排；
   * OfflineAudioContext 不推进真实定时器，离线断言用本方法补齐。
   */
  AudioEngine.prototype.primeProgram = function (zone, endTime) {
    if (!this.program[zone]) this.startProgram(zone);
    const state = this.program[zone];
    const melody = MELODIES[zone];
    while (state.nextNoteTime < endTime) {
      const note = melody.notes[state.noteIndex % melody.notes.length];
      this._playProgramNote(zone, note[0], note[1], state.nextNoteTime);
      state.nextNoteTime += note[1];
      state.noteIndex++;
    }
  };

  AudioEngine.prototype._playProgramNote = function (zone, freq, dur, when) {
    const ctx = this.ctx;
    const osc = ctx.createOscillator();
    osc.role = "program";
    osc.zone = zone;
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
   * 把一条提示音的全部音符事件追加进目标区的常驻振荡器队列，并重建自动化。
   * 不新建任何振荡器：预排多少条，提示音源都只有初始的 2 个。
   * @returns 兼容旧接口的 entry（zones/stopAt/cueIds）
   */
  AudioEngine.prototype.schedulePrompt = function (prompt, startAudioTime) {
    const events = buildToneEvents(prompt.type);
    const cueIds = [];
    for (const zone of prompt.zones) {
      for (const ev of events) {
        const cue = {
          id: prompt.id,
          label: prompt.type,
          start: startAudioTime + ev.at,
          end: startAudioTime + ev.at + ev.dur,
          freq: ev.freq,
          peak: PROMPT_PEAK,
        };
        this.voiceCues[zone].push(cue);
        cueIds.push(zone + ":" + cue.start.toFixed(4));
      }
      this._rebuildVoice(zone);
    }
    const entry = {
      zones: prompt.zones.slice(),
      stopAt: startAudioTime + prompt.duration,
      cueIds,
    };
    this.promptNodes.set(prompt.id, entry);
    return entry;
  };

  /**
   * 声道测试音同样走常驻提示音振荡器（不新增音源）。
   * 左 440Hz / 右 554Hz，各 dur 秒，排在当前时刻 +0.1s。
   */
  AudioEngine.prototype.scheduleTestTone = function (zone, freq, startAudioTime, dur) {
    const cue = {
      id: "test-" + zone + "-" + startAudioTime.toFixed(3),
      label: "test",
      start: startAudioTime,
      end: startAudioTime + dur,
      freq,
      peak: 0.25,
    };
    this.voiceCues[zone].push(cue);
    this._rebuildVoice(zone);
    return cue;
  };

  /**
   * 按某区当前全部 cue 重建常驻振荡器的 frequency/gain 自动化。
   * 每次排程变化都从当前时刻起全量重排，撤销一条提示只需删掉它的 cue
   * 再调用本方法——其余提示（含正在发声的）的自动化按原时刻原样恢复。
   * 空闲增益精确为 0（线性斜坡允许到 0），常驻振荡器不产生静音底噪/串音。
   */
  AudioEngine.prototype._rebuildVoice = function (zone) {
    const now = this.ctx.currentTime;
    const voice = this.voiceOscillators[zone];
    const osc = voice.osc;
    const param = voice.gain.gain;

    // 丢弃已完全成为过去的 cue（自然播完，事件不再需要）
    this.voiceCues[zone] = this.voiceCues[zone]
      .filter((c) => c.end > now - 1e-6)
      .sort((a, b) => a.start - b.start);

    osc.frequency.cancelScheduledValues(now);
    param.cancelScheduledValues(now);
    param.setValueAtTime(Math.max(SILENT, param.value), now);

    if (!this.voiceCues[zone].length) {
      param.linearRampToValueAtTime(SILENT, now + 0.02);
      return;
    }

    for (const cue of this.voiceCues[zone]) {
      if (cue.end <= now) continue; // 已结束（理论上已被过滤，双保险）
      if (cue.start <= now) {
        // 正在发声：保持当前音，只补剩余的释放段（撤销重建时听感连续）
        osc.frequency.setValueAtTime(cue.freq, now);
        param.setValueAtTime(cue.peak, now);
        if (cue.end - RELEASE > now) {
          param.setValueAtTime(cue.peak, cue.end - RELEASE);
        }
        param.linearRampToValueAtTime(SILENT, cue.end);
      } else {
        // 未来的音符：完整包络；起音/释音拐点时长与改造前一致
        osc.frequency.setValueAtTime(cue.freq, cue.start);
        param.setValueAtTime(SILENT, cue.start);
        param.linearRampToValueAtTime(cue.peak, cue.start + ATTACK);
        if (cue.end - RELEASE > cue.start + ATTACK) {
          param.setValueAtTime(cue.peak, cue.end - RELEASE);
        }
        param.linearRampToValueAtTime(SILENT, cue.end);
      }
    }
  };

  /** 移除某条提示在各区的全部 cue 并重建自动化（内部共用）。 */
  AudioEngine.prototype._removePromptCues = function (id) {
    for (const zone of Object.keys(ZONE_CHANNEL)) {
      const before = this.voiceCues[zone].length;
      this.voiceCues[zone] = this.voiceCues[zone].filter((c) => c.id !== id);
      if (this.voiceCues[zone].length !== before) {
        this._rebuildVoice(zone);
      }
    }
  };

  /**
   * 撤销尚未响起的预排提示：移除该条全部自动化事件并重建，
   * 其余提示照常。常驻振荡器不受影响、不停机。已响起的不会调用这里。
   */
  AudioEngine.prototype.cancelPrompt = function (id) {
    if (!this.promptNodes.has(id)) return;
    this._removePromptCues(id);
    this.promptNodes.delete(id);
  };

  /** 清理已播完提示的引用（其 cue 已在重建时按时刻自然淘汰）。 */
  AudioEngine.prototype.disposePrompt = function (id) {
    if (!this.promptNodes.has(id)) return;
    this._removePromptCues(id);
    this.promptNodes.delete(id);
  };

  /** 提示音源数量：每区一个常驻振荡器，恒为 2（与预排条数无关）。 */
  AudioEngine.prototype.promptVoiceCount = function () {
    return Object.keys(this.voiceOscillators).length;
  };

  /** 自检/实测用：返回音源账与各条提示的预排事件，便于核对上限与声道。 */
  AudioEngine.prototype.audit = function () {
    const perZone = {};
    for (const zone of Object.keys(ZONE_CHANNEL)) {
      perZone[zone] = {
        voiceOscillator: 1,
        cueCount: this.voiceCues[zone].length,
        cues: this.voiceCues[zone].map((c) => ({
          id: c.id,
          label: c.label,
          start: c.start,
          end: c.end,
          freq: c.freq,
        })),
      };
    }
    return {
      promptVoiceLimit: AudioEngine.PROMPT_VOICE_LIMIT,
      promptVoiceOscillators: this.promptVoiceCount(),
      scheduledPrompts: this.promptNodes.size,
      perZone,
    };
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
