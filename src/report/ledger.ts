import { randomUUID } from "node:crypto";
import { link, open, unlink } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { checksum, encode, integer, mapFields } from "../values.js";
import { read } from "../files.js";
import { capture, original } from "../stream/intake.js";
import { terms } from "../ledger/terms.js";
import { decideSessions } from "../ledger/decisions.js";
import { allocate } from "../ledger/allocation.js";

export interface Inputs {
  terms: string;
  capture: string;
  width: number;
}
export const digest = (value: unknown) => checksum(encode(value));

export async function preview(input: Inputs, asOf: number) {
  integer(asOf, "cutoff");
  const [form, extracts] = await Promise.all([read(input.terms), capture(input.capture, input.width)]);
  const settings = terms(form);
  const decisions = decideSessions(extracts.events, settings, asOf);
  return { format: "alpine-ledger/1", calendar: settings.calendar, cutoff: asOf,
    terms: digest(form), sources: extracts.stamps, problems: extracts.problems,
    ...decisions, ...allocate(settings, decisions.sessions) };
}

type Ledger = Awaited<ReturnType<typeof preview>>;
export async function publishOnce(output: string, data: unknown) {
  const temporary = join(dirname(output), "." + basename(output) + "." + randomUUID());
  const file = await open(temporary, "wx", 0o600);
  try {
    try {
      await file.writeFile(JSON.stringify(data, null, 2) + "\n");
      await file.sync();
    } finally {
      await file.close();
    }
    await link(temporary, output);
  } finally {
    await unlink(temporary);
  }
}

export async function issue(input: Inputs, cutoff: number, path: string) {
  const ledger = await preview(input, cutoff);
  const envelope = { ledger, proof: digest(ledger) };
  await publishOnce(path, envelope);
  return envelope;
}

export async function archived(path: string) {
  const envelope = mapFields(await read(path), ["ledger", "proof"], "ledger archive");
  const ledger = mapFields(envelope.ledger, ["format", "calendar", "cutoff", "terms", "sources", "problems",
    "sessions", "findings", "ledger", "unaccounted"], "frozen ledger");
  if (ledger.format !== "alpine-ledger/1" || digest(ledger) !== envelope.proof ||
      !Array.isArray(ledger.sessions) || !Array.isArray(ledger.ledger) || !Array.isArray(ledger.sources)) {
    throw new Error("frozen ledger has different content");
  }
  integer(ledger.cutoff, "archived cutoff");
  return { ledger: ledger as unknown as Ledger, proof: String(envelope.proof) };
}

export async function verify(input: Inputs, path: string) {
  const archive = await archived(path);
  if (digest(await preview(input, archive.ledger.cutoff)) !== archive.proof) {
    throw new Error("inputs do not reproduce the ledger");
  }
  return { verified: true, proof: archive.proof };
}

export async function trace(path: string, channels: string, id: string) {
  const source = await archived(path);
  const session = source.ledger.sessions.find(session => session.id === id);
  if (!session) {
    throw new Error("unknown session in this issue");
  }
  const origins = [session.source, ...(session.move ? [session.move] : []), ...session.observations];
  const evidence = [];
  for (const origin of origins) {
    const stamp = source.ledger.sources.find(stamp => stamp.source === origin.source);
    if (!stamp) {
      throw new Error("session points to an absent source");
    }
    evidence.push({ origin, original: await original(channels, stamp, origin) });
  }
  return { session, evidence };
}
