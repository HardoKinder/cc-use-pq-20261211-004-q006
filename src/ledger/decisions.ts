import { encode, sorted } from "../values.js";
import type { Item } from "../stream/intake.js";
import type { Contract, Venue } from "./terms.js";

type Booking = Extract<Item, { type: "session" }>;
type Action = Exclude<Item, Booking>;
type Span = Item["origin"];
export interface Session {
  id: string;
  site: string;
  revision: number;
  from: number;
  to: number;
  count: number;
  activity: string;
  source: Span;
  move?: Span;
  observations: Span[];
  state: "confirmed" | "awaiting" | "unused" | "disputed" | "canceled" | "invalid_site";
}

export interface Finding {
  session: string;
  origin: Span;
  issue: "foreign_source" | "repeated_event" | "conflicting_event" | "outside_terms" |
    "unknown_session" | "prior_revision" | "after_cancel";
}

function compare(a: Item, b: Item) {
  return a.received - b.received || sorted(a.origin.source, b.origin.source) || a.origin.start - b.origin.start;
}
function semantic(item: Item) {
  const { origin: _file, ...data } = item;
  return encode(data);
}

function uniqueEvents(events: Item[], results: Finding[]) {
  const keyed = new Map<string, Item[]>();
  for (const value of events) {
    const key = value.registrar + "/" + value.key;
    const list = keyed.get(key) ?? [];
    list.push(value);
    keyed.set(key, list);
  }
  const usable: Item[] = [];
  const contested = new Set<string>();
  for (const list of keyed.values()) {
    list.sort(compare);
    const [initial, ...copies] = list;
    const issue = copies.some(value => semantic(initial) !== semantic(value)) ? "conflicting_event" : "repeated_event";
    const affected = issue === "conflicting_event" ? list : copies;
    for (const event of affected) {
      results.push({ issue, session: event.type === "session" ? event.key : event.session, origin: event.origin });
    }
    if (issue === "conflicting_event") {
      for (const event of list) {
        contested.add(event.type === "session" ? event.key : event.session);
      }
    } else {
      usable.push(initial);
    }
  }
  return { usable, contested };
}

function permitted(venue: Venue | undefined, booking: Booking) {
  return venue && venue.types.includes(booking.activity) && venue.maximum >= booking.count;
}

function decide(booking: Booking, actions: Action[], terms: Contract, contested: boolean, findings: Finding[]) {
  const { key: id, activity, from, to, count, origin: source } = booking;
  const base = { id, site: booking.site, revision: 1, activity, from, to, count, source };
  const state: Session = { ...base, state: "awaiting", observations: [] };
  const original = terms.venues.get(booking.site);
  if (!original || original.owner !== booking.registrar) {
    state.state = "invalid_site";
    findings.push({ session: id, origin: source, issue: "foreign_source" });
    return state;
  }
  if (contested) {
    state.state = "disputed";
    return state;
  }
  function reject(event: Action, issue: Finding["issue"]) {
    findings.push({ session: id, origin: event.origin, issue });
  }
  const visible = actions.filter(item => {
    if (item.received < booking.received) {
      reject(item, "prior_revision");
      return false;
    }
    return true;
  });
  const stages = new Map<number, Action[]>();
  for (const item of visible) {
    const minute = item.received;
    const group = stages.get(minute) ?? [];
    group.push(item);
    stages.set(minute, group);
  }
  let changedAt = booking.received;
  let latestObservation = -1;
  const dispositions = new Set<string>();
  for (const [minute, together] of [...stages].sort(([a], [b]) => a - b)) {
    const corrections = together.filter(item => item.type !== "observed");
    const witnesses = together.filter(item => item.type === "observed");
    const venue = terms.venues.get(state.site)!;
    const valid = corrections.filter(item => {
      if (item.registrar !== venue.owner) {
        reject(item, "foreign_source");
      } else if (state.state === "canceled") {
        reject(item, "after_cancel");
      } else if ((item.type === "move" ? item.supersedes : item.revision) !== state.revision) {
        reject(item, "prior_revision");
      } else {
        return true;
      }
      return false;
    });
    const effects = new Set(valid.map(row => row.type === "move" ? "move/" + row.toSite : "cancel"));
    if (effects.size > 1) {
      state.state = "disputed";
      break;
    }
    if (valid.length) {
      const operation = valid.sort(compare)[0];
      if (operation.type === "cancel") {
        state.state = "canceled";
        state.observations = [];
      } else {
        const target = terms.venues.get(operation.toSite);
        if (!permitted(target, booking) || target?.owner !== venue.owner) {
          reject(operation, "outside_terms");
        } else {
          state.site = operation.toSite;
          state.revision++;
          state.move = operation.origin;
          changedAt = minute;
          latestObservation = -1;
          dispositions.clear();
          state.observations = [];
        }
      }
    }
    if (state.state === "canceled") {
      for (const item of witnesses) {
        reject(item, "after_cancel");
      }
      continue;
    }
    const inspector = terms.venues.get(state.site)!.inspector;
    for (const item of witnesses.sort(compare)) {
      if (item.registrar !== inspector) {
        reject(item, "foreign_source");
      } else if (item.revision !== state.revision || minute < Math.max(changedAt, booking.to)) {
        reject(item, "prior_revision");
      } else {
        if (latestObservation < minute) {
          latestObservation = minute;
          dispositions.clear();
          state.observations = [];
        }
        dispositions.add(item.disposition);
        state.observations.push(item.origin);
      }
    }
  }
  if (state.state === "awaiting") {
    if (!permitted(terms.venues.get(state.site), booking)) {
      state.state = "invalid_site";
    } else if (dispositions.size > 1) {
      state.state = "disputed";
    } else if (dispositions.has("unused")) {
      state.state = "unused";
    } else if (dispositions.has("used")) {
      state.state = "confirmed";
    }
  }
  return state;
}

export function decideSessions(items: Item[], terms: Contract, asOf: number) {
  const findings: Finding[] = [];
  const { usable, contested } = uniqueEvents(items.filter(item => item.received <= asOf), findings);
  const bookings = new Map<string, Booking[]>();
  const changes = new Map<string, Action[]>();
  for (const item of usable) {
    if (item.type === "session") {
      const rows = bookings.get(item.key) ?? [];
      rows.push(item);
      bookings.set(item.key, rows);
    } else {
      const rows = changes.get(item.session) ?? [];
      rows.push(item);
      changes.set(item.session, rows);
    }
  }
  const sessions = [...bookings.keys()].sort(sorted).map(key => {
    const list = bookings.get(key)!.sort(compare);
    return decide(list[0], changes.get(key) ?? [], terms, list.length !== 1 || contested.has(key), findings);
  });
  for (const [key, list] of changes) {
    if (!bookings.has(key)) {
      for (const row of list) {
        findings.push({ session: key, origin: row.origin, issue: "unknown_session" });
      }
    }
  }
  findings.sort((a, b) => sorted(a.session, b.session) || sorted(a.origin.source, b.origin.source)
    || a.origin.start - b.origin.start || sorted(a.issue, b.issue));
  return { sessions, findings };
}
