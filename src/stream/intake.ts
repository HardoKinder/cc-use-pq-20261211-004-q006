import { dirname } from "node:path";
import { realpath } from "node:fs/promises";
import { byKey, checksum, collect, integer, label, mapFields, sorted } from "../values.js";
import { load, read, whole, within } from "../files.js";
import { Objects, type Frame } from "./objects.js";

export interface Stamp {
  source: string;
  registrar: string;
  size: number;
  hash: string;
}
export type Evidence = { origin: Frame["origin"]; registrar: string };
export type Fault = { origin: Frame["origin"]; reason: string };
type Session = { type: "session"; site: string; activity: string; count: number; from: number; to: number };
type Correction = { type: "move"; toSite: string; session: string; supersedes: number };
type Confirmation = { type: "observed"; session: string; revision: number; disposition: "used" | "unused" };
type Cancel = { type: "cancel"; session: string; revision: number };
export type Item = (Session | Correction | Confirmation | Cancel) & Evidence & {
  key: string;
  received: number;
};

function field(raw: unknown, extra: readonly string[]) {
  return mapFields(raw, ["type", "key", "received", ...extra], "event");
}

function transaction(raw: unknown, evidence: Evidence): Item {
  if (!raw || typeof raw !== "object" || !("type" in raw)) {
    throw new Error("event type is missing");
  }
  let data: Record<string, unknown>;
  let event: Session | Correction | Confirmation | Cancel;
  switch (raw.type) {
    case "session": {
      data = field(raw, ["site", "activity", "count", "from", "to"]);
      const from = integer(data.from, "time of entry");
      event = { type: "session", site: label(data.site, "facility"), activity: label(data.activity, "activity"),
        count: integer(data.count, "participants", 1, 1000), from, to: integer(data.to, "time of exit", from + 1) };
      break;
    }
    case "move":
      data = field(raw, ["toSite", "session", "supersedes"]);
      event = { type: "move", toSite: label(data.toSite, "new facility"), session: label(data.session, "session"),
        supersedes: integer(data.supersedes, "revision", 1) };
      break;
    case "cancel":
      data = field(raw, ["session", "revision"]);
      event = { type: "cancel", session: label(data.session, "session"), revision: integer(data.revision, "revision", 1) };
      break;
    case "observed":
      data = field(raw, ["session", "revision", "disposition"]);
      if (data.disposition !== "used" && data.disposition !== "unused") {
        throw new Error("unknown observation disposition");
      }
      event = { type: "observed", session: label(data.session, "session"), revision: integer(data.revision, "revision", 1),
        disposition: data.disposition };
      break;
    default:
      throw new Error("unknown event type");
  }
  return { ...evidence, ...event, key: label(data.key, "event key"), received: integer(data.received, "receipt minute") };
}

async function register(file: string) {
  const raw = mapFields(await read(file), ["channels"], "stream settings");
  const channels = collect(raw.channels, 75, entry => {
    const row = mapFields(entry, ["id", "file", "registrar"], "source");
    if (typeof row.file !== "string" || row.file.length > 300 || row.file.includes("\0")) {
      throw new Error("invalid capture filename");
    }
    return { id: label(row.id, "source id"), registrar: label(row.registrar, "registrar"), file: row.file };
  }).sort((a, b) => sorted(a.id, b.id));
  byKey(channels, row => row.id);
  return { channels, base: await realpath(dirname(file)) };
}

const limit = 8 * 1024 * 1024;

export async function capture(file: string, width: number) {
  integer(width, "input width", 1, 65536);
  const { channels, base } = await register(file);
  const events: Item[] = [];
  const problems: Fault[] = [];
  const stamps: Stamp[] = [];
  const tracked = new Set<string>();
  for (const ch of channels) {
    const path = await within(base, ch.file);
    if (tracked.has(path)) {
      throw new Error("duplicate capture path");
    }
    tracked.add(path);
    const parser = new Objects(ch.id, entry => {
      if ("error" in entry) {
        problems.push({ origin: entry.origin, reason: entry.error });
      } else {
        try {
          events.push(transaction(entry.body, { origin: entry.origin, registrar: ch.registrar }));
        } catch (error) {
          problems.push({ origin: entry.origin, reason: error instanceof Error ? error.message : "invalid record" });
        }
      }
      if (events.length + problems.length > 40_000) {
        throw new Error("too many records in one capture");
      }
    });
    const data = await load(path, limit, part => parser.push(part), width);
    parser.finish();
    stamps.push({ source: ch.id, registrar: ch.registrar, size: data.bytes, hash: data.hash });
  }
  return { events, problems, stamps };
}

export async function original(file: string, stamp: Stamp, origin: Frame["origin"]) {
  if (origin.source !== stamp.source || !Number.isSafeInteger(origin.start) ||
      !Number.isSafeInteger(origin.end) || origin.start < 0 || origin.end <= origin.start || origin.end > stamp.size) {
    throw new Error("recorded origin out of bounds");
  }
  const { channels, base } = await register(file);
  const chosen = channels.find(row => row.id === stamp.source && row.registrar === stamp.registrar);
  if (!chosen) {
    throw new Error("recorded source is not in this inventory");
  }
  const data = await whole(await within(base, chosen.file), limit);
  if (data.length !== stamp.size || checksum(data) !== stamp.hash) {
    throw new Error("source is not the archived capture");
  }
  return data.subarray(origin.start, origin.end).toString("base64");
}
