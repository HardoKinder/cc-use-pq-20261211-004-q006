import { byKey, collect, integer, label, mapFields, sorted } from "../values.js";
import { read } from "../files.js";
import { archived, digest, publishOnce } from "./ledger.js";

interface Grant {
  site: string;
  period: string;
  minGroups: number;
  categories: string[];
}

function grant(raw: unknown): Grant {
  const row = mapFields(raw, ["site", "period", "minGroups", "categories"], "disclosure permission");
  const categories = collect(row.categories, 80, val => label(val, "activity"));
  if (new Set(categories).size !== categories.length || !categories.length) {
    throw new Error("missing or repeated permitted use categories");
  }
  return { site: label(row.site, "facility"), period: label(row.period, "period"), categories,
    minGroups: integer(row.minGroups, "minimum distinct sessions", 1, 1000) };
}

export async function publishSummary(ledger: string, permissions: string) {
  const [archive, raw] = await Promise.all([archived(ledger), read(permissions)]);
  const settings = mapFields(raw, ["format", "ledger", "audience", "grants"], "audience permission");
  if (settings.format !== "alpine-outreach/1" || settings.ledger !== archive.proof) {
    throw new Error("disclosure permissions do not apply to this ledger");
  }
  const grants = byKey(collect(settings.grants, 4000, grant), item => item.site + "/" + item.period);
  const sessions = new Map(archive.ledger.sessions.map(item => [item.id, item]));
  const permitted = [];
  let omitted = 0;
  for (const row of archive.ledger.ledger) {
    const agreement = grants.get(row.site + "/" + row.period);
    if (!agreement) {
      continue;
    }
    for (const activity of agreement.categories) {
      const minutes = row.minutesByActivity.find(entry => entry.activity === activity)?.minutes ?? 0;
      const included = new Set(row.use.flatMap(entry => entry.stage === "use"
        ? entry.sessions.filter(id => sessions.get(id)?.activity === activity) : []));
      if (included.size < agreement.minGroups) {
        omitted++;
      } else {
        permitted.push({ site: row.site, period: row.period, activity, minutes, groups: included.size });
      }
    }
  }
  permitted.sort((a, b) => sorted(a.period, b.period) || sorted(a.site, b.site) || sorted(a.activity, b.activity));
  return { format: "alpine-outreach-summary/1", audience: label(settings.audience, "audience"), ledger: archive.proof,
    permission: digest(raw), permitted, omitted };
}

export async function issueSummary(ledger: string, permissions: string, file: string) {
  const summary = await publishSummary(ledger, permissions);
  const signed = { proof: digest(summary), summary };
  await publishOnce(file, signed);
  return signed;
}
