// FLEET TRACKING FROM NETSTAR (Jed 11 Dec 2026). Netstar's FleetAI API (key from Rick Thurtel, 8 Dec; reference PDF
// "FleetAI_API_Reference_Documentation_V5") tells where each of our units is, whether it's running, when it last
// reported, and each day's engine hours and km. This sync keeps alclad.app's fleet_units / fleet_daily
// (20261211e_fleet_tracking.sql) up to date; the Booms page shows it and flags trackers gone quiet and units idle on a job.
//
//   every 15 min   POST /external/reports/object-status for every tracker   -> fleet_units (latest status)
//   every 6 h      POST /external/company-vehicles                          -> fleet_units (names, branch, unit no)
//   every hour     GET  /external/reports/trip-summary for today + yesterday -> fleet_daily (work hours, km)
//
// Env: NETSTAR_API_KEY (off without it) · FLEET_SYNC=off to stop it · FLEET_TARGETS (default "live") · NETSTAR_TZ - the
// zone Netstar's "dd-mm-yyyy HH:MM:SS" times are in (UTC - confirmed against live data on 11 Dec 2026).
import { panelTargets } from "./panelWorker.js";

export const NETSTAR = "https://fleetai-api.netstaraus.com.au";
// Netstar's own note: "If experiencing issues accessing the api programmatically add the following header"
const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36";

// ── pure helpers (tested) ──
// "Unit 06" / "Unit 32" / "(5) 1XD1WK" -> "6" / "32" / null - the number boom_units.unit_no uses
export function unitNoOf(vehicleNo, deviceName = "") {
  const m = /\bunit\s*0*(\d{1,3})\b/i.exec(String(vehicleNo || "")) || /\bunit\s*0*(\d{1,3})\b/i.exec(String(deviceName || ""));
  return m ? String(Number(m[1])) : null;
}

// "27-08-2026 04:11:44" -> an ISO time, read in the zone Netstar uses (an IANA name, or "UTC")
export function netstarTime(s, tz = "UTC") {
  const m = /^(\d{2})-(\d{2})-(\d{4})\s+(\d{2}):(\d{2}):(\d{2})$/.exec(String(s || "").trim());
  if (!m) return null;
  const [, d, mo, y, h, mi, se] = m.map(Number);
  const asUtc = Date.UTC(y, mo - 1, d, h, mi, se);
  if (!tz || tz === "UTC") return new Date(asUtc).toISOString();
  // the zone's offset at that moment (wall time in tz minus UTC), applied backwards
  const parts = new Intl.DateTimeFormat("en-AU", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(asUtc));
  const g = (t) => Number(parts.find((p) => p.type === t).value);
  const wall = Date.UTC(g("year"), g("month") - 1, g("day"), g("hour"), g("minute"), g("second"));
  return new Date(asUtc - (wall - asUtc)).toISOString();
}

// "(-37.72214,144.90715)" -> [-37.72214, 144.90715]
export function coordsOf(s) {
  const m = /\(\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*\)/.exec(String(s || ""));
  return m ? [Number(m[1]), Number(m[2])] : [null, null];
}

// "05:25:06" / "15:22" / "8892248332" -> seconds
export function secondsOf(s) {
  const t = String(s == null ? "" : s).trim();
  if (/^\d+:\d{2}(:\d{2})?$/.test(t)) { const p = t.split(":").map(Number); return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 3600 + p[1] * 60; }
  return null;
}

const blank = (v) => (v == null || v === "--" || v === "" ? null : v);

// company-vehicles -> rows for fleet_units (names and grouping only)
export function vehicleRows(resp, at = new Date().toISOString()) {
  const datas = Array.isArray(resp && resp.data) ? resp.data.map((x) => x.data || x) : [resp && resp.data].filter(Boolean);
  const out = [];
  for (const d of datas) for (const b of d.branch || []) for (const v of b.vehicles || []) {
    if (!v || !v.imei_no) continue;
    out.push({ imei: String(v.imei_no), device_name: blank(v.device_name), vehicle_no: blank(v.vehicle_no), branch: blank(b.branch_name), device_model: blank(v.device_model),
      unit_no: unitNoOf(v.vehicle_no, v.device_name), disposed: /disposed/i.test(String(b.branch_name || "")), listed_at: at });
  }
  return out;
}

