import { byKey, collect, integer, label, mapFields, sorted } from "../values.js";
import { read } from "../files.js";
import { archived, digest, publishOnce } from "./ledger.js";

interface Goal {
  period: string;
  facility: string;
  minMinutes: number;
  minTypes: number;
  maxDisputed: number;
}
function goal(raw: unknown): Goal {
  const item = mapFields(raw, ["period", "facility", "minMinutes", "minTypes", "maxDisputed"], "performance goal");
  return { period: label(item.period, "period"), facility: label(item.facility, "facility"),
    minMinutes: integer(item.minMinutes, "floor minutes"), minTypes: integer(item.minTypes, "floor types", 1, 80),
    maxDisputed: integer(item.maxDisputed, "maximum contested minutes") };
}

export async function assess(ledger: string, objectives: string) {
  const [archive, raw] = await Promise.all([archived(ledger), read(objectives)]);
  const form = mapFields(raw, ["format", "calendar", "goals"], "operational targets");
  if (form.format !== "alpine-targets/1" || form.calendar !== archive.ledger.calendar) {
    throw new Error("objectives use a different calendar");
  }
  const goals = byKey(collect(form.goals, 9000, goal), item => item.period + "/" + item.facility);
  const actual = new Map(archive.ledger.ledger.map(item => [item.period + "/" + item.site, item]));
  const results = [];
  for (const [key, item] of [...goals].sort(([a], [b]) => sorted(a, b))) {
    const basis = actual.get(key);
    if (!basis) {
      results.push({ period: item.period, facility: item.facility, state: "unknown_scope", goal: item });
      continue;
    }
    const available = basis.to - basis.from;
    if (item.minMinutes > available || item.maxDisputed > available) {
      results.push({ period: item.period, facility: item.facility, state: "invalid_target", goal: item });
      continue;
    }
    const deficit = { minutes: Math.max(0, item.minMinutes - basis.used),
      types: Math.max(0, item.minTypes - basis.minutesByActivity.length),
      disputes: Math.max(0, basis.disputed - item.maxDisputed) };
    const state = deficit.disputes > 0 ? "unresolved" : deficit.minutes > 0 || deficit.types > 0 ? "below" : "met";
    results.push({ period: item.period, facility: item.facility, state, deficit, observation: {
      used: basis.used, disputed: basis.disputed, types: basis.minutesByActivity.length, personMinutes: basis.personMinutes,
    } });
  }
  return { format: "alpine-performance/1", ledger: archive.proof, goals: digest(raw), results };
}

export async function issueAssessment(ledger: string, objectives: string, file: string) {
  const data = await assess(ledger, objectives);
  const score = { proof: digest(data), data };
  await publishOnce(file, score);
  return score;
}

export async function verifyAssessment(ledger: string, objectives: string, file: string) {
  const raw = mapFields(await read(file), ["proof", "data"], "frozen assessment");
  if (digest(raw.data) !== raw.proof || digest(await assess(ledger, objectives)) !== raw.proof) {
    throw new Error("assessment does not reproduce from the archived ledger and target");
  }
  return { verified: true, proof: raw.proof };
}
