// The façade model agent - the worker end to end with a stand-in database (facade_runs + facade_worker_save as
// 20261211_facade_agent.sql does it, pm_projects, app_state, facade_models, the bucket) and a stand-in Claude. What
// matters: the tender files go to the container with their pages listed; look_at_sheet hands back the page (zoomed when
// asked) by Files API id, never the page itself in the saved run; the library is read live; files the app would refuse
// send Claude back to fix them; good files become a facade_models row (source agent) with the reconciliation note; a
// stopped run is left alone; a failure says why.
import assert from "node:assert/strict";
import test from "node:test";
import { PDFDocument, degrees } from "pdf-lib";
import { runFacade, processFacadeRun, containerName, findInput, claimFacadeRun, openFiles, hangingServerTools } from "./facadeWorker.js";
import { firstTurn, facadeSystem, facadeRequest, libraryText, checkFiles, progressOf, FACADE_TOOLS } from "./facadeTurn.js";
import { regionBox, sheetPage, pdfInfo } from "./facadeSheet.js";

process.env.FACADE_SKILL_ID = "skill_facade";
const quiet = { log() {}, error() {} };
const clone = (v) => JSON.parse(JSON.stringify(v));

async function pdf(pages = [[1190.55, 841.89, 0]]) {
  const d = await PDFDocument.create();
  for (const [w, h, r] of pages) { const p = d.addPage([w, h]); p.drawText("SK.07 North Elevation 1:500", { x: 40, y: 40, size: 12 }); if (r) p.setRotation(degrees(r)); }
  return Buffer.from(await d.save());
}

const GOOD_MODEL = JSON.stringify([
  { k: "el", id: "O1-G1", kind: "glz", face: "Office 1 · east", type: "L1 glazing", ref: "SK.06 scaled", w: 10050, h: 3640, area: 36.58, codes: ["GL-01"] },
  { k: "m", el: "O1-G1", cat: "gl01", t: "pane", w: 1, h: 1, v: [0, 0, 0, 1000, 0, 0, 1000, 1000, 0], f: [0, 1, 2] },
]);
const GOOD_SPEC = JSON.stringify({ title: "7874 APAM · façade scope", subtitle: "2D route", kinds: { glz: { label: "Glazing", pkg: "Glazing" } }, cats: { gl01: { label: "glass", look: "glass" } }, spec: { "GL-01": { t: "Vision glass", src: "PPR", l: [] } }, queries: ["q"], snapshot: "live" });

function fakeDb(seed) {
  const T = clone(seed.tables);
  const files = new Map(Object.entries(seed.storage || {}));
  const saves = [];
  const q = (table) => {
    const rows = () => T[table] || (T[table] = []);
    const f = []; let one = null; let ins = null;
    const api = {
      select() { return api; }, order() { return api; },
      eq(k, v) { f.push((r) => r[k] === v); return api; },
      in(k, vs) { f.push((r) => vs.includes(r[k])); return api; },
      insert(r) { ins = Array.isArray(r) ? r : [r]; return api; },
      single() { one = "single"; return api; }, maybeSingle() { one = "maybe"; return api; },
      then(res, rej) {
        try {
          if (ins) { ins.forEach((r) => rows().push(clone(r))); return res({ data: null, error: null }); }
          const hit = rows().filter((r) => f.every((fn) => fn(r)));
          if (one) return res({ data: hit[0] || null, error: null });
          return res({ data: hit, error: null });
        } catch (e) { rej(e); }
      },
    };
    return api;
  };
  return {
    T, files, saves, from: q,
    async rpc(name, a) {
      if (name !== "facade_worker_save") return { data: null, error: { message: "unknown rpc " + name } };
      const r = T.facade_runs.find((x) => x.id === a.p_run);
      saves.push(clone(a));
      r.messages = [...(r.messages || []), ...clone(a.p_append || [])];
      for (const k of ["api_messages", "api_upto", "container_id", "uploads", "usage", "summary", "model_id", "progress"]) if (a.p_set && k in a.p_set) r[k] = clone(a.p_set[k]);
      if (r.status !== "cancelled") {
        r.status = a.p_status === "done" && r.messages.slice(r.api_upto || 0).some((m) => m.role === "user") ? "queued" : a.p_status;
        if (a.p_status === "failed") r.error = a.p_set.error;
      }
      if (seed.cancelAfter && saves.length >= seed.cancelAfter) r.status = "cancelled";
      return { data: clone(r), error: null };
    },
    storage: { from: () => ({
      async upload(p, buf) { if (files.has(p)) return { error: { message: "exists" } }; files.set(p, Buffer.from(buf)); return { error: null }; },
      async download(p) { const b = files.get(p); return b ? { data: new Blob([b]), error: null } : { data: null, error: { message: "not found " + p } }; },
    }) },
  };
}

