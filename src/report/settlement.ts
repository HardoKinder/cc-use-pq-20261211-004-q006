import { byKey, collect, integer, label, mapFields, sorted } from "../values.js";
import { read } from "../files.js";
import { archived, digest, publishOnce } from "./ledger.js";

interface Tariff { site: string; period: string; activity: string; cents: number; cap: number }

function tariff(value: unknown): Tariff {
  const item = mapFields(value, ["site", "period", "activity", "cents", "cap"], "tariff");
  return { site: label(item.site, "facility"), period: label(item.period, "period"),
    activity: label(item.activity, "registered activity"), cents: integer(item.cents, "cents per occupied minute", 0, 10_000),
    cap: integer(item.cap, "fee cap", 0, 5_000_000_000_000) };
}

export async function settlement(path: string, rules: string) {
  const [archive, raw] = await Promise.all([archived(path), read(rules)]);
  const body = mapFields(raw, ["format", "calendar", "tariffs"], "settlement rules");
  if (body.format !== "alpine-settlement/1" || body.calendar !== archive.ledger.calendar) {
    throw new Error("settlement rules use another calendar");
  }
  const index = byKey(collect(body.tariffs, 12_000, tariff), row => row.site + "/" + row.period + "/" + row.activity);
  const results = [];
  const rated = new Set<string>();
  let total = 0;
  for (const row of archive.ledger.ledger) {
    const key = row.site + "/" + row.period;
    const entries = [];
    for (const use of row.minutesByActivity) {
      const rateKey = key + "/" + use.activity;
      const form = index.get(rateKey);
      if (form) {
        rated.add(rateKey);
      }
      const fee = form ? Math.min(form.cap, use.minutes * form.cents) : 0;
      entries.push({ activity: use.activity, minutes: use.minutes, fee, state: form ? "rated" : "missing_rate" });
      total += fee;
      if (!Number.isSafeInteger(total)) {
        throw new Error("total exceeds supported currency range");
      }
    }
    if (entries.length || row.disputed) {
      results.push({ facility: row.site, period: row.period, entries, disputedMinutes: row.disputed });
    }
  }
  const unused = [...index.keys()].filter(key => !rated.has(key)).sort(sorted);
  return { format: "alpine-settlement-review/1", audit: archive.proof, tariff: digest(raw), total, results, unused };
}

export async function issueSettlement(path: string, rules: string, output: string) {
  const statement = await settlement(path, rules);
  const receipt = { proof: digest(statement), statement };
  await publishOnce(output, receipt);
  return receipt;
}

export async function verifySettlement(path: string, rules: string, output: string) {
  const receipt = mapFields(await read(output), ["proof", "statement"], "settlement proof");
  if (digest(receipt.statement) !== receipt.proof || digest(await settlement(path, rules)) !== receipt.proof) {
    throw new Error("settlement does not agree with archived rates and occupied minutes");
  }
  return { verified: true, proof: receipt.proof };
}

export async function matchInvoice(path: string, rules: string, invoice: string) {
  const [actual, raw] = await Promise.all([settlement(path, rules), read(invoice)]);
  const row = mapFields(raw, ["format", "tariff", "lines"], "invoice");
  if (row.format !== "alpine-charge-summary/1" || row.tariff !== actual.tariff) {
    throw new Error("invoice has another rate sheet");
  }
  const submitted = byKey(collect(row.lines, 12_000, line => {
    const item = mapFields(line, ["facility", "period", "activity", "cents"], "invoice entry");
    return { facility: label(item.facility, "facility"), period: label(item.period, "period"),
      activity: label(item.activity, "activity"), cents: integer(item.cents, "invoice cents", 0, 50_000_000_000_000) };
  }), entry => entry.facility + "/" + entry.period + "/" + entry.activity);
  const result = [];
  for (const usage of actual.results) {
    for (const charge of usage.entries) {
      const key = usage.facility + "/" + usage.period + "/" + charge.activity;
      const claimed = submitted.get(key);
      submitted.delete(key);
      const verdict = charge.state !== "rated" ? "no_rate" : !claimed ? "missing_claim" :
        claimed.cents === charge.fee ? "matches" : "different";
      result.push({ key, claimed: claimed?.cents ?? null, expected: charge.fee, verdict });
    }
  }
  for (const [key, item] of [...submitted].sort(([a], [b]) => sorted(a, b))) {
    result.push({ key, claimed: item.cents, expected: 0, verdict: "unexpected" });
  }
  return { format: "alpine-invoice-audit/1", ledger: actual.audit, invoice: digest(raw), result };
}
