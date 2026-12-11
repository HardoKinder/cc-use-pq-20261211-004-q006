import { collect, integer, label, mapFields, sorted } from "../values.js";
import { read } from "../files.js";
import { archived, digest, publishOnce } from "./ledger.js";

interface Portion {
  site: string;
  period: string;
  from: number;
  to: number;
}

function portion(value: unknown): Portion {
  const row = mapFields(value, ["site", "period", "from", "to"], "accounting extract");
  const from = integer(row.from, "extract begins");
  return { site: label(row.site, "site"), period: label(row.period, "period"), from,
    to: integer(row.to, "extract ends", from + 1) };
}

type Ledger = Awaited<ReturnType<typeof archived>>["ledger"]["ledger"][number];
function pick(range: Portion, entry?: Ledger) {
  if (!entry || range.from < entry.from || range.to > entry.to) {
    return { ...range, state: "outside_scope" as const };
  }
  const use = [];
  let busy = 0;
  let disputed = 0;
  let count = 0;
  for (const row of entry.use) {
    const from = Math.max(row.from, range.from);
    const to = Math.min(row.to, range.to);
    if (from >= to) {
      continue;
    }
    if (row.stage === "use") {
      busy += to - from;
      count += (to - from) * row.count;
    } else {
      disputed += to - from;
    }
    use.push({ ...row, from, to });
  }
  return { ...range, state: "within_scope" as const, use, busy, disputed, count };
}

export async function extract(path: string, selection: string) {
  const [archive, raw] = await Promise.all([archived(path), read(selection)]);
  const parts = mapFields(raw, ["format", "ledger", "portions"], "extract order");
  if (parts.format !== "alpine-extract/1" || parts.ledger !== archive.proof) {
    throw new Error("extract does not apply to this ledger");
  }
  const portionList = collect(parts.portions, 2500, portion).sort((a, b) =>
    sorted(a.site, b.site) || sorted(a.period, b.period) || a.from - b.from || a.to - b.to);
  if (!portionList.length) {
    throw new Error("empty extract range");
  }
  for (let i = 1; i < portionList.length; i++) {
    const a = portionList[i - 1], b = portionList[i];
    if (a.site === b.site && a.period === b.period && a.to > b.from) {
      throw new Error("extract intervals overlap");
    }
  }
  const actual = new Map(archive.ledger.ledger.map(row => [row.site + "/" + row.period, row]));
  const slices = portionList.map(row => pick(row, actual.get(row.site + "/" + row.period)));
  const chosen = new Set(slices.flatMap(slice => slice.state === "within_scope" ? slice.use.flatMap(row => row.sessions) : []));
  const provenance = archive.ledger.sessions.filter(row => chosen.has(row.id)).map(row => ({
    id: row.id, original: row.source, move: row.move ?? null, observations: row.observations,
  }));
  return { format: "alpine-ledger-extract/1", audit: archive.proof, selection: digest(raw), slices, provenance };
}

export async function saveExtract(path: string, selection: string, output: string) {
  const detail = await extract(path, selection);
  const envelope = { proof: digest(detail), detail };
  await publishOnce(output, envelope);
  return envelope;
}

export async function verifyExtract(path: string, selection: string, output: string) {
  const data = mapFields(await read(output), ["proof", "detail"], "extract archive");
  if (digest(data.detail) !== data.proof || digest(await extract(path, selection)) !== data.proof) {
    throw new Error("extract does not match its source or request");
  }
  return { verified: true, proof: data.proof };
}
