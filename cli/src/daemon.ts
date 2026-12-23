import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { createConnection } from "node:net";
import { version } from "../package.json";
import type { Link } from "./connection";
import type { Result } from "./commands";
import {
  CliError,
  loadLink,
  parseDuration,
  type Command,
  type Control,
} from "./options";

type RequestData = { command: Command | Control; deadline: number };
type Status =
  | { running: false }
  | {
      running: true;
      version?: string;
      pid: number;
      connected: boolean;
      user_id: number | null;
      subscriptions: number;
      idle_timeout_ms: number;
    };
type Reply =
  | { result: Result | Status }
  | {
      error: {
        code: string;
        message: string;
        status: number;
        details?: CliError["details"];
      };
    };
type Bootstrap = { link: Link; idle: number };

function address(link: Link) {
  const uid = process.getuid!();
  const directory = `/tmp/sshxctl-${uid}`;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const state = lstatSync(directory);
  if (!state.isDirectory() || state.uid !== uid || (state.mode & 0o077) !== 0) {
    throw new CliError(
      "DAEMON",
      "Expected a private, user-owned sshxctl socket directory.",
    );
  }
  // Separate reader/editor processes, including for two links to the same room.
  // Knowing a socket filename alone must not authorize requests.
  const digest = (label: string) =>
    createHash("sha256")
      .update(label)
      .update(JSON.stringify(link))
      .digest("hex");
  return {
    path: `${directory}/${digest("socket:v1").slice(0, 40)}.sock`,
    token: digest("access:v1"),
  };
}

function timeoutError() {
  return new CliError(
    "TIMEOUT",
    "Timed out. Any submitted command may still be running.",
    124,
  );
}

// Probe before sending any input. Only a refused connection to the very same
// inode is evidence of a stale socket, e.g. after an ungraceful process exit.
async function listening(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return false;
  if (!stat.isSocket() || stat.uid !== process.getuid!())
    throw new CliError("DAEMON", "Unexpected socket owner or type.");
  return new Promise<boolean>((resolve, reject) => {
    const socket = createConnection(path);
    socket.on("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.on("error", (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return resolve(false);
      if (error.code !== "ECONNREFUSED")
        return reject(
          new CliError("DAEMON", "Could not reach the local daemon."),
        );
      try {
        if (lstatSync(path, { throwIfNoEntry: false })?.ino === stat.ino)
          unlinkSync(path);
        resolve(false);
      } catch (e) {
        reject(e);
      }
    });
  });
}

function spawnDaemon(config: Bootstrap) {
  const source = Bun.main.startsWith("/$bunfs/")
    ? []
    : ["--no-env-file", Bun.main];
  const env = { ...process.env };
  delete env.SSHX_URL;
  // The bootstrap link travels over a private pipe, never argv or the socket.
  const child = Bun.spawn([process.execPath, ...source, "--daemon-child"], {
    detached: true,
    cwd: "/",
    env,
    stdin: Buffer.from(JSON.stringify(config)),
    stdout: "ignore",
    stderr: "ignore",
  });
  child.unref();
  return child;
}

export async function run(
  command: Command | Control,
  timeout: number,
): Promise<Result | Status> {
  const link = loadLink();
  const { path, token } = address(link);
  const start = Date.now();
  const deadline = start + timeout;
  if (!(await listening(path))) {
    if (command.kind === "daemon") return { running: false };
    const idle = parseDuration(process.env.SSHXCTL_IDLE_TIMEOUT ?? "10m");
    const child = spawnDaemon({ link, idle });
    // Concurrent starters race to bind one socket. Only the winner connects.
    while (!(await listening(path))) {
      if (Date.now() >= deadline) throw timeoutError();
      if (child.exitCode !== null || start + 5000 < Date.now())
        throw new CliError("DAEMON", "Could not start the local daemon.");
      await Bun.sleep(15);
    }
  } else if (command.kind === "cp") {
    // An installed pre-cp daemon may still be serving other CLI processes.
    const status = await run({ kind: "daemon", action: "status" }, timeout);
    if (
      "running" in status &&
      status.running &&
      (!status.version || status.version === "0.2.0")
    )
      throw new CliError(
        "DAEMON_VERSION",
        "This daemon predates cp. Let it expire or run sshxctl daemon stop when idle.",
      );
  }
  if (Date.now() >= deadline) throw timeoutError();
  let reply: Reply;
  try {
    // Never resubmit a request after a lost response, even after a daemon crash.
    const response = await fetch("http://localhost/", {
      unix: path,
      method: "POST",
      headers: { authorization: token },
      body: JSON.stringify({ command, deadline }),
      redirect: "error",
      keepalive: false,
      timeout: false,
      signal: AbortSignal.timeout(deadline - Date.now() + 1000),
    });
    if (!response.ok) throw new Error();
    reply = (await response.json()) as Reply;
  } catch {
    if (Date.now() >= deadline) throw timeoutError();
    throw new CliError(
      "DAEMON",
      "Lost the local daemon. Check the window before retrying.",
    );
  }
  if ("error" in reply) {
    const { code, message, status, details } = reply.error;
    throw new CliError(code, message, status, details);
  }
  return reply.result;
}

export async function serve() {
  const { link, idle } = JSON.parse(await Bun.stdin.text()) as Bootstrap;
  const { path, token } = address(link);
  process.umask(0o077);
  const { Session } = await import("./commands");
  const session = new Session(link, stop);
  let timer: ReturnType<typeof setTimeout>;
  let active = 0;
  let stopping = false;
  function stop() {
    if (stopping) return;
    stopping = true;
    clearTimeout(timer);
    session.stop();
    void server.stop();
  }

  const server = Bun.serve({
    unix: path,
    maxRequestBodySize: 512 * 1024,
    async fetch(request, server) {
      if (
        request.method !== "POST" ||
        request.headers.get("authorization") !== token
      )
        return new Response(null, { status: 403 });
      const { command, deadline } = (await request.json()) as RequestData;
      if (command.kind === "daemon") {
        if (command.action === "stop") {
          stop();
          return Response.json({ result: { running: false } });
        }
        return Response.json({
          result: {
            running: true,
            version,
            pid: process.pid,
            idle_timeout_ms: idle,
            ...session.status(),
          },
        });
      }
      server.timeout(request, 0);
      clearTimeout(timer);
      active++;
      const remaining = deadline - Date.now();
      const signal = AbortSignal.any([
        request.signal,
        AbortSignal.timeout(Math.max(1, remaining)),
      ]);
      try {
        if (remaining <= 0) throw timeoutError();
        return Response.json({ result: await session.run(command, signal) });
      } catch (cause) {
        const error = signal.aborted
          ? timeoutError()
          : cause instanceof CliError
          ? cause
          : new CliError("INTERNAL", "Unexpected sshxctl failure.");
        return Response.json({
          error: {
            code: error.code,
            message: error.message,
            status: error.status,
            details: error.details,
          },
        });
      } finally {
        if (--active === 0 && !stopping) timer = setTimeout(stop, idle);
      }
    },
    error() {
      return new Response(null, { status: 400 });
    },
  });
  chmodSync(path, 0o600);
  // Clean up a child whose starting client exited before sending its request.
  timer = setTimeout(stop, 5000);
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
}