function fakeClaude(turns, { out = {} } = {}) {
  let n = 0; const uploads = []; const calls = [];
  return {
    calls, uploads,
    files: {
      async upload({ file }) { uploads.push(file.name); return { id: "up" + uploads.length }; },
      async retrieveMetadata(id) { return { id, filename: out[id].filename }; },
      async download(id) { return new Response(out[id].body); },
    },
    beta: { messages: { stream(body) { calls.push(clone(body)); const i = n++; return { async finalMessage() { if (!turns[i]) throw new Error("no more turns"); return turns[i]; } }; } } },
  };
}
const saved = (ids) => ({ type: "bash_code_execution_tool_result", content: { type: "bash_code_execution_result", content: ids.map((id) => ({ type: "bash_code_execution_output", file_id: id })) } });
const RUN = "run-1";
const seed = async (extra = {}) => ({
  tables: {
    pm_projects: [{ id: "pmp_7874", name: "7874 APAM - Spec Echo" }],
    app_state: [{ key: "org_settings", data: { glass: [{ id: "x", name: "6mm SolTech Grey / 12 / 6 Clear", supplier: "Viridian", rate: 145, category: "Double Glazed" }], cladding: [{ id: "c", name: "Mondoclad", cls: "solid", thk: 3, rate: 95 }] } },
      { key: "wto_config", data: { suites: [{ id: "s", sup: "Alspec", name: "150mm FG DG", sill: "HE417" }], costs: { HE417: 9 } } }],
    facade_models: [],
    facade_runs: [{ id: RUN, pm_project_id: "pmp_7874", title: null, note: "Rev 4 is the newest set", status: "running", created_by: "u-jed", api_messages: [], api_upto: 0, uploads: {}, usage: {},
      messages: [{ role: "user", text: "Rev 4 is the newest set", by: "Jed" }],
      inputs: [{ path: `pmp_7874/runs/${RUN}/in/a.pdf`, name: "1. Tender Docs/Rev 4/7874_rev4.pdf", bytes: 2000, mime: "application/pdf" },
        { path: `pmp_7874/runs/${RUN}/in/b.jpg`, name: "1. Tender Docs/Site Photos/Photo 1.jpg", bytes: 900, mime: "image/jpeg" }] }],
  },
  storage: { [`pmp_7874/runs/${RUN}/in/a.pdf`]: await pdf([[1190.55, 841.89, 0], [841.89, 1190.55, 90]]), [`pmp_7874/runs/${RUN}/in/b.jpg`]: Buffer.from("JPG") },
  ...extra,
});
const done = (text) => ({ stop_reason: "end_turn", content: [{ type: "text", text }], usage: { input_tokens: 10, output_tokens: 5 } });

