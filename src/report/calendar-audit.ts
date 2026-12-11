import { collect, integer, label, mapFields, sorted } from "../values.js";
import { read } from "../files.js";
import { archived, digest, publishOnce } from "./ledger.js";

type Closure = { from: number; to: number; site: string; reason: string; announced: number };
function closure(raw: unknown): Closure {
  const data = mapFields(raw, ["from", "to", "site", "reason", "announced"], "closure notice");
  const from = integer(data.from, "closure starts");
  return { from, to: integer(data.to, "closure ends", from + 1), site: label(data.site, "site"),
    reason: label(data.reason, "closure type"), announced: integer(data.announced, "notice time") };
}

export async function checkCalendar(path: string, notices: string, cutoff: number) {
  const [signed, raw] = await Promise.all([archived(path), read(notices)]);
  integer(cutoff, "comparison cutoff", signed.ledger.cutoff);
  const body = mapFields(raw, ["format", "calendar", "closures"], "operation diary");
  if (body.format !== "alpine-closures/1" || body.calendar !== signed.ledger.calendar) {
    throw new Error("closures not part of the accounting calendar");
  }
  const blocked = collect(body.closures, 10_000, closure).filter(row => row.announced <= cutoff);
  const known = new Set(signed.ledger.ledger.map(row => row.site));
  const results = [];
  for (const row of blocked.sort((a, b) => sorted(a.site, b.site) || a.from - b.from || a.to - b.to)) {
    const impacted = signed.ledger.sessions.filter(item => item.site === row.site && item.state === "confirmed"
      && item.from < row.to && row.from < item.to).map(item => ({ session: item.id,
      from: Math.max(item.from, row.from), to: Math.min(item.to, row.to), original: item.source }));
    results.push({ ...row, state: !known.has(row.site) ? "unknown_site" : impacted.length ? "check_bookings" : "clear",
      impacted });
  }
  return { format: "alpine-closure-review/1", uses: signed.proof, cutoff, source: digest(raw), results };
}

export async function issueCalendar(path: string, notices: string, cutoff: number, output: string) {
  const diary = await checkCalendar(path, notices, cutoff);
  const envelope = { proof: digest(diary), diary };
  await publishOnce(output, envelope);
  return envelope;
}

export async function verifyCalendar(path: string, notices: string, output: string) {
  const packed = mapFields(await read(output), ["proof", "diary"], "calendar proof");
  const body = mapFields(packed.diary, ["format", "uses", "cutoff", "source", "results"], "archived closures");
  const current = await checkCalendar(path, notices, integer(body.cutoff, "calendar cutoff"));
  if (digest(body) !== packed.proof || digest(current) !== packed.proof) {
    throw new Error("archive cannot be reproduced from the supplied closure diary");
  }
  return { verified: true, proof: packed.proof };
}
