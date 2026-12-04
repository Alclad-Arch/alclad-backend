// Reva's Salesforce feed — query building. Run with: npm test
//
// The feed is answered by the SERVICE ACCOUNT, which sees the whole org, so what reaches SOQL
// matters: only validated Salesforce ids, only fixed field lists.
import assert from "node:assert/strict";
import test from "node:test";
import { cleanIds, buildReviewQueries, buildPriorQueries, shapeRecord, budgetOpportunities, MAX_OPPS, TEXT_MAX } from "./oppReview.js";

const A = "0065g00000AbCdEAAZ", B = "0065g00000XyZwvAAA";

test("only real Salesforce ids get through — anything else is dropped, never quoted", () => {
  assert.deepEqual(cleanIds([A, ` ${B} `, "x' OR Id != '", "", null, "0065g0000", A]), [A, B]);
});

test("capped, so a job can't fan out into dozens of deals", () => {
  const many = Array.from({ length: 20 }, (_, i) => "0065g00000AbCd" + String(i).padStart(4, "0"));
  assert.equal(cleanIds(many).length, MAX_OPPS);
});

test("no ids, no query", () => {
  assert.equal(buildReviewQueries([]), null);
  assert.equal(buildReviewQueries(["not an id"]), null);
  assert.equal(buildPriorQueries([], []), null);
});

test("the three reads are on exactly the budget's opportunities", () => {
  const q = buildReviewQueries([A, B]);
  assert.deepEqual(q.ids, [A, B]);
  for (const s of [...q.opportunity, ...q.tasks, ...q.emails]) assert.match(s, new RegExp(`IN \\('${A}', '${B}'\\)`));
  assert.match(q.opportunity[0], /^SELECT .*Description_Rich__c.* FROM Opportunity WHERE Id IN/);
  assert.match(q.tasks[0], /FROM Task WHERE WhatId IN .* ORDER BY CreatedDate DESC LIMIT \d+$/);
  assert.match(q.emails[0], /FROM EmailMessage WHERE RelatedToId IN/);
});

test("richest field set first, then plainer ones — one unreadable custom field must not cost the whole read", () => {
  const q = buildReviewQueries([A]);
  assert.ok(q.opportunity.length >= 2 && q.opportunity.at(-1).includes("Id, Name"));
  assert.ok(!q.opportunity.at(-1).includes("__c"), "the last opportunity set has no custom fields");
});

test("prior opportunities: same account, excluding this job's own", () => {
  const p = buildPriorQueries(["0015g00000AcCoUAAA"], [A]);
  assert.match(p[0], /WHERE AccountId IN \('0015g00000AcCoUAAA'\) AND Id NOT IN \('0065g00000AbCdEAAZ'\) ORDER BY CloseDate DESC/);
  assert.ok(!/NOT IN/.test(buildPriorQueries(["0015g00000AcCoUAAA"], [])[0]));
});

test("records come back as plain JSON: no attributes, relations flattened, HTML stripped, long text trimmed", () => {
  const r = shapeRecord({
    attributes: { type: "Opportunity" }, Id: A, Account: { attributes: {}, Name: "Hansen Yuncken" }, Owner: null,
    Description_Rich__c: "<p>Supply &amp; install</p><p>Excl. spotting</p>", TextBody: "x".repeat(TEXT_MAX + 50), Amount: 125000,
  });
  assert.equal(r.attributes, undefined);
  assert.equal(r.Account, "Hansen Yuncken");
  assert.equal(r.Owner, null);
  assert.equal(r.Description_Rich__c.trim(), "Supply & install\nExcl. spotting");
  assert.ok(r.TextBody.endsWith("…(trimmed)") && r.TextBody.length < TEXT_MAX + 20);
  assert.equal(r.Amount, 125000);
});

