/* Gravity Study OS v3.4 — Multi-Tab Safe Daily Cockpit Engine */
(() => {
  "use strict";

  const ROMAN = ["I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X", "XI", "XII"];
  const MAX_OVERFLOW_SEC = 15 * 60;
  const bc = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("gravity_study_os_v3") : null;

  const state = {
    date: localDateStr(),
    settings: {},
    levels: {},
    dayLog: {},
    cycles: [],
    misses: [],
    urgesToday: [],
    gravity: null,
    pulse: null,
    streak: [],
    missedGapDates: [],
    resumeDismissed: false,
    yesterdayPlan: null,
    yesterdayPlanDismissed: false,
    driveSyncing: false,
    activeTab: "today",
    gravitySubTab: "shelf1",
    shelf1Filter: "due",
    shelf2Track: "all",
    selectedModalLevel: "starter_6",
    editingStreakDate: "",
    editingStreakMark: "",
    completingLock: false,
    timer: {
      date: localDateStr(),
      mode: "focus",
      cycle_num: 1,
      running: false,
      overflow: false,
      overflow_start_ms: 0,
      pause_started_ms: 0,
      end_time_ms: 0,
      remaining_sec: 50 * 60,
      updated_at_ms: 0,
    },
  };

  function localDateStr(d = new Date()) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  function dateToHHMM(d) {
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }

  function nowHHMM() {
    return dateToHHMM(new Date());
  }

  function formatDisplayDate(ymd) {
    const [y, m, d] = ymd.split("-").map(Number);
    return new Date(y, m - 1, d).toLocaleDateString("en-IN", { weekday: "short", month: "short", day: "numeric", year: "numeric" });
  }

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function showToast(msg) {
    const el = document.getElementById("toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(showToast._t);
    showToast._t = setTimeout(() => el.classList.add("hidden"), 2500);
  }

  async function copyText(text, label) {
    try {
      await navigator.clipboard.writeText(text);
      showToast(`Copied: ${label || text}`);
    } catch {
      const ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
      showToast(`Copied: ${label || text}`);
    }
  }

  async function apiGet(url) {
    const sep = url.includes("?") ? "&" : "?";
    const res = await fetch(`${url}${sep}date=${encodeURIComponent(state.date)}`);
    return res.json();
  }

  async function apiPost(url, payload) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ date: state.date, ...payload }),
    });
    return res.json();
  }

  function getActiveLevelCfg() {
    const lvlKey = state.dayLog.level || state.settings.level || "starter_6";
    const base = state.levels[lvlKey] || { label: "Starter 6", total: 6, deep: 5, light: 1 };
    if (state.dayLog.low_energy_mode) {
      const halved = Math.max(1, Math.ceil(base.total / 2));
      return { ...base, total: halved, deep: Math.min(base.deep, halved), light: Math.max(0, halved - Math.min(base.deep, halved)), lowEnergy: true };
    }
    return { ...base, lowEnergy: false };
  }

  function getEffectiveFocusMin() {
    return state.dayLog.low_energy_mode && state.dayLog.sprint_25_mode ? 25 : Number(state.settings.cycle_minutes || 50);
  }

  function getEffectiveBreakMin() {
    return state.dayLog.low_energy_mode && state.dayLog.sprint_25_mode ? 5 : Number(state.settings.break_minutes || 10);
  }

  function getTimerDurationSec(mode) {
    if (mode === "break") return getEffectiveBreakMin() * 60;
    return getEffectiveFocusMin() * 60;
  }

  function isCycleDeep(cycleNum, rec, lvl) {
    if (rec && rec.mode === "deep") return true;
    if (rec && rec.mode === "light") return false;
    return cycleNum <= lvl.deep;
  }

  function getNextPendingCycleNum() {
    const lvl = getActiveLevelCfg();
    const byNum = Object.fromEntries(state.cycles.map((c) => [c.cycle_num, c]));
    for (let i = 1; i <= lvl.total; i++) {
      if (!byNum[i] || byNum[i].status !== "done") return i;
    }
    return lvl.total;
  }

  function parseTimeMin(hhmm) {
    const [h, m] = (hhmm || "23:00").split(":").map(Number);
    return (isNaN(h) ? 23 : h) * 60 + (isNaN(m) ? 0 : m);
  }

  function minsToHHMM(totalMin) {
    const wrapped = ((totalMin % 1440) + 1440) % 1440;
    return `${String(Math.floor(wrapped / 60)).padStart(2, "0")}:${String(wrapped % 60).padStart(2, "0")}`;
  }

  function diffHHMM(startStr, endStr) {
    if (!/^\d{2}:\d{2}$/.test(startStr || "") || !/^\d{2}:\d{2}$/.test(endStr || "")) return 0;
    const s = parseTimeMin(startStr);
    const e = parseTimeMin(endStr);
    return e >= s ? e - s : (1440 - s) + e;
  }

  async function maybeAutoSetStreakMark() {
    const lvl = getActiveLevelCfg();
    const doneCnt = state.cycles.filter((c) => c.cycle_num <= lvl.total && c.status === "done").length;
    if (doneCnt < lvl.total) return;
    const curMark = state.dayLog.streak_mark || "";
    const targetMark = state.dayLog.low_energy_mode ? "HALF" : "X";
    if (curMark === "" || (curMark === "HALF" && !state.dayLog.low_energy_mode && targetMark === "X")) {
      const res = await apiPost("/api/day-log", { streak_mark: targetMark });
      state.dayLog = res.day_log;
      state.pulse = res.pulse;
      state.streak = res.streak;
      renderAll();
      showToast(`All ${lvl.total} cycles done — Streak auto-marked ${targetMark === "HALF" ? "½" : "X"}!`);
    }
  }

  async function maybePromptOverrunSplit(cycleNum, startStr, endStr) {
    const lvl = getActiveLevelCfg();
    const focusM = getEffectiveFocusMin();
    const nextNum = cycleNum + 1;
    if (nextNum > lvl.total) return false;
    const nextRec = state.cycles.find((c) => c.cycle_num === nextNum);
    if (nextRec && nextRec.status === "done") return false;
    const curRec = state.cycles.find((c) => c.cycle_num === cycleNum);
    const pausedMin = Number((curRec && curRec.paused_min) || 0);
    const actualStudy = diffHHMM(startStr, endStr) - pausedMin;
    if (actualStudy < focusM + 10 || actualStudy > focusM + 100) return false;

    const extra = actualStudy - focusM;
    const capEnd = minsToHHMM(parseTimeMin(startStr) + focusM + pausedMin);
    const remForNext = Math.max(0, focusM - extra);
    const rCur = ROMAN[cycleNum - 1] || cycleNum;
    const rNxt = ROMAN[nextNum - 1] || nextNum;
    const detail = extra >= focusM
      ? `mark Cycle ${rNxt} Done (${capEnd}–${endStr})`
      : `roll ${extra}m into Cycle ${rNxt} (${remForNext}m left on timer)`;
    const pauseNote = pausedMin > 0 ? ` (${pausedMin}m paused excluded)` : "";

    if (!window.confirm(`Cycle ${rCur} ran ${actualStudy}m study${pauseNote} — ${extra}m over ${focusM}m.\n\nCap Cycle ${rCur} at ${startStr}–${capEnd} and ${detail}?`)) {
      return false;
    }
    await saveCycle(cycleNum, { status: "done", actual_start: startStr, actual_end: capEnd });
    const carryTitle = (nextRec && nextRec.title) ? nextRec.title : (curRec ? curRec.title : "");
    if (extra >= focusM) {
      await saveCycle(nextNum, { title: carryTitle, status: "done", actual_start: capEnd, actual_end: endStr, paused_min: 0 });
      showToast(`Split: Cycle ${rCur} (${startStr}–${capEnd}) + Cycle ${rNxt} Done!`);
    } else {
      await saveCycle(nextNum, { title: carryTitle, actual_start: capEnd, paused_min: 0 });
      await pushTimer({
        mode: "focus",
        cycle_num: nextNum,
        running: false,
        overflow: false,
        overflow_start_ms: 0,
        pause_started_ms: 0,
        end_time_ms: 0,
        remaining_sec: remForNext * 60,
      });
      showToast(`Split: Cycle ${rCur} capped at ${capEnd} · Cycle ${rNxt} loaded at ${remForNext}:00`);
    }
    await maybeAutoSetStreakMark();
    return true;
  }

  // -------------------- Server-Owned Multi-Tab Safe Timer --------------------

  async function pushTimer(patch) {
    const next = { ...state.timer, ...patch, date: state.date };
    const res = await apiPost("/api/timer", next);
    if (res && res.timer) {
      state.timer = res.timer;
      if (bc) bc.postMessage({ type: "timer", timer: res.timer });
    }
    updateTimerUI();
  }

  async function pullTimer() {
    try {
      const res = await apiGet("/api/timer");
      if (res && res.timer && res.timer.updated_at_ms !== state.timer.updated_at_ms) {
        state.timer = res.timer;
        updateTimerUI();
      }
    } catch { /* ignore transient offline */ }
  }

  if (bc) {
    bc.onmessage = (ev) => {
      if (!ev.data) return;
      if (ev.data.type === "timer" && ev.data.timer) {
        state.timer = ev.data.timer;
        updateTimerUI();
      } else if (ev.data.type === "refresh") {
        bootstrap(true);
      }
    };
  }

  function playChime() {
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(660, ctx.currentTime);
      osc.frequency.exponentialRampToValueAtTime(880, ctx.currentTime + 0.18);
      gain.gain.setValueAtTime(0.18, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.65);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.68);
    } catch { /* ignore */ }
  }

  function notifyDesktop(title, body) {
    if ("Notification" in window && Notification.permission === "granted") {
      new Notification(title, { body });
    }
  }

  async function handleTimerComplete() {
    if (state.completingLock) return;
    state.completingLock = true;
    try {
      const t = state.timer;
      playChime();
      if (t.mode === "focus") {
        const finishedNum = t.cycle_num;
        const exactEndHHMM = t.end_time_ms > 0 ? dateToHHMM(new Date(t.end_time_ms)) : nowHHMM();
        await pushTimer({
          running: false,
          end_time_ms: 0,
          remaining_sec: 0,
          pause_started_ms: 0,
          overflow: true,
          overflow_start_ms: Date.now(),
        });
        await saveCycle(finishedNum, { status: "done", actual_end: exactEndHHMM });
        await maybeAutoSetStreakMark();
        notifyDesktop(`Cycle ${ROMAN[finishedNum - 1]} Complete!`, "Wrap up and click Start Break when ready.");
        showToast(`Cycle ${ROMAN[finishedNum - 1]} Done — click Start Break when ready.`);
      } else {
        const nextNum = getNextPendingCycleNum();
        await pushTimer({
          mode: "focus",
          cycle_num: nextNum,
          running: false,
          overflow: false,
          overflow_start_ms: 0,
          pause_started_ms: 0,
          end_time_ms: 0,
          remaining_sec: getTimerDurationSec("focus"),
        });
        notifyDesktop("Break Over!", `Cycle ${ROMAN[nextNum - 1]} ready.`);
        showToast(`Break over — Cycle ${ROMAN[nextNum - 1]} ready!`);
      }
    } finally {
      state.completingLock = false;
    }
  }

  function updateTimerUI() {
    const t = state.timer;
    const clockEl = document.getElementById("timerDisplay");
    const toggleBtn = document.getElementById("btnTimerToggle");
    const lvl = getActiveLevelCfg();
    const rec = state.cycles.find((c) => c.cycle_num === t.cycle_num);
    const deep = isCycleDeep(t.cycle_num, rec, lvl);
    const roman = ROMAN[t.cycle_num - 1] || String(t.cycle_num);

    if (t.overflow && t.overflow_start_ms > 0) {
      const rawOver = Math.max(0, Math.floor((Date.now() - t.overflow_start_ms) / 1000));
      const capped = Math.min(rawOver, MAX_OVERFLOW_SEC);
      const mm = String(Math.floor(capped / 60)).padStart(2, "0");
      const ss = String(capped % 60).padStart(2, "0");
      clockEl.textContent = `+${mm}:${ss}${rawOver > MAX_OVERFLOW_SEC ? "+" : ""}`;
      clockEl.classList.remove("running");
      clockEl.classList.add("overflow");
      toggleBtn.textContent = `Start Break (${getEffectiveBreakMin()}m)`;
      document.title = `+${mm}:${ss} · Cycle ${roman} Done — Study OS`;
    } else {
      let rem = t.remaining_sec;
      if (t.running && t.end_time_ms > 0) {
        rem = Math.max(0, Math.ceil((t.end_time_ms - Date.now()) / 1000));
        if (rem === 0) {
          handleTimerComplete();
          return;
        }
      }
      const mm = String(Math.floor(rem / 60)).padStart(2, "0");
      const ss = String(rem % 60).padStart(2, "0");
      clockEl.textContent = `${mm}:${ss}`;
      clockEl.classList.toggle("running", t.running);
      clockEl.classList.remove("overflow");
      toggleBtn.textContent = t.running ? "Pause" : t.mode === "break" ? "Start Break" : "Start";

      if (t.running) {
        const tag = t.mode === "break" ? "Break" : `Cycle ${roman}`;
        document.title = `${mm}:${ss} · ${tag} — Study OS`;
      } else {
        document.title = "Gravity Study OS — v3.4";
      }
    }

    document.getElementById("btnModeFocus").classList.toggle("active", t.mode === "focus");
    document.getElementById("btnModeBreak").classList.toggle("active", t.mode === "break");
    const pausedStatus =
      t.mode === "focus" && !t.running && !t.overflow && t.pause_started_ms > 0
        ? ` · Paused · ${Math.max(0, Math.floor((Date.now() - t.pause_started_ms) / 60000))}m`
        : "";
    document.getElementById("timerCycleLabel").textContent =
      t.mode === "break" ? `Break · After Cycle ${roman}` : `Cycle ${roman} · ${deep ? "Deep Work" : "Light Work"}${pausedStatus}`;
  }

  async function toggleTimer() {
    if ("Notification" in window && Notification.permission === "default") {
      Notification.requestPermission().catch(() => {});
    }
    const t = state.timer;

    if (t.overflow) {
      if (t.overflow_start_ms > 0) {
        const overflowMin = Math.round((Date.now() - t.overflow_start_ms) / 60000);
        const lvl = getActiveLevelCfg();
        const focusM = getEffectiveFocusMin();
        const nextNum = t.cycle_num + 1;
        const nextRec = state.cycles.find((c) => c.cycle_num === nextNum);
        const curRec = state.cycles.find((c) => c.cycle_num === t.cycle_num);
        if (10 <= overflowMin && overflowMin <= 100 && nextNum <= lvl.total && (!nextRec || nextRec.status !== "done")) {
          const rCur = ROMAN[t.cycle_num - 1] || t.cycle_num;
          const rNxt = ROMAN[nextNum - 1] || nextNum;
          const remForNext = Math.max(0, focusM - overflowMin);
          const actionText = overflowMin >= focusM
            ? `mark Cycle ${rNxt} Done (${overflowMin}m rolled over)`
            : `roll +${overflowMin}m into Cycle ${rNxt} (${remForNext}m left on timer)`;
          if (window.confirm(`Cycle ${rCur} overflowed +${overflowMin}m past 00:00.\n\nOK: ${actionText}\nCancel: discard overflow and start ${getEffectiveBreakMin()}m Break`)) {
            const carryTitle = (nextRec && nextRec.title) ? nextRec.title : (curRec ? curRec.title : "");
            const endStr = nowHHMM();
            const capStart = (curRec && curRec.actual_end) ? curRec.actual_end : minsToHHMM(parseTimeMin(endStr) - overflowMin);
            if (overflowMin >= focusM) {
              await saveCycle(nextNum, { title: carryTitle, status: "done", actual_start: capStart, actual_end: endStr, paused_min: 0 });
              await maybeAutoSetStreakMark();
              showToast(`Rolled +${overflowMin}m — Cycle ${rNxt} marked Done!`);
            } else {
              await saveCycle(nextNum, { title: carryTitle, actual_start: capStart, paused_min: 0 });
              await pushTimer({
                mode: "focus",
                cycle_num: nextNum,
                running: false,
                overflow: false,
                overflow_start_ms: 0,
                pause_started_ms: 0,
                end_time_ms: 0,
                remaining_sec: remForNext * 60,
              });
              showToast(`Rolled +${overflowMin}m into Cycle ${rNxt} (${remForNext}:00 left)`);
              return;
            }
          }
        }
      }
      const bSec = getTimerDurationSec("break");
      await pushTimer({
        mode: "break",
        overflow: false,
        overflow_start_ms: 0,
        pause_started_ms: 0,
        remaining_sec: bSec,
        running: true,
        end_time_ms: Date.now() + bSec * 1000,
      });
      showToast("Break started!");
      return;
    }

    if (t.running) {
      const rem = Math.max(0, Math.ceil((t.end_time_ms - Date.now()) / 1000));
      await pushTimer({
        running: false,
        end_time_ms: 0,
        remaining_sec: rem,
        pause_started_ms: t.mode === "focus" ? Date.now() : 0,
      });
    } else {
      const fullDur = getTimerDurationSec(t.mode);
      const rem = t.remaining_sec > 0 ? t.remaining_sec : fullDur;
      if (t.mode === "focus") {
        if (t.pause_started_ms > 0) {
          const pausedMins = Math.round((Date.now() - t.pause_started_ms) / 60000);
          if (pausedMins >= 1) {
            await saveCycle(t.cycle_num, { add_paused_min: pausedMins });
            showToast(`Resumed (+${pausedMins}m pause logged)`);
          }
        }
        const rec = state.cycles.find((c) => c.cycle_num === t.cycle_num);
        if (rem === fullDur && (!rec || rec.status !== "done")) {
          await saveCycle(t.cycle_num, { actual_start: nowHHMM() });
        }
      }
      await pushTimer({
        running: true,
        pause_started_ms: 0,
        remaining_sec: rem,
        end_time_ms: Date.now() + rem * 1000,
      });
    }
  }

  async function resetTimer(newMode, customCycleNum) {
    const mode = newMode || state.timer.mode;
    const cNum = customCycleNum != null ? customCycleNum : state.timer.cycle_num;
    await pushTimer({
      mode,
      cycle_num: cNum,
      running: false,
      overflow: false,
      overflow_start_ms: 0,
      pause_started_ms: 0,
      end_time_ms: 0,
      remaining_sec: getTimerDurationSec(mode),
    });
  }

  // -------------------- Rendering --------------------

  function renderSidebar() {
    const lvl = getActiveLevelCfg();
    document.getElementById("sidebarLevelLabel").textContent = lvl.lowEnergy ? `${lvl.label} (½)` : lvl.label;

    const g = state.gravity;
    const dot = document.getElementById("gravityDot");
    const syncText = document.getElementById("gravitySyncText");
    if (g && g.connected) {
      dot.classList.add("online");
      syncText.textContent = `↻ ${g.synced_at}`;
    } else {
      dot.classList.remove("online");
      syncText.textContent = "Standalone";
    }

    const totalAlert = (g ? g.core.shelf1_due.length + g.dsa.ide_required_count : 0) + state.misses.filter((m) => !m.resolved).length;
    const bg = document.getElementById("badgeGravity");
    bg.textContent = totalAlert;
    bg.classList.toggle("hidden", totalAlert === 0);

    const dDot = document.getElementById("driveDot");
    const dTxt = document.getElementById("driveSidebarText");
    if (dDot && dTxt) {
      const configured = Boolean(state.settings.drive_sync_url && state.settings.drive_sync_pin);
      if (state.driveSyncing) {
        dDot.classList.remove("online");
        dTxt.textContent = "☁ Syncing...";
      } else if (configured) {
        dDot.classList.add("online");
        dTxt.textContent = state.settings.last_drive_sync ? `☁ Synced · ${state.settings.last_drive_sync}` : "☁ Drive Ready";
      } else {
        dDot.classList.remove("online");
        dTxt.textContent = "☁ Setup Sync";
      }
    }
  }

  function renderToday() {
    const lvl = getActiveLevelCfg();
    const byNum = Object.fromEntries(state.cycles.map((c) => [c.cycle_num, c]));
    const focusM = getEffectiveFocusMin();
    const breakM = getEffectiveBreakMin();

    // Resume Clean banner
    const rb = document.getElementById("resumeCleanBanner");
    if (state.missedGapDates.length >= 2 && !state.resumeDismissed) {
      document.getElementById("resumeCleanText").textContent =
        ` — ${state.missedGapDates.length} unlogged days (${state.missedGapDates[0]} to ${state.missedGapDates[state.missedGapDates.length - 1]}). Mark them Rest and start clean.`;
      rb.classList.remove("hidden");
    } else {
      rb.classList.add("hidden");
    }

    // Count Deep vs Light completed cycles today
    let deepDone = 0;
    let lightDone = 0;
    for (let i = 1; i <= 12; i++) {
      const rec = byNum[i];
      if (rec && rec.status === "done") {
        if (isCycleDeep(i, rec, lvl)) deepDone++;
        else lightDone++;
      }
    }
    const totalDone = deepDone + lightDone;

    document.getElementById("todayHeading").textContent = formatDisplayDate(state.date);
    document.getElementById("todaySubheading").textContent =
      `${lvl.label}${lvl.lowEnergy ? (state.dayLog.sprint_25_mode ? " · 25/5 Sprints" : " · Low-Energy (½)") : ""} · ${totalDone} / ${lvl.total} cycles done`;
    document.getElementById("deepLightPill").textContent = `Deep: ${deepDone} · Light: ${lightDone}`;

    // Yesterday's Tomorrow-First Plan Banner
    const ypBanner = document.getElementById("yesterdayPlanBanner");
    const cyc1 = byNum[1];
    if (ypBanner) {
      if (state.yesterdayPlan && state.yesterdayPlan.topic && !state.yesterdayPlanDismissed && (!cyc1 || !cyc1.title)) {
        document.getElementById("yesterdayPlanText").textContent = ` (from ${state.yesterdayPlan.date}): "${state.yesterdayPlan.topic}"`;
        ypBanner.classList.remove("hidden");
      } else {
        ypBanner.classList.add("hidden");
      }
    }

    // 1-Deep-Cycle Guardrail Banner
    const zd = document.getElementById("zeroDeepBanner");
    if (totalDone >= 3 && deepDone === 0) {
      zd.textContent = `0 Deep Work cycles today (${lightDone} Light done) — add at least 1 closed-book /test or IDE coding drill before closing the day.`;
      zd.classList.remove("hidden");
    } else {
      zd.classList.add("hidden");
    }

    const lowBtn = document.getElementById("btnLowEnergy");
    lowBtn.classList.toggle("active-toggle", !!state.dayLog.low_energy_mode);
    lowBtn.textContent = state.dayLog.low_energy_mode ? "⚡ Low-Energy ON (½)" : "⚡ Low-Energy";

    const spBtn = document.getElementById("btnSprint25");
    spBtn.classList.toggle("hidden", !state.dayLog.low_energy_mode);
    spBtn.classList.toggle("active-toggle", !!state.dayLog.sprint_25_mode);
    spBtn.textContent = state.dayLog.sprint_25_mode ? "25/5 Sprint ON" : "25/5 Sprint";

    // 1h-12h Strip
    let stripHtml = "";
    for (let i = 1; i <= 12; i++) {
      const active = i <= lvl.total;
      const rec = byNum[i];
      const deep = isCycleDeep(i, rec, lvl);
      const isDone = rec && rec.status === "done";
      const cls = active ? (deep ? "deep" : "light") : "inactive";
      stripHtml += `<div class="hour-box ${cls} ${isDone ? "done-box" : ""}" data-hour-click="${i}" title="${active ? `Load Cycle ${ROMAN[i - 1]}` : "Click to switch level"}">${i}h</div>`;
    }
    document.getElementById("hourStrip").innerHTML = stripHtml;

    // Quiet Bedtime Guardrail Line
    const now = new Date();
    const nowMin = now.getHours() * 60 + now.getMinutes();
    const cutoffMin = parseTimeMin(state.settings.bedtime || "23:00") - 60;
    const minsLeft = cutoffMin - nowMin;
    const guardEl = document.getElementById("guardrailInfo");
    if (minsLeft <= 0) {
      guardEl.textContent = `Past your ${String(Math.floor(cutoffMin / 60)).padStart(2, "0")}:${String(cutoffMin % 60).padStart(2, "0")} bedtime guardrail — wrap up and protect sleep.`;
    } else {
      const fits = Math.floor(minsLeft / (focusM + breakM));
      const h = Math.floor(minsLeft / 60);
      const m = minsLeft % 60;
      guardEl.textContent = `${h > 0 ? `${h}h ` : ""}${m}m left before bedtime cutoff (${String(Math.floor(cutoffMin / 60)).padStart(2, "0")}:${String(cutoffMin % 60).padStart(2, "0")}) · fits ~${fits} cycle${fits === 1 ? "" : "s"} (${focusM}/${breakM}).`;
    }

    // Clean Cycle List (Only active cycles for current level — zero predictive future timestamps!)
    let rowsHtml = "";
    for (let i = 1; i <= lvl.total; i++) {
      const rec = byNum[i] || { title: "", cmd: "", mode: "", actual_start: "", actual_end: "", paused_min: 0, status: "pending" };
      const deep = isCycleDeep(i, rec, lvl);
      const isDone = rec.status === "done";
      const pausedMin = Number(rec.paused_min || 0);
      const stamp = isDone
        ? rec.actual_start && rec.actual_end
          ? `${focusM}m · ${rec.actual_start}–${rec.actual_end}`
          : `${focusM}m done`
        : "";
      const hint = deep
        ? i === 5 ? "Cycle V · Mistake Redo / Trap Review" : "Closed-book /test · DSA · LLD"
        : "Light Work · Learn New Concept · Job Agent";

      rowsHtml += `
        <div class="cycle-row ${deep ? "deep-row" : ""} ${isDone ? "done-row" : ""}">
          <div class="cycle-num">Cycle ${ROMAN[i - 1]}</div>
          <div>
            <button class="badge badge-btn ${deep ? "badge-crimson" : "badge-slate"}" data-toggle-mode="${i}" title="Click to toggle Deep / Light">${deep ? "Deep" : "Light"}</button>
          </div>
          <div class="cycle-mid">
            <input type="text" class="input cycle-title-in" data-cycle-title="${i}" value="${esc(rec.title)}" placeholder="${hint}" />
            ${stamp ? `<span class="cycle-stamp" data-edit-stamp="${i}" title="Click to edit Start–End time">${esc(stamp)}</span>` : ""}
            ${pausedMin > 0 ? `<span class="pause-tag">(+${pausedMin}m paused)</span>` : ""}
          </div>
          <div class="row-actions">
            ${rec.cmd ? `<button class="btn btn-ghost btn-sm" data-copy="${esc(rec.cmd)}">Copy</button>` : ""}
            <button class="btn btn-ghost btn-sm" data-start-cycle="${i}" title="Start Cycle ${ROMAN[i - 1]}">▶</button>
            <button class="btn ${isDone ? "btn-crimson" : "btn-ghost"} btn-sm" data-toggle-done="${i}">${isDone ? "✓ Done" : "Mark"}</button>
          </div>
        </div>
      `;
    }
    document.getElementById("cycleList").innerHTML = rowsHtml;

    // Gravity Today Feed
    const entries = (state.gravity && state.gravity.log && state.gravity.log.today_entries) || [];
    document.getElementById("todayLogFeed").innerHTML = entries.length
      ? entries
          .map(
            (e) => `
          <div class="feed-row">
            <div class="row-main">
              <div class="row-title"><span class="badge badge-slate">${esc(e.mode)}</span><span>${esc(e.topics)}</span></div>
              <div class="row-meta">${esc(e.ratings)}${e.next ? ` · Next: ${esc(e.next)}` : ""}</div>
            </div>
          </div>`
          )
          .join("")
      : `<div class="empty-note">No Gravity sessions logged yet for ${esc(state.date)}.</div>`;

    // Nightly Close fields
    const dl = state.dayLog;
    document.querySelectorAll("#streakMarkGroup .seg-btn").forEach((b) => b.classList.toggle("active", b.dataset.mark === (dl.streak_mark || "")));
    document.querySelectorAll("#sleepToggleGroup .seg-btn").forEach((b) => b.classList.toggle("active", Number(b.dataset.sleep) === Number(dl.sleep_7h == null ? 1 : dl.sleep_7h)));
    document.getElementById("inputTomorrowFirst").value = dl.tomorrow_first || "";
    document.getElementById("chkExercise").checked = !!dl.exercise_15m;
    document.getElementById("chkPeople").checked = !!dl.people_30m;
    document.getElementById("chkBreaks").checked = !!dl.real_breaks;
    document.getElementById("chkFood").checked = !!dl.real_food;
    document.getElementById("chkJournal").checked = !!dl.journal_10m;
    document.getElementById("inputFeel").value = dl.feelings_feel || "";
    document.getElementById("inputMeans").value = dl.feelings_means || "";
    document.getElementById("inputWhy").value = dl.feelings_why || "";
    document.getElementById("inputDayScore").value = dl.day_score != null ? dl.day_score : "";
    document.getElementById("inputScoreWhy").value = dl.day_score_why || "";
    document.getElementById("selectReward").value = dl.reward_tier || "";
    document.getElementById("inputPopups").value = dl.popups_text || "";
  }

  function renderGravityMirror() {
    const g = state.gravity;
    if (!g) return;

    document.getElementById("chkShowBackend").checked = g.core.show_backend;
    document.getElementById("gravityOfflineBanner").classList.toggle("hidden", g.connected);
    if (!g.connected) {
      document.getElementById("gravityOfflineBanner").textContent = `Gravity folder not found at "${g.path}". Set path in Settings.`;
    }
    const wip = document.getElementById("wipAlertBanner");
    wip.classList.toggle("hidden", !g.core.wip_alert);
    if (g.core.wip_alert) {
      wip.textContent = `WIP Limit Alert: ${g.core.hard_count} Active Hard topics (> 5). Clear Hard items before starting new Roadmap topics.`;
    }

    const s1Due = g.core.shelf1_due;
    const s1Up = g.core.shelf1_upcoming;
    const s1All = [...s1Due, ...s1Up];
    const s1Reb = s1All.filter((x) => x.rebuild_required);
    const s1Hard = s1All.filter((x) => x.rating === "Hard");

    document.getElementById("cntS1Due").textContent = s1Due.length;
    document.getElementById("cntS1Up").textContent = s1Up.length;
    document.getElementById("cntS1Reb").textContent = s1Reb.length;
    document.getElementById("cntS1Hard").textContent = s1Hard.length;
    document.getElementById("cntS2Total").textContent = g.core.shelf2_total;
    document.getElementById("cntMisses").textContent = state.misses.filter((m) => !m.resolved).length;

    document.querySelectorAll("#shelf1Filters .chip-btn").forEach((b) => b.classList.toggle("active", b.dataset.s1 === state.shelf1Filter));
    const rows = ({ due: s1Due, upcoming: s1Up, rebuild: s1Reb, hard: s1Hard })[state.shelf1Filter] || s1Due;

    document.getElementById("shelf1Body").innerHTML = !rows.length
      ? `<div class="empty-note">${g.core.shelf1_total === 0 ? "Revision queue clear — pick a topic from Roadmap to learn & /learn sync." : "No items in this filter."}</div>`
      : rows
          .map((it) => {
            const rCls = it.rating === "Hard" ? "badge-crimson" : it.rating === "Pretest" ? "badge-amber" : "badge-emerald";
            return `
              <div class="queue-row">
                <div class="row-main">
                  <div class="row-title">
                    <span class="badge badge-slate">${esc(it.track)} #${esc(it.id_str)}</span>
                    <span>${esc(it.topic)}</span>
                    <span class="badge ${rCls}">${esc(it.rating)}</span>
                    ${it.rebuild_required ? `<span class="badge badge-crimson">[REBUILD REQUIRED]</span>` : ""}
                  </div>
                  <div class="row-meta">Due: ${esc(it.next_due)} · Last: ${esc(it.last_tested)}</div>
                </div>
                <div class="row-actions">
                  <button class="btn btn-crimson btn-sm" data-copy="${esc(it.primary_cmd)}">${esc(it.primary_label)}</button>
                  <button class="btn btn-ghost btn-sm" data-sched-title="${esc(`${it.track} #${it.id_str}: ${it.topic}`)}" data-sched-cmd="${esc(it.primary_cmd)}">+ Today</button>
                </div>
              </div>`;
          })
          .join("");

    const tracks = Object.keys(g.core.shelf2_roadmap || {});
    document.getElementById("shelf2TrackFilters").innerHTML =
      [`<button class="chip-btn ${state.shelf2Track === "all" ? "active" : ""}" data-s2track="all">All</button>`]
        .concat(tracks.map((t) => `<button class="chip-btn ${state.shelf2Track === t ? "active" : ""}" data-s2track="${esc(t)}">${esc(t)}</button>`))
        .join("");

    const showTracks = state.shelf2Track === "all" ? tracks : tracks.filter((t) => t === state.shelf2Track);
    document.getElementById("shelf2Body").innerHTML = showTracks
      .map(
        (t) =>
          `<div class="track-group-title">${esc(t)}</div>` +
          (g.core.shelf2_roadmap[t] || [])
            .map(
              (it) => `
            <div class="queue-row">
              <div class="row-main"><div class="row-title"><span class="badge badge-slate">#${esc(it.id_str)}</span><span>${esc(it.topic)}</span></div></div>
              <div class="row-actions">
                <button class="btn btn-outline-crimson btn-sm" data-copy="${esc(it.primary_cmd)}">Copy /learn</button>
                <button class="btn btn-ghost btn-sm" data-sched-title="${esc(`Learn ${it.track} #${it.id_str}: ${it.topic}`)}" data-sched-cmd="${esc(it.primary_cmd)}">+ Today</button>
              </div>
            </div>`
            )
            .join("")
      )
      .join("");

    // Cycle V misses & traps
    document.getElementById("manualMissList").innerHTML = state.misses.length
      ? state.misses
          .map(
            (m) => `
          <div class="item-row">
            <div class="row-main">
              <div class="row-title" style="${m.resolved ? "text-decoration:line-through;opacity:0.5" : ""}">${esc(m.text)}</div>
              <div class="row-meta">${esc(m.date)} · ${esc(m.source)}</div>
            </div>
            <div class="row-actions">
              <button class="btn btn-ghost btn-sm" data-toggle-miss="${m.id}">${m.resolved ? "Undo" : "✓"}</button>
              <button class="btn btn-ghost btn-sm" data-del-miss="${m.id}">✕</button>
            </div>
          </div>`
          )
          .join("")
      : `<div class="empty-note">No manual misses flagged yet.</div>`;

    const traps = g.core.learning_traps || [];
    document.getElementById("lrTrapList").innerHTML = traps.length
      ? traps
          .slice(0, 25)
          .map(
            (tr) => `
          <div class="item-row">
            <div class="row-main">
              <div class="row-title"><span class="badge badge-slate">${esc(tr.track || "trap")}</span><span>${esc(tr.topic_name)}</span></div>
              <div class="row-meta">${esc(tr.text)}</div>
            </div>
          </div>`
          )
          .join("")
      : `<div class="empty-note">No trap cards found.</div>`;

    // DSA Vault
    const dsa = g.dsa;
    const q = (document.getElementById("dsaSearch").value || "").trim().toLowerCase();
    const showAll = document.getElementById("chkDsaAll").checked;
    const filtered = dsa.items.filter((it) => {
      if (!showAll && !q && !it.code_in_ide && !it.is_due && !it.is_active) return false;
      if (q && !`${it.lc_id} ${it.problem} ${it.pattern} ${it.tier}`.toLowerCase().includes(q)) return false;
      return true;
    });
    document.getElementById("dsaStatsText").textContent = `${dsa.total} total · ${dsa.ide_required_count} [CODE-IN-IDE] · ${dsa.due_count} due · Showing ${filtered.length}`;
    document.getElementById("dsaList").innerHTML = filtered.length
      ? `<table class="data-table"><thead><tr><th>LC</th><th>Problem</th><th>Pattern</th><th>Status</th><th>Actions</th></tr></thead><tbody>${filtered
          .slice(0, 80)
          .map(
            (it) => `<tr><td><code>${esc(it.lc_id)}</code></td><td><strong>${esc(it.problem)}</strong>${it.code_in_ide ? ` <span class="badge badge-crimson">[CODE-IN-IDE]</span>` : ""}</td><td>${esc(it.pattern)}</td><td><span class="badge ${it.rating === "Hard" ? "badge-crimson" : "badge-slate"}">${esc(it.rating)}</span></td><td><button class="btn btn-ghost btn-sm" data-copy="${esc(it.cmd)}">Copy /dsa</button></td></tr>`
          )
          .join("")}</tbody></table>`
      : `<div class="empty-note">No active DSA rows yet. Toggle Show all to browse.</div>`;

    // LLD & Jobs
    document.getElementById("lldList").innerHTML = g.lld.items.length
      ? `<table class="data-table"><thead><tr><th>ID</th><th>System</th><th>Tier</th><th>Rating</th><th>Next Due</th></tr></thead><tbody>${g.lld.items
          .map((it) => `<tr><td><strong>${esc(it.id)}</strong></td><td>${esc(it.system)}</td><td>${esc(it.tier)}</td><td><span class="badge badge-slate">${esc(it.rating)}</span></td><td>${esc(it.next_due)}</td></tr>`)
          .join("")}</tbody></table>`
      : `<div class="empty-note">No LLD vault rows found.</div>`;

    const ja = g.job_agent;
    document.getElementById("jobQueueCountPill").textContent = `${ja.queue_count}`;
    document.getElementById("jobAppsTotalPill").textContent = `${ja.applications_total} total`;
    document.getElementById("jobQueueList").innerHTML = ja.queue_jobs.length
      ? ja.queue_jobs.map((j) => `<div class="item-row"><div class="row-main"><div class="row-title">${esc(j.company)} — ${esc(j.role)}</div><div class="row-meta">Tier ${esc(j.tier)} · Score ${esc(j.score)}</div></div></div>`).join("")
      : `<div class="empty-note">No jobs in approved queue.</div>`;
    document.getElementById("jobAppsList").innerHTML = ja.recent_apps.length
      ? ja.recent_apps.map((a) => `<div class="item-row"><div class="row-main"><div class="row-title">${esc(a.company)} — ${esc(a.role)}</div><div class="row-meta">${esc(a.date)} · ${esc(a.status)}</div></div></div>`).join("")
      : `<div class="empty-note">No applications logged yet.</div>`;
  }

  function renderPulse() {
    const p = state.pulse;
    if (p) {
      document.getElementById("pulseWindowPill").textContent = p.window;
      const urgeStr = p.top_urge ? `${p.top_urge.trigger} (${p.top_urge.pct}%)` : "None";
      const sleepStr = p.avg_score_sleep_7h != null || p.avg_score_sleep_low != null ? `${p.avg_score_sleep_7h ?? "—"} vs ${p.avg_score_sleep_low ?? "—"}` : "Need scores";
      document.getElementById("pulseKpis").innerHTML = `
        <div class="kpi-box"><div class="kpi-label">Cycles Hit Rate</div><div class="kpi-val">${p.hit_rate_pct}%</div><div class="kpi-sub">${p.deep_done_7d} Deep · ${p.light_done_7d} Light</div></div>
        <div class="kpi-box"><div class="kpi-label">#1 Urge Trigger</div><div class="kpi-val" style="font-size:15px">${esc(urgeStr)}</div><div class="kpi-sub">${p.total_urges} urges (7d)</div></div>
        <div class="kpi-box"><div class="kpi-label">Score (7+h vs &lt;7h)</div><div class="kpi-val">${esc(sleepStr)}</div><div class="kpi-sub">Avg Day Score /10</div></div>
        <div class="kpi-box"><div class="kpi-label">Hard / Pauses (7d)</div><div class="kpi-val">${p.active_hard_count} / ${p.paused_7d}m</div><div class="kpi-sub">Active Hard · Mid-cycle pauses</div></div>
      `;
      const wb = p.weekly_balance || { Core: 0, DSA: 0, LLD: 0, Mock: 0 };
      document.getElementById("pulseBalance").innerHTML = `<strong>7-Day Gravity Balance:</strong><span class="pill">Core: ${wb.Core}</span><span class="pill">DSA: ${wb.DSA}</span><span class="pill">LLD: ${wb.LLD}</span><span class="pill">Mock: ${wb.Mock}</span>`;
    }

    document.getElementById("urgeTodayCount").textContent = `${state.urgesToday.length} urges`;
    document.getElementById("urgeTodayList").innerHTML = state.urgesToday.length
      ? state.urgesToday.map((u) => `<div class="item-row"><div class="row-main"><div class="row-title"><span class="badge badge-amber">${esc(u.trigger_type)}</span> ${esc(u.note)}</div><div class="row-meta">${esc((u.created_at || "").slice(11, 16))}</div></div></div>`).join("")
      : `<div class="empty-note">Zero urges logged today.</div>`;

    document.getElementById("inputMyWhy").value = state.settings.my_why || "";
    document.getElementById("streakGrid").innerHTML = (state.streak || [])
      .map((s) => {
        const label = s.mark === "HALF" ? "½" : s.mark || "·";
        const sel = state.editingStreakDate === s.date ? "selected" : "";
        return `<div class="streak-cell ${sel}" data-edit-date="${esc(s.date)}" title="${esc(s.date)} · ${s.cycles_done} cycles (click to edit)"><div class="streak-date">${esc(s.date.slice(5))}</div><div class="streak-mark ${s.mark ? `mark-${s.mark}` : ""}">${label}</div><div class="streak-dots"><span class="s-dot ${s.sleep ? "on" : ""}"></span><span class="s-dot ${s.exercise ? "on" : ""}"></span><span class="s-dot ${s.people ? "on" : ""}"></span><span class="s-dot ${s.journal ? "on" : ""}"></span></div></div>`;
      })
      .join("");
  }

  function renderAll() {
    renderSidebar();
    renderToday();
    renderGravityMirror();
    renderPulse();
    updateTimerUI();
  }

  // -------------------- Data & Actions --------------------

  async function bootstrap(fromBroadcast = false) {
    state.date = localDateStr();
    const data = await apiGet("/api/bootstrap");
    state.settings = data.settings;
    state.levels = data.levels;
    state.dayLog = data.day_log;
    state.cycles = data.cycles;
    state.misses = data.misses;
    state.urgesToday = data.urges_today;
    state.gravity = data.gravity;
    state.pulse = data.pulse;
    state.streak = data.streak;
    state.missedGapDates = data.missed_gap_dates || [];
    state.yesterdayPlan = data.yesterday_plan || null;
    if (data.timer) {
      state.timer = data.timer;
      if (!state.timer.running && !state.timer.overflow && state.timer.date !== state.date) {
        state.timer.cycle_num = getNextPendingCycleNum();
        state.timer.remaining_sec = getTimerDurationSec("focus");
      }
    }
    renderAll();
    if (!fromBroadcast && state.gravity && state.gravity.core.shelf1_total === 0) {
      state.gravitySubTab = "shelf2";
      document.querySelectorAll("#gravitySubTabs .chip-btn").forEach((x) => x.classList.toggle("active", x.dataset.gtab === "shelf2"));
      document.querySelectorAll(".g-view").forEach((v) => v.classList.toggle("active", v.id === "gtab-shelf2"));
    }
  }

  async function refreshGravity(silent = true) {
    state.date = localDateStr();
    const data = await apiGet("/api/gravity");
    state.gravity = data.gravity;
    state.pulse = data.pulse;
    renderSidebar();
    renderToday();
    renderGravityMirror();
    renderPulse();
    if (!silent) showToast(`Synced Gravity (${state.gravity.synced_at})`);
  }

  async function saveCycle(cycleNum, overrides = {}) {
    const res = await apiPost("/api/cycle", { cycle_num: cycleNum, ...overrides });
    state.cycles = res.cycles;
    state.dayLog.cycles_done = res.cycles_done;
    if (bc) bc.postMessage({ type: "refresh" });
    renderToday();
    updateTimerUI();
  }

  async function saveNightly() {
    const activeMarkBtn = document.querySelector("#streakMarkGroup .seg-btn.active");
    const activeSleepBtn = document.querySelector("#sleepToggleGroup .seg-btn.active");
    const rawScore = document.getElementById("inputDayScore").value;
    const res = await apiPost("/api/day-log", {
      streak_mark: activeMarkBtn ? activeMarkBtn.dataset.mark : state.dayLog.streak_mark || "",
      sleep_7h: activeSleepBtn ? Number(activeSleepBtn.dataset.sleep) : 0,
      tomorrow_first: document.getElementById("inputTomorrowFirst").value.trim(),
      exercise_15m: document.getElementById("chkExercise").checked ? 1 : 0,
      people_30m: document.getElementById("chkPeople").checked ? 1 : 0,
      real_breaks: document.getElementById("chkBreaks").checked ? 1 : 0,
      real_food: document.getElementById("chkFood").checked ? 1 : 0,
      journal_10m: document.getElementById("chkJournal").checked ? 1 : 0,
      feelings_feel: document.getElementById("inputFeel").value.trim(),
      feelings_means: document.getElementById("inputMeans").value.trim(),
      feelings_why: document.getElementById("inputWhy").value.trim(),
      day_score: rawScore ? Number(rawScore) : null,
      day_score_why: document.getElementById("inputScoreWhy").value.trim(),
      reward_tier: document.getElementById("selectReward").value,
      popups_text: document.getElementById("inputPopups").value.trim(),
    });
    state.dayLog = res.day_log;
    state.pulse = res.pulse;
    state.streak = res.streak;
    renderAll();
    showToast("Nightly Close saved");
  }

  function openSettingsModal() {
    state.selectedModalLevel = state.dayLog.level || state.settings.level || "starter_6";
    document.querySelectorAll("#levelChoiceGrid .level-opt").forEach((b) => b.classList.toggle("active", b.dataset.lvl === state.selectedModalLevel));
    document.getElementById("setCycleMin").value = state.settings.cycle_minutes || "50";
    document.getElementById("setBedtime").value = state.settings.bedtime || "23:00";
    document.getElementById("setGravityPath").value = state.settings.gravity_path || state.settings.resolved_gravity_path || "";
    document.getElementById("setDriveSyncUrl").value = state.settings.drive_sync_url || "";
    document.getElementById("setDriveSyncPin").value = state.settings.drive_sync_pin || "";
    document.getElementById("driveSyncStatusText").textContent =
      state.settings.drive_sync_url && state.settings.drive_sync_pin
        ? (state.settings.last_drive_sync ? `☁ Last synced at ${state.settings.last_drive_sync}` : "☁ Configured — click Sync Now to test")
        : "Not configured yet.";
    document.getElementById("phoneUrlDisplay").value = state.settings.phone_url || "http://127.0.0.1:8080";
    document.getElementById("settingsModal").classList.remove("hidden");
  }

  function wireEvents() {
    document.getElementById("navList").addEventListener("click", (e) => {
      const btn = e.target.closest(".nav-item");
      if (!btn) return;
      state.activeTab = btn.dataset.tab;
      document.querySelectorAll(".nav-item").forEach((n) => n.classList.toggle("active", n.dataset.tab === state.activeTab));
      document.querySelectorAll(".tab-panel").forEach((p) => p.classList.toggle("active", p.id === `tab-${state.activeTab}`));
    });

    document.getElementById("gravitySubTabs").addEventListener("click", (e) => {
      const b = e.target.closest(".chip-btn");
      if (!b) return;
      state.gravitySubTab = b.dataset.gtab;
      document.querySelectorAll("#gravitySubTabs .chip-btn").forEach((x) => x.classList.toggle("active", x === b));
      document.querySelectorAll(".g-view").forEach((v) => v.classList.toggle("active", v.id === `gtab-${state.gravitySubTab}`));
    });

    document.getElementById("btnMarkGapRest").addEventListener("click", async () => {
      const res = await apiPost("/api/resume-clean", { missed_dates: state.missedGapDates });
      state.missedGapDates = [];
      state.streak = res.streak;
      state.pulse = res.pulse;
      renderAll();
      showToast("Missed days marked Rest (R)!");
    });
    document.getElementById("btnDismissResume").addEventListener("click", () => {
      state.resumeDismissed = true;
      renderToday();
    });
    document.getElementById("btnFillYesterdayPlan").addEventListener("click", async () => {
      if (!state.yesterdayPlan || !state.yesterdayPlan.topic) return;
      await saveCycle(1, { title: state.yesterdayPlan.topic });
      state.yesterdayPlanDismissed = true;
      renderToday();
      showToast("Filled Cycle I from yesterday's plan!");
    });
    document.getElementById("btnDismissYesterdayPlan").addEventListener("click", () => {
      state.yesterdayPlanDismissed = true;
      renderToday();
    });

    // Timer controls
    document.getElementById("btnTimerToggle").addEventListener("click", toggleTimer);
    document.getElementById("btnTimerReset").addEventListener("click", () => resetTimer());
    document.getElementById("btnModeFocus").addEventListener("click", () => resetTimer("focus"));
    document.getElementById("btnModeBreak").addEventListener("click", () => resetTimer("break"));
    document.getElementById("btnTimerDone").addEventListener("click", async () => {
      const cNum = state.timer.cycle_num;
      const endStr = nowHHMM();
      const exRec = state.cycles.find((c) => c.cycle_num === cNum);
      const startStr = (exRec && exRec.actual_start) ? exRec.actual_start : endStr;
      const patch = { status: "done", actual_start: startStr, actual_end: endStr };
      const wasPaused = state.timer.mode === "focus" && !state.timer.running && state.timer.pause_started_ms > 0;
      if (wasPaused) {
        const pausedMins = Math.round((Date.now() - state.timer.pause_started_ms) / 60000);
        if (pausedMins >= 1) patch.add_paused_min = pausedMins;
      }
      await saveCycle(cNum, patch);
      if (wasPaused) await pushTimer({ pause_started_ms: 0 });
      await maybeAutoSetStreakMark();
      const didSplit = await maybePromptOverrunSplit(cNum, startStr, endStr);
      if (!didSplit) {
        await resetTimer("break");
        showToast(`Cycle ${ROMAN[cNum - 1]} Done — Break ready`);
      }
    });

    // Quick Miss
    document.getElementById("btnQuickMiss").addEventListener("click", () => {
      const bar = document.getElementById("quickMissBar");
      bar.classList.toggle("hidden");
      if (!bar.classList.contains("hidden")) document.getElementById("quickMissInput").focus();
    });
    document.getElementById("btnCancelQuickMiss").addEventListener("click", () => document.getElementById("quickMissBar").classList.add("hidden"));
    document.getElementById("btnSaveQuickMiss").addEventListener("click", async () => {
      const inp = document.getElementById("quickMissInput");
      const text = inp.value.trim();
      if (!text) return;
      const res = await apiPost("/api/misses", { action: "add", text, source: `Cycle ${ROMAN[state.timer.cycle_num - 1]}` });
      state.misses = res.misses;
      inp.value = "";
      document.getElementById("quickMissBar").classList.add("hidden");
      renderSidebar();
      renderGravityMirror();
      showToast("Flagged for Cycle V");
    });

    // Low-Energy & 25/5 Sprint
    document.getElementById("btnLowEnergy").addEventListener("click", async () => {
      const nextVal = state.dayLog.low_energy_mode ? 0 : 1;
      const payload = { low_energy_mode: nextVal };
      if (nextVal === 0) payload.sprint_25_mode = 0;
      if (nextVal === 1 && !state.dayLog.streak_mark) payload.streak_mark = "HALF";
      const res = await apiPost("/api/day-log", payload);
      state.dayLog = res.day_log;
      state.pulse = res.pulse;
      state.streak = res.streak;
      renderAll();
      showToast(nextVal ? "Low-Energy ON (½ cycles)" : "Low-Energy OFF");
    });
    document.getElementById("btnSprint25").addEventListener("click", async () => {
      const nextVal = state.dayLog.sprint_25_mode ? 0 : 1;
      const res = await apiPost("/api/day-log", { sprint_25_mode: nextVal });
      state.dayLog = res.day_log;
      const rem = state.timer.remaining_sec;
      const atFull = rem === 50 * 60 || rem === 25 * 60 || rem === 10 * 60 || rem === 5 * 60;
      if (!state.timer.running && !state.timer.overflow && atFull) await resetTimer(state.timer.mode);
      renderAll();
      showToast(nextVal ? "25/5 Sprint ON" : "Back to 50/10");
    });

    // Hour Strip & Cycle Titles
    document.getElementById("hourStrip").addEventListener("click", async (e) => {
      const box = e.target.closest(".hour-box");
      if (!box) return;
      const n = Number(box.dataset.hourClick);
      if (n > getActiveLevelCfg().total) {
        openSettingsModal();
      } else {
        await resetTimer("focus", n);
        showToast(`Loaded Cycle ${ROMAN[n - 1]}`);
      }
    });
    document.getElementById("cycleList").addEventListener("change", (e) => {
      if (e.target.matches("[data-cycle-title]")) {
        saveCycle(Number(e.target.dataset.cycleTitle), { title: e.target.value.trim() });
      }
    });

    // Nightly Close
    document.getElementById("streakMarkGroup").addEventListener("click", (e) => {
      const b = e.target.closest(".seg-btn");
      if (!b) return;
      document.querySelectorAll("#streakMarkGroup .seg-btn").forEach((x) => x.classList.toggle("active", x === b));
    });
    document.getElementById("sleepToggleGroup").addEventListener("click", (e) => {
      const b = e.target.closest(".seg-btn");
      if (!b) return;
      document.querySelectorAll("#sleepToggleGroup .seg-btn").forEach((x) => x.classList.toggle("active", x === b));
    });
    document.getElementById("btnSaveNightly").addEventListener("click", saveNightly);

    // Gravity Mirror filters
    document.getElementById("shelf1Filters").addEventListener("click", (e) => {
      const b = e.target.closest(".chip-btn");
      if (!b) return;
      state.shelf1Filter = b.dataset.s1;
      renderGravityMirror();
    });
    document.getElementById("shelf2TrackFilters").addEventListener("click", (e) => {
      const b = e.target.closest(".chip-btn");
      if (!b) return;
      state.shelf2Track = b.dataset.s2track;
      renderGravityMirror();
    });
    document.getElementById("chkShowBackend").addEventListener("change", async (e) => {
      await apiPost("/api/settings", { show_backend_track: e.target.checked ? "1" : "0" });
      await refreshGravity(true);
    });
    document.getElementById("btnAddManualMiss").addEventListener("click", async () => {
      const inp = document.getElementById("inputManualMiss");
      const text = inp.value.trim();
      if (!text) return;
      const res = await apiPost("/api/misses", { action: "add", text, source: "manual" });
      state.misses = res.misses;
      inp.value = "";
      renderSidebar();
      renderGravityMirror();
    });
    document.getElementById("dsaSearch").addEventListener("input", renderGravityMirror);
    document.getElementById("chkDsaAll").addEventListener("change", renderGravityMirror);
    document.getElementById("btnCopyMockLld").addEventListener("click", () => copyText("/mock lld"));

    // Pulse & Streak
    document.getElementById("btnCopyDigest").addEventListener("click", async () => {
      const res = await apiGet("/api/weekly-digest");
      if (res && res.markdown) copyText(res.markdown, "7-Day Weekly Digest");
    });
    document.getElementById("urgeButtons").addEventListener("click", async (e) => {
      const b = e.target.closest("[data-urge]");
      if (!b) return;
      const noteEl = document.getElementById("inputUrgeNote");
      const res = await apiPost("/api/urges", { trigger_type: b.dataset.urge, note: noteEl.value.trim() });
      state.urgesToday = res.urges_today;
      state.pulse = res.pulse;
      noteEl.value = "";
      renderPulse();
      showToast(`Tallied: ${b.dataset.urge}`);
    });
    document.getElementById("btnSaveMyWhy").addEventListener("click", async () => {
      const res = await apiPost("/api/settings", { my_why: document.getElementById("inputMyWhy").value.trim() });
      state.settings = res.settings;
      showToast("Saved My Why");
    });

    // Clickable 30-Day Streak Editor
    document.getElementById("streakGrid").addEventListener("click", async (e) => {
      const cell = e.target.closest("[data-edit-date]");
      if (!cell) return;
      const dt = cell.dataset.editDate;
      const rec = (state.streak || []).find((s) => s.date === dt) || { date: dt, mark: "", cycles_done: 0 };
      state.editingStreakDate = dt;
      state.editingStreakMark = rec.mark || "";
      document.getElementById("streakEditDate").textContent = `Edit ${dt}`;
      document.getElementById("streakEditCycles").value = Number(rec.cycles_done || 0);
      document.querySelectorAll("#streakEditMarks .seg-btn").forEach((b) => b.classList.toggle("active", b.dataset.emark === state.editingStreakMark));
      document.getElementById("streakEditBar").classList.remove("hidden");
      const box = document.getElementById("streakDayCycles");
      box.innerHTML = `<span class="muted">Loading cycles for ${esc(dt)}...</span>`;
      renderPulse();
      try {
        const res = await fetch(`/api/day-detail?date=${encodeURIComponent(dt)}`).then((r) => r.json());
        const cycs = (res.cycles || []).filter((c) => c.status === "done" || (c.title && c.title.trim()));
        box.innerHTML = cycs.length
          ? cycs
              .map(
                (c) =>
                  `<div class="sdc-row"><strong>Cycle ${ROMAN[c.cycle_num - 1] || c.cycle_num}</strong><span class="badge ${c.mode === "light" ? "badge-slate" : "badge-crimson"}">${c.mode === "light" ? "Light" : "Deep"}</span><span class="sdc-title">${esc(c.title || "(untitled)")}</span>${c.actual_start && c.actual_end ? `<span class="cycle-stamp">${esc(c.actual_start)}–${esc(c.actual_end)}</span>` : ""}${c.status === "done" ? `<span class="badge badge-emerald">✓</span>` : ""}</div>`
              )
              .join("")
          : `<span class="muted">No cycles logged for ${esc(dt)}.</span>`;
      } catch {
        box.innerHTML = `<span class="muted">Could not load cycle details.</span>`;
      }
    });
    document.getElementById("streakEditMarks").addEventListener("click", (e) => {
      const b = e.target.closest("[data-emark]");
      if (!b) return;
      state.editingStreakMark = b.dataset.emark;
      document.querySelectorAll("#streakEditMarks .seg-btn").forEach((x) => x.classList.toggle("active", x === b));
    });
    document.getElementById("btnCancelStreakEdit").addEventListener("click", () => {
      state.editingStreakDate = "";
      document.getElementById("streakEditBar").classList.add("hidden");
      renderPulse();
    });
    document.getElementById("btnSaveStreakEdit").addEventListener("click", async () => {
      if (!state.editingStreakDate) return;
      const dt = state.editingStreakDate;
      const cycVal = Math.max(0, Math.min(12, Number(document.getElementById("streakEditCycles").value || 0)));
      const res = await apiPost("/api/day-log", {
        date: dt,
        anchor_date: state.date,
        streak_mark: state.editingStreakMark,
        cycles_done: cycVal,
      });
      if (dt === state.date) state.dayLog = res.day_log;
      state.pulse = res.pulse;
      state.streak = res.streak;
      if (res.missed_gap_dates) state.missedGapDates = res.missed_gap_dates;
      state.editingStreakDate = "";
      document.getElementById("streakEditBar").classList.add("hidden");
      renderAll();
      const mLabel = res.day_log.streak_mark === "HALF" ? "½" : res.day_log.streak_mark || "Cleared";
      showToast(`Updated ${dt} → ${mLabel}`);
    });

    // Global delegated clicks
    document.body.addEventListener("click", async (e) => {
      const stampBtn = e.target.closest("[data-edit-stamp]");
      if (stampBtn) {
        const n = Number(stampBtn.dataset.editStamp);
        const rec = state.cycles.find((c) => c.cycle_num === n) || {};
        const cur = rec.actual_start && rec.actual_end ? `${rec.actual_start}-${rec.actual_end}` : `${nowHHMM()}-${nowHHMM()}`;
        const ans = window.prompt(`Edit Cycle ${ROMAN[n - 1] || n} time (HH:MM-HH:MM):`, cur);
        if (ans !== null) {
          const m = ans.trim().match(/^(\d{1,2}:\d{2})\s*[-–to]+\s*(\d{1,2}:\d{2})$/i);
          if (!m) { showToast("Use format HH:MM-HH:MM (e.g. 06:02-06:52)"); return; }
          const pad = (t) => t.split(":").map((x) => x.padStart(2, "0")).join(":");
          await saveCycle(n, { actual_start: pad(m[1]), actual_end: pad(m[2]) });
          showToast(`Updated Cycle ${ROMAN[n - 1] || n} time`);
        }
        return;
      }
      const modeBtn = e.target.closest("[data-toggle-mode]");
      if (modeBtn) {
        const n = Number(modeBtn.dataset.toggleMode);
        const rec = state.cycles.find((c) => c.cycle_num === n);
        const nextMode = isCycleDeep(n, rec, getActiveLevelCfg()) ? "light" : "deep";
        await saveCycle(n, { mode: nextMode });
        showToast(`Cycle ${ROMAN[n - 1]} → ${nextMode === "deep" ? "Deep" : "Light"}`);
        return;
      }
      const copyBtn = e.target.closest("[data-copy]");
      if (copyBtn) { copyText(copyBtn.dataset.copy); return; }
      const schedBtn = e.target.closest("[data-sched-title]");
      if (schedBtn) {
        const res = await apiPost("/api/schedule-add", { title: schedBtn.dataset.schedTitle, cmd: schedBtn.dataset.schedCmd || "" });
        state.cycles = res.cycles;
        renderToday();
        showToast(`Added to Cycle ${ROMAN[res.assigned_cycle - 1]}`);
        return;
      }
      const startBtn = e.target.closest("[data-start-cycle]");
      if (startBtn) {
        await resetTimer("focus", Number(startBtn.dataset.startCycle));
        await toggleTimer();
        return;
      }
      const doneBtn = e.target.closest("[data-toggle-done]");
      if (doneBtn) {
        const n = Number(doneBtn.dataset.toggleDone);
        const existing = state.cycles.find((c) => c.cycle_num === n);
        const nextSt = existing && existing.status === "done" ? "pending" : "done";
        const startStr = existing && existing.actual_start ? existing.actual_start : nowHHMM();
        const endStr = nextSt === "done" ? (existing && existing.actual_end ? existing.actual_end : nowHHMM()) : "";
        const patch = { status: nextSt, actual_start: startStr, actual_end: endStr };
        const wasPaused = nextSt === "done" && state.timer.mode === "focus" && !state.timer.running && state.timer.pause_started_ms > 0 && n === state.timer.cycle_num;
        if (wasPaused) {
          const pausedMins = Math.round((Date.now() - state.timer.pause_started_ms) / 60000);
          if (pausedMins >= 1) patch.add_paused_min = pausedMins;
        }
        await saveCycle(n, patch);
        if (wasPaused) await pushTimer({ pause_started_ms: 0 });
        if (nextSt === "done") {
          await maybeAutoSetStreakMark();
          await maybePromptOverrunSplit(n, startStr, endStr);
        }
        return;
      }
      const tm = e.target.closest("[data-toggle-miss]");
      if (tm) {
        const res = await apiPost("/api/misses", { action: "toggle", id: Number(tm.dataset.toggleMiss) });
        state.misses = res.misses;
        renderSidebar();
        renderGravityMirror();
        return;
      }
      const dm = e.target.closest("[data-del-miss]");
      if (dm) {
        const res = await apiPost("/api/misses", { action: "delete", id: Number(dm.dataset.delMiss) });
        state.misses = res.misses;
        renderSidebar();
        renderGravityMirror();
      }
    });

    // Settings, Phone URL, Mobile Import & Stop Server
    document.getElementById("btnOpenSettings").addEventListener("click", openSettingsModal);
    document.getElementById("btnCloseSettings").addEventListener("click", () => document.getElementById("settingsModal").classList.add("hidden"));
    document.getElementById("btnCancelSettings").addEventListener("click", () => document.getElementById("settingsModal").classList.add("hidden"));
    document.getElementById("levelChoiceGrid").addEventListener("click", (e) => {
      const b = e.target.closest(".level-opt");
      if (!b) return;
      state.selectedModalLevel = b.dataset.lvl;
      document.querySelectorAll("#levelChoiceGrid .level-opt").forEach((x) => x.classList.toggle("active", x === b));
    });
    document.getElementById("btnSaveSettings").addEventListener("click", async () => {
      await apiPost("/api/settings", {
        level: state.selectedModalLevel,
        cycle_minutes: document.getElementById("setCycleMin").value,
        bedtime: document.getElementById("setBedtime").value || "23:00",
        gravity_path: document.getElementById("setGravityPath").value.trim(),
        drive_sync_url: document.getElementById("setDriveSyncUrl").value.trim(),
        drive_sync_pin: document.getElementById("setDriveSyncPin").value.trim(),
      });
      document.getElementById("settingsModal").classList.add("hidden");
      await bootstrap(true);
      if (!state.timer.running && !state.timer.overflow) await resetTimer(state.timer.mode);
      showToast("Settings saved");
    });
    async function runDriveSync(manual = false) {
      if (!state.settings.drive_sync_url || !state.settings.drive_sync_pin) {
        if (manual) openSettingsModal();
        return;
      }
      state.driveSyncing = true;
      renderSidebar();
      if (manual) showToast("Syncing with Google Drive...");
      try {
        const res = await apiPost("/api/drive-sync", {});
        if (res && res.ok) {
          await bootstrap(true);
          if (manual) showToast(`☁ Synced (${res.merged_days} day(s)) at ${res.synced_at}`);
        } else if (manual) {
          showToast(`Drive sync failed: ${(res && res.error) || "Check URL/PIN"}`);
        }
      } catch {
        if (manual) showToast("Drive sync failed (offline?)");
      } finally {
        state.driveSyncing = false;
        renderSidebar();
      }
    }
    document.getElementById("btnSidebarDriveSync").addEventListener("click", () => runDriveSync(true));
    let lastAutoDriveSyncMs = 0;
    function maybeAutoDriveSync() {
      if (!state.settings.drive_sync_url || !state.settings.drive_sync_pin) return;
      if (Date.now() - lastAutoDriveSyncMs < 60000) return;
      lastAutoDriveSyncMs = Date.now();
      runDriveSync(false);
    }

    document.getElementById("btnDriveSyncNow").addEventListener("click", async () => {
      await apiPost("/api/settings", {
        drive_sync_url: document.getElementById("setDriveSyncUrl").value.trim(),
        drive_sync_pin: document.getElementById("setDriveSyncPin").value.trim(),
      });
      await bootstrap(true);
      await runDriveSync(true);
    });
    document.getElementById("btnCopyPhoneUrl").addEventListener("click", () => {
      copyText(document.getElementById("phoneUrlDisplay").value, "Phone URL");
    });
    document.getElementById("btnImportMobileSync").addEventListener("click", async () => {
      const raw = document.getElementById("inputMobileSync").value.trim();
      if (!raw) return;
      try {
        const parsed = JSON.parse(raw);
        const res = await apiPost("/api/sync-import", parsed);
        if (res.ok) {
          document.getElementById("inputMobileSync").value = "";
          document.getElementById("settingsModal").classList.add("hidden");
          await bootstrap(true);
          if (res.imported_days === 0) {
            showToast("Nothing to import (no completed cycles or marks found).");
          } else {
            showToast(`Imported ${res.imported_days} day(s), ${res.imported_cycles} done cycle(s)!`);
          }
        }
      } catch {
        showToast("Invalid Sync Code JSON");
      }
    });
    document.getElementById("btnStopServer").addEventListener("click", async () => {
      try { await apiPost("/api/shutdown", {}); } catch { /* expected */ }
      document.getElementById("settingsModal").classList.add("hidden");
      showToast("Server stopped. Run Start-StudyOS.bat to restart.");
    });

    document.getElementById("btnSyncGravity").addEventListener("click", () => refreshGravity(false));
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") { refreshGravity(true); pullTimer(); maybeAutoDriveSync(); }
    });
    window.addEventListener("focus", () => { refreshGravity(true); pullTimer(); maybeAutoDriveSync(); });
  }

  wireEvents();
  bootstrap().then(() => setTimeout(maybeAutoDriveSync, 800));
  setInterval(updateTimerUI, 500);
  setInterval(pullTimer, 3000);
})();
