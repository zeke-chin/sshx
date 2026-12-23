import { createHash, randomBytes } from "node:crypto";
import { constants as fs } from "node:fs";
import { link, lstat, open, unlink, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { Connection } from "./connection";
import { BLOCK, bootstrap, download, program, upload } from "./copy-shell";
import { checkSize, CliError, type CopyCommand } from "./options";

export type CopyResult = {
  status: "copied" | "unchanged";
  bytes: number;
  sha256: string;
  resumed_from: number;
};

type Reply = { header: string; body: string };
const peerErrors: Record<string, string> = {
  TOOLS: "Remote shell is missing required file utilities.",
  IO: "Remote file operation failed.",
  SOURCE: "Expected a remote regular file.",
  DEST_EXISTS: "Destination already exists with different content.",
  PARTIAL: "Cannot resume the partial file.",
  CHECKSUM: "File checksum does not match.",
};

function error(code: string): never {
  if (Object.hasOwn(peerErrors, code))
    throw new CliError(code, peerErrors[code]);
  throw new CliError("PROTOCOL", "Invalid file transfer response.");
}

// Only one bounded request is outstanding on this dedicated PTY. The main
// session reader remains free to process other windows while we wait for disk.
export class CopyChannel {
  private tag = "cp-" + randomBytes(16).toString("hex");
  private marker = "\n" + this.tag + " ";
  private offset = 0n;
  private pending?: (reply: Reply) => void;
  private buffer = "";
  private stopped = new AbortController();
  readonly signal: AbortSignal;

  constructor(
    private client: Connection,
    readonly id: number,
    signal: AbortSignal,
  ) {
    this.signal = AbortSignal.any([signal, this.stopped.signal]);
  }

  fail(reason: unknown) {
    this.stopped.abort(reason);
  }

  async append(seq: bigint, chunks: Uint8Array[]) {
    if (this.signal.aborted) return;
    if (seq > this.offset)
      return this.fail(
        new CliError("GAP", "Lost transfer data. Run the same copy again."),
      );
    const data = Buffer.concat(chunks);
    if (seq + BigInt(data.length) <= this.offset) return;
    const bytes = await this.client.output(
      this.id,
      this.offset,
      data.subarray(Number(this.offset - seq)),
    );
    this.offset += BigInt(bytes.length);
    if (!this.pending) return;
    this.buffer += bytes.toString("latin1");
    if (this.buffer.length > 2 * BLOCK)
      return this.fail(
        new CliError("PROTOCOL", "Transfer response exceeds the block limit."),
      );
    const start = this.buffer.indexOf(this.marker);
    if (start < 0) return;
    const end = this.buffer.indexOf("\n", start + this.marker.length);
    if (end < 0) return;
    this.pending({
      header: this.buffer.slice(start + this.marker.length, end).trimEnd(),
      body: this.buffer.slice(0, start),
    });
  }

  async start(body: string) {
    const script = program(this.tag, body).trim();
    await this.expect(bootstrap(this.tag, Buffer.byteLength(script)), "BOOT");
    await this.expect(script, "READY");
  }

  async exchange(input: string | Buffer): Promise<Reply> {
    this.signal.throwIfAborted();
    const timeout = setTimeout(
      () =>
        this.fail(
          new CliError(
            "TIMEOUT",
            "Transfer stalled. Run the same copy again.",
            124,
          ),
        ),
      90000,
    );
    this.buffer = "";
    let abort: () => void;
    const response = new Promise<Reply>((resolve, reject) => {
      this.pending = resolve;
      abort = () => reject(this.signal.reason);
      this.signal.addEventListener("abort", abort, { once: true });
    });
    const write = async () => {
      if (typeof input === "string")
        return this.client.input(this.id, input, this.signal);
      for (let at = 0; at < input.length; at += 32768)
        await this.client.input(
          this.id,
          input.subarray(at, at + 32768),
          this.signal,
        );
    };
    try {
      const [reply] = await Promise.all([response, write()]);
      if (reply.header.startsWith("ERR ")) error(reply.header.slice(4));
      return reply;
    } finally {
      clearTimeout(timeout);
      this.signal.removeEventListener("abort", abort!);
      this.pending = undefined;
      this.buffer = "";
    }
  }

  async expect(input: string | Buffer, header: string) {
    if ((await this.exchange(input)).header !== header) error("PROTOCOL");
  }
}

function verify(expected: string | undefined, actual: string) {
  if (!/^[a-f0-9]{64}$/.test(actual)) error("PROTOCOL");
  if (expected && expected !== actual) error("CHECKSUM");
}

function partialName(dest: string, sha: string) {
  const id = createHash("sha256")
    .update(dest)
    .update("\0")
    .update(sha)
    .digest("hex");
  return ".sshxctl-" + id.slice(0, 32) + ".partial";
}

async function hash(file: FileHandle, length: number, signal: AbortSignal) {
  const digest = createHash("sha256");
  const buf = Buffer.allocUnsafe(BLOCK);
  for (let pos = 0; pos < length; ) {
    signal.throwIfAborted();
    const { bytesRead } = await file.read(
      buf,
      0,
      Math.min(length - pos, BLOCK),
      pos,
    );
    if (!bytesRead) error("CHECKSUM");
    digest.update(buf.subarray(0, bytesRead));
    pos += bytesRead;
  }
  return digest.digest("hex");
}

const readFlags = fs.O_RDONLY | fs.O_NOFOLLOW | fs.O_NONBLOCK;

async function put(cmd: CopyCommand, peer: CopyChannel): Promise<CopyResult> {
  const file = await open(cmd.local, readFlags);
  try {
    const stat = await file.stat();
    if (!stat.isFile())
      throw new CliError("SOURCE", "Expected a local regular file.");
    const bytes = stat.size;
    checkSize(bytes, cmd.maxSize);
    const sha256 = await hash(file, bytes, peer.signal);
    verify(cmd.expected, sha256);
    await peer.start(upload(bytes, sha256, partialName(cmd.remote, sha256)));
    const { header } = await peer.exchange(cmd.remote + "\n");
    if (header === "SAME")
      return { status: "unchanged", bytes, sha256, resumed_from: bytes };
    const part = /^PART (\d+) ([a-f0-9]{64})$/.exec(header);
    if (!part) error("PROTOCOL");
    const resumed_from = Number(part[1]);
    if (
      resumed_from > bytes ||
      (await hash(file, resumed_from, peer.signal)) !== part[2]
    )
      error("PARTIAL");
    const buf = Buffer.allocUnsafe(BLOCK);
    let pos = resumed_from;
    while (pos < bytes) {
      const count = Math.min(bytes - pos, BLOCK);
      const { bytesRead } = await file.read(buf, 0, count, pos);
      if (bytesRead !== count) error("CHECKSUM");
      pos += count;
      await peer.expect(buf.subarray(0, count), "ACK " + pos);
    }
    const after = await file.stat();
    if (after.size !== bytes || after.mtimeMs !== stat.mtimeMs)
      error("CHECKSUM");
    await peer.expect("COMMIT\n", "STORED " + sha256);
    return { status: "copied", bytes, sha256, resumed_from };
  } finally {
    await file.close();
  }
}

async function get(cmd: CopyCommand, peer: CopyChannel): Promise<CopyResult> {
  await peer.start(download);
  const meta = await peer.exchange(cmd.remote + "\n");
  const size = /^SIZE (\d+)$/.exec(meta.header);
  if (!size) error("PROTOCOL");
  const bytes = Number(size[1]);
  // Do not hash or send any remote content, or touch the destination, until
  // the unencoded size has been accepted for this particular request.
  checkSize(bytes, cmd.maxSize);
  const sum = await peer.exchange("HASH\n");
  const sha256 = /^HASH ([a-f0-9]{64})$/.exec(sum.header)?.[1];
  if (!sha256) error("PROTOCOL");
  verify(cmd.expected, sha256);
  const existing = await lstat(cmd.local).catch((e) => {
    if (e.code !== "ENOENT") throw e;
  });
  if (existing) {
    if (!existing.isFile() || existing.size !== bytes) error("DEST_EXISTS");
    const file = await open(cmd.local, readFlags);
    try {
      if ((await hash(file, bytes, peer.signal)) !== sha256)
        error("DEST_EXISTS");
      return { status: "unchanged", bytes, sha256, resumed_from: bytes };
    } finally {
      await file.close();
    }
  }
  const temp = join(dirname(cmd.local), partialName(cmd.local, sha256));
  const file = await open(
    temp,
    fs.O_RDWR | fs.O_CREAT | fs.O_NOFOLLOW | fs.O_NONBLOCK,
    0o600,
  );
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > bytes)
      error("PARTIAL");
    // Ignore a torn final write. dd seeks by whole blocks, not terminal offsets.
    const resumed_from =
      stat.size === bytes ? bytes : stat.size - (stat.size % BLOCK);
    if (resumed_from) {
      const prefix = await hash(file, resumed_from, peer.signal);
      if (
        (await peer.exchange("PREFIX " + resumed_from + "\n")).header !==
        "HASH " + prefix
      )
        error("PARTIAL");
    }
    if (stat.size !== resumed_from) await file.truncate(resumed_from);
    for (let pos = resumed_from; pos < bytes; ) {
      const n = Math.min(bytes - pos, BLOCK);
      const { body, header } = await peer.exchange("GET " + pos / BLOCK + "\n");
      const encoded = body.replace(/[\r\n]/g, "");
      if (header !== "DATA" || encoded.length !== Math.ceil(n / 3) * 4)
        error("CHECKSUM");
      const buf = Buffer.from(encoded, "base64");
      if (buf.length !== n || buf.toString("base64") !== encoded)
        error("CHECKSUM");
      const result = await file.write(buf, 0, n, pos);
      if (result.bytesWritten !== n)
        throw new CliError("IO", "Short write to local file.");
      pos += n;
    }
    await file.sync();
    verify(sha256, await hash(file, bytes, peer.signal));
    peer.signal.throwIfAborted();
    // A same-directory hard link publishes without racing an existence check.
    await link(temp, cmd.local);
    await unlink(temp);
    return { status: "copied", bytes, sha256, resumed_from };
  } finally {
    await file.close();
  }
}

export async function copyFile(command: CopyCommand, peer: CopyChannel) {
  try {
    return await (command.upload ? put(command, peer) : get(command, peer));
  } catch (e) {
    if (e instanceof CliError) throw e;
    if ((e as NodeJS.ErrnoException).code === "EEXIST") error("DEST_EXISTS");
    throw new CliError("LOCAL_IO", "Cannot read or write the local file.");
  }
}