// ── which opportunities a budget answers to: the app's three places (Jed 2026-10-29) ──────────
const C = "0065g00000ClAdDAAA";
test("the hub job's packages, with their scopes", () => {
  const r = budgetOpportunities({ hubId: "h1", hubPackages: [{ scope: "Glazing", sf_opportunity_id: A, sf_opportunity_number: "7279" }, { scope: "Cladding", sf_opportunity_id: B, sf_opportunity_number: "7282" }] });
  assert.deepEqual(r.packages.map((p) => [p.scope, p.id, p.number, p.source]), [["Glazing", A, "7279", "hub"], ["Cladding", B, "7282", "hub"]]);
  assert.equal(r.reason, undefined);
});
test("a budget with NO hub link still finds the opportunity stamped on it (Reva's Power St budget)", () => {
  const r = budgetOpportunities({ hubId: null, budgetOpp: { id: A, number: "7701", name: "MAB" } });
  assert.deepEqual(r.packages.map((p) => [p.id, p.source]), [[A, "budget"]]);
});
test("…or the one on its takeoff", () => {
  assert.deepEqual(budgetOpportunities({ takeoffOpp: { id: C, number: "7702" } }).packages.map((p) => [p.id, p.source]), [[C, "takeoff"]]);
});
test("the same deal in two places counts once — the hub's wins", () => {
  const r = budgetOpportunities({ hubId: "h1", hubPackages: [{ scope: "Glazing", sf_opportunity_id: A }], budgetOpp: { id: A }, takeoffOpp: { id: A } });
  assert.equal(r.packages.length, 1);
  assert.equal(r.packages[0].source, "hub");
});
test("⚠ a stamp that isn't a Salesforce id is ignored, never quoted into SOQL", () => {
  assert.equal(budgetOpportunities({ budgetOpp: { id: "x' OR Id != '" } }).packages.length, 0);
});
test("nothing anywhere: a reason that says where it looked", () => {
  assert.match(budgetOpportunities({}).reason, /isn't linked to a job on the Projects hub \(directly or through its takeoff\)/);
  assert.match(budgetOpportunities({ hubId: "h1" }).reason, /its hub job's packages have none/);
});

// Scott AI asks by TAKEOFF (2026-10-29): same places, worded for the takeoff when there is nothing
test("takeoff subject: nothing linked says so about the takeoff, not a budget", () => {
  const none = budgetOpportunities({ hubId: null, subject: "takeoff" });
  assert.equal(none.packages.length, 0);
  assert.match(none.reason, /linked to this takeoff: it isn't linked to a job on the Projects hub/);
  assert.match(budgetOpportunities({ hubId: "h1", subject: "takeoff" }).reason, /this takeoff: its hub job's packages have none/);
  assert.match(budgetOpportunities({ hubId: null }).reason, /linked to this budget/);   // the budget form is unchanged
});
test("takeoff subject: a budget built from it counts, as does its own stamp", () => {
  const A = "006Ab00000ABCDEFGH", C = "006Ab00000ZZZZZZZZ";
  const r = budgetOpportunities({ subject: "takeoff", budgetOpp: { id: A, number: "7701" }, takeoffOpp: { id: C } });
  assert.deepEqual(r.packages.map((p) => [p.id, p.source]), [[A, "budget"], [C, "takeoff"]]);
});

// ── files on the deals (Jed 2026-12-04: the builder's BOQ is usually an attachment) ──────────────────
import { buildFileQueries, shapeFiles, filePath, FILE_LIMIT } from "./oppReview.js";
const OPP = "0065g00000AbCdEAAA", EML = "02s5g00000XyZ12AAA";
test("file queries: Files and Attachments, on the opps and their emails, ids validated", () => {
  const q = buildFileQueries([OPP, EML, "x' OR Id != '", OPP, ""]);
  assert.deepEqual(q.ids, [OPP, EML]);
  assert.ok(q.content[0].endsWith(`FROM ContentDocumentLink WHERE LinkedEntityId IN ('${OPP}', '${EML}') LIMIT ${FILE_LIMIT}`), q.content[0]);
  assert.match(q.attachments[0], /FROM Attachment WHERE ParentId IN \('0065g00000AbCdEAAA', '02s5g00000XyZ12AAA'\)/);
  assert.doesNotMatch(q.content[0] + q.attachments[0], /OR Id/);
  assert.equal(buildFileQueries([]), null);
  assert.equal(buildFileQueries(["nope"]), null);
});
const CD = (id, parent, title, ext, at, ver = "0685g00000VvVvVAAA") => ({ ContentDocumentId: id, LinkedEntityId: parent,
  ContentDocument: { Title: title, FileExtension: ext, ContentSize: 2048, LatestPublishedVersionId: ver, CreatedDate: at } });
test("files: one list, newest first, saying whether each hangs off the opportunity or an email", () => {
  const files = shapeFiles(
    [CD("0695g00000AAAAAAAA", OPP, "Builder BOQ", "xlsx", "2026-11-02T00:00:00Z"), CD("0695g00000BBBBBBBB", EML, "Scope", "pdf", "2026-11-20T00:00:00Z"),
     CD("0695g00000AAAAAAAA", EML, "Builder BOQ", "xlsx", "2026-11-02T00:00:00Z")],
    [{ Id: "00P5g00000CCCCCCCC", ParentId: EML, Name: "Addendum 2.PDF", BodyLength: 99, CreatedDate: "2026-11-10T00:00:00Z" }],
    [OPP], [{ Id: EML, Subject: "RE: Tender – glazing scope" }]);
  assert.deepEqual(files.map((f) => f.name), ["Scope.pdf", "Addendum 2.PDF", "Builder BOQ.xlsx"]);
  assert.equal(files.length, 3, "a file linked to both the opp and an email is listed once");
  const boq = files.find((f) => f.ext === "xlsx");
  assert.equal(boq.on, "opportunity");
  const add = files.find((f) => f.kind === "attachment");
  assert.equal(add.on, "email"); assert.equal(add.emailSubject, "RE: Tender – glazing scope"); assert.equal(add.ext, "pdf");
});
test("download: only a LISTED file, by its own path; an id the caller made up is refused", () => {
  const files = shapeFiles([CD("0695g00000AAAAAAAA", OPP, "BOQ", "xlsx", "2026-11-02T00:00:00Z")],
    [{ Id: "00P5g00000CCCCCCCC", ParentId: OPP, Name: "a.pdf", BodyLength: 1, CreatedDate: "2026-11-01T00:00:00Z" }], [OPP], []);
  assert.equal(filePath(files, "0695g00000AAAAAAAA").path, "/services/data/v60.0/sobjects/ContentVersion/0685g00000VvVvVAAA/VersionData");
  assert.equal(filePath(files, "00P5g00000CCCCCCCC").path, "/services/data/v60.0/sobjects/Attachment/00P5g00000CCCCCCCC/Body");
  assert.equal(filePath(files, "0695g00000ZZZZZZZZ"), null);
  assert.equal(filePath(files, "../../query?q=SELECT"), null);
  assert.equal(filePath([], ""), null);
});

// ── an Account that is Alclad itself (Jed 2026-12-04: 17 of Scott's runs, 5 of Reva's) ────────────────────────────
import { priorAccounts, isOwnAccount } from "./oppReview.js";
test("Alclad as the Account: its prior opportunities are left out, and the feed says why", () => {
  assert.ok(isOwnAccount("Alclad Architectural") && isOwnAccount("ALCLAD AUS PTY LTD") && !isOwnAccount("Hacer Group") && !isOwnAccount(""));
  const own = priorAccounts([{ AccountId: "001A", Account: "Alclad Architectural" }, { AccountId: "001A", Account: "Alclad Architectural" }]);
  assert.deepEqual(own.accounts, []);
  assert.equal(own.ownAccount, true);
  assert.match(own.note, /is Alclad itself.*Find the builder in the emails or tasks/);
  const mixed = priorAccounts([{ AccountId: "001A", Account: "Alclad Architectural" }, { AccountId: "001B", Account: "Hacer Group" }]);
  assert.deepEqual(mixed.accounts, ["001B"], "the builder's account is still read");
  assert.match(mixed.note, /one of these opportunities/);
  const normal = priorAccounts([{ AccountId: "001B", Account: "Hacer Group" }, { AccountId: "001C", Account: "Kane" }, { Account: "No id" }]);
  assert.deepEqual(normal.accounts, ["001B", "001C"]);
  assert.equal(normal.note, null);
});
