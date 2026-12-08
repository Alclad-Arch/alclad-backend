// Pete looks in the job's folder on G (read-only) - peteFolder.js. What matters: paths read from the job's own folder
// however the hub linked it; the folder choices and search words; newest first; a document's text by page; whether his
// saved files reached G (written / kept beside a hand edit / failed / not yet), latest copy of each name only; a job
// with no linked folder says so; and he only ever reads THIS job.
import assert from "node:assert/strict";
import test from "node:test";
import { jobPath, pickFiles, listingText, syncText, runFolderTool, FOLDER_TOOLS, G_SUB } from "./peteFolder.js";

const ROOT = "G:\\Project Delivery\\Projects\\6163 Hale Oakleigh South";

test("paths read from the job's own folder, however the hub linked it", () => {
  assert.equal(jobPath(ROOT, "7. Drawings\\7. Cladding\\1. Fab Drawings\\Claude DXFs\\a.dxf"), "7. Drawings\\7. Cladding\\1. Fab Drawings\\Claude DXFs\\a.dxf");
  assert.equal(jobPath(ROOT + "\\7. Drawings", "7. Cladding\\4. Layout Drawings\\b.pdf"), "7. Drawings\\7. Cladding\\4. Layout Drawings\\b.pdf");
  assert.equal(jobPath("\\\\srv\\share\\misc", "x.pdf"), "x.pdf");
});

const rows = [
  { g_path: ROOT, rel_path: `${G_SUB.claude_dxfs}\\6163 - Set 1 - Machining - Frost White 4000x1250.dxf`, size_bytes: 300000, modified_at: "2026-11-16T01:00:00Z" },
  { g_path: ROOT, rel_path: `${G_SUB.claude_dxfs}\\6163 - OF1 & OF4 Monument - Machining 3200x1250.dxf`, size_bytes: 200000, modified_at: "2026-11-13T01:00:00Z" },
  { g_path: ROOT, rel_path: `${G_SUB.layout_drawings}\\6163 - Set 1 - Panel preview.pdf`, size_bytes: 900000, modified_at: "2026-11-15T01:00:00Z" },
  { g_path: ROOT, rel_path: "3. Site Measure\\OF2 South.pdf", size_bytes: 50000, modified_at: "2026-11-10T01:00:00Z", superseded: true },
];

test("folder choices, search words, newest first", () => {
  assert.deepEqual(pickFiles(rows, { folder: "claude_dxfs" }).map((r) => r.path.split("\\").pop()), ["6163 - Set 1 - Machining - Frost White 4000x1250.dxf", "6163 - OF1 & OF4 Monument - Machining 3200x1250.dxf"]);
  assert.equal(pickFiles(rows, { folder: "layout_drawings" }).length, 1);
  assert.equal(pickFiles(rows, { folder: "cladding" }).length, 3);
  assert.equal(pickFiles(rows, { folder: "all", search: "monument MACHINING" }).length, 1);
  const t = listingText(pickFiles(rows, { folder: "all" }), { folder: "all" });
  assert.match(t, /^4 files, newest first:/); assert.match(t, /OF2 South\.pdf \| 49 KB \| changed .* \| superseded copy/);
  assert.match(listingText([], { folder: "claude_dxfs", search: "x" }), /^Nothing in 7\. Drawings.*Claude DXFs matching "x".*may not show yet/);
});

test("did his saved files reach G", () => {
  const saved = [{ id: "a", name: "P.dxf" }, { id: "b", name: "Main Drawing File.dxf" }, { id: "c", name: "Q.pdf" }, { id: "d", name: "R.dxf" }];
  const t = syncText(saved, [
    { file_id: "a", status: "synced", g_path: "G:\\x\\P.dxf", synced_at: "2026-11-16T01:00:00Z" },
    { file_id: "b", status: "kept_hand_edit", note: "G:\\x\\Main Drawing File (app).dxf" },
    { file_id: "c", status: "error", note: "The file is open or locked on G", attempts: 2 },
  ]).split("\n");
  assert.match(t[0], /^P\.dxf: written to G/);
  assert.match(t[1], /HAND-EDITED copy.*Main Drawing File \(app\)\.dxf.*ask which to keep/);
  assert.match(t[2], /NOT written - The file is open or locked on G \(the file server tries again\)/);
  assert.match(t[3], /^R\.dxf: not on G yet/);
  assert.equal(syncText([], []), "You haven't saved any files in this chat yet.");
});

function db(tables) {
  const calls = [];
  return { calls, from(table) {
    const f = []; let lim = null, rng = null;
    const api = { select() { return api; }, order() { return api; }, limit(n) { lim = n; return api; }, range(a, b) { rng = [a, b]; calls.push([table, "range", a, b]); return api; },
      eq(k, v) { f.push((r) => r[k] === v); calls.push([table, "eq", k, v]); return api; },
      in(k, vs) { f.push((r) => vs.includes(r[k])); calls.push([table, "in", k, vs]); return api; },
      // like PostgREST: never more than 1,000 rows a request, whatever limit() asked for
      then(res) { const rows = (tables[table] || []).filter((r) => f.every((fn) => fn(r))); const page = rng ? rows.slice(rng[0], rng[1] + 1) : rows.slice(0, lim || rows.length); return res({ data: page.slice(0, 1000), error: null }); } };
    return api;
  } };
}