test("a whole run: files in, looks at a sheet zoomed, reads the library, saves the model with its note", async () => {
  const db = fakeDb(await seed());
  const turns = [
    { stop_reason: "tool_use", container: { id: "cont_1" }, usage: { input_tokens: 100, output_tokens: 10 }, content: [
      { type: "tool_use", id: "t1", name: "look_at_sheet", input: { file: "1. Tender Docs__Rev 4__7874_rev4.pdf", page: 2, region: [0.5, 0.2, 0.8, 0.5] } },
      { type: "tool_use", id: "t2", name: "read_product_library", input: { section: "all" } },
      { type: "tool_use", id: "t3", name: "look_at_sheet", input: { file: "Photo 1.jpg", page: 1 } }] },
    { stop_reason: "end_turn", content: [{ type: "server_tool_use", name: "bash_code_execution", input: { command: "python build.py  # write_model write_spec" } }, saved(["o_model", "o_spec"]), { type: "text", text: "Glazing: 1 element, 36.6 m2\nEverything scaled 1:500." }], usage: { input_tokens: 50, output_tokens: 20 } },
  ];
  const claude = fakeClaude(turns, { out: { o_model: { filename: "model.json", body: GOOD_MODEL }, o_spec: { filename: "spec.json", body: GOOD_SPEC } } });
  const r = await runFacade({ name: "dev", db }, db.T.facade_runs[0], claude, { log: quiet, today: "Friday 11 December 2026" });

  // the first call: every tender file + the two helpers in the container, the file list with pages and sheet sizes
  const first = claude.calls[0];
  const blocks = first.messages[0].content;
  assert.equal(blocks.filter((b) => b.type === "container_upload").length, 2, "only the 2 helpers - tender files go in when Claude opens them (the API takes 16 new files a request)");
  const list = blocks.filter((b) => b.type === "text")[0].text;
  assert.match(list, /1\. Tender Docs__Rev 4__7874_rev4\.pdf \| 2 KB \| 2 pages, 420x297 mm/);
  assert.ok(claude.uploads.includes("facade_app.py") && claude.uploads.includes("app-format.md"));
  assert.equal(first.container.skills[0].skill_id, "skill_facade");
  assert.deepEqual(first.thinking, { type: "adaptive" });
  assert.equal(first.output_config.effort, "high");
  assert.match(first.system, /ROUTE B/);
  assert.match(blocks[blocks.length - 1].text, /^\[Jed\] Rev 4 is the newest set/, "the person's brief is their first chat message, with their name");
  assert.match(first.system, /THIS IS A CONVERSATION/);
  assert.match(first.system, /MODEL EVERYTHING THAT IS DRAWN/, "Jed 11 Dec: internals are modelled too, scope decided on the model");
  assert.match(first.system, /MODEL WHAT IS DRAWN/, "drawn dimensions win over the spec; the spec figure is flagged");
  assert.match(first.system, /ONE PIECE OF SURFACE, ONE ELEMENT/, "no face counted twice");
  assert.deepEqual(first.tools.map((t) => t.name), ["code_execution", "look_at_sheet", "open_in_container", "look_at_render", "read_product_library"]);
  assert.match(first.system, /THE STANDARD/); assert.match(first.system, /CHECK IT BY EYE/);

  // the tool answers: the page as a Files API document (zoomed), the library text, the photo
  const results = claude.calls[1].messages[2].content;
  const look = results.find((x) => x.tool_use_id === "t1");
  assert.equal(look.content[0].type, "document");
  assert.equal(look.content[0].source.type, "file", "the page goes by Files API id - never inline in the saved run");
  assert.match(look.content[1].text, /page 2 of 2: sheet 420 x 297 mm, rotated 90°\. Zoomed region: 126 x 89 mm of paper/);
  const lib = results.find((x) => x.tool_use_id === "t2").content;
  assert.match(lib, /6mm SolTech Grey/); assert.match(lib, /"rate":145/); assert.match(lib, /150mm FG DG/);
  assert.doesNotMatch(lib, /HE417/, "the library is trimmed to names and rates");
  const photo = results.find((x) => x.tool_use_id === "t3").content;
  assert.equal(photo[0].type, "image");
  assert.equal(claude.calls[1].container.id, "cont_1", "the container is kept");

  // saved after every call, and small
  const run = db.T.facade_runs[0];
  assert.ok(JSON.stringify(run.api_messages).length < 20000, "no page bytes in the saved conversation");
  // the model: stored in the bucket, recorded as an agent model with the note
  assert.ok(r.modelId);
  const m = db.T.facade_models[0];
  assert.equal(m.source, "agent"); assert.equal(m.pm_project_id, "pmp_7874"); assert.equal(m.element_count, 1);
  assert.equal(m.title, "7874 APAM · façade scope"); assert.equal(m.created_by, "u-jed");
  assert.equal(m.model_path, `pmp_7874/${r.modelId}/model.json`);
  assert.equal(String(db.files.get(m.spec_path)), GOOD_SPEC);
  assert.equal(run.status, "done"); assert.equal(run.model_id, r.modelId); assert.match(run.summary, /36\.6 m2/);
  assert.equal(run.api_upto, 1, "the brief has been given to Claude");
  const said = run.messages[run.messages.length - 1];
  assert.equal(said.role, "agent"); assert.equal(said.model_id, r.modelId); assert.equal(said.version, 1);
  assert.equal(run.usage.rounds, 2);
});

