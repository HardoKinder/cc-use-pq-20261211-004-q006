const maxFrame = 48 * 1024;
const maxDepth = 60;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

type Origin = { source: string; start: number; end: number };
export type Frame = { origin: Origin } & (
  { body: unknown } | { error: "outside_object" | "invalid_json" | "bounds" | "unfinished" | "unbalanced" }
);

type ErrorCode = Extract<Frame, { error: unknown }>["error"];
/**
 * Detects the structural boundary of UTF-8 JSON objects even when records
 * sit immediately next to each other. Quotes and escape state survive push().
 * LF outside an object ends a run of unexpected leading bytes.
 */
export class Objects {
  private readonly bytes = Buffer.allocUnsafe(maxFrame);
  private readonly nesting: number[] = [];
  private excess = 0;
  private used = 0;
  private offset = 0;
  private start = 0;
  private noise?: number;
  private inString = false;
  private slash = false;
  private error?: ErrorCode;
  private ended = false;

  constructor(private readonly source: string, private readonly output: (frame: Frame) => void) {}

  push(bytes: Uint8Array) {
    if (this.ended) {
      throw new Error("capture already closed");
    }
    for (const byte of bytes) {
      const index = this.offset++;
      if (this.nesting.length === 0) {
        if (byte === 123) {
          this.flushNoise(index);
          this.start = index;
          this.nesting.push(125);
          this.append(byte);
        } else if (byte === 10) {
          this.flushNoise(index);
        } else if (byte !== 32 && byte !== 9 && byte !== 13) {
          this.noise ??= index;
        }
      } else {
        this.append(byte);
        this.structure(byte);
      }
    }
  }

  finish() {
    if (this.ended) {
      return;
    }
    this.ended = true;
    if (this.nesting.length) {
      this.output({ origin: this.origin(this.start, this.offset), error: this.error ?? "unfinished" });
    }
    this.flushNoise(this.offset);
  }

  private append(byte: number) {
    if (this.used === this.bytes.length) {
      this.error ??= "bounds";
    } else if (!this.error) {
      this.bytes[this.used++] = byte;
    }
  }

  private structure(byte: number) {
    if (this.inString) {
      if (this.slash) {
        this.slash = false;
      } else if (byte === 92) {
        this.slash = true;
      } else if (byte === 34) {
        this.inString = false;
      } else if (byte < 32) {
        this.error ??= "invalid_json";
      }
      return;
    }
    if (byte === 34) {
      this.inString = true;
    } else if (byte === 123 || byte === 91) {
      if (this.nesting.length >= maxDepth) {
        this.excess++;
        this.error ??= "bounds";
      } else {
        this.nesting.push(byte === 123 ? 125 : 93);
      }
    } else if (byte === 125 || byte === 93) {
      if (this.excess > 0) {
        this.excess--;
      } else {
        if (this.nesting.pop() !== byte) {
          this.error ??= "unbalanced";
        }
        if (this.nesting.length === 0) {
          this.complete();
        }
      }
    }
  }

  private complete() {
    const origin = this.origin(this.start, this.offset);
    let body: unknown;
    let error = this.error;
    if (!error) {
      try {
        body = JSON.parse(utf8.decode(this.bytes.subarray(0, this.used)));
      } catch {
        error = "invalid_json";
      }
    }
    this.used = 0;
    this.error = undefined;
    this.output(error ? { origin, error } : { origin, body });
  }

  private flushNoise(end: number) {
    if (this.noise !== undefined) {
      this.output({ origin: this.origin(this.noise, end), error: "outside_object" });
      this.noise = undefined;
    }
  }

  private origin(start: number, end: number): Origin {
    return { source: this.source, start, end };
  }
}
