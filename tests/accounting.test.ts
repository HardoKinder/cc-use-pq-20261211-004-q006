import assert from "node:assert/strict";
import { test } from "node:test";
import { issue } from "../src/report/ledger.js";
import { capacity, saveCapacity, verifyCapacity } from "../src/report/capacity.js";
import { issueCounter, reconcile, verifyCounter } from "../src/report/reconcile.js";
import { assess, issueAssessment, verifyAssessment } from "../src/report/targets.js";
import { issueSettlement, matchInvoice, settlement, verifySettlement } from "../src/report/settlement.js";
import { confirmed, fixture, session } from "./fixtures.js";

test("a shared physical gate is reconciled across adjacent segments and keeps misattributed or partial readings out of the books", async t => {
  const f = await fixture();
  t.after(f.close);
  const extra = session("Extra", "Ice", "Tour", 4, 55, 60);
  await f.wire("north.wire", [f.sled, f.walk, extra]);
  await f.wire("ice.wire", [f.sledProof, confirmed("Extra", "NewCheck", 65)]);
  const file = f.path("archived.json");
  const snapshot = await issue(f.input, 101, file);
  // Ledger truth for gate GateA: Ice/Winter 45-60 (Sled 7, Extra 4 overlapping 55-60),
  // Ice/Spring 60-70 Sled 7, Hill/Spring 66-90 Walk 9.
  const form = { format: "alpine-counter/1", ledger: snapshot.proof, tolerance: 1,
    gates: [
      { gate: "GateA", sites: ["Ice", "Hill"] },
      { gate: "OtherGate", sites: ["Hall"] },
    ],
    counts: [
      // Honest single-segment window: Sled 47-50 at 7 = 21.
      { reference: "Correct", gate: "GateA", site: "Ice", period: "Winter", observedAt: 101, from: 47, to: 50, persons: 22 },
      // Independent device disagrees with the independently booked load.
      { reference: "Different", gate: "GateA", site: "Ice", period: "Winter", observedAt: 102, from: 47, to: 50, persons: 24 },
      // Window 51-57 contains the jointly occupied (disputed) minutes 55-57.
      { reference: "Overlap", gate: "GateA", site: "Ice", period: "Winter", observedAt: 102, from: 51, to: 57, persons: 23 },
      // A reading crossing the season boundary sweeps up the disputed Winter minutes too.
      { reference: "AcrossBoundary", gate: "GateA", site: "Ice", period: "Spring", observedAt: 103, from: 53, to: 65, persons: 60 },
      // Window 66-70 at the shared gate combines two slopes' adjacent segments:
      // Ice/Spring Sled (7) and Hill/Spring Walk (9) = 64, neither internally disputed.
      { reference: "SharedDoor", gate: "GateA", site: "Hill", period: "Spring", observedAt: 103, from: 66, to: 70, persons: 64 },
      // Paperwork still names Ice/Winter after the switch, but the window never touches that segment.
      { reference: "WrongSlope", gate: "GateA", site: "Ice", period: "Winter", observedAt: 103, from: 66, to: 70, persons: 64 },
      // Half-finished reading with no segment attribution: retained, never offsets any venue.
      { reference: "Partial", gate: "GateA", observedAt: 103, from: 60, to: 66, persons: 42 },
      // Arrives after the audit cutoff.
      { reference: "Later", gate: "GateA", site: "Ice", period: "Winter", observedAt: 112, from: 51, to: 55, persons: 28 },
      // Window escapes every accounting segment (Spring ends at 110, the window starts at the boundary).
      { reference: "Outside", gate: "GateA", site: "Ice", period: "Spring", observedAt: 111, from: 110, to: 111, persons: 3 },
      // A reading from a device whose gate is not declared by this counter sheet.
      { reference: "StrayGate", gate: "GhostGate", site: "Ice", period: "Spring", observedAt: 104, from: 60, to: 65, persons: 35 },
    ] };
  const counter = f.path("counter.json"), receipt = f.path("audited.json");
  await f.json("counter.json", form);
  const signed = await issueCounter(file, counter, 111, receipt);
  assert.deepEqual(signed.report.reports.map(row => [row.reference, row.state]), [
    ["AcrossBoundary", "contested_minutes"], ["Correct", "matches"], ["Different", "difference"],
    ["Outside", "outside_period"], ["Overlap", "contested_minutes"], ["Partial", "ambiguous"],
    ["SharedDoor", "matches"], ["StrayGate", "unknown_gate"], ["WrongSlope", "misattributed"],
  ]);
  assert.deepEqual(signed.report.gates, ["GateA", "GhostGate"]);
  const correct = signed.report.reports.find(row => row.reference === "Correct")!;
  assert.equal("expected" in correct && correct.expected, 21);
  // The shared-gate reading is reconciled against BOTH adjacent segments at once.
  const shared = signed.report.reports.find(row => row.reference === "SharedDoor")!;
  assert.equal(shared.state, "matches");
  assert.equal("expected" in shared && shared.expected, 64);
  assert.deepEqual("segments" in shared && shared.segments.map(row => [row.site, row.period, row.minutes]),
    [["Hill", "Spring", 4], ["Ice", "Spring", 4]]);
  assert.deepEqual("sessions" in shared && shared.sessions, ["Sled", "Walk"]);
  // A reading that names a segment its window never reaches cannot cancel that venue.
  const wrong = signed.report.reports.find(row => row.reference === "WrongSlope")!;
  assert.equal(wrong.state, "misattributed");
  assert.equal("expected" in wrong, false);
  // The half-finished reading is retained without winning any segment slot.
  const partial = signed.report.reports.find(row => row.reference === "Partial")!;
  assert.equal(partial.state, "ambiguous");
  assert.equal("expected" in partial, false);
  assert.equal((await verifyCounter(file, counter, receipt)).verified, true);
  assert.equal((await reconcile(file, counter, 112)).reports.find(row => row.reference === "Later")?.reference, "Later");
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

test("a shared gate is overloaded by simultaneous adjacent-segment load even when each segment fits alone", async t => {
  const f = await fixture();
  t.after(f.close);
  const path = f.path("archive.json");
  await issue(f.input, 101, path);
  // Each room fits its own group (Ice/Spring Sled 7, Hill/Spring Walk 9), but the
  // single door GateA (capacity 12) carries both at once during 66-70: 7 + 9 = 16.
  const rules = { format: "alpine-capacity/1", calendar: "MountainYear",
    gates: [{ gate: "GateA", capacity: 12 }],
    registers: [
      { site: "Ice", period: "Spring", gate: "GateA", openings: [{ from: 60, to: 70, capacity: 7 }] },
      { site: "Hill", period: "Spring", gate: "GateA", openings: [{ from: 66, to: 90, capacity: 9 }] },
    ] };
  const file = f.path("capacity.json"), saved = f.path("capacity-proof.json");
  await f.json("capacity.json", rules);
  const signed = await saveCapacity(path, file, saved);
  // Per-segment reviews stay ready: neither venue exceeded its own room capacity.
  assert.deepEqual(signed.review.records.map(row => row.state), ["ready", "ready"]);
  const gate = signed.review.gates.find(row => row.gate === "GateA")!;
  assert.equal(gate.state, "overloaded");
  assert.equal(gate.peak, 16);
  assert.equal(gate.capacity, 12);
  assert.equal(gate.overloadedMinutes, 4);
  assert.deepEqual(gate.peakWindow, { from: 66, to: 70 });
  assert.deepEqual(gate.segments, [{ site: "Hill", period: "Spring" }, { site: "Ice", period: "Spring" }]);
  assert.equal((await verifyCapacity(path, file, saved)).verified, true);
  // Raising the door capacity above the peak clears the overload.
  rules.gates[0].capacity = 16;
  await f.json("capacity.json", rules);
  const rerun = await capacity(path, file);
  assert.equal(rerun.gates.find(row => row.gate === "GateA")!.state, "within_capacity");
  // A register cannot silently point at a gate with no declared physical capacity.
  rules.registers.push({ site: "Hall", period: "Spring", gate: "Undeclared", openings: [{ from: 65, to: 91, capacity: 10 }] });
  await f.json("capacity.json", rules);
  await assert.rejects(() => capacity(path, file), /undeclared physical gate/);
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