test("files the app would refuse send Claude back to fix them; nothing is stored until they pass", async () => {
  const db = fakeDb(await seed());
  const badModel = JSON.stringify([{ k: "el", id: "A", kind: "glz", codes: ["GL-09"] }]);
  const turns = [
    { stop_reason: "end_turn", content: [saved(["b1"]), { type: "text", text: "Saved." }], usage: {} },        // only model.json
    { stop_reason: "end_turn", content: [saved(["b1", "b2"]), { type: "text", text: "Saved." }], usage: {} },  // both, but bad
    { stop_reason: "end_turn", content: [saved(["g1", "g2"]), { type: "text", text: "Fixed. 1 element." }], usage: {} },
  ];
  const claude = fakeClaude(turns, { out: { b1: { filename: "model.json", body: badModel }, b2: { filename: "spec.json", body: GOOD_SPEC }, g1: { filename: "model.json", body: GOOD_MODEL }, g2: { filename: "spec.json", body: GOOD_SPEC } } });
  const r = await runFacade({ name: "dev", db }, db.T.facade_runs[0], claude, { log: quiet });
  const asks = claude.calls.slice(1).map((c) => c.messages[c.messages.length - 1].content[0].text);
  assert.match(asks[0], /spec\.json not saved this time: save BOTH/);
  assert.match(asks[1], /no geometry for: A/); assert.match(asks[1], /codes not in spec\.spec: GL-09/);
  assert.equal(db.T.facade_models.length, 1); assert.ok(r.modelId);
  assert.equal(db.T.facade_runs[0].summary, "Fixed. 1 element.");
});

test("a person stopping the run is noticed at the next save and nothing more is done", async () => {
  const db = fakeDb(await seed({ cancelAfter: 1 }));
  const claude = fakeClaude([done("x")]);
  const r = await processFacadeRun({ name: "dev", db }, db.T.facade_runs[0], claude, { log: quiet });
  assert.deepEqual(r, { cancelled: true });
  assert.equal(claude.calls.length, 0);
  assert.equal(db.T.facade_runs[0].status, "cancelled");
});

test("a failure stops the run with the reason; no skill, no run", async () => {
  const db = fakeDb(await seed());
  const claude = fakeClaude([{ stop_reason: "refusal", content: [], usage: {} }]);
  const r = await processFacadeRun({ name: "dev", db }, db.T.facade_runs[0], claude, { log: quiet });
  assert.match(r.failed, /refusal/); assert.equal(db.T.facade_runs[0].status, "failed");
  const db2 = fakeDb(await seed());
  delete process.env.FACADE_SKILL_ID;
  const r2 = await processFacadeRun({ name: "dev", db: db2 }, db2.T.facade_runs[0], fakeClaude([]), { log: quiet });
  process.env.FACADE_SKILL_ID = "skill_facade";
  assert.match(r2.failed, /FACADE_SKILL_ID/);
});

test("a run picked up again after its worker died carries on from the saved conversation, no re-upload", async () => {
  const s = await seed();
  s.tables.facade_runs[0].api_messages = [{ role: "user", content: [{ type: "text", text: "files" }] }];
  s.tables.facade_runs[0].container_id = "cont_9";
  s.tables.facade_runs[0].uploads = { [`pmp_7874/runs/${RUN}/in/a.pdf`]: { file_id: "fa", name: "x.pdf" } };
  const db = fakeDb(s);
  const claude = fakeClaude([{ stop_reason: "end_turn", content: [saved(["g1", "g2"]), { type: "text", text: "ok" }], usage: {} }], { out: { g1: { filename: "model.json", body: GOOD_MODEL }, g2: { filename: "spec.json", body: GOOD_SPEC } } });
  await runFacade({ name: "dev", db }, db.T.facade_runs[0], claude, { log: quiet });
  assert.equal(claude.uploads.length, 0);
  assert.equal(claude.calls[0].container.id, "cont_9");
  assert.equal(db.T.facade_runs[0].status, "done");
});

