import { byKey, collect, integer, label, mapFields, sorted } from "../values.js";
import { read } from "../files.js";
import { archived, digest, publishOnce } from "./ledger.js";

type Range = { from: number; to: number };
type Count = {
  reference: string;
  site: string;
  period: string;
  observedAt: number;
  from: number;
  to: number;
  persons: number;
};

function counted(value: unknown): Count {
  const row = mapFields(value, ["reference", "site", "period", "observedAt", "from", "to", "persons"], "independent counter");
  const from = integer(row.from, "window begins");
  const to = integer(row.to, "window ends", from + 1);
  return { reference: label(row.reference, "count reference"), site: label(row.site, "facility"),
    period: label(row.period, "period"), observedAt: integer(row.observedAt, "independent check minute", to),
    from, to, persons: integer(row.persons, "measured person-minutes", 0, 1_000_000_000_000) };
}

function span(a: Range, b: Range) {
  return Math.max(0, Math.min(a.to, b.to) - Math.max(a.from, b.from));
}

export async function reconcile(archive: string, counter: string, asOf: number) {
  const [statement, raw] = await Promise.all([archived(archive), read(counter)]);
  integer(asOf, "counter cutoff", statement.ledger.cutoff);
  const data = mapFields(raw, ["format", "ledger", "counts", "tolerance"], "counter sheet");
  if (data.format !== "alpine-counter/1" || data.ledger !== statement.proof) {
    throw new Error("counter is bound to a different ledger");
  }
  const rules = integer(data.tolerance, "difference tolerance", 0, 1_000_000_000);
  const counts = collect(data.counts, 20_000, counted).filter(row => row.observedAt <= asOf);
  byKey(counts, item => item.reference);
  const periods = new Map(statement.ledger.ledger.map(row => [row.site + "/" + row.period, row]));
  const reports = [];
  for (const item of counts.sort((a, b) => sorted(a.reference, b.reference))) {
    const target = periods.get(item.site + "/" + item.period);
    const base = { reference: item.reference, site: item.site, period: item.period,
      from: item.from, to: item.to, persons: item.persons };
    if (!target || item.from < target.from || item.to > target.to) {
      reports.push({ ...base, state: "outside_period" });
      continue;
    }
    const overlapping = target.use.filter(row => span(row, item) > 0);
    if (overlapping.some(row => row.stage === "overlap")) {
      reports.push({ ...base, state: "contested_minutes" });
      continue;
    }
    const expected = overlapping.reduce((sum, row) => sum + span(row, item) * row.count, 0);
    const difference = item.persons - expected;
    reports.push({ ...base, state: Math.abs(difference) <= rules ? "matches" : "difference",
      expected, difference, sessions: [...new Set(overlapping.flatMap(row => row.sessions))].sort(sorted) });
  }
  return { format: "alpine-counter-audit/1", ledger: statement.proof, counter: digest(raw), cutoff: asOf, reports };
}

export async function issueCounter(archive: string, counter: string, at: number, file: string) {
  const report = await reconcile(archive, counter, at);
  const envelope = { proof: digest(report), report };
  await publishOnce(file, envelope);
  return envelope;
}

export async function verifyCounter(archive: string, counter: string, file: string) {
  const saved = mapFields(await read(file), ["proof", "report"], "counter audit");
  const audit = mapFields(saved.report, ["format", "ledger", "counter", "cutoff", "reports"], "frozen counter");
  const rebuilt = await reconcile(archive, counter, integer(audit.cutoff, "archived cutoff"));
  if (audit.format !== "alpine-counter-audit/1" || digest(audit) !== saved.proof || digest(rebuilt) !== saved.proof) {
    throw new Error("counter proof does not match original records");
  }
  return { verified: true, proof: saved.proof };
}
