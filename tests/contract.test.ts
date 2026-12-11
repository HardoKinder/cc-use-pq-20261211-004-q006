import assert from "node:assert/strict";
import { test } from "node:test";
import { preview } from "../src/report/ledger.js";
import { confirmed, fixture, session, terms } from "./fixtures.js";

test("occupancies outside the booking contract do not enter any aggregation", async t => {
  const f = await fixture();
  t.after(f.close);
  const cap = session("Crowd", "Ice", "Practice", 16, 12, 18);
  const type = session("Type", "Ice", "Cycling", 4, 20, 28);
  await f.wire("north.wire", [f.sled, f.walk, cap, type]);
  await f.wire("ice.wire", [f.sledProof, confirmed("Crowd", "A", 28), confirmed("Type", "B", 32)]);
  const result = await preview(f.input, 101);
  assert.equal(result.sessions.find(row => row.id === "Crowd")!.state, "invalid_site");
  assert.equal(result.sessions.find(row => row.id === "Type")!.state, "invalid_site");
  assert.equal(result.ledger.find(row => row.period === "Winter" && row.site === "Ice")!.used, 15);
});

test("a closure-shaped JSON object remains an invalid transaction rather than inventing a new event type", async t => {
  const f = await fixture();
  t.after(f.close);
  await f.wire("north.wire", [f.sled, { kind: "closure", text: "{"} , f.walk]);
  const state = await preview({ ...f.input, width: 1 }, 101);
  assert.deepEqual(state.problems.map(row => row.reason), ["event type is missing"]);
  assert.equal(state.sessions.find(row => row.id === "Walk")!.state, "confirmed");
  const spec = terms();
  spec.venues[0].inspector = spec.venues[0].owner;
  await f.json("terms.json", spec);
  await assert.rejects(() => preview(f.input, 101), /independent office/);
});
