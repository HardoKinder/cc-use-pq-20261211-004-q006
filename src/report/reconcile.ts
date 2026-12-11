import { collect, integer, label, mapFields, sorted } from "../values.js";
import { read } from "../files.js";
import { archived, digest, publishOnce } from "./ledger.js";

type Range = { from: number; to: number };
type Count = {
  reference: string;
  gate: string;
  site?: string;
  period?: string;
  observedAt: number;
  from: number;
  to: number;
  persons: number;
};
type GateScope = { gate: string; sites: string[] };

type Usage = Awaited<ReturnType<typeof archived>>["ledger"]["ledger"][number];

function counted(value: unknown): Count {
  const row = mapFields(value, ["reference", "gate", "site", "period", "observedAt", "from", "to", "persons"], "independent counter");
  const from = integer(row.from, "window begins");
  const to = integer(row.to, "window ends", from + 1);
  const hasSite = row.site !== undefined;
  const hasPeriod = row.period !== undefined;
  if (hasSite !== hasPeriod) {
    throw new Error("counter reading needs both a facility and a period, or neither");
  }
  return { reference: label(row.reference, "count reference"), gate: label(row.gate, "physical gate"),
    site: hasSite ? label(row.site, "facility") : undefined,
    period: hasPeriod ? label(row.period, "period") : undefined,
    observedAt: integer(row.observedAt, "independent check minute", to),
    from, to,
    persons: integer(row.persons, "measured person-minutes", 0, 1_000_000_000_000) };
}

function gateScope(value: unknown): GateScope {
  const row = mapFields(value, ["gate", "sites"], "gate coverage");
  return { gate: label(row.gate, "physical gate"),
    sites: collect(row.sites, 600, item => label(item, "facility covered by gate")) };
}

function span(a: Range, b: Range) {
  return Math.max(0, Math.min(a.to, b.to) - Math.max(a.from, b.from));
}

/**
 * The gate is one physical entrance, so only segments at facilities the gate
 * actually serves belong to its reading. A reading window can cross the boundary
 * between two accounting segments (two slopes sharing the gate, or a session
 * split across seasons); its independently measured load is therefore reconciled
 * against every covered segment the window really intersects — never against the
 * single segment the paperwork names, and never against another gate's facility.
 * Matching on the window instead of the label keeps a misattributed reading from
 * cancelling another venue's usage.
 */
function expectedOverWindow(segments: Usage[], window: Range) {
  const rows = [];
  let expected = 0;
  let contested = 0;
  const sessions = new Set<string>();
  for (const segment of segments) {
    const overlapping = segment.use.filter(row => span(row, window) > 0);
    for (const row of overlapping) {
      const minutes = span(row, window);
      rows.push({ site: segment.site, period: segment.period, from: Math.max(row.from, window.from),
        to: Math.min(row.to, window.to), minutes, stage: row.stage, sessions: row.sessions });
      for (const id of row.sessions) {
        sessions.add(id);
      }
      if (row.stage === "overlap") {
        contested += minutes;
      } else {
        expected += minutes * row.count;
      }
    }
  }
  return { expected, contested, sessions: [...sessions].sort(sorted), rows };
}

export async function reconcile(archive: string, counter: string, asOf: number) {
  const [statement, raw] = await Promise.all([archived(archive), read(counter)]);
  integer(asOf, "counter cutoff", statement.ledger.cutoff);
  const data = mapFields(raw, ["format", "ledger", "gates", "counts", "tolerance"], "counter sheet");
  if (data.format !== "alpine-counter/1" || data.ledger !== statement.proof) {
    throw new Error("counter is bound to a different ledger");
  }
  const rules = integer(data.tolerance, "difference tolerance", 0, 1_000_000_000);
  const scopes = new Map(collect(data.gates ?? [], 500, gateScope).map(scope => [scope.gate, new Set(scope.sites)]));
  const counts = collect(data.counts, 20_000, counted).filter(row => row.observedAt <= asOf);
  const references = new Set<string>();
  const gates = new Set<string>();
  for (const row of counts) {
    if (references.has(row.reference)) {
      throw new Error("duplicate key " + row.reference);
    }
    references.add(row.reference);
    gates.add(row.gate);
  }
  const allSegments = statement.ledger.ledger;
  const reports = [];
  for (const item of counts.sort((a, b) => sorted(a.reference, b.reference))) {
    const base = { reference: item.reference, gate: item.gate, site: item.site ?? null, period: item.period ?? null,
      from: item.from, to: item.to, persons: item.persons };
    const coverage = scopes.get(item.gate);
    if (!coverage) {
      reports.push({ ...base, state: "unknown_gate" });
      continue;
    }
    // Only segments behind this physical gate can explain this reading.
    const gateSegments = allSegments.filter(segment => coverage.has(segment.site));
    const covering = gateSegments.filter(row => item.from < row.to && row.from < item.to);
    if (!covering.length) {
      reports.push({ ...base, state: "outside_period" });
      continue;
    }
    if (item.site === undefined || item.period === undefined) {
      // Half-finished paperwork: the physical reading survives, but no segment
      // can be proven, so it never offsets any venue's booked usage.
      reports.push({ ...base, state: "ambiguous" });
      continue;
    }
    if (!coverage.has(item.site)) {
      // The label names a facility this gate does not serve (new venue's door
      // number invoked against an old venue's already-used slot).
      reports.push({ ...base, state: "misattributed" });
      continue;
    }
    const named = gateSegments.find(row => row.site === item.site && row.period === item.period);
    // Misattribution also means naming a segment the window never touches
    // (a batch still stamped with the previous slope after switchover).
    if (!named || span(named, item) === 0) {
      reports.push({ ...base, state: "misattributed" });
      continue;
    }
    const truth = expectedOverWindow(gateSegments, item);
    if (truth.contested > 0) {
      reports.push({ ...base, state: "contested_minutes", expected: truth.expected,
        sessions: truth.sessions, segments: truth.rows });
      continue;
    }
    const difference = item.persons - truth.expected;
    reports.push({ ...base, state: Math.abs(difference) <= rules ? "matches" : "difference",
      expected: truth.expected, difference, sessions: truth.sessions, segments: truth.rows });
  }
  return { format: "alpine-counter-audit/1", ledger: statement.proof, counter: digest(raw),
    cutoff: asOf, gates: [...gates].sort(sorted), reports };
}

export async function issueCounter(archive: string, counter: string, at: number, file: string) {
  const report = await reconcile(archive, counter, at);
  const envelope = { proof: digest(report), report };
  await publishOnce(file, envelope);
  return envelope;
}

export async function verifyCounter(archive: string, counter: string, file: string) {
  const saved = mapFields(await read(file), ["proof", "report"], "counter audit");
  const audit = mapFields(saved.report, ["format", "ledger", "counter", "cutoff", "gates", "reports"], "frozen counter");
  const rebuilt = await reconcile(archive, counter, integer(audit.cutoff, "archived cutoff"));
  if (audit.format !== "alpine-counter-audit/1" || digest(audit) !== saved.proof || digest(rebuilt) !== saved.proof) {
    throw new Error("counter proof does not match original records");
  }
  return { verified: true, proof: saved.proof };
}
