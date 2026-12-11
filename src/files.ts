import {createHash} from "node:crypto";
import {constants} from "node:fs";
import {open,realpath} from "node:fs/promises";
import {isAbsolute,relative,resolve,sep} from "node:path";
const inputLimit = 8 * 1024 * 1024;
const utf8 = new TextDecoder("utf-8", { fatal: true });

export async function load(location: string, maximum: number, consume: (chunk: Buffer) => void, width: number) {
  const file = await open(location, constants.O_RDONLY | constants.O_NONBLOCK);
  try {
    const before = await file.stat({ bigint: true });
    if (!before.isFile() || before.size > BigInt(maximum)) {
      throw new Error("input must be a regular file within its size limit");
    }
    const digest = createHash("sha256");
    const buffer = Buffer.alloc(width);
    let count = 0;
    for (;;) {
      const remain = Number(before.size) - count;
      if (remain === 0) {
        break;
      }
      const { bytesRead } = await file.read(buffer, 0, Math.min(remain, buffer.length), count);
      if (bytesRead === 0) {
        throw new Error("input shortened during read");
      }
      const part = buffer.subarray(0, bytesRead);
      digest.update(part);
      consume(part);
      count += bytesRead;
    }
    const after = await file.stat({ bigint: true });
    if (after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) {
      throw new Error("input changed during read");
    }
    return { bytes: count, hash: digest.digest("hex") };
  } finally {
    await file.close();
  }
}

export async function whole(file: string, limit = inputLimit) {
  const parts: Buffer[] = [];
  await load(file, limit, bytes => parts.push(Buffer.from(bytes)), 65536);
  return Buffer.concat(parts);
}

export async function read(file: string): Promise<unknown> {
  return JSON.parse(utf8.decode(await whole(file)));
}

export async function within(directory: string, file: string) {
  if (isAbsolute(file)) {
    throw new Error("source must use an inventory-relative path");
  }
  const found = await realpath(resolve(directory, file));
  const back = relative(directory, found);
  if (!back || back === ".." || back.startsWith(".." + sep) || isAbsolute(back)) {
    throw new Error("source escaped the inventory");
  }
  return found;
}

