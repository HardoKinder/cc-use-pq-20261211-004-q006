import { createHash } from "node:crypto";

export function mapFields(raw: unknown, accepted: readonly string[], label: string) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("invalid " + label + " object");
  }
  const value = raw as Record<string, unknown>;
  for (const name of Object.keys(value)) {
    if (!accepted.includes(name)) {
      throw new Error("unknown " + label + " field " + name);
    }
  }
  return value;
}

export function label(value: unknown, name: string): string {
  if (typeof value !== "string" || !/^[A-Za-z][A-Za-z0-9_-]{0,47}$/.test(value)) {
    throw new Error("invalid " + name);
  }
  return value;
}

export function integer(value: unknown, name: string, lower = 0, upper = 1_000_000_000) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < lower || value > upper) {
    throw new Error("invalid " + name);
  }
  return value;
}

export function digit(value: string, name: string, lower?: number, upper?: number) {
  if (!/^(0|[1-9][0-9]{0,9})$/.test(value)) {
    throw new Error("invalid numeric field " + name);
  }
  return integer(Number(value), name, lower, upper);
}

export function collect<T>(raw: unknown, max: number, decode: (data: unknown) => T): T[] {
  if (!Array.isArray(raw) || raw.length > max) {
    throw new Error("invalid data collection");
  }
  return raw.map(decode);
}

export function sorted(a: string, b: string) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function byKey<T>(values: readonly T[], key: (value: T) => string) {
  const result = new Map<string, T>();
  for (const value of values) {
    const name = key(value);
    if (result.has(name)) {
      throw new Error("duplicate key " + name);
    }
    result.set(name, value);
  }
  return result;
}

export function encode(value: unknown): string {
  if (value === null || typeof value !== "object") {
    const json = JSON.stringify(value);
    if (typeof json !== "string") {
      throw new Error("value cannot be recorded");
    }
    return json;
  }
  if (Array.isArray(value)) {
    return "[" + value.map(encode).join(",") + "]";
  }
  const fields = value as Record<string, unknown>;
  return "{" + Object.keys(fields).sort(sorted).map(name => JSON.stringify(name) + ":" + encode(fields[name])).join(",") + "}";
}

export function checksum(value: Uint8Array | string) {
  return createHash("sha256").update(value).digest("hex");
}