test("⚠ never more than 16 new files in one message (7874, 11 Dec: 77 at once was refused): open_in_container takes 12 a call", async () => {
  const s = await seed();
  const many = Array.from({ length: 77 }, (_, i) => ({ path: `pmp_7874/runs/${RUN}/in/${i}.pdf`, name: `Tender/${i} sheet.pdf`, bytes: 10, mime: "application/pdf" }));
  s.tables.facade_runs[0].inputs = many;
  for (const f of many) s.storage[f.path] = Buffer.from("%PDF-1.4 not really");
  const db = fakeDb(s);
  const turns = [
    { stop_reason: "tool_use", content: [{ type: "tool_use", id: "o1", name: "open_in_container", input: { files: many.slice(0, 20).map((f) => containerName(f.name)) } }], usage: {} },
    { stop_reason: "tool_use", content: [{ type: "tool_use", id: "o2", name: "open_in_container", input: { files: [containerName(many[0].name), containerName(many[15].name), "nope.pdf"] } }], usage: {} },
    { stop_reason: "end_turn", content: [saved(["g1", "g2"]), { type: "text", text: "ok" }], usage: {} },
  ];
  const claude = fakeClaude(turns, { out: { g1: { filename: "model.json", body: GOOD_MODEL }, g2: { filename: "spec.json", body: GOOD_SPEC } } });
  await runFacade({ name: "dev", db }, db.T.facade_runs[0], claude, { log: quiet });
  for (const c of claude.calls) {
    const last = c.messages[c.messages.length - 1];
    assert.ok(last.content.filter((b) => b.type === "container_upload").length <= 16, "a request adds at most 16 files");
  }
  const after1 = claude.calls[1].messages[2].content;
  assert.equal(after1.filter((b) => b.type === "container_upload").length, 12);
  assert.equal(after1[0].type, "tool_result", "tool results come first");
  assert.match(after1[0].content, /Tender__12 sheet\.pdf: NOT opened - 12 files per call/);
  const after2 = claude.calls[2].messages[4].content;
  assert.match(after2[0].content, /Tender__0 sheet\.pdf: already in your container/);
  assert.match(after2[0].content, /Tender__15 sheet\.pdf: opened/);
  assert.match(after2[0].content, /nope\.pdf: no such file/);
  assert.equal(after2.filter((b) => b.type === "container_upload").length, 1);
  assert.equal(db.T.facade_runs[0].uploads.__opened.length, 13);
  assert.deepEqual(openFiles({ files: ["x"] }, { inputs: [], uploads: {} }).ids, []);
});

test("⚠ a code command left hanging beside a tool call (7874 retry, 11 Dec): that reply is not kept, the step is asked again", async () => {
  const db = fakeDb(await seed());
  const hungReply = { stop_reason: "tool_use", usage: {}, content: [
    { type: "thinking", thinking: "", signature: "sig" },
    { type: "tool_use", id: "o1", name: "open_in_container", input: { files: ["1. Tender Docs__Rev 4__7874_rev4.pdf"] } },
    { type: "server_tool_use", id: "srvtoolu_hang", name: "bash_code_execution", input: { command: "python read.py" } }] };
  const turns = [hungReply, { stop_reason: "end_turn", content: [saved(["g1", "g2"]), { type: "text", text: "ok" }], usage: {} }];
  const claude = fakeClaude(turns, { out: { g1: { filename: "model.json", body: GOOD_MODEL }, g2: { filename: "spec.json", body: GOOD_SPEC } } });
  await runFacade({ name: "dev", db }, db.T.facade_runs[0], claude, { log: quiet });
  const second = claude.calls[1].messages;
  assert.equal(second.length, 2, "the first message, then the system note - the hanging reply was never added");
  assert.equal(second[1].role, "system");
  assert.match(second[1].content, /in a step of their own/);
  assert.ok(!JSON.stringify(second).includes("srvtoolu_hang"));
  assert.equal(db.T.facade_runs[0].status, "done");
  // which calls are hanging
  assert.deepEqual(hangingServerTools(hungReply.content), ["srvtoolu_hang"]);
  assert.deepEqual(hangingServerTools([{ type: "server_tool_use", id: "a" }, { type: "bash_code_execution_tool_result", tool_use_id: "a" }]), []);
});

