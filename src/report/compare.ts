import { sorted } from "../values.js";
import { archived, digest } from "./ledger.js";

type Archive = Awaited<ReturnType<typeof archived>>;
type Usage = Archive["ledger"]["ledger"][number];
type Session = Archive["ledger"]["sessions"][number];

const rowKey = (row: Usage) => row.period + "/" + row.site;

function delta(old?: Usage, current?: Usage) {
  const from = old ?? { used: 0, disputed: 0, personMinutes: 0, minutesByActivity: [] };
  const to = current ?? { used: 0, disputed: 0, personMinutes: 0, minutesByActivity: [] };
  const a = new Map(from.minutesByActivity.map(row => [row.activity, row.minutes]));
  const b = new Map(to.minutesByActivity.map(row => [row.activity, row.minutes]));
  return { used: to.used - from.used, disputed: to.disputed - from.disputed,
    personMinutes: to.personMinutes - from.personMinutes,
    activities: [...new Set([...a.keys(), ...b.keys()])].sort(sorted).map(activity => ({
      activity, minutes: (b.get(activity) ?? 0) - (a.get(activity) ?? 0),
    })).filter(row => row.minutes !== 0) };
}

function information(session: Session | undefined) {
  return session ? { site: session.site, count: session.count, activity: session.activity,
    state: session.state, revision: session.revision, observations: session.observations } : null;
}

export async function compare(before: string, after: string) {
  const [a, b] = await Promise.all([archived(before), archived(after)]);
  if (b.ledger.cutoff < a.ledger.cutoff) {
    throw new Error("successive audit cannot run backwards");
  }
  const index = (row: Archive) => new Map(row.ledger.ledger.map(item => [rowKey(item), item]));
  const old = index(a);
  const current = index(b);
  const revisions = [...new Set([...old.keys(), ...current.keys()])].sort(sorted).flatMap(key => {
    const first = old.get(key);
    const next = current.get(key);
    if (digest(first ?? null) === digest(next ?? null)) {
      return [];
    }
    const window = !first || !next ? "scope_changed" : first.from === next.from && first.to === next.to
      ? "matched" : "different_period_bounds";
    return [{ period: (first ?? next)!.period, site: (first ?? next)!.site, window, changes: delta(first, next) }];
  });
  const map = (row: Archive) => new Map(row.ledger.sessions.map(item => [item.id, item]));
  const beforeSessions = map(a);
  const afterSessions = map(b);
  const changes = [...new Set([...beforeSessions.keys(), ...afterSessions.keys()])].sort(sorted).flatMap(id => {
    const from = information(beforeSessions.get(id));
    const to = information(afterSessions.get(id));
    return digest(from) !== digest(to) ? [{ id, from, to }] : [];
  });
  return { before: a.proof, after: b.proof, changedTerms: a.ledger.terms !== b.ledger.terms, revisions, changes };
}
