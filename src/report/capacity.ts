import { collect, integer, label, mapFields, sorted } from "../values.js";
import { read } from "../files.js";
import { archived, digest, publishOnce } from "./ledger.js";

type Range = { from: number; to: number };
type Opening = Range & { capacity: number };
type GateSpec = { gate: string; capacity: number };
type Register = { site: string; period: string; gate?: string; openings: Opening[] };

function range(raw: unknown) {
  const data = mapFields(raw, ["from", "to", "capacity"], "published opening");
  const from = integer(data.from, "opening starts");
  return { from, to: integer(data.to, "opening finishes", from + 1), capacity: integer(data.capacity, "opening capacity", 1, 1000) };
}
function gateSpec(raw: unknown): GateSpec {
  const row = mapFields(raw, ["gate", "capacity"], "physical gate record");
  return { gate: label(row.gate, "physical gate"), capacity: integer(row.capacity, "gate capacity", 1, 1000) };
}
function register(raw: unknown): Register {
  const row = mapFields(raw, ["site", "period", "gate", "openings"], "opening calendar");
  const openings = collect(row.openings, 1000, range).sort((a, b) => a.from - b.from);
  for (let i = 1; i < openings.length; i++) {
    if (openings[i - 1].to > openings[i].from) {
      throw new Error("overlapping public hours");
    }
  }
  return { site: label(row.site, "site"), period: label(row.period, "period"),
    gate: row.gate === undefined ? undefined : label(row.gate, "physical gate"), openings };
}

function clip(a: Range, b: Range): Range | undefined {
  const from = Math.max(a.from, b.from);
  const to = Math.min(a.to, b.to);
  if (from < to) {
    return { from, to };
  }
}