// object-status -> the status part of fleet_units
export function statusRows(resp, tz = "UTC", at = new Date().toISOString()) {
  return (Array.isArray(resp && resp.data) ? resp.data : []).filter((r) => r && r.imei_no).map((r) => {
    const [lat, lng] = coordsOf(r.coordinates);
    return { imei: String(r.imei_no), last_data: netstarTime(r.last_data, tz), ignition: blank(r.ignition_status), state: blank(r.status_hidden),
      speed: Number(r.speed) || 0, lat, lng, address: blank(r.location) || blank(r.address), battery: blank(r.battery_percentage),
      status_since: netstarTime(r.status_since, tz), raw: r, status_at: at };
  });
}

// trip-summary -> fleet_daily rows for one day
export function dailyRows(resp, day) {
  return (Array.isArray(resp && resp.data) ? resp.data : []).filter((r) => r && r.imei_no != null).map((r) => ({
    imei: String(r.imei_no), day, work_seconds: secondsOf(r.work_duration), km: Number(r.total_running_km) || 0, trips: Number(r.no_of_trip) || 0,
    first_on: blank(r.first_ignition_time), last_off: blank(r.last_ignition_time), raw: r, fetched_at: new Date().toISOString(),
  }));
}

/* A MELBOURNE day as Netstar's range strings. Netstar's times are UTC (checked live 11 Dec 2026: a unit reporting "now"
   read 01:59 at 12:59 pm AEDT; a ute's "first ignition" on the 10th was 19:43 = 6:43 am on the 11th here), so the day
   runs from Melbourne midnight to 11:59:59 pm expressed in UTC: in summer "09-12-2026 13:00:00" .. "10-12-2026 12:59:59". */
export function dayRange(day, tz = "Australia/Melbourne") {
  const [y, m, d] = day.split("-").map(Number);
  const fmt = (ms) => { const t = new Date(ms); const p = (n) => String(n).padStart(2, "0");
    return `${p(t.getUTCDate())}-${p(t.getUTCMonth() + 1)}-${t.getUTCFullYear()} ${p(t.getUTCHours())}:${p(t.getUTCMinutes())}:${p(t.getUTCSeconds())}`; };
  const startUtc = Date.parse(netstarTime(`${String(d).padStart(2, "0")}-${String(m).padStart(2, "0")}-${y} 00:00:00`, tz));
  const nextUtc = Date.parse(netstarTime(`${String(new Date(Date.UTC(y, m - 1, d + 1)).getUTCDate()).padStart(2, "0")}-${String(new Date(Date.UTC(y, m - 1, d + 1)).getUTCMonth() + 1).padStart(2, "0")}-${new Date(Date.UTC(y, m - 1, d + 1)).getUTCFullYear()} 00:00:00`, tz));
  return { start: fmt(startUtc), end: fmt(nextUtc - 1000) };
}
export function melbDay(offsetDays = 0, now = new Date()) {
  const t = new Date(now.getTime() + offsetDays * 86400000);
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Australia/Melbourne", year: "numeric", month: "2-digit", day: "2-digit" }).format(t);
}

