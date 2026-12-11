import { byKey, collect, integer, label, mapFields, sorted } from "../values.js";
import { read } from "../files.js";
import { archived, digest, publishOnce } from "./ledger.js";

type Range = { from: number; to: number };
type Opening = Range & { capacity: number };
type Register = { site: string; period: string; openings: Opening[] };

function range(raw: unknown) {
  const data = mapFields(raw, ["from", "to", "capacity"], "published opening");
  const from = integer(data.from, "opening starts");
  return { from, to: integer(data.to, "opening finishes", from + 1), capacity: integer(data.capacity, "opening capacity", 1, 1000) };
}
function register(raw: unknown): Register {
  const row = mapFields(raw, ["site", "period", "openings"], "opening calendar");
  const openings = collect(row.openings, 1000, range).sort((a, b) => a.from - b.from);
  for (let i = 1; i < openings.length; i++) {
    if (openings[i - 1].to > openings[i].from) {
      throw new Error("overlapping public hours");
    }
  }
  return { site: label(row.site, "site"), period: label(row.period, "period"), openings };
}

function clip(a: Range, b: Range): Range | undefined {
  const from = Math.max(a.from, b.from);
  const to = Math.min(a.to, b.to);
  if (from < to) {
    return { from, to };
  }
}

type Base = Awaited<ReturnType<typeof archived>>["ledger"]["ledger"][number];
function calculate(base: Base, openings: Opening[]) {
  if (openings.some(window => window.from < base.from || window.to > base.to)) {
    return { state: "outside_period" };
  }
  let observed = 0;
  let allocated = 0;
  let contested = 0;
  let excess = 0;
  let external = 0;
  const findings = [];
  for (const opening of openings) {
    allocated += (opening.to - opening.from) * opening.capacity;
  }
  for (const use of base.use) {
    let accepted = 0;
    for (const opening of openings) {
      const group = clip(use, opening);
      if (!group) {
        continue;
      }
      const duration = group.to - group.from;
      accepted += duration;
      if (use.stage === "overlap") {
        contested += duration;
        findings.push({ ...group, sessions: use.sessions, state: "contested" });
      } else if (use.count > opening.capacity) {
        excess += duration;
        findings.push({ ...group, sessions: use.sessions, state: "over_capacity" });
      } else {
        observed += duration * use.count;
      }
    }
    external += use.to - use.from - accepted;
  }
  return { state: contested || excess || external ? "needs_review" : "ready", observed,
    allocated, ratio: allocated === 0 ? null : observed / allocated, contested, excess, external, findings };
}

export async function capacity(ledger: string, calendar: string) {
  const [snapshot, raw] = await Promise.all([archived(ledger), read(calendar)]);
  const data = mapFields(raw, ["format", "calendar", "registers"], "capacity chart");
  if (data.format !== "alpine-capacity/1" || data.calendar !== snapshot.ledger.calendar) {
    throw new Error("capacity chart belongs to another accounting calendar");
  }
  const input = byKey(collect(data.registers, 8500, register), row => row.site + "/" + row.period);
  const base = new Map(snapshot.ledger.ledger.map(row => [row.site + "/" + row.period, row]));
  const records = [...input].sort(([a], [b]) => sorted(a, b)).map(([key, row]) => {
    const answer = base.get(key);
    return { site: row.site, period: row.period, ...(answer ? calculate(answer, row.openings) : { state: "unknown_scope" }) };
  });
  return { format: "alpine-capacity-review/1", ledger: snapshot.proof, calendar: digest(raw), records };
}

export async function saveCapacity(ledger: string, calendar: string, destination: string) {
  const review = await capacity(ledger, calendar);
  const envelope = { proof: digest(review), review };
  await publishOnce(destination, envelope);
  return envelope;
}

export async function verifyCapacity(ledger: string, calendar: string, path: string) {
  const data = mapFields(await read(path), ["proof", "review"], "capacity replay");
  if (digest(data.review) !== data.proof || digest(await capacity(ledger, calendar)) !== data.proof) {
    throw new Error("capacity review differs from archived result");
  }
  return { verified: true, proof: data.proof };
}
