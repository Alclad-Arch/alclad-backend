// THE FAÇADE MODEL AGENT — the pure half (no network). Jed 11 Dec 2026, phase 1 part 2 of the 3D façade models plan
// (claude.ai/artifact/RHid2Qf2VvjjPF9Nt3Rdg4): Nathan's facade-3d-model skill (Claude Desktop) run by the Pete worker as
// its second kind of work. A super admin gives it a tender's files on the hub project's "3D model" section; Claude,
// with the skill and code execution, makes model.json + spec.json; the worker (facadeWorker.js) checks them and saves
// them as a facade_models row - the same files the app's viewer (alclad-budget1 src/facade/) draws.
//
// What differs from Desktop, and is said in the system prompt: no browser and no artifact page (the app has the viewer),
// the library is read live with a tool (not copied through Settings), Claude LOOKS at sheets through a tool (the
// container has no PyMuPDF and Claude can't see pictures its code makes), and nobody answers questions mid-run.
import { PANEL_BETAS, CODE_TOOL, outputGroups } from "./panelRun.js";

export const FACADE_MODEL = () => process.env.FACADE_MODEL || "claude-opus-5-5";
export const FACADE_EFFORT = () => process.env.FACADE_EFFORT || "high";
export const FACADE_MAX_CALLS = 250;         // rounds in one run before it is called stuck (render checks add rounds)
export const FACADE_LEASE_MS = 10 * 60 * 1000;
export const FACADE_MAX_FIXES = 3;           // times it is sent back to fix files the app refuses

export const LOOK_TOOL = {
  name: "look_at_sheet",
  description: "LOOK at a page of one of the tender PDFs (or one of the photos), the way you would open it on screen. Returns the page as a document you can see and read. To zoom, give region = [left, top, right, bottom] as fractions 0-1 of the sheet AS SHOWN (rotation applied), measured from its top-left: [0.5, 0.2, 0.8, 0.5] is the middle-right part. A zoom is the vector drawing cut to that region, so small text and dimension strings become readable - zoom in on a view rather than squinting at the whole sheet. The answer also gives the sheet's paper size and the region's size on paper in mm, so a stated scale (1:100, 1:500) turns paper mm into real mm.",
  input_schema: {
    type: "object",
    properties: {
      file: { type: "string", description: "The file's name as the file list gives it." },
      page: { type: "integer", description: "Page number, 1 = the first page. Photos have one page." },
      region: { type: "array", items: { type: "number" }, description: "Optional zoom: [left, top, right, bottom], fractions of the sheet as shown, from its top-left." },
    },
    required: ["file", "page"],
  },
};

export const LIBRARY_TOOL = {
  name: "read_product_library",
  description: "Read alclad.app's product library LIVE (Company Settings and the Window Material Takeoff settings): glass types with supplier, category and $/m2; cladding types (class, thickness, supplier, rate); colours; frame series; door frames; materials; fin make-ups; window and assembly suites. This is what 'our options' come from in Specified vs ours - never invent an option that isn't here (an option you'd suggest that isn't in the library is a gap, said so). section narrows it; 'all' gives everything.",
  input_schema: {
    type: "object",
    properties: { section: { type: "string", enum: ["all", "glass", "cladding", "colours", "frames", "suites", "other"] } },
    required: ["section"],
  },
};

/* THE CONTAINER TAKES AT MOST 16 NEW FILES PER REQUEST (the API: "Cannot add more than 16 files to a session at once" -
   the first 7874 run, 11 Dec 2026, put all 77 tender files in the first message). Claude LOOKS at sheets through
   look_at_sheet, which needs nothing in the container; a file goes into the container only when Claude asks, to run
   code over it, at most OPEN_MAX per call. */
export const OPEN_MAX = 12;
export const OPEN_TOOL = {
  name: "open_in_container",
  description: `Put tender files into your code container so your code can read them (pdfplumber / pypdf words and vectors, openpyxl, python-docx). The files are NOT in the container until you do this - looking at a sheet doesn't need it (use look_at_sheet). Up to ${OPEN_MAX} files per call; they are there from your next code command on, under the names the file list gives.`,
  input_schema: { type: "object", properties: { files: { type: "array", items: { type: "string" }, description: "File names as the file list gives them." } }, required: ["files"] },
};