// ── the API ──
export function netstarClient(key, fetchImpl = fetch) {
  const call = async (method, path, body) => {
    const res = await fetchImpl(NETSTAR + path, { method, headers: { accept: "*/*", "x-api-key": key, "User-Agent": UA, ...(body ? { "Content-Type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    if (!res.ok) throw new Error(`Netstar ${path}: ${res.status} ${text.slice(0, 200)}`);
    try { return JSON.parse(text); } catch { throw new Error(`Netstar ${path}: not JSON (${text.slice(0, 120)})`); }
  };
  return {
    vehicles: () => call("POST", "/external/company-vehicles", {}),
    status: (imeis) => call("POST", "/external/reports/object-status", { imei_nos: imeis.join(","), imeis: [] }),
    // the GET form with no IMEI came back EMPTY for our key (11 Dec 2026); the POST with the IMEIs listed returns them all
    tripSummary: ({ start, end }, imeis) => call("POST", "/external/reports/trip-summary", { start_date_time: start, end_date_time: end, imei_nos: imeis.join(","), imeis: [] }),
  };
}

// ── one pass: whatever is due ──
export async function fleetPass(db, api, { tz = "UTC", now = new Date(), state = {}, log = console } = {}) {
  const at = now.toISOString();
  const did = [];
  if (!state.listedAt || now - state.listedAt > 6 * 3600e3) {
    const rows = vehicleRows(await api.vehicles(), at);
    if (rows.length) {
      const { error } = await db.from("fleet_units").upsert(rows, { onConflict: "imei" });
      if (error) throw new Error("saving the trackers: " + error.message);
    }
    state.listedAt = now; did.push(`${rows.length} trackers`);
  }
  const { data: units, error: uErr } = await db.from("fleet_units").select("imei, disposed");
  if (uErr) throw new Error("reading the trackers: " + uErr.message);
  const live = (units || []).filter((u) => !u.disposed).map((u) => u.imei);
  let n = 0;
  for (let i = 0; i < live.length; i += 40) {
    const rows = statusRows(await api.status(live.slice(i, i + 40)), tz, at);
    for (const r of rows) {
      const { error } = await db.from("fleet_units").update(r).eq("imei", r.imei);
      if (error) throw new Error("saving a status: " + error.message);
      n++;
    }
  }
  did.push(`${n} statuses`);
  if (!state.dailyAt || now - state.dailyAt > 3600e3) {
    const known = new Set((units || []).map((u) => u.imei));
    for (const day of [melbDay(-1, now), melbDay(0, now)]) {
      const rows = dailyRows(await api.tripSummary(dayRange(day), live), day).filter((r) => known.has(r.imei));
      if (rows.length) {
        const { error } = await db.from("fleet_daily").upsert(rows, { onConflict: "imei,day" });
        if (error) throw new Error("saving the day's hours: " + error.message);
      }
      did.push(`${day}: ${rows.length} days`);
    }
    state.dailyAt = now;
  }
  return did;
}

export function fleetTargets(env = process.env) {
  const want = String(env.FLEET_TARGETS || "live").split(",").map((s) => s.trim()).filter(Boolean);
  return panelTargets(env).filter((t) => want.includes(t.name));
}

export function startFleetSync({ log = console, everyMs = 15 * 60e3 } = {}) {
  const key = process.env.NETSTAR_API_KEY;
  if (!key || process.env.FLEET_SYNC === "off") { log.log(`[fleet] off (${key ? "FLEET_SYNC=off" : "set NETSTAR_API_KEY"})`); return null; }
  const api = netstarClient(key);
  const tz = process.env.NETSTAR_TZ || "UTC";
  const states = new Map();
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      for (const t of fleetTargets()) {
        if (!states.has(t.name)) states.set(t.name, {});
        try { log.log(`[fleet] ${t.name}: ${(await fleetPass(t.db, api, { tz, state: states.get(t.name), log })).join(", ")}`); }
        catch (e) { log.error(`[fleet] ${t.name}: ${String((e && e.message) || e).slice(0, 300)}`); }
      }
    } finally { busy = false; }
  };
  const timer = setInterval(tick, everyMs);
  timer.unref && timer.unref();
  setTimeout(tick, 20000).unref();
  log.log(`[fleet] Netstar sync on - every ${Math.round(everyMs / 60000)} min, times read as ${tz}`);
  return { tick };
}
