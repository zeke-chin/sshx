import { randomInt } from "node:crypto";
import { arrangeNewTerminal } from "../../src/lib/arrange";
import type { WsWinsize } from "../../src/lib/protocol";
import { Connection } from "./connection";
import { CliError, loadLink, type Command } from "./options";
import { execution, render } from "./terminal";

type Shells = [number, WsWinsize][];
type Window = WsWinsize & { id: number };
export type Result =
  | { windows: Window[]; can_write: boolean }
  | Window
  | { id: number; closed: true }
  | { id: number; sent_bytes: number }
  | { id: number; output: string; truncated: boolean; exit_code?: number };

async function create(client: Connection, shells: Shells) {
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
  // Create has no request ID. Match both coordinates and a previously unseen
  // ID, even when two agents are creating the first window concurrently.
  const x = position.x + randomInt(-15, 16);
  const y = position.y + randomInt(-15, 16);
  const known = new Map(shells);
  client.send({ create: [x, y] });
  for (;;) {
    const { shells: updated } = await client.next();
    const matches = updated?.filter(
      ([id, size]) => !known.has(id) && size.x === x && size.y === y,
    );
    if (!matches?.length) continue;
    if (matches.length > 1)
      throw new CliError(
        "AMBIGUOUS",
        "Concurrent creates. Check ls for window IDs.",
      );
    const [[id, size]] = matches;
    return { id, ...size };
  }
}

async function operate(
  command: Command,
  { client, shells, canWrite }: Awaited<ReturnType<typeof Connection.open>>,
): Promise<Result> {
  if (command.kind === "ls") {
    return {
      can_write: canWrite,
      windows: shells.map(([id, size]) => ({ id, ...size })),
    };
  }
  if (command.kind !== "screen" && !canWrite) {
    throw new CliError("READ_ONLY", "This sshx link is read-only.", 3);
  }
  if (command.kind === "new") return create(client, shells);

  const { id } = command;
  let size = new Map(shells).get(id);
  if (!size) throw new CliError("NO_WINDOW", `Window ${id} does not exist.`);
  const exec = command.kind === "exec" ? execution(command.text) : undefined;
  const ping = BigInt(Date.now());
  switch (command.kind) {
    case "resize":
      client.send({
        move: [id, { ...size, cols: command.cols, rows: command.rows }],
      });
      break;
    case "close":
      client.send({ close: id });
      break;
    case "send":
      await client.input(id, command.text);
      // The server queues the input before answering this ping.
      client.send({ ping });
      break;
    case "exec":
    case "screen":
      client.send({ subscribe: [id, 0] });
      if (exec) await client.input(id, exec.input);
      else client.send({ ping });
      break;
  }

  let emptyAt = Infinity;
  for (;;) {
    const message = await client.next(emptyAt);
    if (!message) return { id, output: "", truncated: false };
    if (message.shells) {
      size = new Map(message.shells).get(id);
      if (!size) {
        if (command.kind === "close") return { id, closed: true };
        throw new CliError(
          "CLOSED",
          `Window ${id} closed during the operation.`,
        );
      }
      if (
        command.kind === "resize" &&
        size.cols === command.cols &&
        size.rows === command.rows
      ) {
        return { id, ...size };
      }
    }
    if (message.pong !== undefined && BigInt(message.pong) === ping) {
      if (command.kind === "send")
        return { id, sent_bytes: Buffer.byteLength(command.text) };
      // subscribe_chunks sends the retained history in one batch, and sends
      // nothing for an empty PTY. Allow the subscription task to run after pong.
      if (command.kind === "screen") emptyAt = performance.now() + 350;
    }
    if (message.chunks?.[0] === id) {
      const data = await client.output(message.chunks);
      if (command.kind === "screen") {
        return {
          id,
          output: await render(size, data),
          truncated: BigInt(message.chunks[1]) > 0n,
        };
      }
      const result = exec?.capture.push(data);
      if (result) return { id, ...result };
    }
  }
}

export async function run(command: Command, timeout: number) {
  const session = await Connection.open(loadLink(), timeout);
  try {
    return await operate(command, session);
  } finally {
    session.client.dispose();
  }
}
