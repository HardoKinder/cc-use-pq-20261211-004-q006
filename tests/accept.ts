import assert from "node:assert/strict";
import { issue, trace, verify } from "../src/report/ledger.js";
import { fixture, confirmed } from "./fixtures.js";

const f = await fixture();
try {
  const old = f.path("first.json"), current = f.path("second.json");
  await f.wire("north.wire", [f.sled, f.walk, {
    type: "move", key: "Switch", session: "Sled", supersedes: 1, toSite: "Hill", received: 99,
  }]);
  await f.wire("hill.wire", [f.walkProof, confirmed("Sled", "MovedCheck", 106, 2)]);
  const early = await issue({ ...f.input, width: 1 }, 97, old);
  const next = await issue(f.input, 107, current);
  const first = early.ledger.sessions.find(i => i.id === "Sled")!;
  const second = next.ledger.sessions.find(i => i.id === "Sled")!;
  assert.deepEqual([first.site, second.site], ["Ice", "Hill"]);
  assert.equal((await trace(current, f.input.capture, "Sled")).evidence.length, 3);
  assert.ok(next.ledger.ledger.some(row => row.site === "Hill" && row.period === "Spring" && row.disputed === 4));
  assert.equal((await verify(f.input, old)).verified, true);
  console.log(JSON.stringify({ original: first.site, transferred: second.site, originalVerified: true, disputedMinutes: 4 }));
} finally {
  await f.close();
}
