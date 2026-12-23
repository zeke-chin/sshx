import { randomInt } from "node:crypto";
import { arrangeNewTerminal } from "../../src/lib/arrange";
import type { WsServer, WsWinsize } from "../../src/lib/protocol";
import { Connection, credentials, type Link } from "./connection";
import { CliError, type Command } from "./options";
import { WindowStream } from "./stream";
import { execution } from "./terminal";
import { copyFile, CopyChannel, type CopyResult } from "./copy";

type Live = Awaited<ReturnType<typeof Connection.open>>;
type Window = WsWinsize & { id: number };
export type Result =
  | CopyResult
  | { windows: Window[]; can_write: boolean }
  | Window
  | { id: number; closed: true }
  | { id: number; sent_bytes: number }
  | { id: number; output: string; truncated: boolean; exit_code?: number };

type Update = { pong?: bigint; id?: number; bytes?: Buffer; gap?: boolean };
type Listener = (update: Update, error?: unknown) => void;

// One reader owns all WebSocket messages, even when no CLI client is waiting.
// A command can observe updates only for the lifetime of its current connection.
export class Session {
  private live?: Live;
  private streams = new Map<number, WindowStream>();
  private copy?: CopyChannel;
  private cleanup = new Set<number>();
  private listeners = new Set<Listener>();
  private busy = new Set<string>();
  private ping = 1n;
  private shutdown = new AbortController();
  private retry?: ReturnType<typeof setTimeout>;
  private heartbeat?: ReturnType<typeof setInterval>;
  private keys?: ReturnType<typeof credentials>;
  constructor(private link: Link, private onEnd: () => void) {}

  status() {
    return {
      connected: !!this.live,
      user_id: this.live?.userId ?? null,
      subscriptions: this.streams.size + (this.copy ? 1 : 0),
    };
  }

  private notify(update: Update = {}, error?: unknown) {
    if (error) this.copy?.fail(error);
    for (const listener of this.listeners) listener(update, error);
  }

  private wait<T>(
    signal: AbortSignal,
    check: (update: Update) => T | undefined,
  ) {
    signal.throwIfAborted();
    return new Promise<T>((resolve, reject) => {
      const abort = () => listener({}, signal.reason);
      const listener: Listener = (update, error) => {
        try {
          if (error) throw error;
          const value = check(update);
          if (value === undefined) return;
          resolve(value);
        } catch (e) {
          reject(e);
        }
        signal.removeEventListener("abort", abort);
        this.listeners.delete(listener);
      };
      this.listeners.add(listener);
      signal.addEventListener("abort", abort, { once: true });
    });
  }

  private reconcile(live: Live) {
    const sizes = new Map(live.shells);
    if (this.copy && !sizes.has(this.copy.id))
      this.copy.fail(new CliError("CLOSED", "Transfer window closed."));
    for (const [id, stream] of this.streams) {
      const size = sizes.get(id);
      if (size) stream.resize(size);
      else {
        this.streams.delete(id);
        stream.dispose();
      }
    }
  }

  private async handle(live: Live, message: WsServer) {
    if (message.error !== undefined) {
      // The wire protocol does not identify the rejected request.
      this.notify(
        {},
        new CliError("SERVER", "The server rejected an operation."),
      );
    } else if (message.shells) {
      live.shells = message.shells;
      this.reconcile(live);
      this.notify();
    } else if (message.pong !== undefined) {
      const pong = BigInt(message.pong);
      for (const stream of this.streams.values())
        stream.pong(pong, () => this.notify());
      this.notify({ pong });
    } else if (message.chunks) {
      const [id, seq, chunks] = message.chunks;
      if (this.copy?.id === id) return this.copy.append(BigInt(seq), chunks);
      const stream = this.streams.get(id);
      if (!stream) return;
      const update = await stream.append(live.client, BigInt(seq), chunks);
      this.notify({ id, ...update });
    }
  }

  private async connect(delay = 0) {
    try {
      this.keys ??= credentials(this.link);
      const live = await Connection.open(await this.keys, this.shutdown.signal);
      if (this.shutdown.signal.aborted) {
        live.client.dispose();
        return;
      }
      this.live = live;
      // A dropped connection can leave our dedicated PTY waiting for input.
      for (const id of this.cleanup) {
        if (live.shells.some(([sid]) => sid === id))
          live.client.send({ close: id });
      }
      this.cleanup.clear();
      this.reconcile(live);
      for (const stream of this.streams.values())
        stream.subscribe(live.client, this.ping++);
      this.notify();
      this.heartbeat = setInterval(() => {
        try {
          live.client.send({ ping: this.ping++ });
        } catch {
          live.client.dispose();
        }
      }, 15000);
      while (!this.shutdown.signal.aborted)
        await this.handle(live, await live.client.next(45000));
    } catch (error) {
      clearInterval(this.heartbeat);
      const connected = !!this.live;
      this.live?.client.dispose();
      this.live = undefined;
      if (this.shutdown.signal.aborted) return;
      // Reject in-flight operations rather than sending their input again.
      this.notify({}, error);
      // Don't leave a background process retrying a link that never worked.
      if (
        (!connected && !delay) ||
        !(error instanceof CliError) ||
        !["NETWORK", "SERVER"].includes(error.code)
      ) {
        this.onEnd();
        return;
      }
      const backoff = connected ? 250 : delay;
      this.retry = setTimeout(
        () => void this.connect(Math.min(backoff * 2, 10000)),
        backoff,
      );
    }
  }

