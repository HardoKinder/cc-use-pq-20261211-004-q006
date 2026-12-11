import assert from "node:assert/strict";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { issue, preview, trace, verify } from "../src/report/ledger.js";
import { compare } from "../src/report/compare.js";
import { confirmed, fixture, session, terms } from "./fixtures.js";

test("period split and original receipts match a bytewise execution", async t => {
  const f = await fixture();
  t.after(f.close);
  const path = f.path("archive.json");
  const both = await issue({ ...f.input, width: 1 }, 101, path);
  const results = both.ledger.ledger.filter(value => value.used);
  assert.deepEqual(results.map(row => [row.period, row.site, row.used, row.personMinutes]), [
    ["Winter", "Ice", 15, 105], ["Spring", "Hall", 26, 260], ["Spring", "Hill", 24, 216], ["Spring", "Ice", 10, 70],
  ]);
  assert.equal((await verify(f.input, path)).proof, both.proof);
  const evidence = await trace(path, f.input.capture, "Sled");
  assert.deepEqual(evidence.evidence.map(value => JSON.parse(Buffer.from(value.original, "base64").toString())), [
    f.sled, f.sledProof,
  ]);
  await assert.rejects(() => issue(f.input, 101, path), /EEXIST/);
});

test("an accepted transfer needs the new independent observer and keeps the older period reproducible", async t => {
  const f = await fixture();
  t.after(f.close);
  const action = { type: "move", key: "ShiftSled", received: 100, toSite: "Hill", session: "Sled", supersedes: 1 };
  const finalProof = confirmed("Sled", "AfterMove", 104, 2);
  await f.wire("north.wire", [f.sled, f.walk, action]);
  await f.wire("hill.wire", [f.walkProof, finalProof]);
  const initial = f.path("original.json"), after = f.path("revised.json");
  await issue(f.input, 99, initial);
  const intermediate = await preview(f.input, 101);
  assert.deepEqual(intermediate.sessions.find(row => row.id === "Sled")?.observations, []);
  assert.equal(intermediate.sessions.find(row => row.id === "Sled")?.state, "awaiting");
  const next = await issue(f.input, 106, after);
  const sled = next.ledger.sessions.find(row => row.id === "Sled")!;
  assert.equal(sled.revision, 2);
  assert.equal(sled.site, "Hill");
  assert.equal(sled.state, "confirmed");
  const movements = await compare(initial, after);
  assert.equal(movements.changes.find(row => row.id === "Sled")?.to?.site, "Hill");
  assert.equal((await trace(after, f.input.capture, "Sled")).evidence.length, 3);
  assert.equal((await verify(f.input, initial)).verified, true);
});

test("only the jointly occupied portion becomes disputed", async t => {
  const f = await fixture();
  t.after(f.close);
  const added = session("Added", "Ice", "Tour", 4, 55, 60);
  await f.wire("north.wire", [f.sled, f.walk, added]);
  await f.wire("ice.wire", [f.sledProof, confirmed("Added", "NewCheck", 65)]);
  const report = await preview(f.input, 101);
  const winter = report.ledger.find(row => row.period === "Winter" && row.site === "Ice")!;
  const spring = report.ledger.find(row => row.period === "Spring" && row.site === "Ice")!;
  assert.deepEqual([winter.used, winter.disputed, winter.personMinutes], [10, 5, 70]);
  assert.deepEqual(winter.use, [
    { from: 45, to: 55, sessions: ["Sled"], count: 7, stage: "use" },
    { from: 55, to: 60, sessions: ["Added", "Sled"], count: 0, stage: "overlap" },
  ]);
  assert.equal(spring.used, 10);
});

test("old confirmations, outsider corrections and after-cancel evidence are excluded", async t => {
  const f = await fixture();
  t.after(f.close);
  const unauthorized = { type: "move", key: "Foreign", received: 101, toSite: "Hill", session: "Sled", supersedes: 1 };
  const cancel = { type: "cancel", key: "SignedCancel", received: 102, session: "Sled", revision: 1 };
  await f.wire("hall.wire", [f.hall, unauthorized]);
  await f.wire("north.wire", [f.sled, f.walk, cancel]);
  await f.wire("ice.wire", [f.sledProof, confirmed("Sled", "Post", 104), confirmed("Sled", "Prior", 65)]);
  const report = await preview(f.input, 106);
  assert.equal(report.sessions.find(row => row.id === "Sled")?.state, "canceled");
  assert.deepEqual(report.findings.filter(row => row.session === "Sled").map(row => row.issue).sort(),
    ["after_cancel", "foreign_source", "prior_revision"]);
  assert.equal(report.sessions.find(row => row.id === "HallTour")?.state, "confirmed");
});

test("same event retransmission counts once, opposing same-minute observers do not", async t => {
  const f = await fixture();
  t.after(f.close);
  await f.wire("ice.wire", [f.sledProof, f.sledProof, confirmed("Sled", "Opposed", 77, 1, "unused")]);
  const report = await preview(f.input, 101);
  assert.equal(report.sessions.find(row => row.id === "Sled")?.state, "disputed");
  assert.equal(report.findings.filter(row => row.issue === "repeated_event").length, 1);
  assert.equal(report.ledger.find(row => row.period === "Winter" && row.site === "Ice")!.used, 0);
  assert.equal(report.ledger.find(row => row.period === "Spring" && row.site === "Hall")!.used, 26);
});

test("unknown seasonal time remains unaccounted and original bytes cannot be exchanged", async t => {
  const f = await fixture();
  t.after(f.close);
  const config = terms();
  config.periods[0].to = 50;
  await f.json("terms.json", config);
  const path = f.path("report.json");
  const archive = await issue(f.input, 101, path);
  assert.deepEqual(archive.ledger.unaccounted, [{ session: "Sled", minutes: 10 }]);
  await appendFile(f.path("north.wire"), "{}");
  await assert.rejects(() => verify(f.input, path), /do not reproduce/);
  await assert.rejects(() => trace(path, f.input.capture, "Sled"), /not the archived capture/);
});

test("a partial declaration is retained in issues without winning an independent slot", async t => {
  const f = await fixture();
  t.after(f.close);
  const old = await readFile(f.path("north.wire"));
  const unfinished = Buffer.from('{"type":"move","key":"Partial"');
  await writeFile(f.path("north.wire"), Buffer.concat([old, unfinished]));
  const report = await preview({ ...f.input, width: 1 }, 101);
  assert.deepEqual(report.problems, [{ origin: { source: "Facilities", start: old.length,
    end: old.length + unfinished.length }, reason: "unfinished" }]);
  assert.equal(report.sessions.find(row => row.id === "Sled")?.site, "Ice");
});
