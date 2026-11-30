/*
 * 试播页控制器：把纯逻辑 Scheduler 与 Web Audio 引擎粘合起来。
 *
 * 时钟映射：Scheduler 使用 performance 时间轴（秒）；
 * AudioEngine 使用 audioCtx.currentTime（同一时间轴，二者同源，偏差恒定）。
 * 每个音频事件用 audioBase + (逻辑时刻 - perfBase) 换算后交给 Web Audio 预排，
 * 因此标签页切到后台、setInterval 被节流时，声音仍按时响起、节目照常接回。
 */
(function () {
  "use strict";

  const ZONE_LABEL = { hall: "大厅(左声道)", corridor: "走廊(右声道)" };
  const TYPE_LABEL = { short: "短提示音", long: "长提示音" };

  const els = {
    startBtn: document.getElementById("start-btn"),
    audioState: document.getElementById("audio-state"),
    soloZone: document.getElementById("solo-zone"),
    soloType: document.getElementById("solo-type"),
    soloBtn: document.getElementById("solo-btn"),
    jointType: document.getElementById("joint-type"),
    jointBtn: document.getElementById("joint-btn"),
    cancelJointBtn: document.getElementById("cancel-joint-btn"),
    testBtn: document.getElementById("test-btn"),
    log: document.getElementById("event-log"),
    clock: document.getElementById("clock"),
    zones: {
      hall: {
        card: document.getElementById("zone-hall"),
        status: document.getElementById("hall-status"),
        detail: document.getElementById("hall-detail"),
        progress: document.getElementById("hall-progress"),
      },
      corridor: {
        card: document.getElementById("zone-corridor"),
        status: document.getElementById("corridor-status"),
        detail: document.getElementById("corridor-detail"),
        progress: document.getElementById("corridor-progress"),
      },
    },
    pending: document.getElementById("pending-joint"),
  };

  let ctx = null;
  let engine = null;
  let scheduler = null;
  let perfBase = 0;
  let audioBase = 0;
  let refreshTimer = null;

  const toAudioTime = (logicalTime) => audioBase + (logicalTime - perfBase);
  const nowPerf = () => performance.now() / 1000;

  function logLine(text, kind) {
    const row = document.createElement("div");
    row.className = "log-line " + (kind || "");
    const t = (performance.now() / 1000 - perfBase).toFixed(2);
    row.textContent = "[" + t.padStart(6, "0") + "s] " + text;
    els.log.prepend(row);
    while (els.log.childElementCount > 60) {
      els.log.lastChild.remove();
    }
  }

  /** 依据排程快照，重建两个区的节目闪避自动化。 */
  function refreshDucking() {
    if (!engine) return;
    const nowAudio = ctx.currentTime;
    for (const zone of Scheduler.ZONES) {
      const intervals = scheduler
        .intervalsForZone(zone)
        .map((iv) => ({
          startAt: toAudioTime(iv.startAt),
          endAt: toAudioTime(iv.endAt),
        }));
      engine.applyDucking(zone, intervals, nowAudio);
    }
  }

  function handleEvent(ev) {
    switch (ev.type) {
      case "soloAccepted": {
        const p = scheduler.getPrompt(ev.detail.id);
        engine.schedulePrompt(p, toAudioTime(p.startAt));
        logLine(
          "单区接单：" + ZONE_LABEL[ev.detail.zone] + " · " +
            TYPE_LABEL[ev.detail.type] + "（" + ev.detail.id + "）",
          "ok"
        );
        refreshDucking();
        break;
      }
      case "jointQueued": {
        const p = scheduler.getPrompt(ev.detail.id);
        // 预排到未来开场时刻；撤单时整体取消
        engine.schedulePrompt(p, toAudioTime(p.startAt));
        logLine(
          "合播已排队：" + TYPE_LABEL[ev.detail.type] + "（" + ev.detail.id +
            "），将于 " + ev.detail.startAt.toFixed(2) + "s 双区同播",
          "warn"
        );
        refreshDucking();
        break;
      }
      case "jointStarted": {
        const p = scheduler.getPrompt(ev.detail.id);
        // 立即开场的合播此前没有预排节点；排队转开播的节点早已排好
        if (!engine.promptNodes.has(p.id)) {
          engine.schedulePrompt(p, toAudioTime(p.startAt));
        }
        logLine(
          "合播响起：双区同时从头播放 " + TYPE_LABEL[ev.detail.type] +
            "（" + ev.detail.id + "）",
          "warn"
        );
        refreshDucking();
        break;
      }
      case "jointCancelled":
        engine.cancelPrompt(ev.detail.id);
        logLine("待播合播已撤销（" + ev.detail.id + "），原节目安排不变", "info");
        refreshDucking();
        break;
      case "promptEnded":
        engine.disposePrompt(ev.detail.id);
        logLine(
          "提示播完（" + ev.detail.id + "），目标区节目从当时进度接回",
          "ok"
        );
        refreshDucking();
        break;
      case "rejected":
        logLine("报忙拒单：" + ev.detail.reason, "err");
        break;
      default:
        break;
    }
  }

  function render() {
    if (!scheduler) return;
    const snap = scheduler.snapshot();
    els.clock.textContent = (snap.now - perfBase).toFixed(1) + "s";

    for (const zone of Scheduler.ZONES) {
      const view = snap.zones[zone];
      const ui = els.zones[zone];
      const bar = ui.progress;
      const pct = Math.round(engine.programProgress(zone) * 100);
      bar.style.width = pct + "%";
      bar.textContent = pct + "%";

      if (view.busy) {
        ui.card.classList.add("busy");
        ui.status.textContent = view.prompt.isJoint ? "合播提示中" : "插播提示中";
        ui.detail.textContent =
          TYPE_LABEL[view.prompt.type] + " · " + view.prompt.id +
          " · 剩余 " + view.prompt.remaining.toFixed(1) + "s · 节目已压低并继续走进度";
      } else {
        ui.card.classList.remove("busy");
        ui.status.textContent = "循环节目播放中";
        ui.detail.textContent = AudioEngine.MELODIES[zone].name + "（正常音量）";
      }
    }

    if (snap.pendingJoint) {
      const pj = snap.pendingJoint;
      els.pending.className = "";
      els.pending.classList.add("pending");
      els.pending.innerHTML =
        "<strong>待播合播 " + pj.id + "</strong>：" + TYPE_LABEL[pj.type] +
        " · " + pj.startsIn.toFixed(1) + "s 后双区同时开场" +
        "（开场 " + (pj.startAt - perfBase).toFixed(2) + "s）";
      els.cancelJointBtn.disabled = false;
    } else {
      els.pending.className = "";
      els.pending.textContent = "当前没有待播合播";
      els.cancelJointBtn.disabled = true;
    }
  }

  function start() {
    ctx = new (window.AudioContext || window.webkitAudioContext)();
    // 部分浏览器即便在点击事件里建上下文也处于 suspended，显式恢复
    if (ctx.state === "suspended") ctx.resume();
    perfBase = performance.now() / 1000;
    audioBase = ctx.currentTime;

    scheduler = new Scheduler(nowPerf);
    scheduler.onEvent = handleEvent;
    engine = new AudioEngine(ctx);
    engine.startProgram("hall");
    engine.startProgram("corridor");

    // 逻辑心跳：只负责状态流转与 UI；真正发声由 Web Audio 时钟保证
    refreshTimer = setInterval(() => {
      scheduler.tick();
      render();
    }, 100);

    els.audioState.textContent = "运行中（" + ctx.state + "）";
    els.startBtn.disabled = true;
    [els.soloBtn, els.jointBtn, els.testBtn].forEach((b) => (b.disabled = false));
    logLine("试播开始：大厅=左声道，走廊=右声道，循环节目已上线", "info");
    render();
  }

  // 从后台标签页切回时立即补心跳：声音从未中断，这里只让界面尽快追上真实状态
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && scheduler) {
      scheduler.tick();
      render();
    }
  });

  function requestSolo() {
    const zone = els.soloZone.value;
    const type = els.soloType.value;
    const res = scheduler.requestSolo(zone, type);
    if (!res.ok) flashError(els.soloBtn);
  }

  function requestJoint() {
    const type = els.jointType.value;
    const res = scheduler.requestJoint(type);
    if (!res.ok) flashError(els.jointBtn);
  }

  function cancelJoint() {
    const res = scheduler.cancelJoint();
    if (!res.ok) {
      logLine("撤销失败：" + res.reason, "err");
      flashError(els.cancelJointBtn);
    }
  }

  /** 左右声道测试音：左 440Hz / 右 554Hz，各 0.8s，方便戴耳机核对声道。 */
  function channelTest() {
    const t0 = ctx.currentTime + 0.1;
    [
      { zone: "hall", freq: 440 },
      { zone: "corridor", freq: 554.37 },
    ].forEach((item) => {
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = "sine";
      osc.frequency.value = item.freq;
      g.gain.setValueAtTime(0.0001, t0);
      g.gain.exponentialRampToValueAtTime(0.25, t0 + 0.05);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.8);
      osc.connect(g).connect(engine.zoneBuses[item.zone]);
      osc.start(t0);
      osc.stop(t0 + 0.85);
    });
    logLine("声道测试：左(大厅)440Hz / 右(走廊)554Hz", "info");
  }

  function flashError(btn) {
    btn.classList.add("flash-err");
    setTimeout(() => btn.classList.remove("flash-err"), 450);
  }

  document.addEventListener("DOMContentLoaded", () => {
    els.startBtn.addEventListener("click", start);
    els.soloBtn.addEventListener("click", requestSolo);
    els.jointBtn.addEventListener("click", requestJoint);
    els.cancelJointBtn.addEventListener("click", cancelJoint);
    els.testBtn.addEventListener("click", channelTest);
    [els.soloBtn, els.jointBtn, els.cancelJointBtn, els.testBtn].forEach(
      (b) => (b.disabled = true)
    );
  });

  // 暴露给浏览器控制台/自检脚本
  window.__pilot = {
    get scheduler() {
      return scheduler;
    },
    get engine() {
      return engine;
    },
  };
})();