test("⚠ a reply that keeps hanging code commands stops the run after 3 tries", async () => {
  const db = fakeDb(await seed());
  const hung = { stop_reason: "tool_use", usage: {}, content: [{ type: "tool_use", id: "o1", name: "read_product_library", input: { section: "all" } }, { type: "server_tool_use", id: "s1", name: "bash_code_execution", input: {} }] };
  const r = await processFacadeRun({ name: "dev", db }, db.T.facade_runs[0], fakeClaude([hung, hung, hung, hung]), { log: quiet });
  assert.match(r.failed, /kept starting code in the same step/);
});

test("look_at_render hands back the newest saved preview of each name it asks for (Jed 11 Dec: same accuracy and render as Nathan)", async () => {
  const db = fakeDb(await seed());
  const turns = [
    { stop_reason: "pause_turn", content: [{ type: "server_tool_use", id: "s1", name: "bash_code_execution", input: { command: "m.render(...)" } }, saved(["p_old", "p_other"])], usage: {} },
    { stop_reason: "pause_turn", content: [{ type: "server_tool_use", id: "s2", name: "bash_code_execution", input: { command: "m.render(...)" } }, saved(["p_new"])], usage: {} },
    { stop_reason: "tool_use", content: [{ type: "tool_use", id: "r1", name: "look_at_render", input: { names: ["office1-east", "preview-3d.png", "north"] } }], usage: {} },
    { stop_reason: "end_turn", content: [saved(["g1", "g2"]), { type: "text", text: "ok" }], usage: {} },
  ];
  const claude = fakeClaude(turns, { out: { p_old: { filename: "preview-office1-east.png", body: "old" }, p_other: { filename: "preview-3d.png", body: "3d" }, p_new: { filename: "preview-office1-east.png", body: "new" }, g1: { filename: "model.json", body: GOOD_MODEL }, g2: { filename: "spec.json", body: GOOD_SPEC } } });
  await runFacade({ name: "dev", db }, db.T.facade_runs[0], claude, { log: quiet });
  const last = claude.calls[3].messages; const res = last[last.length - 1].content[0].content;
  assert.deepEqual(res.filter((b) => b.type === "image").map((b) => b.source.file_id), ["p_new", "p_other"], "the newest office1-east, and the 3d one");
  assert.match(res.map((b) => b.text || "").join(" "), /north: no saved render of that name yet/);
  assert.equal(db.T.facade_models.length, 1, "previews are not taken for model.json / spec.json");
});

test("THE CHAT: it asks before guessing - a reply with no model ends the turn, and the person's answer is the next turn", async () => {
  const db = fakeDb(await seed());
  const r1 = await runFacade({ name: "dev", db }, db.T.facade_runs[0], fakeClaude([{ stop_reason: "end_turn", content: [{ type: "text", text: "Two questions before I build: is the 4849 schedule still the finishes basis? Are internal doors ours?" }], usage: {} }]), { log: quiet });
  const run = db.T.facade_runs[0];
  assert.match(r1.reply, /Two questions/);
  assert.equal(run.status, "done"); assert.equal(db.T.facade_models.length, 0, "a question saves no model");
  assert.equal(run.messages[run.messages.length - 1].role, "agent");
  // Stan answers: the next turn carries on the SAME conversation and container
  run.messages.push({ role: "user", text: "Yes to both - model the internals too.", by: "Stan" });
  run.status = "running"; run.container_id = "cont_1";
  const claude = fakeClaude([{ stop_reason: "end_turn", content: [saved(["g1", "g2", "b1"]), { type: "text", text: "Built. Glazing 565 m2." }], usage: {} }],
    { out: { g1: { filename: "model.json", body: GOOD_MODEL }, g2: { filename: "spec.json", body: GOOD_SPEC }, b1: { filename: "build_model.py", body: "print(1)" } } });
  const r2 = await runFacade({ name: "dev", db }, clone(run), claude, { log: quiet });
  const sent = claude.calls[0].messages;
  assert.equal(sent.length, 3, "first message, its question, then Stan's answer");
  assert.equal(sent[2].content[0].text, "[Stan] Yes to both - model the internals too.");
  assert.equal(claude.calls[0].container.id, "cont_1");
  assert.equal(r2.version, 1); assert.equal(db.T.facade_runs[0].uploads.__build, "b1", "its build script is remembered");
});

