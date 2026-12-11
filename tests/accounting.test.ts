import assert from "node:assert/strict";
import { test } from "node:test";
import { issue } from "../src/report/ledger.js";
import { capacity, saveCapacity, verifyCapacity } from "../src/report/capacity.js";
import { issueCounter, reconcile, verifyCounter } from "../src/report/reconcile.js";
import { assess, issueAssessment, verifyAssessment } from "../src/report/targets.js";
import { issueSettlement, matchInvoice, settlement, verifySettlement } from "../src/report/settlement.js";
import { confirmed, fixture, session } from "./fixtures.js";

test("occupied person-minute reconciliation checks actual overlap, date and conflicting intervals", async t => {
  const f = await fixture();
  t.after(f.close);
  const extra = session("Extra", "Ice", "Tour", 4, 55, 60);
  await f.wire("north.wire", [f.sled, f.walk, extra]);
  await f.wire("ice.wire", [f.sledProof, confirmed("Extra", "NewCheck", 65)]);
  const file = f.path("archived.json");
  const snapshot = await issue(f.input, 101, file);
  const form = { format: "alpine-counter/1", ledger: snapshot.proof, tolerance: 1,
    counts: [
      { reference: "Correct", site: "Ice", period: "Winter", observedAt: 101, from: 47, to: 50, persons: 22 },
      { reference: "Different", site: "Ice", period: "Winter", observedAt: 102, from: 47, to: 50, persons: 24 },
      { reference: "Overlap", site: "Ice", period: "Winter", observedAt: 102, from: 51, to: 57, persons: 23 },
      { reference: "Next", site: "Ice", period: "Winter", observedAt: 105, from: 51, to: 55, persons: 28 },
      { reference: "Outside", site: "Ice", period: "Winter", observedAt: 103, from: 59, to: 61, persons: 3 },
    ] };
  const counter = f.path("counter.json"), receipt = f.path("audited.json");
  await f.json("counter.json", form);
  const signed = await issueCounter(file, counter, 103, receipt);
  assert.deepEqual(signed.report.reports.map(row => [row.reference, row.state]), [
    ["Correct", "matches"], ["Different", "difference"], ["Outside", "outside_period"], ["Overlap", "contested_minutes"],
  ]);
  assert.equal("expected" in signed.report.reports[0] && signed.report.reports[0].expected, 21);
  assert.equal((await verifyCounter(file, counter, receipt)).verified, true);
  assert.equal((await reconcile(file, counter, 106)).reports[2].reference, "Next");
  form.counts[0].persons = 29;
  await f.json("counter.json", form);
  await assert.rejects(() => verifyCounter(file, counter, receipt), /does not match/);
});

test("actual utilization excludes activity outside staffed windows or beyond them", async t => {
  const f = await fixture();
  t.after(f.close);
  const path = f.path("archive.json");
  await issue(f.input, 101, path);
  const rules = { format: "alpine-capacity/1", calendar: "MountainYear", registers: [
    { site: "Ice", period: "Winter", openings: [{ from: 40, to: 52, capacity: 7 }, { from: 54, to: 60, capacity: 6 }] },
    { site: "Hill", period: "Spring", openings: [{ from: 61, to: 100, capacity: 12 }] },
    { site: "Hall", period: "Spring", openings: [{ from: 58, to: 100, capacity: 20 }] },
  ] };
  const file = f.path("capacity.json"), saved = f.path("capacity-proof.json");
  await f.json("capacity.json", rules);
  const signed = await saveCapacity(path, file, saved);
  const [hall, hill, ice] = signed.review.records;
  assert.equal(hall.state, "outside_period");
  assert.equal(hill.state, "ready");
  assert.equal(hill.observed, 216);
  assert.equal(hill.allocated, 468);
  assert.deepEqual([ice.state, ice.observed, ice.allocated, ice.external, ice.excess], ["needs_review", 49, 120, 2, 6]);
  assert.deepEqual(ice.findings, [{ from: 54, to: 60, sessions: ["Sled"], state: "over_capacity" }]);
  assert.equal((await verifyCapacity(path, file, saved)).verified, true);
  rules.registers[0].openings[1].capacity = 7;
  await f.json("capacity.json", rules);
  assert.equal((await capacity(path, file)).records[2].observed, 91);
  await assert.rejects(() => verifyCapacity(path, file, saved), /differs/);
});

test("season goals check both duration and diversity with an independent contested budget", async t => {
  const f = await fixture();
  t.after(f.close);
  const report = f.path("audit.json");
  await issue(f.input, 101, report);
  const rules = { format: "alpine-targets/1", calendar: "MountainYear",
    goals: [
      { period: "Winter", facility: "Ice", minMinutes: 15, minTypes: 1, maxDisputed: 0 },
      { period: "Spring", facility: "Hill", minMinutes: 24, minTypes: 2, maxDisputed: 0 },
      { period: "Spring", facility: "Absent", minMinutes: 1, minTypes: 1, maxDisputed: 0 },
      { period: "Spring", facility: "Hall", minMinutes: 100, minTypes: 1, maxDisputed: 0 },
    ] };
  const file = f.path("goals.json");
  await f.json("goals.json", rules);
  const target = f.path("assessment.json");
  const reportData = await issueAssessment(report, file, target);
  assert.deepEqual(reportData.data.results.map(row => [row.facility, row.state]), [
    ["Absent", "unknown_scope"], ["Hall", "invalid_target"], ["Hill", "below"], ["Ice", "met"],
  ]);
  assert.equal(reportData.data.results[2].deficit?.types, 1);
  assert.equal((await verifyAssessment(report, file, target)).verified, true);
  rules.goals[1].minTypes = 1;
  await f.json("goals.json", rules);
  assert.equal((await assess(report, file)).results[2].state, "met");
});

test("fee limits apply to occupied time, and invoice compares independent claims", async t => {
  const f = await fixture();
  t.after(f.close);
  const ledger = f.path("audit.json");
  await issue(f.input, 101, ledger);
  const file = f.path("tariffs.json");
  const tariff = { format: "alpine-settlement/1", calendar: "MountainYear", tariffs: [
    { site: "Ice", period: "Winter", activity: "Practice", cents: 10, cap: 100 },
    { site: "Ice", period: "Spring", activity: "Practice", cents: 5, cap: 100 },
    { site: "Hall", period: "Spring", activity: "Practice", cents: 9, cap: 1000 },
  ] };
  await f.json("tariffs.json", tariff);
  const proof = f.path("statement.json");
  const issued = await issueSettlement(ledger, file, proof);
  assert.equal(issued.statement.total, 150);
  assert.deepEqual(issued.statement.unused, ["Hall/Spring/Practice"]);
  assert.equal((await verifySettlement(ledger, file, proof)).verified, true);
  const invoice = f.path("invoice.json");
  await f.json("invoice.json", { format: "alpine-charge-summary/1", tariff: issued.statement.tariff, lines: [
    { facility: "Ice", period: "Winter", activity: "Practice", cents: 100 },
    { facility: "Ice", period: "Spring", activity: "Practice", cents: 75 },
    { facility: "Hill", period: "Winter", activity: "Tour", cents: 1 },
  ] });
  const compared = await matchInvoice(ledger, file, invoice);
  assert.deepEqual(compared.result.map(row => row.verdict), ["matches", "no_rate", "no_rate", "different", "unexpected"]);
  tariff.tariffs[0].cap = 300;
  await f.json("tariffs.json", tariff);
  assert.equal((await settlement(ledger, file)).total, 200);
  await assert.rejects(() => verifySettlement(ledger, file, proof), /does not agree/);
});
