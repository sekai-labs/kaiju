import { open } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";

/**
 * Incrementally reads a growing k6 JSON output file. k6 appends one JSON
 * object per line, both metric definitions and points.
 */
export class K6JsonStream {
  private offset = 0;
  private remainder = "";
  private decoder = new StringDecoder("utf8");
  private timer: NodeJS.Timeout | null = null;
  private active: Promise<void> | null = null;
  private closed = false;

  constructor(
    private readonly path: string,
    private readonly onLine: (line: string) => void,
  ) {}

  start(intervalMs = 250): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.drain().catch(() => {});
    }, intervalMs);
    this.timer.unref?.();
  }

  /** Read all bytes available now. Concurrent calls share one read. */
  drain(): Promise<void> {
    if (this.closed) return Promise.resolve();
    if (this.active) return this.active;
    this.active = this.readAvailable().finally(() => {
      this.active = null;
    });
    return this.active;
  }

  private async readAvailable(): Promise<void> {
    try {
      const handle = await open(this.path, "r");
      try {
        const stats = await handle.stat();
        if (stats.size > this.offset) {
          const length = stats.size - this.offset;
          const buffer = Buffer.alloc(length);
          const { bytesRead } = await handle.read(buffer, 0, length, this.offset);
          this.offset += bytesRead;
          this.remainder += this.decoder.write(buffer.subarray(0, bytesRead));
          this.processLines();
        }
      } finally {
        await handle.close();
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") throw error;
    }
  }

  /** Drain until the file stops growing, then flush the decoder and remainder. */
  async stop(): Promise<void> {
    if (this.closed) return;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    for (let pass = 0; pass < 5; pass += 1) {
      const before = this.offset;
      await this.drain();
      if (this.offset === before) break;
    }
    this.remainder += this.decoder.end();
    this.processLines();
    if (this.remainder.trim().length > 0) {
      this.onLine(this.remainder);
      this.remainder = "";
    }
    this.closed = true;
  }

  private processLines(): void {
    let newline = this.remainder.indexOf("\n");
    while (newline !== -1) {
      const line = this.remainder.slice(0, newline);
      this.remainder = this.remainder.slice(newline + 1);
      if (line.trim().length > 0) this.onLine(line);
      newline = this.remainder.indexOf("\n");
    }
  }
}
