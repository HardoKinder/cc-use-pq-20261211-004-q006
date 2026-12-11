import { byKey, collect, integer, label, mapFields } from "../values.js";

export interface Period {
  period: string;
  from: number;
  to: number;
}

export interface Venue {
  site: string;
  area: string;
  owner: string;
  inspector: string;
  maximum: number;
  types: string[];
}

export interface Contract {
  calendar: string;
  periods: Period[];
  venues: Map<string, Venue>;
}

function season(raw: unknown): Period {
  const row = mapFields(raw, ["period", "from", "to"], "accounting period");
  const from = integer(row.from, "period start");
  return { period: label(row.period, "period"), from, to: integer(row.to, "period end", from + 1) };
}

function venue(raw: unknown): Venue {
  const row = mapFields(raw, ["site", "area", "owner", "inspector", "maximum", "activities"], "venue");
  const owner = label(row.owner, "owner");
  const inspector = label(row.inspector, "inspector");
  if (owner === inspector) {
    throw new Error("confirmation must come from an independent office");
  }
  const types = collect(row.activities, 80, item => label(item, "allowed activity"));
  if (new Set(types).size !== types.length || types.length === 0) {
    throw new Error("empty or repeated facility use");
  }
  return { site: label(row.site, "facility"), area: label(row.area, "area"),
    owner, inspector, maximum: integer(row.maximum, "maximum participants", 1, 1000), types };
}

export function terms(raw: unknown): Contract {
  const row = mapFields(raw, ["format", "calendar", "periods", "venues"], "park terms");
  if (row.format !== "alpine-terms/1") {
    throw new Error("unrecognized facility terms");
  }
  const periods = collect(row.periods, 280, season).sort((a, b) => a.from - b.from);
  byKey(periods, row => row.period);
  if (periods.length === 0) {
    throw new Error("an accounting period is required");
  }
  for (let i = 1; i < periods.length; i++) {
    if (periods[i].from < periods[i - 1].to) {
      throw new Error("periods overlap");
    }
  }
  const venues = byKey(collect(row.venues, 600, venue), item => item.site);
  if (venues.size === 0) {
    throw new Error("facilities are not registered");
  }
  return { calendar: label(row.calendar, "calendar"), periods, venues };
}