  stop() {
    this.shutdown.abort();
    clearTimeout(this.retry);
    clearInterval(this.heartbeat);
    if (this.copy && this.live) {
      try {
        this.live.client.send({ close: this.copy.id });
      } catch {
        // The WebSocket may have already closed.
      }
    }
    this.live?.client.dispose();
    this.notify({}, new CliError("STOPPED", "The daemon stopped."));
    for (const stream of this.streams.values()) stream.dispose();
    this.streams.clear();
  }

  async run(command: Command, signal: AbortSignal): Promise<Result> {
    if (this.shutdown.signal.aborted)
      throw new CliError("STOPPED", "The daemon stopped.");
    signal.throwIfAborted();
    if (!this.keys) void this.connect();
    const live = this.live ?? (await this.wait(signal, () => this.live));
    signal.throwIfAborted();
    if (command.kind === "ls") {
      return {
        can_write: live.canWrite,
        windows: live.shells.map(([id, size]) => ({ id, ...size })),
      };
    }
    if (command.kind !== "screen" && !live.canWrite)
      throw new CliError("READ_ONLY", "This sshx link is read-only.", 3);
    if ("id" in command && this.copy?.id === command.id)
      throw new CliError("BUSY", "Window reserved for file transfer.");

    // Keep independent windows concurrent. Allow screen and Ctrl-C during exec.
    const slot =
      "id" in command ? `${command.kind}:${command.id}` : command.kind;
    const exclusive = command.kind !== "screen";
    if (exclusive && this.busy.has(slot))
      throw new CliError(
        "BUSY",
        "An operation of this kind is already in progress.",
      );
    if (exclusive) this.busy.add(slot);
    try {
      if (command.kind === "new") return await this.create(live, signal);
      if (command.kind === "cp") {
        const win = await this.run({ kind: "new" }, signal);
        if (!("cols" in win))
          throw new CliError("INTERNAL", "Missing transfer window.");
        const { id } = win;
        try {
          this.copy = new CopyChannel(live.client, id, signal);
          live.client.send({ subscribe: [id, 0] });
          return await copyFile(command, this.copy);
        } finally {
          this.copy = undefined;
          if (!this.live) this.cleanup.add(id);
          else if (this.live.shells.some(([sid]) => sid === id))
            await this.operate(
              this.live,
              { kind: "close", id },
              AbortSignal.timeout(1500),
            ).catch(() => this.cleanup.add(id));
        }
      }
      return await this.operate(live, command, signal);
    } finally {
      this.busy.delete(slot);
    }
  }

  private create(live: Live, signal: AbortSignal): Promise<Result> {
    const { shells, client } = live;
    if (shells.length >= 14)
      throw new CliError("LIMIT", "Session already has 14 windows.");
    const position = arrangeNewTerminal(
      shells.map(([, size]) => ({
        x: size.x,
        y: size.y,
        width: 32 + size.cols * 9,
        height: 59 + size.rows * 19,
      })),
    );
    // Create has no request ID. Match the coordinates and a previously unseen ID.
    const x = position.x + randomInt(-15, 16);
    const y = position.y + randomInt(-15, 16);
    const known = new Map(shells);
    client.send({ create: [x, y] });
    return this.wait(signal, () => {
      const matches = live.shells.filter(
        ([id, size]) => !known.has(id) && size.x === x && size.y === y,
      );
      if (!matches.length) return;
      if (matches.length > 1)
        throw new CliError(
          "AMBIGUOUS",
          "Concurrent creates. Check ls for window IDs.",
        );
      const [[id, size]] = matches;
      return { id, ...size };
    });
  }

  private async operate(
    live: Live,
    command: Extract<Command, { id: number }>,
    signal: AbortSignal,
  ): Promise<Result> {
    const { id } = command;
    const { client } = live;
    const size = new Map(live.shells).get(id);
    if (!size) throw new CliError("NO_WINDOW", `Window ${id} does not exist.`);
    const exec = command.kind === "exec" ? execution(command.text) : undefined;
    let stream = this.streams.get(id);
    if (!stream && (command.kind === "screen" || exec)) {
      stream = new WindowStream(id, size);
      this.streams.set(id, stream);
      stream.subscribe(client, this.ping++);
    }
    const ping = this.ping++;
    switch (command.kind) {
      case "screen":
        if (stream?.ready) return stream.snapshot();
        break;
      case "exec":
        await client.input(id, exec!.input, signal);
        break;
      case "send":
        await client.input(id, command.text, signal);
        client.send({ ping });
        break;
      case "resize":
        client.send({
          move: [id, { ...size, cols: command.cols, rows: command.rows }],
        });
        break;
      case "close":
        client.send({ close: id });
        break;
    }

    return this.wait<Result>(signal, (update) => {
      const current = live.shells.find(([sid]) => sid === id)?.[1];
      if (!current) {
        if (command.kind === "close") return { id, closed: true };
        throw new CliError(
          "CLOSED",
          `Window ${id} closed during the operation.`,
        );
      }
      if (
        command.kind === "resize" &&
        current.cols === command.cols &&
        current.rows === command.rows
      )
        return { id, ...current };
      if (command.kind === "send" && update.pong === ping)
        return { id, sent_bytes: Buffer.byteLength(command.text) };
      if (command.kind === "screen" && stream?.ready) return stream.snapshot();
      if (exec && update.id === id) {
        if (update.gap)
          throw new CliError(
            "GAP",
            "The server dropped part of the terminal output.",
          );
        if (!update.bytes) return;
        const result = exec.capture.push(update.bytes);
        if (result) return { id, ...result };
      }
    });
  }
}
