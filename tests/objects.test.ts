import assert from "node:assert/strict";
import { test } from "node:test";
import { Objects, type Frame } from "../src/stream/objects.js";

function decode(parts: Uint8Array[]) {
  const results: Frame[] = [];
  const input = new Objects("Desk", frame => results.push(frame));
  for (const part of parts) {
    input.push(part);
  }
  input.finish();
  return results;
}

test("objects close correctly even with brackets, escape runs, newlines and UTF-8", () => {
  const first = { message: '弯道 "] \\" 𠀀号', nested: [[{ name: "里程" }], { ok: true }] };
  const second = { message: "雪\n滑道", flags: ["]", "}"] };
  const a = Buffer.from(JSON.stringify(first, null, 2));
  const b = Buffer.from(JSON.stringify(second));
  const data = Buffer.concat([a, b]);
  const expected = [
    { body: first, origin: { source: "Desk", start: 0, end: a.length } },
    { body: second, origin: { source: "Desk", start: a.length, end: data.length } },
  ];
  assert.deepEqual(decode([data]), expected);
  for (let i = 0; i <= data.length; i++) {
    const actual = decode([data.subarray(0, i), data.subarray(i)]);
    assert.deepEqual(actual, expected, "offset " + i);
  }
  assert.deepEqual(decode([...data].map(byte => Buffer.from([byte]))), expected);
});

test("malformed and unbalanced records are distinct from preamble and a clipped tail", () => {
  const before = Buffer.from("bad prefix\n");
  const invalid = Buffer.from('{"field":}');
  const mismatch = Buffer.from('{"field":0]');
  const ok = Buffer.from('{"accepted":true}');
  const tail = Buffer.from('{"half":"风');
  const data = Buffer.concat([before, invalid, mismatch, ok, tail]);
  const out = decode([data]);
  assert.deepEqual(out.map(row => "error" in row ? row.error : row.body), [
    "outside_object", "invalid_json", "unbalanced", { accepted: true }, "unfinished",
  ]);
  assert.deepEqual(out[3].origin, { source: "Desk", start: before.length + invalid.length + mismatch.length,
    end: before.length + invalid.length + mismatch.length + ok.length });
  assert.equal(out[4].origin.end, data.length);
});

test("object byte budget and nesting limit preserve the next complete object", () => {
  const content = Buffer.from('{"large":"' + "a".repeat(50000) + '"}');
  const nested = Buffer.from('{"deep":' + "[".repeat(72) + "0" + "]".repeat(72) + "}");
  const complete = Buffer.from('{"n":1}');
  const data = Buffer.concat([content, nested, complete]);
  const actual = decode([data.subarray(0, 49801), data.subarray(49801)]);
  assert.deepEqual(actual.map(row => "error" in row ? row.error : row.body), ["bounds", "bounds", { n: 1 }]);
  assert.equal(actual[2].origin.start, content.length + nested.length);
});

test("malformed UTF-8 is rejected without consuming the next byte-aligned object", () => {
  const invalid = Buffer.from([123, 34, 115, 34, 58, 34, 255, 34, 125]);
  const ok = Buffer.from('{"enclosed":"{}"}');
  const out = decode([invalid, ok]);
  assert.deepEqual(out[0], { error: "invalid_json", origin: { source: "Desk", start: 0, end: invalid.length } });
  assert.deepEqual(out[1], { body: { enclosed: "{}" }, origin: { source: "Desk", start: invalid.length, end: invalid.length + ok.length } });
});

test("finish issues one unfinished event, and cannot resume a closed input", () => {
  const events: Frame[] = [];
  const reader = new Objects("Desk", item => events.push(item));
  reader.push(Buffer.from('{"wait":true'));
  reader.finish();
  reader.finish();
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], { error: "unfinished", origin: { source: "Desk", start: 0, end: 12 } });
  assert.throws(() => reader.push(Buffer.from("}")), /already closed/);
});
