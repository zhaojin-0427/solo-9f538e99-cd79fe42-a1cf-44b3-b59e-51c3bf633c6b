/*
 * 文化馆插播排程核心（纯逻辑，无 DOM / 无 Web Audio 依赖）。
 *
 * 规则（对应需求）：
 *  - 单区：目标区有提示在播即拒；有待播合播时，须在合播开场前播完才可接单，
 *          否则报忙并保留原安排。
 *  - 双区：最多一条待播合播；两区同时腾空的瞬间，合播从头同播。
 *  - 待播合播可撤；已响起的提示必须播完，不可撤。
 *  - 时间单位为秒（小数允许），由调用方注入 now()，便于测试。
 */
(function (root, factory) {
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.Scheduler = factory();
  }
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const ZONES = ["hall", "corridor"];

  // 内置两种提示音时长（与 audio-engine.js 中的合成实现保持一致）
  const PROMPT_TYPES = {
    short: { duration: 1.2, label: "短提示音" },
    long: { duration: 3.5, label: "长提示音" },
  };

  function assertZone(zone) {
    if (!ZONES.includes(zone)) {
      throw new Error("未知分区: " + zone);
    }
  }

  function assertType(type) {
    if (!Object.prototype.hasOwnProperty.call(PROMPT_TYPES, type)) {
      throw new Error("未知提示音类型: " + type);
    }
  }

  function Scheduler(nowFn) {
    this._now = typeof nowFn === "function" ? nowFn : () => Date.now() / 1000;
    this._nextId = 1;
    this._prompts = new Map(); // id -> prompt
    this._activeByZone = { hall: null, corridor: null };
    this._pendingJoint = null; // prompt id
    this.events = [];
  }

  Scheduler.ZONES = ZONES;
  Scheduler.PROMPT_TYPES = PROMPT_TYPES;

  Scheduler.prototype._emit = function (type, detail) {
    const event = { t: this._now(), type, detail: detail || {} };
    this.events.push(event);
    if (typeof this.onEvent === "function") {
      this.onEvent(event);
    }
  };

  Scheduler.prototype._makePrompt = function (zones, type) {
    const id = "p" + this._nextId++;
    const prompt = {
      id,
      zones: zones.slice(),
      type,
      duration: PROMPT_TYPES[type].duration,
      state: "scheduled", // scheduled | active | done | cancelled
      startAt: null,
      endAt: null,
      isJoint: zones.length === 2,
    };
    this._prompts.set(id, prompt);
    return prompt;
  };

  Scheduler.prototype._zoneBusy = function (zone) {
    return this._activeByZone[zone] !== null;
  };

  Scheduler.prototype._jointStartAt = function () {
    // 两区一腾空即开场：max(各区当前提示的结束时间)
    let t = this._now();
    for (const zone of ZONES) {
      const id = this._activeByZone[zone];
      if (id) {
        t = Math.max(t, this._prompts.get(id).endAt);
      }
    }
    return t;
  };

  /**
   * 申请单区提示。
   * @returns {{ok:true,id:string,startAt:number,endAt:number} | {ok:false,reason:string}}
   */
  Scheduler.prototype.requestSolo = function (zone, type) {
    assertZone(zone);
    assertType(type);
    const now = this._now();

    if (this._zoneBusy(zone)) {
      const reason = zone === "hall" ? "大厅有提示在播" : "走廊有提示在播";
      this._emit("rejected", { zone, type, reason });
      return { ok: false, reason };
    }

    const duration = PROMPT_TYPES[type].duration;
    const endAt = now + duration;

    if (this._pendingJoint !== null) {
      const joint = this._prompts.get(this._pendingJoint);
      if (endAt > joint.startAt + 1e-9) {
        const reason =
          "接不下：该提示 " +
          endAt.toFixed(2) +
          "s 才播完，晚于待播合播开场 " +
          joint.startAt.toFixed(2) +
          "s";
        this._emit("rejected", { zone, type, reason });
        return { ok: false, reason };
      }
    }

    const prompt = this._makePrompt([zone], type);
    prompt.state = "active";
    prompt.startAt = now;
    prompt.endAt = endAt;
    this._activeByZone[zone] = prompt.id;
    this._emit("soloAccepted", { id: prompt.id, zone, type, startAt: now, endAt });
    return { ok: true, id: prompt.id, startAt: now, endAt };
  };

  /**
   * 申请双区合播。
   * 已有待播合播 -> 报忙；两区皆空 -> 立即同播；否则排队，开场时间取两区最晚腾空时刻。
   */
  Scheduler.prototype.requestJoint = function (type) {
    assertType(type);
    const now = this._now();

    if (this._pendingJoint !== null) {
      const reason = "已有一条待播合播，最多排一条";
      this._emit("rejected", { zone: "both", type, reason });
      return { ok: false, reason };
    }

    const prompt = this._makePrompt(ZONES, type);
    const startAt = this._jointStartAt();

    if (startAt <= now + 1e-9) {
      // 两区皆空：立即从头同播
      prompt.state = "active";
      prompt.startAt = now;
      prompt.endAt = now + prompt.duration;
      for (const zone of ZONES) {
        this._activeByZone[zone] = prompt.id;
      }
      this._emit("jointStarted", { id: prompt.id, type, startAt: now, endAt: prompt.endAt });
      return { ok: true, id: prompt.id, state: "active", startAt: now, endAt: prompt.endAt };
    }

    prompt.state = "scheduled";
    prompt.startAt = startAt;
    prompt.endAt = startAt + prompt.duration;
    this._pendingJoint = prompt.id;
    this._emit("jointQueued", { id: prompt.id, type, startAt, endAt: prompt.endAt });
    return { ok: true, id: prompt.id, state: "scheduled", startAt, endAt: prompt.endAt };
  };

  /** 撤销待播合播。已响起（active/done）的不可撤。 */
  Scheduler.prototype.cancelJoint = function (id) {
    const prompt = id ? this._prompts.get(id) : this._prompts.get(this._pendingJoint);
    if (!prompt) {
      return { ok: false, reason: "没有这条合播" };
    }
    if (!prompt.isJoint) {
      return { ok: false, reason: "该提示不是合播" };
    }
    if (prompt.state !== "scheduled" || this._pendingJoint !== prompt.id) {
      return { ok: false, reason: "合播已响起或已撤销，须播完，不能撤" };
    }
    // 心跳有粒度误差：音频时钟可能已到开场时刻（声音已起），此时同样不许撤
    if (this._now() >= prompt.startAt - 1e-9) {
      return { ok: false, reason: "合播已到开场时刻，提示已经响起，须播完，不能撤" };
    }
    prompt.state = "cancelled";
    this._pendingJoint = null;
    this._emit("jointCancelled", { id: prompt.id });
    return { ok: true, id: prompt.id };
  };

  /**
   * 时间推进处理：完成到点提示；若有待播合播且两区腾空，则立即从头同播。
   * 音频引擎周期性调用，返回本轮发生的事件描述。
   */
  Scheduler.prototype.tick = function () {
    const now = this._now();
    const happened = [];

    // 1. 结束到点的在播提示
    for (const zone of ZONES) {
      const id = this._activeByZone[zone];
      if (!id) continue;
      const prompt = this._prompts.get(id);
      if (now >= prompt.endAt - 1e-9) {
        // 合播在两个区各挂一次，只处理一轮
        if (prompt.state === "active") {
          prompt.state = "done";
          this._emit("promptEnded", {
            id: prompt.id,
            zones: prompt.zones.slice(),
            type: prompt.type,
          });
          happened.push({ kind: "ended", prompt });
        }
        this._activeByZone[zone] = null;
      }
    }

    // 2. 待播合播：两区一腾空就同时从头播
    if (this._pendingJoint !== null) {
      const joint = this._prompts.get(this._pendingJoint);
      if (!this._zoneBusy("hall") && !this._zoneBusy("corridor")) {
        const startAt = now;
        joint.state = "active";
        joint.startAt = startAt;
        joint.endAt = startAt + joint.duration;
        this._pendingJoint = null;
        for (const zone of ZONES) {
          this._activeByZone[zone] = joint.id;
        }
        this._emit("jointStarted", {
          id: joint.id,
          type: joint.type,
          startAt,
          endAt: joint.endAt,
        });
        happened.push({ kind: "jointStarted", prompt: joint });
      }
    }
    return happened;
  };

  Scheduler.prototype.getPrompt = function (id) {
    const p = this._prompts.get(id);
    return p ? Object.assign({}, p, { zones: p.zones.slice() }) : null;
  };

  /** 返回覆盖某分区的全部有效提示区间（在播 + 待播合播），按开始时间排序。 */
  Scheduler.prototype.intervalsForZone = function (zone) {
    assertZone(zone);
    const out = [];
    for (const p of this._prompts.values()) {
      if (p.state === "done" || p.state === "cancelled") continue;
      if (!p.zones.includes(zone)) continue;
      out.push({ id: p.id, startAt: p.startAt, endAt: p.endAt, isJoint: p.isJoint });
    }
    out.sort((a, b) => a.startAt - b.startAt);
    return out;
  };

  /** 供页面渲染的完整快照（秒级时间戳由调用方自行换算显示）。 */
  Scheduler.prototype.snapshot = function () {
    const now = this._now();
    const zoneView = {};
    for (const zone of ZONES) {
      const id = this._activeByZone[zone];
      const prompt = id ? this._prompts.get(id) : null;
      zoneView[zone] = {
        busy: !!prompt,
        prompt: prompt
          ? {
              id: prompt.id,
              type: prompt.type,
              isJoint: prompt.isJoint,
              startAt: prompt.startAt,
              endAt: prompt.endAt,
              remaining: Math.max(0, prompt.endAt - now),
            }
          : null,
      };
    }
    let pending = null;
    if (this._pendingJoint !== null) {
      const p = this._prompts.get(this._pendingJoint);
      pending = {
        id: p.id,
        type: p.type,
        startAt: p.startAt,
        endAt: p.endAt,
        startsIn: Math.max(0, p.startAt - now),
      };
    }
    return {
      now,
      zones: zoneView,
      pendingJoint: pending,
    };
  };

  return Scheduler;
});
