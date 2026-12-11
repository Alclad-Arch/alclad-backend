// Fleet tracking from Netstar - the parsing against the exact answers Netstar sent (Rick Thurtel's email, 8 Dec 2026,
// and the reference PDF), and one sync pass with a stand-in API and database.
import assert from "node:assert/strict";
import test from "node:test";
import { unitNoOf, netstarTime, coordsOf, secondsOf, vehicleRows, statusRows, dailyRows, dayRange, melbDay, fleetPass, netstarClient } from "./fleetSync.js";

const VEHICLES = { result: 1, data: { company_name: "Alclad Architecture - CMT", branch: [
  { branch_name: "Trucks", vehicles: [{ device_name: "Iveco", vin_no: "--", device_model: "FMC130", imei_no: "863940052377085", vehicle_no: "(5) 1XD1WK" }] },
  { branch_name: "Other Vehicles", vehicles: [
    { device_name: "H28TJ Boom Lift", vin_no: "--", device_model: "VBU570", imei_no: "867035047995343", vehicle_no: "Unit 32" },
    { device_name: "HA18PX", vin_no: "--", device_model: "FMC130", imei_no: "863719065653439", vehicle_no: "Unit 06" },
    { device_name: "Unit 31 Sky Jack Scissor Lift", vin_no: "--", device_model: "VBU570", imei_no: "867035047994866", vehicle_no: "Unit 31 Sky Jack Scissor Lift" }] },
  { branch_name: "Disposed Units", vehicles: [{ device_name: "HA16PX", vin_no: "--", device_model: "FMC130", imei_no: "863719064975650", vehicle_no: "Unit 16" }] }] } };
const STATUS = { data: [{ odometer_updated_date: "--", status_hidden: "Inactive", device_model: "VBU570", gps_status: "On", last_data: "27-08-2026 04:11:44", ignition_status: "Off",
  branch: "Other Vehicles", speed: "0", status_since: "27-08-2026 04:11:44", "0bject_name": "Unit 32 - H28TJ Boom Lift", coordinates: "(-37.72214,144.90715)", imei_no: "867035047995343",
  location: "7A, Woolart St, Melbourne, Strathmore, Victoria, 3041, Australia", battery_percentage: "0", address: "--" }], message: "", status: "success" };
const TRIPS = { data: [{ first_ignition_time: "01-12-2025 02:12:52", work_duration: "05:25:06", total_running_km: 65, no_of_trip: 26, last_ignition_time: "01-12-2025 15:45:56", imei_no: 863719065653439 },
  { work_duration: "01:00:00", total_running_km: 0, imei_no: 999 }], status: "success" };

test("names and numbers: Netstar's 'Unit 06' is the Booms page's unit 6; trucks have none; disposed units are marked", () => {
  assert.equal(unitNoOf("Unit 06"), "6"); assert.equal(unitNoOf("Unit 32"), "32"); assert.equal(unitNoOf("(5) 1XD1WK", "Iveco"), null);
  assert.equal(unitNoOf("Unit 31 Sky Jack Scissor Lift"), "31"); assert.equal(unitNoOf("W Excavator 804 5 Tonne"), null);
  const rows = vehicleRows(VEHICLES, "t");
  assert.equal(rows.length, 5);
  assert.deepEqual(rows.map((r) => [r.unit_no, r.branch, r.disposed]), [[null, "Trucks", false], ["32", "Other Vehicles", false], ["6", "Other Vehicles", false], ["31", "Other Vehicles", false], ["16", "Disposed Units", true]]);
});

