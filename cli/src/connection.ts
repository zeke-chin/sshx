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

export type Link = ReturnType<typeof parseLink>;

// Derive once per daemon, including across transport reconnects.
export async function credentials(link: Link) {
  const encryption = await cipher(link.key);
  const auth = await encryption.zeros();
  const write = link.writeKey
    ? await (await cipher(link.writeKey)).zeros()
    : null;
  return { endpoint: link.endpoint, encryption, auth, write };
}

export class Connection {
  private socket: WebSocket;
  private reader: ReadableStreamDefaultReader<ArrayBuffer>;
  private inputOffset = randomBytes(8).readBigUInt64BE();

  private constructor(endpoint: string, private encryption: Encrypt) {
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

  static async open(
    {
      endpoint,
      encryption,
      auth,
      write,
    }: Awaited<ReturnType<typeof credentials>>,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const client = new Connection(endpoint, encryption);
    const abort = () => client.dispose();
    signal.addEventListener("abort", abort, { once: true });
    try {
      const { hello } = await client.next();
      if (!hello) throw new CliError("PROTOCOL", "Expected the sshx greeting.");
      client.send({ authenticate: [auth, write] });
      const { users } = await client.next();
      const me = users?.find(([id]) => id === hello[0]);
      if (!me) throw new CliError("PROTOCOL", "Missing session permissions.");
      client.send({ setName: "Agent" });
      for (;;) {
        const { shells } = await client.next();
        if (shells)
          return {
            client,
            shells,
            canWrite: me[1].canWrite === true,
            userId: hello[0],
          };
      }
    } catch (error) {
      client.dispose();
      throw error;
    } finally {
      signal.removeEventListener("abort", abort);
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

  async input(id: number, input: string | Buffer, signal: AbortSignal) {
    const bytes = typeof input === "string" ? Buffer.from(input) : input;
    // Reserve a distinct byte range before yielding to concurrent callers.
    const offset = this.inputOffset;
    this.inputOffset += BigInt(bytes.length);
    const data = await this.encryption.segment(0x200000000n, offset, bytes);
    signal.throwIfAborted();
    this.send({ data: [id, data, offset] });
  }

  async output(id: number, seq: bigint, data: Buffer) {
    return Buffer.from(
      await this.encryption.segment(0x100000000n | BigInt(id), seq, data),
    );
  }

  async next(timeout = 30000): Promise<WsServer> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        this.reader.read(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new CliError("NETWORK", "No response from the sshx server."),
              ),
            timeout,
          );
        }),
      ]);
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
      return message;
    } finally {
      clearTimeout(timer);
    }
  }
}