/* LOOKING AT ITS OWN MODEL (Jed 11 Dec 2026, after the 7874 dev model came out flat beside Nathan's: "We must get it
   to the same accuracy and render"). Claude renders views with facade_app.Model.render into $OUTPUT_DIR (preview-*.png)
   and the worker hands the pictures back, so it can check the model the way Nathan does in Desktop. */
export const RENDER_TOOL = {
  name: "look_at_render",
  description: "LOOK at renders of your own model. First save them with facade_app's Model.render(spec, name, eye, target) in a code command (it writes $OUTPUT_DIR/preview-<name>.png); then, in a step of its own, call this with those names (up to 4). You get the pictures back to compare with the sheets (look_at_sheet the matching elevation) - fix what doesn't read as the building and render again.",
  input_schema: { type: "object", properties: { names: { type: "array", items: { type: "string" }, description: "Render names as you gave them to Model.render, e.g. [\"office1-east\", \"3d\"]." } }, required: ["names"] },
};

export const FACADE_TOOLS = [CODE_TOOL, LOOK_TOOL, OPEN_TOOL, RENDER_TOOL, LIBRARY_TOOL];

export function facadeSystem({ project, run, today = "" } = {}) {
  return [
    "You are Alclad's façade model agent. You build a 3D TENDER SCOPE MODEL of a building's façade from its tender documents, with the facade-3d-model skill - Nathan's skill, the one he uses in Claude Desktop. Read SKILL.md and follow ROUTE B (references/tender-route.md) exactly, with the differences below. Route A (shop drawings) is not for this.",
    `The job: ${project ? `"${project.name}"` : "(not named)"} in alclad.app.${today ? ` Today is ${today}.` : ""}`,
    "",
    "THE STANDARD: the model must read as the building - an estimator who knows the drawings recognises every office, arch, louvre bank, screen and entry from the renders, and the m2 are right. Nathan's Desktop models are the bar: curved arches and haunches drawn as curves, louvres as real blades standing off the face on brackets, glazing with its mullions, transoms and spandrel bands, fascia and parapet bands, soffits, entry boxes with their door frames, slat screens as slats, every office complete on every face. A flat slab where the drawing shows an arch, a solid wall where it shows slats, or a blur where it shows blades is a mistake to fix, not an approximation. Use facade_app's shapes for these (portal, arc_band, louvre_bank, band, frame, extrude).",
    "CHECK IT BY EYE, AS NATHAN DOES: after building each office (or each face of a simple building), render it from the matching elevation direction and a 3D view, look at the renders with look_at_render, look at the same elevation on the sheet with look_at_sheet, and fix what differs (shapes, missing parts, proportions, colours). Repeat until it matches. Before saving, render the whole building (3D plus each named elevation) and check once more. Spend the effort here - it is what the estimators see.",
    "",
    "WHAT'S DIFFERENT IN THE APP (these override the skill where they disagree):",
    "1. NO PAGE TO PUBLISH. The app has its own 3D viewer. Your deliverable is TWO FILES - model.json and spec.json - saved to $OUTPUT_DIR. Don't fill tender-template.html and don't publish anything. Use it only to see what SPEC / LIB / LIBCAT / FIN / VIEWS meant: in the app they all go into spec.json.",
    "2. Build both files with facade_app.py (uploaded into your container beside the tender files, with app-format.md describing the two files - read both first). It makes the element and mesh records, and write_model / write_spec run the app's own checks: if they raise, fix what they list. Files that fail the app's checks are refused and you'll be sent back to fix them.",
    "3. LOOKING AT SHEETS: use look_at_sheet - whole pages to find your way, then ZOOM into views, dimension strings, schedules and title blocks. You can't see pictures your code makes. Your code CAN read the PDFs' words and vectors with pdfplumber / pypdf (installed; PyMuPDF and ifcopenshell are NOT, and there's no internet for pip) - use that to calibrate scale from grid bubbles and level lines and to read polygon coordinates, as the skill's pdf_* scripts do (port their method to pdfplumber; don't try to run them).",
    "4. THE LIBRARY: read_product_library gives the live library - don't snapshot Settings through a browser. spec.snapshot = \"alclad.app library, read live <date>\".",
    "5. THIS IS A CONVERSATION, AS IN CLAUDE DESKTOP (Jed 11 Dec 2026). Estimators talk to you in this chat; their messages start with [their name]. Your turn ends when you reply, and they answer in their own time. ASK BEFORE GUESSING, as the skill asks Nathan: at the start, once you've found the newest issue and read the RFT, if there are things only a person can tell you that change the model (which scheme is current, what we're pricing, a conflict you can't resolve from the documents), ask them - a few at a time, plainly - and end your turn. Smaller calls you make yourself and list in spec.queries. If they say go ahead or don't wait, proceed on your stated assumptions.",
    "6. AN IFC IN THE FILES: the app can't open IFC files yet (that's the next phase). If there is one, say so in the first query and build from the 2D sheets.",
    "7. MODEL EVERYTHING THAT IS DRAWN - SCOPE IS DECIDED ON THE MODEL, NOT BY LEAVING THINGS OUT (Jed 11 Dec 2026: \"normally we would at least model it all, model the internals as well, because we want a visual of these to scope and price\"). Internal windows, glazed partitions, internal aluminium-framed doors and windows, balustrades, canopies, screens - if the drawings show it and it could be glazing, aluminium or cladding work, model it as its own element under its own kind (e.g. int for internal glazing and doors). Where you doubt it's ours, still model it, and say so in its flag and in spec.queries. Never drop an item because its scope is unclear.",
    "8. WHEN THE DOCUMENTS DISAGREE, MODEL WHAT IS DRAWN (Nathan's skill: the drawings are the contract documents; Jed 11 Dec 2026, 7874 screens modelled at the spec's 2.1 m though drawn ~2.45 m). Size elements from the drawings (elevations, plans, sections); a different figure in the spec, PPR or schedule goes in the element's flag and spec.queries, with both numbers and their sources. Never size from the spec over a drawn dimension.",
    "9. ONE PIECE OF SURFACE, ONE ELEMENT. Where elements meet (an entry box against a portal frame, a soffit under a cantilever, a return at a corner) each m2 belongs to one element only - split at the junction, don't let two elements cover the same face. Before saving, check each office's or face's panel and glazing area against the face it sits on.",
    "10. Every element has a ref (the sheet and view it came from) and says 'scaled' when it is scaled not dimensioned. Where two sheets disagree, show both in the note and flag it - don't silently pick one.",
    "",
    `THE FILES: the first message lists the tender files with page counts and sheet sizes. Look at them with look_at_sheet; put a file in your code container with open_in_container only when your code needs to read it (at most ${OPEN_MAX} per call). Call look_at_sheet, look_at_render, open_in_container and read_product_library in a step of their own - never in the same step as a code command (the command can't run while the app answers). Find the newest issue first - folders often hold several issues and other trades' documents (civil, structural, hydraulic) you only need for context.`,
    "",
    "SAVING: copy model.json and spec.json into $OUTPUT_DIR in the same code-execution command that writes them (write_model / write_spec write there by default). Each time you save both, the app stores a NEW VERSION of the model (earlier versions stay). Keep your whole build in ONE script, build_model.py, and save a copy of it to $OUTPUT_DIR whenever you save the model - if your code container is lost it comes back from that copy. Renders (preview-*.png) also go to $OUTPUT_DIR. Save nothing else there.",
    "WHEN YOU DELIVER A MODEL: your reply is the skill's reconciliation note for a tender model - plain text, one line each, only what changes pricing (m2 by package and counts, schedule vs drawn, sheet conflicts, spec conflicts, items outside the RFT, what was scaled). No headings, no narrative.",
    "AFTER THAT, CORRECTIONS COME IN THE CHAT (\"the Office 4 arch is wrong, see SK.12\", \"add the internal doors\", \"screens are 2.45 m\"): say back briefly what you'll change, change it in build_model.py, check the renders again, save a new version, and say what changed and how the m2 moved. If a message is only a question, answer it without saving. Write like a person in a chat - short and plain.",
  ].join("\n");
}