type Base = Awaited<ReturnType<typeof archived>>["ledger"]["ledger"][number];
type Finding = { from: number; to: number; sessions: string[]; state: string };
type Calculation = {
  state: "ready" | "needs_review" | "outside_period";
  observed?: number;
  allocated?: number;
  ratio?: number | null;
  contested?: number;
  excess?: number;
  external?: number;
  findings?: Finding[];
};
type Result = Omit<Calculation, "state"> & { state: Calculation["state"] | "unknown_scope" };
type ScopedRegister = Register & { result: Result; base?: Base };
const isReview = (result: Result): result is Result & {
  state: "ready" | "needs_review"; observed: number; allocated: number; ratio: number | null;
  contested: number; excess: number; external: number; findings: Finding[];
} => result.state === "ready" || result.state === "needs_review";
function calculate(base: Base, openings: Opening[]): Calculation {
  if (openings.some(window => window.from < base.from || window.to > base.to)) {
    return { state: "outside_period" };
  }
  let observed = 0;
  let allocated = 0;
  let contested = 0;
  let excess = 0;
  let external = 0;
  const findings: Finding[] = [];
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

interface TimelineEntry { from: number; to: number; persons: number; state: "use" | "contested" }

/**
 * Several slopes can share one physical entrance. Each register remains a
 * separate segment with its own provable usage, but the real load on the shared
 * gate is simultaneous: at any minute every active segment's groups pass the
 * same door. Staying under capacity inside each segment separately does not
 * mean the entrance was never overloaded, so the segment timelines are merged
 * and the peak simultaneous headcount is compared against the gate's own
 * physical capacity, independently of each venue's room capacity.
 */
function gateReview(records: ScopedRegister[], gateCaps: Map<string, number>) {
  const groups = new Map<string, ScopedRegister[]>();
  for (const record of records) {
    if (record.gate === undefined || record.base === undefined || !isReview(record.result)) {
      continue;
    }
    const list = groups.get(record.gate) ?? [];
    list.push(record);
    groups.set(record.gate, list);
  }
  return [...groups].map(([gate, members]) => {
    const ordered = [...members].sort((a, b) =>
      sorted(a.site, b.site) || sorted(a.period, b.period));
    const entries = ordered.flatMap(row => row.base!.use);
    const edges = new Set<number>();
    for (const entry of entries) {
      edges.add(entry.from);
      edges.add(entry.to);
    }
    const points = [...edges].sort((a, b) => a - b);
    const timeline: TimelineEntry[] = [];
    let peak = 0;
    let peakWindow: Range | null = null;
    let contestedMinutes = 0;
    let overloadedMinutes = 0;
    const capacity = gateCaps.get(gate) ?? null;
    for (let index = 1; index < points.length; index++) {
      const from = points[index - 1];
      const to = points[index];
      const active = entries.filter(entry => entry.from <= from && to <= entry.to);
      if (!active.length) {
        continue;
      }
      const disputed = active.some(entry => entry.stage === "overlap");
      const persons = active.filter(entry => entry.stage === "use").reduce((sum, entry) => sum + entry.count, 0);
      if (disputed) {
        contestedMinutes += to - from;
        timeline.push({ from, to, persons, state: "contested" });
        continue;
      }
      timeline.push({ from, to, persons, state: "use" });
      if (persons > peak) {
        peak = persons;
        peakWindow = { from, to };
      }
      if (capacity !== null && persons > capacity) {
        overloadedMinutes += to - from;
      }
    }
    const observed = ordered.reduce((sum, row) => sum + (isReview(row.result) ? row.result.observed : 0), 0);
    const allocated = ordered.reduce((sum, row) => sum + (isReview(row.result) ? row.result.allocated : 0), 0);
    const excess = ordered.reduce((sum, row) => sum + (isReview(row.result) ? row.result.excess : 0), 0);
    const external = ordered.reduce((sum, row) => sum + (isReview(row.result) ? row.result.external : 0), 0);
    const overloaded = capacity !== null && overloadedMinutes > 0;
    const state = overloaded ? "overloaded" : contestedMinutes || excess || external ? "needs_review" : "within_capacity";
    return { gate, capacity, segments: ordered.map(row => ({ site: row.site, period: row.period })),
      state, peak, peakWindow, overloadedMinutes, contestedMinutes, excess, external,
      observed, allocated, ratio: allocated === 0 ? null : observed / allocated, timeline };
  }).sort((a, b) => sorted(a.gate, b.gate));
}

export async function capacity(ledger: string, calendar: string) {
  const [snapshot, raw] = await Promise.all([archived(ledger), read(calendar)]);
  const data = mapFields(raw, ["format", "calendar", "registers", "gates"], "capacity chart");
  if (data.format !== "alpine-capacity/1" || data.calendar !== snapshot.ledger.calendar) {
    throw new Error("capacity chart belongs to another accounting calendar");
  }
  const input = collect(data.registers, 8500, register);
  const keys = new Map<string, Register>();
  for (const row of input) {
    const key = row.site + "/" + row.period;
    if (keys.has(key)) {
      throw new Error("duplicate key " + key);
    }
    keys.set(key, row);
  }
  const gateCaps = new Map((data.gates === undefined ? [] : collect(data.gates, 500, gateSpec))
    .map(spec => [spec.gate, spec.capacity]));
  for (const row of input) {
    if (row.gate !== undefined && !gateCaps.has(row.gate)) {
      throw new Error("register uses an undeclared physical gate " + row.gate);
    }
  }
  const base = new Map(snapshot.ledger.ledger.map(row => [row.site + "/" + row.period, row]));
  const records: ScopedRegister[] = [...keys.values()]
    .sort((a, b) => sorted(a.site + "/" + a.period, b.site + "/" + b.period)).map(row => {
    const answer = base.get(row.site + "/" + row.period);
    const result: Result = answer ? calculate(answer, row.openings) : { state: "unknown_scope" };
    return { ...row, result, base: answer };
  });
  const detail = records.map(({ site, period, gate, result }) =>
    isReview(result)
      ? { site, period, gate: gate ?? null, ...result }
      : { ...result, site, period, gate: gate ?? null });
  const gates = gateReview(records, gateCaps);
  return { format: "alpine-capacity-review/1", ledger: snapshot.proof, calendar: digest(raw),
    records: detail, gates };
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