test("the tools, on THIS job only", async () => {
  const d = db({
    project_folders: [{ id: "fo1", pm_project_id: "hub_6163", g_path: ROOT, last_sync_at: "2026-11-16T01:02:00Z" }, { id: "fo9", pm_project_id: "hub_other", g_path: "G:\\Project Delivery\\Projects\\9999 Other" }],
    project_files: [...rows.map((r, i) => ({ id: "pf" + i, folder_id: "fo1", ...r, text_status: r.rel_path.endsWith(".pdf") ? "ok" : "skipped" })), { id: "px", folder_id: "fo9", rel_path: `${G_SUB.claude_dxfs}\\SECRET.dxf`, modified_at: "2026-11-16T09:00:00Z" }],
    project_file_chunks: [{ file_id: "pf3", page: 1, chunk: 0, body: "OF2 SOUTH  W 1200  H 2400" }, { file_id: "pf3", page: 2, chunk: 0, body: "P-12 return 50" }],
    panel_files: [{ id: "a", name: "P.dxf", chat_id: "c1", kind: "chat_output", created_at: "2026-11-16T02:00:00Z" }, { id: "a0", name: "P.dxf", chat_id: "c1", kind: "chat_output", created_at: "2026-11-16T01:00:00Z" }, { id: "z", name: "Other.dxf", chat_id: "c2", kind: "chat_output", created_at: "2026-11-16T02:00:00Z" }],
    panel_file_syncs: [{ file_id: "a", status: "synced", g_path: "G:\\x\\P.dxf", synced_at: "2026-11-16T02:03:00Z" }],
  });
  const job = { id: "pj_1", pm_project_id: "hub_6163" };
  const list = await runFolderTool(d, { job, chatId: "c1" }, "look_in_job_folder", { folder: "claude_dxfs" });
  assert.match(list, /^2 files/); assert.doesNotMatch(list, /SECRET/); assert.match(list, /index last refreshed/);
  const doc = await runFolderTool(d, { job, chatId: "c1" }, "read_job_document", { path: "3. Site Measure\\OF2 South.pdf" });
  assert.equal(doc, "[page 1] OF2 SOUTH  W 1200  H 2400\n[page 2] P-12 return 50");
  assert.match(await runFolderTool(d, { job, chatId: "c1" }, "read_job_document", { path: rows[0].rel_path }), /no text in the index \(a drawing or photo\)/);
  assert.match(await runFolderTool(d, { job, chatId: "c1" }, "read_job_document", { path: "nope.pdf" }), /^No file at "nope\.pdf"/);
  const chk = await runFolderTool(d, { job, chatId: "c1" }, "check_files_on_g", {});
  assert.equal(chk.split("\n").length, 1); assert.match(chk, /^P\.dxf: written to G/);           // the latest copy only; never another chat's
  assert.match(await runFolderTool(d, { job: { id: "pj_2", pm_project_id: null }, chatId: "c1" }, "look_in_job_folder", { folder: "all" }), /isn't linked to a hub project/);
  assert.match(await runFolderTool(d, { job: { id: "pj_3", pm_project_id: "hub_none" }, chatId: "c1" }, "look_in_job_folder", { folder: "all" }), /no G folder linked yet/);
  assert.deepEqual(FOLDER_TOOLS.map((t) => t.name), ["look_in_job_folder", "read_job_document", "check_files_on_g", "bring_in_from_g"]);
});

// Jed 2026-11-30, 6197: 1,374 files in the index, the API returns 1,000 a request — Pete said Cladding was empty
test("a job with more than 1,000 indexed files: every one is read (pages), so Cladding isn't missed", async () => {
  const filler = Array.from({ length: 1300 }, (_, i) => ({ id: "f" + String(i).padStart(5, "0"), folder_id: "fo1", rel_path: `2. Correspondence\\mail ${i}.pdf`, modified_at: "2026-10-01T00:00:00Z", text_status: "skipped" }));
  const late = { id: "z99999", folder_id: "fo1", rel_path: "7. Drawings\\7. Cladding\\1. Fab Drawings\\Abhey - Storage King Croydon.dxf", modified_at: "2026-11-30T03:22:00Z", text_status: "skipped" };
  const d = db({ project_folders: [{ id: "fo1", pm_project_id: "hub_6197", g_path: "G:\\Project Delivery\\Projects\\6197 Storage King Croydon" }], project_files: [...filler, late] });
  const list = await runFolderTool(d, { job: { id: "pj", pm_project_id: "hub_6197" }, chatId: "c" }, "look_in_job_folder", { folder: "fab_drawings" });
  assert.match(list, /^1 file/); assert.match(list, /Abhey - Storage King Croydon\.dxf/);
  assert.deepEqual(d.calls.filter((c) => c[1] === "range").map((c) => c[2]), [0, 1000]);   // two pages, then stops
  assert.match(await runFolderTool(d, { job: { id: "pj", pm_project_id: "hub_6197" }, chatId: "c" }, "read_job_document", { path: late.rel_path }), /no text in the index/);
});

// ── bringing files in from G (Jed 2026-12-08: open files straight from G, as Claude Desktop does) ──
test("bring_in_from_g: finds the file by its job path, refuses what he can't open, never asks twice", async () => {
  const { gFetchPlan, PETE_G_EXT } = await import("./peteFolder.js");
  const B = String.fromCharCode(92);
  const j = (...p) => p.join(B);
  const gp = new Map([["f1", j("G:", "Project Delivery", "Projects", "6163 Hale Oakleigh South")]]);
  const files = [
    { id: "a", folder_id: "f1", rel_path: j("7. Drawings", "7. Cladding", "1. Fab Drawings", "Claude DXFs", "Claude to Nest 8-12-26-1.dxf"), name: "Claude to Nest 8-12-26-1.dxf", size_bytes: 2.5e6 },
    { id: "b", folder_id: "f1", rel_path: j("7. Drawings", "Abhey - Hale Oakleigh.dwg"), name: "Abhey - Hale Oakleigh.dwg", size_bytes: 9e6 },
    { id: "c", folder_id: "f1", rel_path: j("7. Drawings", "huge.pdf"), name: "huge.pdf", size_bytes: 90e6 },
    { id: "d", folder_id: "f1", rel_path: j("site", "sheet.JPG"), name: "sheet.JPG", size_bytes: 1e6 },
  ];
  const plan = gFetchPlan([
    j("7. Drawings", "7. Cladding", "1. Fab Drawings", "Claude DXFs", "claude to nest 8-12-26-1.dxf"),   // case doesn't matter
    j("7. Drawings", "Abhey - Hale Oakleigh.dwg"),
    j("7. Drawings", "huge.pdf"),
    "nowhere.dxf",
    j("site", "sheet.JPG"),
    j("7. Drawings", "7. Cladding", "1. Fab Drawings", "Claude DXFs", "Claude to Nest 8-12-26-1.dxf"),   // the same file twice
  ], files, gp, new Set(["d"]));
  assert.equal(plan.length, 5);                       // at most 5 per ask
  assert.deepEqual(plan.map((p) => p.ok), [true, false, false, false, false]);
  assert.deepEqual(plan[0].row, { project_file_id: "a", folder_id: "f1", rel_path: files[0].rel_path, name: files[0].name });
  assert.match(plan[1].why, /\.dwg.*ask them for the DXF/);
  assert.match(plan[2].why, /too big/);
  assert.match(plan[3].why, /not in the job's folder index/);
  assert.match(plan[4].why, /already on its way/);
  assert.ok(PETE_G_EXT.includes("dxf") && !PETE_G_EXT.includes("dwg"));
});

test("bring_in_from_g: queues the request for THIS chat and job, and tells him to end his turn", async () => {
  const { runFolderTool } = await import("./peteFolder.js");
  const B = String.fromCharCode(92);
  const inserted = [];
  const q = (data) => { const o = { select: () => o, eq: () => o, in: () => o, order: () => o, range: () => Promise.resolve({ data, error: null }), then: (r) => r({ data, error: null }) }; return o; };
  const db = { from: (t) => {
    if (t === "project_folders") return q([{ id: "f1", g_path: "G:" + B + "Project Delivery" + B + "Projects" + B + "6163 X", status: "ready" }]);
    if (t === "project_files") return q([{ id: "a", folder_id: "f1", rel_path: "x" + B + "n.dxf", name: "n.dxf", size_bytes: 10 }]);
    if (t === "panel_g_fetches") return { ...q([]), insert: (rows) => { inserted.push(...rows); return Promise.resolve({ error: null }); } };
    throw new Error("unexpected table " + t);
  } };
  const out = await runFolderTool(db, { job: { id: "pj_1", pm_project_id: "pmp_1" }, chatId: "chat-1" }, "bring_in_from_g", { paths: ["x" + B + "n.dxf"] });
  assert.match(out, /asked for/);
  assert.match(out, /End your turn now/);
  assert.deepEqual(inserted, [{ project_file_id: "a", folder_id: "f1", rel_path: "x" + B + "n.dxf", name: "n.dxf", job_id: "pj_1", chat_id: "chat-1", requested_by: "Pete" }]);
  const none = await runFolderTool(db, { job: { id: "pj_2", pm_project_id: null }, chatId: "c" }, "bring_in_from_g", { paths: ["a.dxf"] });
  assert.match(none, /isn't linked to a hub project/);
});
