import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { appendFile, symlink } from "node:fs/promises";
import { issue, preview } from "../src/report/ledger.js";
import { extract, saveExtract, verifyExtract } from "../src/report/extract.js";
import { checkCalendar, issueCalendar, verifyCalendar } from "../src/report/calendar-audit.js";
import { issueSummary, publishSummary } from "../src/report/outreach.js";
import { fixture, confirmed, session, terms } from "./fixtures.js";

test("extracts use true intersection and retain only material from selected intervals", async t => {
  const f = await fixture();
  t.after(f.close);
  const archive = f.path("archive.json");
  const base = await issue(f.input, 101, archive);
  const select = f.path("selection.json");
  const form = { format: "alpine-extract/1", ledger: base.proof,
    portions: [
      { site: "Hall", period: "Winter", from: 50, to: 61 },
      { site: "Ice", period: "Winter", from: 50, to: 53 },
      { site: "Ice", period: "Winter", from: 53, to: 60 },
    ] };
  await f.json("selection.json", form);
  const output = f.path("extract.json");
  const delivered = await saveExtract(archive, select, output);
  const { slices, provenance } = delivered.detail;
  assert.deepEqual(slices.map(row => [row.site, row.state]), [
    ["Hall", "outside_scope"], ["Ice", "within_scope"], ["Ice", "within_scope"],
  ]);
  assert.equal(slices[1].state === "within_scope" && slices[1].count, 21);
  assert.equal(slices[2].state === "within_scope" && slices[2].count, 49);
  assert.deepEqual(provenance.map(row => row.id), ["Sled"]);
  assert.equal((await verifyExtract(archive, select, output)).verified, true);
  form.portions[2].from = 52;
  await f.json("selection.json", form);
  await assert.rejects(() => extract(archive, select), /overlap/);
});

test("closure check preserves separate facilities and does not count later announcements", async t => {
  const f = await fixture();
  t.after(f.close);
  const archive = f.path("archive.json");
  await issue(f.input, 101, archive);
  const path = f.path("closures.json");
  const plan = { format: "alpine-closures/1", calendar: "MountainYear", closures: [
    { site: "Ice", from: 44, to: 49, reason: "Surface", announced: 95 },
    { site: "Hill", from: 10, to: 30, reason: "Trail", announced: 96 },
    { site: "Missing", from: 9, to: 20, reason: "Unlisted", announced: 101 },
    { site: "Hall", from: 88, to: 96, reason: "Staff", announced: 110 },
  ] };
  await f.json("closures.json", plan);
  const output = f.path("closed.json");
  const report = await issueCalendar(archive, path, 105, output);
  assert.deepEqual(report.diary.results.map(row => row.state), ["clear", "check_bookings", "unknown_site"]);
  assert.deepEqual(report.diary.results[1].impacted.map(row => [row.session, row.from, row.to]), [["Sled", 45, 49]]);
  assert.equal((await verifyCalendar(archive, path, output)).verified, true);
  assert.equal((await checkCalendar(archive, path, 111)).results[0].site, "Hall");
  plan.closures[0].to = 51;
  await f.json("closures.json", plan);
  await assert.rejects(() => verifyCalendar(archive, path, output), /cannot be reproduced/);
});

test("outreach uses approved activities and only counts groups with uncontested minutes", async t => {
  const f = await fixture();
  t.after(f.close);
  const second = session("Second", "Ice", "Practice", 4, 20, 30);
  await f.wire("north.wire", [f.sled, f.walk, second]);
  await f.wire("ice.wire", [f.sledProof, confirmed("Second", "Seen", 75)]);
  const file = f.path("report.json");
  const archive = await issue(f.input, 101, file);
  const request = f.path("public.json");
  const form = { format: "alpine-outreach/1", ledger: archive.proof, audience: "Visitors", grants: [
    { site: "Ice", period: "Winter", minGroups: 2, categories: ["Practice", "Tour"] },
    { site: "Hall", period: "Spring", minGroups: 2, categories: ["Tour"] },
  ] };
  await f.json("public.json", form);
  const output = await issueSummary(file, request, f.path("public-signed.json"));
  assert.deepEqual(output.summary.permitted, [
    { site: "Ice", period: "Winter", activity: "Practice", minutes: 25, groups: 2 },
  ]);
  assert.equal(output.summary.omitted, 2);
  assert.doesNotMatch(JSON.stringify(output.summary.permitted), /Second|Sled|origin|Hall/);
  form.grants[0].minGroups = 3;
  await f.json("public.json", form);
  assert.equal((await publishSummary(file, request)).permitted.length, 0);
});

test("the service rejects malformed scopes and duplicate physical source paths", async t => {
  const f = await fixture();
  t.after(f.close);
  const setup = terms();
  setup.periods[1].from = 55;
  await f.json("terms.json", setup);
  await assert.rejects(() => preview(f.input, 101), /periods overlap/);
  await f.json("terms.json", terms());
  await symlink("north.wire", f.path("alias.wire"));
  const inventory = { channels: [
    { id: "A", file: "north.wire", registrar: "Operator" },
    { id: "B", file: "alias.wire", registrar: "Operator" },
  ] };
  await f.json("inventory.json", inventory);
  await assert.rejects(() => preview(f.input, 101), /duplicate capture path/);
  inventory.channels[1].file = f.path("alias.wire");
  await f.json("inventory.json", inventory);
  await assert.rejects(() => preview(f.input, 101), /relative path/);
});

test("the command line verifies an archive and returns a meaningful failure for changed sources", async t => {
  const f = await fixture();
  t.after(f.close);
  const io = ["--terms", f.input.terms, "--capture", f.input.capture];
  const command = (...args: string[]) => spawnSync(process.execPath, ["dist/src/cli.js", ...args], { encoding: "utf8" });
  const out = f.path("archived.json");
  const sealed = command("issue", ...io, "--at", "101", "--out", out);
  assert.equal(sealed.status, 0, sealed.stderr);
  const restored = command("verify", ...io, "--archive", out, "--width", "1");
  assert.equal(restored.status, 0, restored.stderr);
  assert.equal(JSON.parse(restored.stdout).proof, JSON.parse(sealed.stdout).proof);
  await appendFile(f.path("ice.wire"), "{}");
  const rejected = command("verify", ...io, "--archive", out);
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /do not reproduce/);
});
