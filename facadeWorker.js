// THE FAÇADE MODEL AGENT — the worker (Jed 11 Dec 2026, phase 1 part 2 of the 3D façade models plan). The Pete worker's
// SECOND KIND of work: it takes the next queued façade run (alclad.app facade_runs, via facade_claim_run), gives Claude
// the tender files with Nathan's facade-3d-model skill and code execution, answers its two tools (look_at_sheet,
// read_product_library), and when Claude has saved model.json + spec.json checks them as the app would and stores them
// as a facade_models row (source 'agent') - the same files the hub project's 3D model section draws. The pure half is
// facadeTurn.js.
//
//   • Resumable: Claude's conversation, the container and the Files API ids are saved after EVERY call, under a lease.
//   • Small rows: a sheet Claude looks at goes to the Files API and only its id is kept in the saved conversation
//     (never the page itself - a run looks at dozens of pages; see the app_state bloat outage).
//   • A stopped run (facade_cancel_run) is noticed at the next save and left alone.
//
// Env: FACADE_SKILL_ID (Nathan's skill, uploaded) · FACADE_MODEL / FACADE_EFFORT (optional) · FACADE_CONCURRENCY
// (default 1) · and the Pete worker's own (PETE_WORKER=on, PETE_TARGETS, ANTHROPIC_API_KEY, the databases).
import crypto from "crypto";
import { readFile } from "fs/promises";
import { fileURLToPath } from "url";
import path from "path";
import { toFile } from "@anthropic-ai/sdk";
import { pdfInfo, sheetPage } from "./facadeSheet.js";
import { facadeSystem, firstTurn, facadeRequest, libraryText, checkFiles, runFileIds, closingText, progressOf, FACADE_MAX_CALLS, FACADE_MAX_FIXES, FACADE_LEASE_MS, OPEN_MAX } from "./facadeTurn.js";

