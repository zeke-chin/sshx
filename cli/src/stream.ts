import type { WsWinsize } from "../../src/lib/protocol";
import type { Connection } from "./connection";
import { Screen } from "./terminal";

// The server accepts a chunk index, but sends a byte offset. After a pruned
// replay the original chunk count is unknowable. Resume from zero in that
// case and discard the overlapping prefix using its absolute byte offset.
export class WindowStream {
  private screen: Screen;
  private nextByte?: bigint;
  private nextChunk: number | null = 0;
  private incomplete = false;
  private ping?: bigint;
  private timer?: ReturnType<typeof setTimeout>;
  ready = false;

  constructor(private id: number, private size: WsWinsize) {
    this.screen = new Screen(size);
  }

  subscribe(client: Connection, ping: bigint) {
    this.ready = false;
    this.ping = ping;
    clearTimeout(this.timer);
    client.send({ subscribe: [this.id, this.nextChunk ?? 0] });
    client.send({ ping });
  }

  pong(ping: bigint, wake: () => void) {
    if (this.ping !== ping || this.ready) return;
    // An empty subscription (including a fully caught-up one) has no reply.
    this.timer = setTimeout(() => {
      this.ready = true;
      wake();
    }, 350);
  }

  resize(size: WsWinsize) {
    this.screen.resize(size);
    this.size = size;
  }

  async append(client: Connection, seq: bigint, chunks: Uint8Array[]) {
    clearTimeout(this.timer);
    const data = Buffer.concat(chunks);
    const end = seq + BigInt(data.length);
    const expected = this.nextByte ?? 0n;
    const gap = seq > expected;
    if (gap || seq < expected) this.nextChunk = null;
    if (this.nextChunk !== null) this.nextChunk += chunks.length;
    if (gap) {
      this.incomplete = true;
      this.screen.dispose();
      this.screen = new Screen(this.size);
    }
    let bytes: Buffer | undefined;
    if (end > expected) {
      const start = gap ? seq : expected;
      bytes = await client.output(
        this.id,
        start,
        data.subarray(Number(start - seq)),
      );
      await this.screen.write(bytes);
      this.nextByte = end;
    }
    this.ready = true;
    return { bytes, gap: gap && expected > 0n };
  }

  snapshot() {
    return {
      id: this.id,
      output: this.screen.text(),
      // Match sshx's 2 MiB history limit even when we saw the full live stream.
      truncated: this.incomplete || (this.nextByte ?? 0n) > 2n * 1024n * 1024n,
    };
  }

  dispose() {
    clearTimeout(this.timer);
    this.screen.dispose();
  }
}