test("Netstar's times, places and durations", () => {
  assert.equal(netstarTime("27-08-2026 04:11:44"), "2026-08-27T04:11:44.000Z");
  assert.equal(netstarTime("27-08-2026 14:11:44", "Australia/Melbourne"), "2026-08-27T04:11:44.000Z", "AEST is UTC+10 in August");
  assert.equal(netstarTime("01-12-2025 12:00:00", "Australia/Melbourne"), "2025-12-01T01:00:00.000Z", "AEDT is UTC+11 in December");
  assert.equal(netstarTime("--"), null);
  assert.deepEqual(coordsOf("(-37.72214,144.90715)"), [-37.72214, 144.90715]);
  assert.deepEqual(coordsOf("--"), [null, null]);
  assert.equal(secondsOf("05:25:06"), 19506); assert.equal(secondsOf("15:22"), 55320); assert.equal(secondsOf("8892248332"), null);
  const s = statusRows(STATUS, "UTC", "t")[0];
  assert.equal(s.imei, "867035047995343"); assert.equal(s.ignition, "Off"); assert.equal(s.state, "Inactive"); assert.equal(s.battery, "0");
  assert.match(s.address, /Strathmore/); assert.equal(s.lat, -37.72214); assert.equal(s.last_data, "2026-08-27T04:11:44.000Z");
  const d = dailyRows(TRIPS, "2026-12-10");
  assert.equal(d[0].imei, "863719065653439"); assert.equal(d[0].work_seconds, 19506); assert.equal(d[0].km, 65); assert.equal(d[0].trips, 26);
  assert.deepEqual(dayRange("2026-12-10"), { start: "09-12-2026 13:00:00", end: "10-12-2026 12:59:59" }, "a Melbourne summer day, asked in UTC (as live, 11 Dec)");
  assert.deepEqual(dayRange("2026-07-01"), { start: "30-06-2026 14:00:00", end: "01-07-2026 13:59:59" }, "winter: UTC+10");
  assert.equal(melbDay(0, new Date("2026-12-10T14:30:00Z")), "2026-12-11", "1:30 am Melbourne is the next day");
});

function fakeDb() {
  const T = { fleet_units: [], fleet_daily: [] };
  const q = (table) => {
    let rows = null, mode = null, where = null, conflict = null;
    const api = {
      upsert(r, o) { rows = r; mode = "upsert"; conflict = o.onConflict.split(","); return api; },
      update(r) { rows = r; mode = "update"; return api; },
      select() { mode = mode || "select"; return api; },
      eq(k, v) { where = [k, v]; return api; },
      then(res) {
        if (mode === "upsert") { for (const r of rows) { const i = T[table].findIndex((x) => conflict.every((k) => x[k] === r[k])); if (i >= 0) T[table][i] = { ...T[table][i], ...r }; else T[table].push({ ...r }); } return res({ error: null }); }
        if (mode === "update") { for (const x of T[table]) if (x[where[0]] === where[1]) Object.assign(x, rows); return res({ error: null }); }
        return res({ data: T[table].map((x) => ({ ...x })), error: null });
      },
    };
    return api;
  };
  return { T, from: q };
}

test("a sync pass: trackers listed, statuses saved (disposed units skipped), the day's hours kept for known trackers", async () => {
  const db = fakeDb();
  const asked = [];
  const api = { vehicles: async () => VEHICLES, status: async (imeis) => { asked.push(...imeis); return STATUS; }, tripSummary: async () => TRIPS };
  const state = {};
  const did = await fleetPass(db, api, { now: new Date("2026-12-11T03:00:00Z"), state });
  assert.equal(db.T.fleet_units.length, 5);
  assert.ok(!asked.includes("863719064975650"), "a disposed unit's status isn't asked for");
  const u32 = db.T.fleet_units.find((u) => u.imei === "867035047995343");
  assert.equal(u32.state, "Inactive"); assert.match(u32.address, /Strathmore/);
  assert.deepEqual(db.T.fleet_daily.map((d) => d.day).sort(), ["2026-12-10", "2026-12-11"], "yesterday and today, the known tracker only - the stranger (999) left out");
  assert.match(did.join(" "), /5 trackers/);
  // 15 minutes later: only statuses (the list every 6 h, the hours every hour)
  let listed = 0; api.vehicles = async () => { listed++; return VEHICLES; };
  let trips = 0; api.tripSummary = async () => { trips++; return TRIPS; };
  await fleetPass(db, api, { now: new Date("2026-12-11T03:15:00Z"), state });
  assert.equal(listed, 0); assert.equal(trips, 0);
});

test("the client sends Netstar's key and its suggested User-Agent, and says what went wrong", async () => {
  const seen = [];
  const c = netstarClient("k123", async (url, init) => { seen.push([url, init]); return { ok: url.includes("company"), status: 401, text: async () => (url.includes("company") ? "{\"result\":1}" : "Unauthorised") }; });
  await c.vehicles();
  assert.equal(seen[0][1].headers["x-api-key"], "k123"); assert.match(seen[0][1].headers["User-Agent"], /Mozilla/);
  await assert.rejects(c.tripSummary(dayRange("2026-12-10"), ["a", "b"]), /trip-summary.*401 Unauthorised/);
  assert.deepEqual(JSON.parse(seen[1][1].body), { start_date_time: "09-12-2026 13:00:00", end_date_time: "10-12-2026 12:59:59", imei_nos: "a,b", imeis: [] });
});
