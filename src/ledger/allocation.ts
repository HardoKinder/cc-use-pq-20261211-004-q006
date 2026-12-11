import { sorted } from "../values.js";
import type { Contract, Period } from "./terms.js";
import type { Session } from "./decisions.js";

type Interval = { from: number; to: number };
interface Split extends Interval {
  sessions: string[];
  count: number;
  stage: "use" | "overlap";
}

function edges(allowed: Interval, sessions: Session[]) {
  const points = new Set([allowed.from, allowed.to]);
  for (const row of sessions) {
    if (row.from > allowed.from && row.from < allowed.to) {
      points.add(row.from);
    }
    if (row.to > allowed.from && row.to < allowed.to) {
      points.add(row.to);
    }
  }
  return [...points].sort((a, b) => a - b);
}

function sitePeriod(period: Period, site: string, sessions: Session[]) {
  const points = edges(period, sessions);
  const use: Split[] = [];
  let used = 0;
  let disputed = 0;
  let personMinutes = 0;
  const activities = new Map<string, number>();
  for (let index = 1; index < points.length; index++) {
    const from = points[index - 1];
    const to = points[index];
    const matching = sessions.filter(row => row.from <= from && to <= row.to);
    if (!matching.length) {
      continue;
    }
    const duration = to - from;
    if (matching.length === 1) {
      const row = matching[0];
      used += duration;
      personMinutes += row.count * duration;
      activities.set(row.activity, (activities.get(row.activity) ?? 0) + duration);
      use.push({ from, to, sessions: [row.id], count: row.count, stage: "use" });
    } else {
      disputed += duration;
      use.push({ from, to, sessions: matching.map(row => row.id).sort(sorted), count: 0, stage: "overlap" });
    }
  }
  return { period: period.period, site, from: period.from, to: period.to, used, disputed, personMinutes,
    minutesByActivity: [...activities].sort(([a], [b]) => sorted(a, b)).map(([activity, minutes]) => ({ activity, minutes })), use };
}

export function allocate(terms: Contract, sessions: Session[]) {
  const groups = new Map<string, Session[]>();
  const unaccounted: Array<{ session: string; minutes: number }> = [];
  for (const row of sessions) {
    if (row.state !== "confirmed") {
      continue;
    }
    const group = groups.get(row.site) ?? [];
    group.push(row);
    groups.set(row.site, group);
    const covered = terms.periods.reduce((sum, period) => sum +
      Math.max(0, Math.min(row.to, period.to) - Math.max(row.from, period.from)), 0);
    if (covered < row.to - row.from) {
      unaccounted.push({ session: row.id, minutes: row.to - row.from - covered });
    }
  }
  const sites = [...terms.venues.keys()].sort(sorted);
  const ledger = terms.periods.flatMap(period => sites.map(site => sitePeriod(period, site,
    (groups.get(site) ?? []).filter(row => row.from < period.to && period.from < row.to))));
  return { ledger, unaccounted };
}