export const BUCKET = "facade-models";
const HERE = path.dirname(fileURLToPath(import.meta.url));
const LEASE_S = Math.round(FACADE_LEASE_MS / 1000);
const MAX_UPLOAD = 300e6;                  // a file bigger than this isn't given to Claude (said in the file list)
const bufOf = async (blob) => Buffer.from(await blob.arrayBuffer());
const isPdf = (f) => /pdf/i.test(f.mime || "") || /\.pdf$/i.test(f.name || "");
const isImage = (f) => /^image\/(jpeg|png|gif|webp)$/i.test(f.mime || "") || /\.(jpe?g|png|gif|webp)$/i.test(f.name || "");
const imageMime = (f) => (/^image\//.test(f.mime || "") ? f.mime : /\.png$/i.test(f.name) ? "image/png" : /\.gif$/i.test(f.name) ? "image/gif" : /\.webp$/i.test(f.name) ? "image/webp" : "image/jpeg");

// the name a file has in the container: its path in the tender folder, folders joined with "__" (several issues of a
// folder often hold files of the same name)
export function containerName(name) {
  return String(name || "file").replace(/^[\\/]+/, "").split(/[\\/]+/).filter(Boolean).join("__").replace(/[^\w .()+&,#\[\]@-]/g, "_").slice(-180) || "file";
}

// the input a tool call means: by its container name, its path, or a bare file name when that's unique
export function findInput(inputs, uploads, want) {
  const w = String(want || "").trim().toLowerCase();
  if (!w) return null;
  const list = inputs.map((f) => ({ f, cn: ((uploads[f.path] && uploads[f.path].name) || containerName(f.name)).toLowerCase() }));
  let hit = list.find((x) => x.cn === w || String(x.f.name).toLowerCase() === w || String(x.f.path).toLowerCase() === w);
  if (hit) return hit.f;
  const base = (s) => s.split(/__|[\\/]/).pop();
  const same = list.filter((x) => base(x.cn) === base(w));
  return same.length === 1 ? same[0].f : null;
}

async function save(db, runId, set = {}, status = "running", append = []) {
  const { data, error } = await db.rpc("facade_worker_save", { p_run: runId, p_set: set, p_status: status, p_lease_seconds: LEASE_S, p_append: append });
  if (error) throw new Error("saving the run: " + error.message);
  return data;
}

class Cancelled extends Error {}
const stillOn = (row) => { if (row && row.status === "cancelled") throw new Cancelled("stopped"); return row; };

// the files it gives Claude beside the tender files: facade_app.py + app-format.md (alclad-backend facade/)
async function helperUploads(anthropic) {
  const ids = [];
  for (const [name, mime] of [["facade_app.py", "text/x-python"], ["app-format.md", "text/markdown"]]) {
    const buf = await readFile(path.join(HERE, "facade", name));
    ids.push((await anthropic.files.upload({ file: await toFile(buf, name, { type: mime }) })).id);
  }
  return ids;
}

// a few recent files kept in memory while it looks around one sheet set
function makeCache(max = 4) {
  const m = new Map();
  return {
    async get(key, load) {
      if (m.has(key)) { const v = m.get(key); m.delete(key); m.set(key, v); return v; }
      const v = await load();
      m.set(key, v);
      while (m.size > max) m.delete(m.keys().next().value);
      return v;
    },
  };
}

export async function runFacade(t, run, anthropic, { log = console, today = null } = {}) {
  const db = t.db;
  const skillId = process.env.FACADE_SKILL_ID;
  if (!skillId) throw new Error("FACADE_SKILL_ID is not set on the worker - upload Nathan's facade-3d-model skill first");
  const { data: project } = await db.from("pm_projects").select("id, name").eq("id", run.pm_project_id).maybeSingle();
  if (!project) throw new Error("The run's job is gone");
  const inputs = Array.isArray(run.inputs) ? run.inputs : [];
  let api = Array.isArray(run.api_messages) ? run.api_messages : [];
  let containerId = run.container_id || null;
  let usage = run.usage || {};
  const uploads = { ...(run.uploads || {}) };
  const cache = makeCache();
  const download = (p) => cache.get(p, async () => {
    const { data: blob, error } = await db.storage.from(BUCKET).download(p);
    if (error || !blob) throw new Error(`reading ${p}: ${(error && error.message) || "not found"}`);
    return bufOf(blob);
  });

  // ── the first time: every tender file to the Files API (and the container), with its pages and sheet sizes ──
  if (!api.length) {
    const listed = [];
    for (const f of inputs) {
      const name = containerName(f.name);
      if (!uploads[f.path]) {
        if (f.bytes > MAX_UPLOAD) { uploads[f.path] = { skipped: `too big (${Math.round(f.bytes / 1e6)} MB)`, name }; }
        else {
          stillOn(await save(db, run.id, { progress: `Uploading ${f.name}`, uploads }));
          const buf = await download(f.path);
          let pages = null;
          if (isPdf(f)) { try { pages = await pdfInfo(buf); } catch (e) { log.log(`[facade] ${f.name}: pages unread (${e.message})`); } }
          const up = await anthropic.files.upload({ file: await toFile(buf, name, { type: f.mime || (isPdf(f) ? "application/pdf" : "application/octet-stream") }) });
          uploads[f.path] = { file_id: up.id, name, pages };
        }
      }
      const u = uploads[f.path];
      listed.push({ name: u.name, bytes: f.bytes, pages: u.pages, file_id: u.file_id, skipped: u.skipped });
    }
    if (!uploads.__helpers) uploads.__helpers = await helperUploads(anthropic);
    api = firstTurn(listed, uploads.__helpers);
    stillOn(await save(db, run.id, { api_messages: api, uploads, progress: "Reading the skill and the files" }));
  }

  /* THE CHAT (Jed 11 Dec 2026: "chatted with the same way as Nathan chats to Claude Desktop"): people's messages since
     Claude was last given the chat (messages from api_upto on) go in as one user turn, each with its writer's name.
     A turn cut off mid-way (the worker died) carries on as it was. */
  const messages = Array.isArray(run.messages) ? run.messages : [];
  const upto = messages.length;
  const fresh = messages.slice(run.api_upto || 0).filter((m) => m && m.role === "user" && String(m.text || "").trim());
  const last = api[api.length - 1];
  const midTurn = (last && last.role === "user" && (run.api_upto || 0) > 0) || (last && last.role === "system") || usage.last_stop === "pause_turn";
  if (fresh.length) {
    api = withPeople(api, fresh);
    stillOn(await save(db, run.id, { api_messages: api, api_upto: upto, progress: "Reading your message" }));
  } else if (!midTurn && (run.api_upto || 0) > 0) {
    await save(db, run.id, { api_upto: upto }, "done");
    return { idle: true };
  }
  const turnStart = api.length;

  const system = facadeSystem({ project, run, today: today || new Date().toLocaleDateString("en-AU", { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "Australia/Melbourne" }) });
  let fixes = 0, hung = 0;
  let restarted = false;
  for (let i = 0; ; i++) {
    if (i >= FACADE_MAX_CALLS) throw new Error(`Still going after ${FACADE_MAX_CALLS} rounds - stopped so it can be looked at`);
    let res;
    try {
      res = await anthropic.beta.messages.stream(facadeRequest({ messages: api, containerId, skillId, system })).finalMessage();
    } catch (e) {
      // the container ran out: a new one, the files put back, once
      if (containerId && !restarted && /container/i.test(String(e && e.message))) {
        log.log(`[facade] ${t.name} run ${run.id}: container gone - starting a new one`);
        restarted = true; containerId = null;
        // the helpers and the files it had opened, put back - at most 14 (the API takes 16 new files a request)
        const opened = uploads.__opened || [];
        const keep = [...(uploads.__helpers || []), ...(uploads.__build ? [uploads.__build] : [])];
        const ids = [...keep, ...opened.slice(0, 14 - keep.length)];
        const lost = opened.length - (ids.length - keep.length);
        const note = { type: "text", text: `(The code container was restarted - your working files are gone. facade_app.py and app-format.md are back${uploads.__build ? ", and your last saved build_model.py" : ""}${opened.length ? `, with ${opened.length - lost} of the tender files you had opened` : ""}${lost > 0 ? `; open the other ${lost} again with open_in_container if you still need them` : ""}.)` };
        const last = api[api.length - 1];
        if (last && last.role === "user") api = [...api.slice(0, -1), { ...last, content: [...last.content, ...ids.map((id) => ({ type: "container_upload", file_id: id })), note] }];
        else api = [...api, { role: "user", content: [...ids.map((id) => ({ type: "container_upload", file_id: id })), note] }];
        continue;
      }
      throw e;
    }
    containerId = (res.container && res.container.id) || containerId;
    /* A CODE COMMAND LEFT HANGING (7874 retry, 11 Dec 2026): in one step Claude called open_in_container AND started a
       code command; the API stopped for our tool before running the command, then refused the next request ("tool use
       ... found without a corresponding bash_code_execution_tool_result"). Editing the reply would break its thinking
       blocks, so the reply is NOT kept: a system note says to call our tools on their own, and the step is asked
       again. (pause_turn leaves commands running on purpose - that isn't this.) */
    if (res.stop_reason === "tool_use" && hangingServerTools(res.content).length) {
      if (++hung > 3) throw new Error("Claude kept starting code in the same step as a tool call - stopped so it can be looked at");
      log.log(`[facade] ${t.name} run ${run.id}: a code command was left hanging beside a tool call - asking that step again`);
      api = [...api, { role: "system", content: "Your last step called one of the app's tools (open_in_container / look_at_sheet / read_product_library) in the SAME step as a code command, so the code command could not run and that step was discarded. Call the app's tools in a step of their own, wait for their answers, then run your code." }];
      usage = { ...addUsage(usage, res.usage), last_stop: "hung_retry", rounds: (usage.rounds || 0) + 1 };
      stillOn(await save(db, run.id, { api_messages: api, container_id: containerId, usage, progress: "Asking that step again" }));
      continue;
    }
    hung = 0;
    api = [...api, { role: "assistant", content: res.content }];
    usage = { ...addUsage(usage, res.usage), last_stop: res.stop_reason || null, rounds: (usage.rounds || 0) + 1 };
    if (res.stop_reason === "refusal") throw new Error("Claude declined to carry on (refusal)");

    const uses = (res.content || []).filter((b) => b && b.type === "tool_use");
    if (uses.length) {
      const results = [], adds = [];
      for (const u of uses) {
        try {
          if (u.name === "open_in_container") {
            const r = openFiles(u.input || {}, { inputs, uploads, room: 14 - adds.length });
            adds.push(...r.ids);
            results.push({ type: "tool_result", tool_use_id: u.id, content: r.text });
          } else results.push({ type: "tool_result", tool_use_id: u.id, content: await runTool(u, { db, anthropic, inputs, uploads, download, api }) });
        } catch (e) { results.push({ type: "tool_result", tool_use_id: u.id, content: "Couldn't do that: " + String((e && e.message) || e).slice(0, 300), is_error: true }); }
      }
      // the files it asked to open go into the container with this message (tool results first, as the API wants)
      if (adds.length) uploads.__opened = [...new Set([...(uploads.__opened || []), ...adds])];
      api = [...api, { role: "user", content: [...results, ...adds.map((id) => ({ type: "container_upload", file_id: id }))] }];
    }
    stillOn(await save(db, run.id, { api_messages: api, container_id: containerId, usage, uploads, progress: progressOf(res.content) }));
    if (res.stop_reason === "pause_turn" || res.stop_reason === "max_tokens" || uses.length) {
      if (res.stop_reason === "max_tokens" && !uses.length) api = [...api, { role: "user", content: [{ type: "text", text: "(Your reply was cut off at the length limit - carry on from where it stopped.)" }] }];
      continue;
    }

    // ── its turn is over: a reply or a question (nothing saved), or a new model version (checked as the app would) ──
    const turn = api.slice(turnStart);
    const got = await savedFiles(anthropic, turn);
    if (got.build) uploads.__build = got.build.id;          // its build script, put back if the container is lost
    const reply = closingText(turn) || "";
    let problems = null;
    if (!got.model && !got.spec) {
      await save(db, run.id, { api_messages: api, container_id: containerId, usage, uploads, api_upto: upto, summary: reply || null },
        "done", [{ role: "agent", text: reply || "(no answer - say that again?)", at: new Date().toISOString() }]);
      return { reply };
    }
    if (!got.model || !got.spec) problems = [`${!got.model ? "model.json" : "spec.json"} not saved this time: save BOTH files together to $OUTPUT_DIR (write_model and write_spec)`];
    else {
      const c = checkFiles(got.model.text, got.spec.text);
      problems = c.problems;
      if (!problems.length) {
        const summary = reply || `${c.els.length} elements`;
        const modelId = crypto.randomUUID();
        const base = `${project.id}/${modelId}/`;
        for (const [name, text] of [["model.json", got.model.text], ["spec.json", got.spec.text]]) {
          const up = await db.storage.from(BUCKET).upload(base + name, Buffer.from(text, "utf8"), { contentType: "application/json", upsert: false });
          if (up.error) throw new Error(`storing ${name}: ${up.error.message}`);
        }
        const version = (uploads.__versions || 0) + 1;
        uploads.__versions = version;
        const title = `${(run.title || (c.spec && c.spec.title) || "Façade model").slice(0, 180)}${version > 1 ? ` · v${version}` : ""}`;
        const { error } = await db.from("facade_models").insert({ id: modelId, pm_project_id: project.id, title, source: "agent", model_path: base + "model.json", spec_path: base + "spec.json", element_count: c.els.length, note: summary.slice(0, 4000), created_by: run.created_by || null });
        if (error) throw new Error("recording the model: " + error.message);
        await save(db, run.id, { api_messages: api, container_id: containerId, usage, uploads, api_upto: upto, summary, model_id: modelId }, "done",
          [{ role: "agent", text: summary, at: new Date().toISOString(), model_id: modelId, version, elements: c.els.length }]);
        log.log(`[facade] ${t.name} run ${run.id}: model v${version} ${modelId} saved (${c.els.length} elements, ${c.meshes.length} parts)`);
        return { modelId, summary, elements: c.els.length, version };
      }
    }
    if (++fixes > FACADE_MAX_FIXES) throw new Error("The files still fail the app's checks: " + problems.slice(0, 6).join("; "));
    api = [...api, { role: "user", content: [{ type: "text", text: `alclad.app can't take the model yet:\n- ${problems.slice(0, 40).join("\n- ")}\nFix these, save both files to $OUTPUT_DIR again, then finish with the reconciliation note.` }] }];
    stillOn(await save(db, run.id, { api_messages: api, progress: "Fixing the files the app refused" }));
  }
}

// people's new chat messages as Claude's next user turn - into the last user message if it never got an answer
export function withPeople(api, fresh) {
  const blocks = fresh.map((m) => ({ type: "text", text: `[${m.by || "someone"}] ${String(m.text || "").trim()}` }));
  const msgs = [...(api || [])];
  const last = msgs[msgs.length - 1];
  if (last && last.role === "user" && Array.isArray(last.content) && !last.content.some((b) => b && b.type === "tool_result")) {
    msgs[msgs.length - 1] = { ...last, content: [...last.content, ...blocks] };
  } else msgs.push({ role: "user", content: blocks });
  return msgs;
}

// server tool calls (code commands) in a reply that never got their result block
export function hangingServerTools(content) {
  const done = new Set((content || []).filter((b) => b && /_tool_result$/.test(b.type || "") && b.tool_use_id).map((b) => b.tool_use_id));
  return (content || []).filter((b) => b && b.type === "server_tool_use" && !done.has(b.id)).map((b) => b.id);
}

// the newest model.json and spec.json it saved in the run
async function savedFiles(anthropic, api) {
  const out = {};
  for (const id of runFileIds(api).reverse()) {
    const meta = await anthropic.files.retrieveMetadata(id);
    const key = /(^|\/)model\.json$/i.test(meta.filename) ? "model" : /(^|\/)spec\.json$/i.test(meta.filename) ? "spec" : /(^|\/)build_model\.py$/i.test(meta.filename) ? "build" : null;
    if (!key || out[key]) continue;
    if (key === "build") { out.build = { id }; continue; }
    const text = Buffer.from(await (await anthropic.files.download(id)).arrayBuffer()).toString("utf8");
    out[key] = { id, text };
    if (out.model && out.spec && out.build) break;
  }
  return out;
}

/* open_in_container: which of the asked-for files go into the container now. room = how many more this request can
   take; a file already opened stays (it's still there), one not found or not uploaded is said so. */
export function openFiles(input, { inputs, uploads, room = 14 }) {
  const want = (Array.isArray(input.files) ? input.files : [input.files]).filter(Boolean);
  const opened = new Set(uploads.__opened || []);
  const ids = [], lines = [];
  for (const name of want) {
    const f = findInput(inputs, uploads, name);
    const u = f && uploads[f.path];
    if (!f || !u) { lines.push(`${name}: no such file - use a name exactly as the file list gives it.`); continue; }
    if (!u.file_id) { lines.push(`${u.name}: not available (${u.skipped || "not uploaded"}).`); continue; }
    if (opened.has(u.file_id) || ids.includes(u.file_id)) { lines.push(`${u.name}: already in your container.`); continue; }
    if (ids.length >= Math.min(room, OPEN_MAX)) { lines.push(`${u.name}: NOT opened - ${OPEN_MAX} files per call; ask again for it.`); continue; }
    ids.push(u.file_id);
    lines.push(`${u.name}: opened - in your container from your next command.`);
  }
  return { ids, text: lines.join("\n") || "No files named." };
}

async function runTool(u, { db, anthropic, inputs, uploads, download, api }) {
  const input = u.input || {};
  if (u.name === "read_product_library") {
    const { data: rows, error } = await db.from("app_state").select("key, data, updated_at").in("key", ["org_settings", "wto_config"]);
    if (error) throw new Error("reading the library: " + error.message);
    const by = Object.fromEntries((rows || []).map((r) => [r.key, r]));
    const asOf = new Date().toLocaleDateString("en-AU", { day: "numeric", month: "short", year: "numeric", timeZone: "Australia/Melbourne" });
    return libraryText((by.org_settings && by.org_settings.data) || {}, (by.wto_config && by.wto_config.data) || {}, input.section || "all", asOf);
  }
  if (u.name === "look_at_render") {
    // the newest saved preview-<name>.png for each name asked (files Claude saved to $OUTPUT_DIR this run)
    const want = (Array.isArray(input.names) ? input.names : [input.names]).filter(Boolean).slice(0, 4).map((n) => String(n).replace(/^preview-/, "").replace(/\.png$/i, ""));
    if (!want.length) return "Give the render names (as passed to Model.render).";
    const found = {};
    for (const id of runFileIds(api || []).reverse()) {
      if (want.every((w) => found[w])) break;
      const meta = await anthropic.files.retrieveMetadata(id);
      const m = /(?:^|\/)preview-(.+)\.png$/i.exec(meta.filename || "");
      if (m && want.includes(m[1]) && !found[m[1]]) found[m[1]] = id;
    }
    const out = [];
    for (const w of want) {
      if (found[w]) out.push({ type: "image", source: { type: "file", file_id: found[w] } }, { type: "text", text: `render: ${w}` });
      else out.push({ type: "text", text: `${w}: no saved render of that name yet - run Model.render(spec, "${w}", eye, target) in a code command first.` });
    }
    return out;
  }
  if (u.name === "look_at_sheet") {
    const f = findInput(inputs, uploads, input.file);
    if (!f) return `No file "${input.file}" - use a name exactly as the file list gives it.`;
    const up = uploads[f.path] || {};
    if (up.skipped) return `${up.name} wasn't given to you: ${up.skipped}.`;
    if (isImage(f)) {
      if (!up.file_id) throw new Error("that photo wasn't uploaded");
      return [{ type: "image", source: { type: "file", file_id: up.file_id } }, { type: "text", text: `${up.name} (photo).` }];
    }
    if (!isPdf(f)) return `${up.name} isn't a PDF or a photo - open it with your code in the container (openpyxl, python-docx …).`;
    const region = Array.isArray(input.region) && input.region.length === 4 ? input.region.map(Number) : null;
    const pg = await sheetPage(await download(f.path), input.page, region);
    const cut = await anthropic.files.upload({ file: await toFile(Buffer.from(pg.bytes), `${up.name.replace(/\.pdf$/i, "")} p${input.page}${region ? " zoom" : ""}.pdf`, { type: "application/pdf" }) });
    return [
      { type: "document", source: { type: "file", file_id: cut.id }, title: `${up.name} page ${input.page}${region ? ` [${region.join(", ")}]` : ""}` },
      { type: "text", text: `${up.name}, page ${input.page} of ${pg.pages}: sheet ${pg.shown.w_mm} x ${pg.shown.h_mm} mm${pg.rot ? `, rotated ${pg.rot}°` : ""}.${pg.region_mm ? ` Zoomed region: ${pg.region_mm.w_mm} x ${pg.region_mm.h_mm} mm of paper.` : ""}` },
    ];
  }
  throw new Error("Unknown tool " + u.name);
}

function addUsage(a = {}, u = {}) {
  const out = { ...a };
  for (const [k, v] of Object.entries(u || {})) if (typeof v === "number") out[k] = (out[k] || 0) + v;
  return out;
}

export async function processFacadeRun(t, run, anthropic, { log = console, plainError = (e) => String((e && e.message) || e) } = {}) {
  try {
    return await runFacade(t, run, anthropic, { log });
  } catch (e) {
    if (e instanceof Cancelled) { log.log(`[facade] ${t.name} run ${run.id}: stopped by a person`); return { cancelled: true }; }
    const msg = plainError(e);
    log.error(`[facade] ${t.name} run ${run.id}: ${String((e && e.message) || e).slice(0, 500)}`);
    await save(t.db, run.id, { error: msg }, "failed").catch(() => {});
    return { failed: msg };
  }
}

// the claim: the oldest queued run (or one whose worker died) - null when there's none, or the function isn't there yet
export async function claimFacadeRun(t, workerId) {
  const { data, error } = await t.db.rpc("facade_claim_run", { p_worker: workerId, p_lease_seconds: LEASE_S });
  if (error) { if (/facade_claim_run/.test(error.message)) return null; throw error; }
  return Array.isArray(data) ? data[0] || null : data;
}

export const facadeLease = { LEASE_S, renew: (t, runId) => save(t.db, runId) };
