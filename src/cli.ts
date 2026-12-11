import { resolve } from "node:path";
import { digit, label } from "./values.js";
import { archived, issue, preview, trace, verify, type Inputs } from "./report/ledger.js";
import { compare } from "./report/compare.js";
import { assess, issueAssessment, verifyAssessment } from "./report/targets.js";
import { issueCounter, reconcile, verifyCounter } from "./report/reconcile.js";
import { issueSummary, publishSummary } from "./report/outreach.js";

import { capacity, saveCapacity, verifyCapacity } from "./report/capacity.js";
import { extract, saveExtract, verifyExtract } from "./report/extract.js";
import { checkCalendar, issueCalendar, verifyCalendar } from "./report/calendar-audit.js";

import { issueSettlement, matchInvoice, settlement, verifySettlement } from "./report/settlement.js";

function options(tokens: string[]) {
  const values = new Map<string, string>();
  if (tokens.length % 2) {
    throw new Error("missing option value");
  }
  for (let index = 0; index < tokens.length; index += 2) {
    const key = tokens[index];
    const value = tokens[index + 1];
    if (key[0] !== "-" || key[1] !== "-" || !value || values.has(key)) {
      throw new Error("invalid or repeated option " + key);
    }
    values.set(key, value);
  }
  function take(name: string, fallback?: string) {
    const key = "--" + name;
    const value = values.get(key) ?? fallback;
    if (value === undefined) {
      throw new Error("missing " + key);
    }
    values.delete(key);
    return value;
  }
  const path = (name: string) => resolve(take(name));
  const cutoff = () => digit(take("at"), "cutoff");
  const inputs = (): Inputs => ({ terms: path("terms"), capture: path("capture"),
    width: digit(take("width", "8192"), "width", 1, 65536) });
  function done<T>(run: () => T) {
    if (values.size) {
      throw new Error("unsupported option " + values.keys().next().value);
    }
    return run();
  }
  return { take, path, cutoff, inputs, done };
}

async function main(argv: string[]) {
  const [action, ...tokens] = argv;
  const { take, path, cutoff, inputs, done } = options(tokens);
  if (action === "preview" || action === "issue" || action === "verify") {
    const settings = inputs();
    if (action === "verify") {
      const frozen = path("archive");
      return done(() => verify(settings, frozen));
    }
    const at = cutoff();
    if (action === "issue") {
      const out = path("out");
      return done(() => issue(settings, at, out));
    }
    return done(() => preview(settings, at));
  }
  if (action === "trace") {
    const from = path("archive");
    const capture = path("capture");
    const session = label(take("session"), "session");
    return done(() => trace(from, capture, session));
  }
  if (action === "read") {
    const from = path("archive");
    return done(() => archived(from));
  }
  if (action === "compare") {
    const from = path("before");
    const to = path("after");
    return done(() => compare(from, to));
  }
  if (action === "targets" || action === "issue-targets" || action === "verify-targets") {
    const from = path("archive");
    const goals = path("objectives");
    if (action === "issue-targets") {
      const out = path("out");
      return done(() => issueAssessment(from, goals, out));
    }
    if (action === "verify-targets") {
      const out = path("out");
      return done(() => verifyAssessment(from, goals, out));
    }
    return done(() => assess(from, goals));
  }
  if (action === "counter" || action === "issue-counter" || action === "verify-counter") {
    const from = path("archive");
    const counter = path("counter");
    if (action === "verify-counter") {
      const out = path("out");
      return done(() => verifyCounter(from, counter, out));
    }
    const at = cutoff();
    if (action === "issue-counter") {
      const out = path("out");
      return done(() => issueCounter(from, counter, at, out));
    }
    return done(() => reconcile(from, counter, at));
  }
  if (action === "summary" || action === "issue-summary") {
    const from = path("archive");
    const permissions = path("permissions");
    if (action === "issue-summary") {
      const out = path("out");
      return done(() => issueSummary(from, permissions, out));
    }
    return done(() => publishSummary(from, permissions));
  }
  if (action === "capacity" || action === "issue-capacity" || action === "verify-capacity") {
    const from = path("archive");
    const calendar = path("calendar");
    if (action === "issue-capacity") {
      const out = path("out");
      return done(() => saveCapacity(from, calendar, out));
    }
    if (action === "verify-capacity") {
      const out = path("out");
      return done(() => verifyCapacity(from, calendar, out));
    }
    return done(() => capacity(from, calendar));
  }
  if (action === "extract" || action === "issue-extract" || action === "verify-extract") {
    const from = path("archive");
    const form = path("selection");
    if (action === "issue-extract") {
      const out = path("out");
      return done(() => saveExtract(from, form, out));
    }
    if (action === "verify-extract") {
      const out = path("out");
      return done(() => verifyExtract(from, form, out));
    }
    return done(() => extract(from, form));
  }
  if (action === "closures" || action === "issue-closures" || action === "verify-closures") {
    const from = path("archive");
    const notices = path("notices");
    if (action === "verify-closures") {
      const out = path("out");
      return done(() => verifyCalendar(from, notices, out));
    }
    const at = cutoff();
    if (action === "issue-closures") {
      const out = path("out");
      return done(() => issueCalendar(from, notices, at, out));
    }
    return done(() => checkCalendar(from, notices, at));
  }
  if (action === "settlement" || action === "issue-settlement" || action === "verify-settlement") {
    const from = path("archive");
    const tariff = path("tariffs");
    if (action === "issue-settlement") {
      const out = path("out");
      return done(() => issueSettlement(from, tariff, out));
    }
    if (action === "verify-settlement") {
      const out = path("out");
      return done(() => verifySettlement(from, tariff, out));
    }
    return done(() => settlement(from, tariff));
  }
  if (action === "invoice") {
    const from = path("archive");
    const tariff = path("tariffs");
    const invoice = path("invoice");
    return done(() => matchInvoice(from, tariff, invoice));
  }
  if (action === "help") {
    return done(() => ({
      preview: "--terms FILE --capture FILE --at MINUTE [--width BYTES]",
      issue: "--terms FILE --capture FILE --at MINUTE --out FILE",
      trace: "--archive FILE --capture FILE --session ID",
      counter: "--archive FILE --counter FILE --at MINUTE",
      capacity: "--archive FILE --calendar FILE",
      extract: "--archive FILE --selection FILE",
      closures: "--archive FILE --notices FILE --at MINUTE",
      summary: "--archive FILE --permissions FILE",
      targets: "--archive FILE --objectives FILE",
    }));
  }
  throw new Error("choose preview, issue, verify, read, trace, compare, targets, counter or summary");
}

try {
  console.log(JSON.stringify(await main(process.argv.slice(2)), null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
