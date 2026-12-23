import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { encode, decode } from "cbor-x/index-no-eval";
import type { WsClient } from "../../src/lib/protocol";
import { name, version } from "../package.json";
import { cipher } from "../src/connection";

const cli = resolve(import.meta.dir, "../dist/preview/sshxctl");

test("report the packaged version without a session", () => {
  for (const flag of ["--version", "-V", "-v"]) {
    const result = Bun.spawnSync([cli, flag], {
      cwd: "/",
      env: { SSHX_URL: "" },
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.toString().trim()).toBe(`${name} ${version}`);
  }
  const json = Bun.spawnSync([cli, "--version", "--json"], {
    cwd: "/",
    env: { SSHX_URL: "" },
  });
  expect(JSON.parse(json.stdout.toString())).toEqual({ name, version });
});

async function waitUntil(condition: () => boolean) {
  for (let i = 0; i < 150; i++) {
    if (condition()) return;
    await Bun.sleep(20);
  }
  throw new Error("Expected server event did not arrive");
}

// A controlled WebSocket peer lets us count protocol messages and drop the
// transport immediately after accepting input but before acknowledging it.
test("single cold start, lazy subscriptions, reconnect without replay, stale socket and idle expiry", async () => {
  const key = randomUUID();
  const encryption = await cipher(key);
  const encrypted = (seq: number, s: string) =>
    encryption.segment(0x100000001n, BigInt(seq), Buffer.from(s));
  const first = await encrypted(0, "one");
  const second = await encrypted(3, "two");
  const third = await encrypted(6, "three");
  const suffix = await encrypted(500, "new");
  const tail = await encrypted(503, "!");
  const frames = [
    [0, [first, second]],
    [6, [third]],
    [500, [suffix]],
    [500, [suffix, tail]],
  ];
  const names: string[] = [];
  const subscriptions: number[] = [];
  let connections = 0;
  let writes = 0;
  let disconnect = () => {};
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, server) {
      if (!server.upgrade(req)) return new Response(null, { status: 400 });
    },
    websocket: {
      open(ws) {
        ws.send(encode({ hello: [++connections, "test"] }));
        disconnect = () => ws.close();
      },
      message(ws, frame) {
        if (typeof frame === "string") return;
        const message: WsClient = decode(frame);
        if (message.authenticate) {
          ws.send(encode({ users: [[connections, { canWrite: true }]] }));
          ws.send(
            encode({ shells: [[1, { cols: 80, rows: 24, x: 0, y: 0 }]] }),
          );
        }
        if (message.setName) names.push(message.setName);
        if (message.subscribe) {
          const [seq, chunks] = frames[subscriptions.length] ?? frames[0];
          subscriptions.push(message.subscribe[1]);
          ws.send(encode({ chunks: [1, seq, chunks] }));
        }
        if (message.data) {
          writes++;
          ws.close();
        }
        if (message.ping !== undefined) ws.send(encode({ pong: message.ping }));
      },
    },
  });
  const env = { SSHX_URL: `http://127.0.0.1:${server.port}/s/test#${key}` };
  async function call(args: string[], status = 0, idle = "10m") {
    const child = Bun.spawn([cli, ...args], {
      cwd: "/",
      env: { ...env, SSHXCTL_IDLE_TIMEOUT: idle },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 5000,
    });
    const [out, err, code] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    if ((out + err).includes(key)) throw new Error("Session key leaked");
    expect(code, err).toBe(status);
    return JSON.parse(out || err);
  }
  try {
    await Promise.all(Array.from({ length: 8 }, () => call(["ls"])));
    const state = await call(["daemon", "status"]);
    expect(state).toMatchObject({
      version,
      user_id: 1,
      subscriptions: 0,
      connected: true,
    });
    expect(connections).toBe(1);
    expect(subscriptions).toEqual([]);
    for (let i = 0; i < 3; i++)
      expect((await call(["screen", "1"])).output).toBe("onetwo");
    expect(subscriptions).toEqual([0]);
    expect((await call(["send", "1", "demo"], 1)).error.code).toBe("NETWORK");
    await waitUntil(() => subscriptions.length >= 2);
    expect((await call(["screen", "1"])).output).toBe("onetwothree");
    disconnect();
    await waitUntil(() => subscriptions.length >= 3);
    expect(await call(["screen", "1"])).toMatchObject({
      output: "new",
      truncated: true,
    });
    disconnect();
    await waitUntil(() => subscriptions.length >= 4);
    expect((await call(["screen", "1"])).output).toBe("new!");
    expect(subscriptions).toEqual([0, 2, 3, 0]);
    expect(names).toEqual(["Agent", "Agent", "Agent", "Agent"]);
    expect(writes).toBe(1);
    const after = await call(["daemon", "status"]);
    expect(after.pid).toBe(state.pid);
    expect(after.user_id).toBe(4);

    // Only this test's randomly keyed, loopback-only child.
    process.kill(state.pid, "SIGKILL");
    await Bun.sleep(100);
    await call(["ls"], 0, "700ms");
    expect((await call(["daemon", "status"])).pid).not.toBe(state.pid);
    await Bun.sleep(450);
    expect((await call(["daemon", "status"])).running).toBe(true);
    await Bun.sleep(400);
    expect(await call(["daemon", "status"])).toEqual({ running: false });
    expect(connections).toBe(5);
  } finally {
    await call(["daemon", "stop"]);
    await server.stop(true);
  }
}, 20000);
