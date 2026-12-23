import { argon2Sync, randomBytes } from "node:crypto";
import { decode, encode } from "cbor-x/index-no-eval";
import { Encrypt, type Argon2id } from "../../src/lib/encrypt";
import type { WsClient, WsServer } from "../../src/lib/protocol";
import { CliError, type parseLink } from "./options";

const argon2id: Argon2id = (p) =>
  argon2Sync("argon2id", {
    message: p.pass,
    nonce: p.salt,
    memory: p.mem,
    passes: p.time,
    parallelism: p.parallelism,
    tagLength: p.hashLen,
  });

export function cipher(key: string) {
  return Encrypt.new(key, argon2id);
}

type Link = ReturnType<typeof parseLink>;

// One connection per invocation. Never retry a write after losing its reply.
export class Connection {
  private socket: WebSocket;
  private reader: ReadableStreamDefaultReader<ArrayBuffer>;
  private deadline: number;
  private expectedOffset?: bigint;

  private constructor(
    endpoint: string,
    private encryption: Encrypt,
    timeout: number,
  ) {
    this.deadline = performance.now() + timeout;
    const socket = (this.socket = new WebSocket(endpoint));
    socket.binaryType = "arraybuffer";
    this.reader = new ReadableStream<ArrayBuffer>(
      {
        start(controller) {
          socket.onmessage = ({ data }) => {
            if (
              !(data instanceof ArrayBuffer) ||
              data.byteLength > (controller.desiredSize ?? 0)
            ) {
              controller.error(
                new CliError(
                  "PROTOCOL",
                  "Invalid or excessive WebSocket data.",
                ),
              );
              socket.close();
              return;
            }
            controller.enqueue(data);
          };
          socket.onerror = () =>
            controller.error(
              new CliError(
                "NETWORK",
                "Could not communicate with the sshx server.",
              ),
            );
          socket.onclose = ({ code }) => {
            if (code === 4404)
              controller.error(
                new CliError("NOT_FOUND", "Session not found or expired."),
              );
            else if (code === 4500)
              controller.error(
                new CliError(
                  "SERVER",
                  "The sshx server could not open the session.",
                ),
              );
            else if (controller.desiredSize !== null) controller.close();
          };
        },
      },
      { highWaterMark: 16 << 20, size: (chunk) => chunk?.byteLength ?? 0 },
    ).getReader();
  }

  static async open(link: Link, timeout: number) {
    const encryption = await cipher(link.key);
    const auth = await encryption.zeros();
    const write = link.writeKey
      ? await (await cipher(link.writeKey)).zeros()
      : null;
    const client = new Connection(link.endpoint, encryption, timeout);
    try {
      const { hello } = await client.next();
      if (!hello) throw new CliError("PROTOCOL", "Expected the sshx greeting.");
      client.send({ authenticate: [auth, write] });
      const { users } = await client.next();
      const me = users?.find(([id]) => id === hello[0]);
      if (!me) throw new CliError("PROTOCOL", "Missing session permissions.");
      for (;;) {
        const { shells } = await client.next();
        if (shells)
          return { client, shells, canWrite: me[1].canWrite === true };
      }
    } catch (error) {
      client.dispose();
      throw error;
    }
  }

  dispose() {
    this.socket.onmessage = this.socket.onclose = this.socket.onerror = null;
    this.socket.close();
    void this.reader.cancel().catch(() => {});
  }

  send(message: WsClient) {
    if (this.socket.readyState !== WebSocket.OPEN)
      throw new CliError("NETWORK", "Connection closed.");
    this.socket.send(encode(message));
  }

  // Every invocation sends at most one encrypted input frame.
  async input(id: number, text: string) {
    const offset = randomBytes(8).readBigUInt64BE();
    const data = await this.encryption.segment(
      0x200000000n,
      offset,
      Buffer.from(text),
    );
    this.send({ data: [id, data, offset] });
  }

  async output([id, seq, chunks]: NonNullable<WsServer["chunks"]>) {
    const offset = BigInt(seq);
    if (this.expectedOffset !== undefined && offset !== this.expectedOffset) {
      throw new CliError(
        "GAP",
        "The server dropped part of the terminal output.",
      );
    }
    const data = Buffer.concat(chunks);
    this.expectedOffset = offset + BigInt(data.length);
    const bytes = await this.encryption.segment(
      0x100000000n | BigInt(id),
      offset,
      data,
    );
    return Buffer.from(bytes);
  }

  async next(): Promise<WsServer>;
  async next(until: number): Promise<WsServer | null>;
  async next(until = Infinity): Promise<WsServer | null> {
    const now = performance.now();
    const timeout = new CliError(
      "TIMEOUT",
      "Timed out. Any submitted command may still be running.",
      124,
    );
    if (now >= this.deadline) throw timeout;
    if (now >= until) return null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        this.reader.read(),
        new Promise<null>((resolve, reject) => {
          timer = setTimeout(
            () => (until < this.deadline ? resolve(null) : reject(timeout)),
            Math.min(until, this.deadline) - now,
          );
        }),
      ]);
      if (!result) return null;
      if (result.done)
        throw new CliError("NETWORK", "Connection closed before confirmation.");
      let message: WsServer;
      try {
        message = decode(new Uint8Array(result.value));
      } catch {
        throw new CliError("PROTOCOL", "Invalid CBOR from sshx.");
      }
      if (message.invalidAuth !== undefined)
        throw new CliError("AUTH", "Invalid sshx key or write password.", 3);
      if (message.error !== undefined)
        throw new CliError("SERVER", "The server rejected the operation.");
      return message;
    } finally {
      clearTimeout(timer);
    }
  }
}
