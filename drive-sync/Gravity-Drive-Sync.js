/**
 * Gravity Study OS v3.2 — Google Drive Auto-Sync Bridge
 * Stores all synced study logs in a single "study-os-sync.json" file in your Google Drive.
 *
 * SETUP (One-time, ~3 min):
 * 1. Change SECRET_PIN below to your own private PIN/passphrase.
 * 2. Click Deploy -> New deployment -> Web app:
 *    - Execute as: Me
 *    - Who has access: Anyone
 * 3. Authorize Drive access and copy the Web App URL.
 * 4. Paste the URL + your PIN into PC Study OS Settings and Phone Study OS Sync Settings.
 */

const SECRET_PIN = "CHANGE_ME_1234";
const SYNC_FILENAME = "study-os-sync.json";

function getOrCreateSyncFile() {
  const files = DriveApp.getFilesByName(SYNC_FILENAME);
  if (files.hasNext()) {
    return files.next();
  }
  const initial = JSON.stringify({ version: 1, updated_at: "", days: {} }, null, 2);
  return DriveApp.createFile(SYNC_FILENAME, initial, MimeType.PLAIN_TEXT);
}

function loadStore(file) {
  try {
    const parsed = JSON.parse(file.getBlob().getDataAsString() || "{}");
    if (!parsed || typeof parsed !== "object") return { version: 1, updated_at: "", days: {} };
    if (!parsed.days || typeof parsed.days !== "object") parsed.days = {};
    return parsed;
  } catch (e) {
    return { version: 1, updated_at: "", days: {} };
  }
}

function mergeCycle(ex, inc) {
  if (!ex) return inc;
  const exTs = String(ex.updated_at || "");
  const incTs = String(inc.updated_at || "");
  const incNewer = incTs && (!exTs || incTs >= exTs);

  const status = incNewer
    ? (inc.status || ex.status || "pending")
    : (ex.status === "done" || inc.status === "done" ? "done" : "pending");

  return {
    cycle_num: Number(inc.cycle_num || ex.cycle_num),
    title: incNewer ? (inc.title !== undefined ? inc.title : ex.title || "") : (ex.title || inc.title || ""),
    mode: incNewer ? (inc.mode || ex.mode || "") : (ex.mode || inc.mode || ""),
    status: status,
    actual_start: incNewer ? (inc.actual_start || ex.actual_start || "") : (ex.actual_start || inc.actual_start || ""),
    actual_end: incNewer ? (inc.actual_end || ex.actual_end || "") : (ex.actual_end || inc.actual_end || ""),
    paused_min: Math.max(Number(ex.paused_min || 0), Number(inc.paused_min || 0)),
    updated_at: incNewer ? incTs : exTs
  };
}

function mergeDay(ex, inc) {
  if (!ex) return inc;
  const exTs = String(ex.updated_at || "");
  const incTs = String(inc.updated_at || "");
  const incNewer = incTs && (!exTs || incTs >= exTs);

  const exMap = {};
  (ex.cycles || []).forEach(function(c) { exMap[Number(c.cycle_num)] = c; });
  (inc.cycles || []).forEach(function(c) {
    const n = Number(c.cycle_num);
    if (n >= 1 && n <= 12) {
      exMap[n] = mergeCycle(exMap[n], c);
    }
  });
  const mergedCycles = Object.keys(exMap).map(Number).sort(function(a, b) { return a - b; }).map(function(n) { return exMap[n]; });

  return {
    date: inc.date || ex.date,
    level: incNewer ? (inc.level || ex.level || "starter_6") : (ex.level || inc.level || "starter_6"),
    low_energy_mode: incNewer && inc.low_energy_mode !== undefined ? Number(inc.low_energy_mode) : Number(ex.low_energy_mode || 0),
    streak_mark: incNewer && inc.streak_mark !== undefined ? String(inc.streak_mark) : (ex.streak_mark || inc.streak_mark || ""),
    sleep_7h: incNewer && inc.sleep_7h !== undefined ? Number(inc.sleep_7h) : Number(ex.sleep_7h || 0),
    tomorrow_first: incNewer && inc.tomorrow_first ? String(inc.tomorrow_first) : (ex.tomorrow_first || inc.tomorrow_first || ""),
    cycles_done: mergedCycles.filter(function(c) { return c.status === "done"; }).length,
    updated_at: incNewer ? incTs : exTs,
    cycles: mergedCycles
  };
}

function jsonOut(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function doGet(e) {
  const pin = (e && e.parameter && e.parameter.pin) ? String(e.parameter.pin) : "";
  if (pin !== SECRET_PIN) {
    return jsonOut({ ok: false, error: "Invalid PIN" });
  }
  const file = getOrCreateSyncFile();
  const store = loadStore(file);
  const daysArr = Object.keys(store.days).sort().map(function(k) { return store.days[k]; });
  return jsonOut({ ok: true, synced_at: new Date().toISOString(), days: daysArr });
}

function doPost(e) {
  const lock = LockService.getScriptLock();
  lock.waitLock(10000);
  try {
    const raw = (e && e.postData && e.postData.contents) ? e.postData.contents : "{}";
    const body = JSON.parse(raw);
    if (!body || String(body.pin || "") !== SECRET_PIN) {
      return jsonOut({ ok: false, error: "Invalid PIN" });
    }

    const file = getOrCreateSyncFile();
    const store = loadStore(file);
    const incomingDays = Array.isArray(body.days) ? body.days : [];

    incomingDays.forEach(function(dObj) {
      if (!dObj || !dObj.date) return;
      const key = String(dObj.date).trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) return;
      store.days[key] = mergeDay(store.days[key], dObj);
    });

    // Keep last 90 days in Drive JSON to stay fast
    const allKeys = Object.keys(store.days).sort();
    if (allKeys.length > 90) {
      allKeys.slice(0, allKeys.length - 90).forEach(function(k) { delete store.days[k]; });
    }

    const nowIso = new Date().toISOString();
    store.updated_at = nowIso;
    file.setContent(JSON.stringify(store));

    const daysArr = Object.keys(store.days).sort().map(function(k) { return store.days[k]; });
    return jsonOut({ ok: true, synced_at: nowIso, days: daysArr });
  } catch (err) {
    return jsonOut({ ok: false, error: String(err) });
  } finally {
    lock.releaseLock();
  }
}