test("THE CHAT: a correction after delivery saves a new VERSION; nothing new to answer = idle", async () => {
  const s = await seed();
  Object.assign(s.tables.facade_runs[0], { api_upto: 2, container_id: "cont_1", uploads: { __versions: 1, __helpers: ["h1", "h2"] }, usage: { last_stop: "end_turn" },
    api_messages: [{ role: "user", content: [{ type: "text", text: "files" }] }, { role: "assistant", content: [{ type: "text", text: "v1 done" }] }],
    messages: [{ role: "user", text: "Rev 4", by: "Jed" }, { role: "agent", text: "v1 done" }, { role: "user", text: "Screens are 2.45 m high", by: "Nathan" }] });
  const db = fakeDb(s);
  const claude = fakeClaude([{ stop_reason: "end_turn", content: [saved(["g1", "g2"]), { type: "text", text: "Screens now 2.45 m: +44 m2." }], usage: {} }],
    { out: { g1: { filename: "model.json", body: GOOD_MODEL }, g2: { filename: "spec.json", body: GOOD_SPEC } } });
  const r = await runFacade({ name: "dev", db }, db.T.facade_runs[0], claude, { log: quiet });
  assert.equal(r.version, 2);
  assert.match(db.T.facade_models[0].title, / · v2$/);
  assert.equal(claude.uploads.length, 0, "no files uploaded again");
  assert.equal(db.T.facade_runs[0].api_upto, 3);
  // nothing new: the worker just marks it done
  const again = await runFacade({ name: "dev", db }, clone(db.T.facade_runs[0]), fakeClaude([]), { log: quiet });
  assert.deepEqual(again, { idle: true });
});

test("names, finding a file, regions on rotated sheets, the claim, progress", async () => {
  assert.equal(containerName("1. Tender Docs/04 12 26/MABP PPR Rev 5.0.pdf"), "1. Tender Docs__04 12 26__MABP PPR Rev 5.0.pdf");
  const inputs = [{ path: "p/a", name: "A/x.pdf" }, { path: "p/b", name: "B/x.pdf" }, { path: "p/c", name: "B/y.pdf" }];
  assert.equal(findInput(inputs, {}, "A__x.pdf").path, "p/a");
  assert.equal(findInput(inputs, {}, "x.pdf"), null, "an ambiguous bare name isn't guessed");
  assert.equal(findInput(inputs, {}, "y.pdf").path, "p/c");
  // a region as seen, on an unrotated and a 90°-rotated page
  assert.deepEqual(regionBox({ x0: 0, y0: 0, w: 100, h: 50, rot: 0 }, [0, 0, 0.5, 0.5]), { x: 0, y: 25, width: 50, height: 25 });
  assert.deepEqual(regionBox({ x0: 0, y0: 0, w: 100, h: 50, rot: 90 }, [0, 0, 0.5, 0.5]), { x: 0, y: 0, width: 50, height: 25 });
  const b = await pdf([[1190.55, 841.89, 0]]);
  const one = await sheetPage(b, 1, [0, 0, 0.25, 0.25]);
  const back = await pdfInfo(Buffer.from(one.bytes));
  assert.equal(back[0].w_mm, 105); assert.equal(back[0].h_mm, 74);
  await assert.rejects(sheetPage(b, 3), /page 3 is not in this file \(it has 1 page\)/);
  // the claim: none waiting, or the function not there yet, is just "nothing"
  const t = { db: { rpc: async () => ({ data: [], error: null }) } };
  assert.equal(await claimFacadeRun(t, "w"), null);
  const t2 = { db: { rpc: async () => ({ data: null, error: { message: "Could not find the function public.facade_claim_run" } }) } };
  assert.equal(await claimFacadeRun(t2, "w"), null);
  assert.match(progressOf([{ type: "tool_use", name: "look_at_sheet", input: { file: "SK.07.pdf", page: 2, region: [0, 0, 1, 1] } }]), /Looking at SK\.07\.pdf, page 2 \(zoomed\)/);
  assert.equal(checkFiles(GOOD_MODEL, GOOD_SPEC).problems.length, 0);
  assert.match(checkFiles("[]", "{}").problems.join(), /no elements/);
});