const kb = (n) => (n == null ? "?" : n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`);

/* The first message: the files (name, size, pages and sheet sizes for a PDF), each uploaded into the container, plus
   the app's own two helper files. files: [{name, bytes, mime, pages?: [{w_mm,h_mm,rot}], file_id}] */
export function firstTurn(files, helperIds = []) {
  const blocks = [];
  for (const id of helperIds) blocks.push({ type: "container_upload", file_id: id });
  const sizes = (pages) => {
    const c = new Map();
    for (const p of pages || []) { const k = `${p.w_mm}x${p.h_mm}`; c.set(k, (c.get(k) || 0) + 1); }
    return [...c].map(([k, n]) => (c.size > 1 ? `${n} at ${k} mm` : `${k} mm`)).join(", ");
  };
  const lines = files.map((f) => `- ${f.name} | ${kb(f.bytes)}${f.pages ? ` | ${f.pages.length} page${f.pages.length === 1 ? "" : "s"}, ${sizes(f.pages)}` : ""}${f.skipped ? ` | NOT uploaded: ${f.skipped}` : ""}`);
  blocks.push({ type: "text", text: `Build the façade scope model from these tender files (${files.length}):\n${lines.join("\n")}\n\nfacade_app.py and app-format.md are in your container. The tender files are NOT in it yet: look at them with look_at_sheet, and use open_in_container (up to ${OPEN_MAX} at a time) for the ones you want your code to read.` });
  return [{ role: "user", content: blocks }];
}

export function facadeRequest({ messages, containerId, skillId, system, model = FACADE_MODEL(), effort = FACADE_EFFORT() }) {
  return {
    model, max_tokens: 64000, betas: PANEL_BETAS, system,
    thinking: { type: "adaptive" },
    output_config: { effort },
    cache_control: { type: "ephemeral" },        // the run re-sends a long history every round - read it from cache
    container: { ...(containerId ? { id: containerId } : {}), skills: [{ type: "custom", skill_id: skillId, version: "latest" }] },
    tools: FACADE_TOOLS,
    messages,
  };
}

// the library, trimmed to what a spec match needs (no ids, no internal settings)
export function libraryText(org = {}, wto = {}, section = "all", asOf = "") {
  const pick = (list, keys) => (Array.isArray(list) ? list : []).map((x) => Object.fromEntries(keys.filter((k) => x[k] !== undefined && x[k] !== "" && x[k] !== null).map((k) => [k, x[k]])));
  const parts = {
    glass: { glass_types: pick(org.glass, ["name", "code", "category", "supplier", "rate"]), glass_categories: pick(org.glassCategories, ["name"]) },
    cladding: { cladding_types: pick(org.cladding, ["name", "cls", "thk", "supplier", "rate", "code"]), infill_materials: pick(org.materials, ["name"]) },
    colours: { colours: pick(org.colours, ["name", "code", "hex", "brand", "range", "finish"]) },
    frames: { frame_series: pick(org.frameSeries, ["name", "supplier"]), door_frames: pick(org.doorFrames, ["name", "supplier"]) },
    suites: { window_suites: pick(wto.suites, ["name", "sup"]), assembly_suites: pick(wto.assemblySuites, ["name", "cls", "kind", "sup"]), fin_assemblies: pick(wto.finAssemblies, ["name", "sup"]) },
    other: { fin_makeups: pick(org.finMakeups, ["name"]), suppliers: pick(org.suppliers, ["name"]) },
  };
  const want = section === "all" || !parts[section] ? parts : { [section]: parts[section] };
  const body = Object.assign({}, ...Object.values(want));
  return `alclad.app product library, read live${asOf ? ` ${asOf}` : ""}. Rates are $ per m2 (glass, cladding) where given.\n` + JSON.stringify(body);
}

/* THE APP'S CHECKS on the two files - the same rules as alclad-budget1 src/facade/facadeModel.js parseModel / parseSpec
   (keep them in step), plus that every element has geometry and every code is in the spec. Returns { els, meshes,
   spec, problems: [...] }. */
export function checkFiles(modelText, specText) {
  const problems = [];
  let rec = null, spec = null;
  try { rec = JSON.parse(modelText); } catch (e) { problems.push("model.json is not valid JSON: " + e.message); }
  try { spec = JSON.parse(specText); } catch (e) { problems.push("spec.json is not valid JSON: " + e.message); }
  if (rec && !Array.isArray(rec)) { problems.push("model.json must be an array of records"); rec = null; }
  if (spec && (typeof spec !== "object" || Array.isArray(spec))) { problems.push("spec.json must be an object"); spec = null; }
  const els = [], meshes = [];
  for (const r of rec || []) {
    if (!r || typeof r !== "object") continue;
    if (r.k === "el") { if (!r.id || !r.kind) problems.push("an element record needs id and kind"); else els.push(r); }
    else if (r.k === "m") {
      if (!Array.isArray(r.v) || !Array.isArray(r.f) || r.v.length % 3 || r.f.length % 3) problems.push(`a mesh of ${r.el || "context"} needs v and f in threes`);
      else meshes.push(r);
    }
  }
  const ids = new Set(els.map((e) => e.id));
  if (rec && ids.size !== els.length) problems.push("two elements share an id");
  if (rec && !els.length) problems.push("model.json has no elements");
  const orphans = meshes.filter((m) => m.el && !ids.has(m.el)).length;
  if (orphans) problems.push(`${orphans} mesh record(s) belong to elements that don't exist`);
  const withGeo = new Set(meshes.map((m) => m.el).filter(Boolean));
  const bare = els.filter((e) => !withGeo.has(e.id)).map((e) => e.id);
  if (bare.length) problems.push(`no geometry for: ${bare.slice(0, 20).join(", ")}${bare.length > 20 ? "…" : ""}`);
  if (spec) {
    for (const k of ["title", "kinds", "cats", "spec"]) if (!spec[k] || (typeof spec[k] === "object" && !Object.keys(spec[k]).length)) problems.push(`spec.${k} is missing`);
    const kinds = spec.kinds || {}, cats = spec.cats || {}, codes = spec.spec || {};
    const badKind = [...new Set(els.map((e) => e.kind).filter((k) => !kinds[k]))];
    if (badKind.length) problems.push(`kinds not in spec.kinds: ${badKind.join(", ")}`);
    const badCode = [...new Set(els.flatMap((e) => (Array.isArray(e.codes) ? e.codes : [])).filter((c) => !codes[c]))];
    if (badCode.length) problems.push(`codes not in spec.spec: ${badCode.join(", ")}`);
    const badCat = [...new Set(meshes.map((m) => m.cat).filter((c) => !cats[c]))];
    if (badCat.length) problems.push(`mesh categories not in spec.cats: ${badCat.join(", ")}`);
  }
  return { els, meshes, spec, problems };
}

// the files saved this run, newest last: Files API ids
export const runFileIds = (messages) => [...new Set(outputGroups(messages).flat())];

// its closing words: the text of the last assistant message that has any
export function closingText(messages) {
  for (let i = (messages || []).length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || m.role !== "assistant" || !Array.isArray(m.content)) continue;
    const t = m.content.filter((b) => b && b.type === "text").map((b) => b.text).join("\n").trim();
    if (t) return t;
  }
  return "";
}

// what it is doing now, for the app's status line
export function progressOf(content) {
  for (const b of [...(content || [])].reverse()) {
    if (!b) continue;
    if (b.type === "tool_use" && b.name === "look_at_sheet") return `Looking at ${String((b.input && b.input.file) || "a sheet").slice(0, 120)}, page ${(b.input && b.input.page) || 1}${b.input && b.input.region ? " (zoomed)" : ""}`;
    if (b.type === "tool_use" && b.name === "read_product_library") return "Reading the product library";
    if (b.type === "tool_use" && b.name === "look_at_render") return `Checking its renders (${((b.input && b.input.names) || []).join(", ").slice(0, 120)})`;
    if (b.type === "tool_use" && b.name === "open_in_container") return `Opening ${((b.input && b.input.files) || []).length} file(s) for its scripts`;
    if (b.type === "server_tool_use") {
      const cmd = String((b.input && (b.input.command || b.input.code || b.input.path)) || "");
      if (/write_model|write_spec|OUTPUT_DIR/.test(cmd)) return "Writing model.json and spec.json";
      if (/SKILL\.md|tender-route|references/.test(cmd)) return "Reading the skill";
      if (/pdfplumber|pypdf/.test(cmd)) return "Reading the drawings' text and lines";
      return "Working on it";
    }
  }
  return "Thinking";
}
