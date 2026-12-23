import { expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { DEFAULT_MAX_SIZE } from "../src/options";
import { BLOCK } from "../src/copy-shell";

const cli = resolve(import.meta.dir, "../dist/preview/sshxctl");
const bin = resolve(import.meta.dir, "../../target/debug");
const large = process.env.SSHXCTL_TEST_LARGE === "1";

test("cp help documents size limits and examples without a session", () => {
  function show(...args: string[]) {
    const res = Bun.spawnSync([cli, ...args], {
      cwd: "/",
      env: { SSHX_URL: "" },
    });
    expect(res.exitCode).toBe(0);
    expect(res.stderr.toString()).toBe("");
    return res.stdout.toString();
  }
  const help = show("cp", "--help");
  expect(help).toStartWith("sshxctl cp SOURCE DEST");
  expect(help).toContain("64 MiB");
  expect(help).toContain("--max-size 256MiB");
  expect(help).toContain("FILE_TOO_LARGE");
  expect(help).toContain("No Python");
  expect(show("cp", "-h")).toBe(help);
  expect(show("--timeout", "1m", "cp", "--help")).toBe(help);
  expect(show("cp", "missing.file", ":/tmp/file", "--help")).toBe(help);
  expect(show("--help")).toContain("sshxctl cp --help");
  expect(show("exec", "1", "cp", "--help")).toBe(show("--help"));
});

test(
  "cp with system utilities only, enforced per-copy limit and SHA-256",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "sshxctl-copy-"));
    const tools = join(dir, "bin");
    const remote = join(dir, "remote");
    const local = join(dir, "local");
    for (const path of [tools, remote, local]) mkdirSync(path);
    // Only expose the binaries used by the transfer. No remote language runtime.
    for (const name of [
      "sh",
      "head",
      "stty",
      "dd",
      "wc",
      "base64",
      "ln",
      "rm",
      "sleep",
      "shasum",
      "sha256sum",
    ]) {
      const path = Bun.which(name, { PATH: "/bin:/usr/bin" });
      if (path) symlinkSync(path, join(tools, name));
    }
    const env = { HOME: dir, PATH: tools, LANG: "C" };
    const temp = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: { data() {} },
    });
    const port = String(temp.port);
    temp.stop();
    const origin = "http://127.0.0.1:" + port;
    const server = Bun.spawn(
      [join(bin, "sshx-server"), "--listen", "127.0.0.1", "--port", port],
      { cwd: dir, env, stdout: "ignore", stderr: "ignore" },
    );
    let host,
      url = "";
    function call(args: string[], status = 0, link = url) {
      const res = Bun.spawnSync([cli, ...args, "--json"], {
        cwd: local,
        env: { ...env, SSHX_URL: link },
        timeout: large ? 150000 : 12000,
      });
      const output = res.stdout.toString() || res.stderr.toString();
      expect(res.exitCode, output.slice(0, 230)).toBe(status);
      return JSON.parse(output);
    }
    try {
      for (let i = 0; ; i++) {
        try {
          const r = await fetch(origin);
          await r.body?.cancel();
          break;
        } catch {
          if (i > 80) throw Error("Local server not ready");
          await Bun.sleep(30);
        }
      }
      host = Bun.spawn(
        [
          join(bin, "sshx"),
          "--server",
          origin,
          "--quiet",
          "--enable-readers",
          "--shell",
          "/bin/bash",
        ],
        { cwd: remote, env, stdout: "pipe", stderr: "ignore" },
      );
      const line = new TextDecoder()
        .decode((await host.stdout.getReader().read()).value)
        .trim();
      if (!line.startsWith(origin + "/s/") || !line.includes(","))
        throw Error("Expected local write link");
      url = line;
      const dest = join(remote, "data ' $(echo x) 中文.bin");
      const fromRemote = ":" + dest;
      const big = join(local, "big");
      writeFileSync(big, "");
      truncateSync(big, DEFAULT_MAX_SIZE + 1);
      const tooLarge = {
        code: "FILE_TOO_LARGE",
        size_bytes: DEFAULT_MAX_SIZE + 1,
        limit_bytes: DEFAULT_MAX_SIZE,
      };
      expect(call(["cp", "big", fromRemote], 2, "").error).toMatchObject(
        tooLarge,
      );
      expect(existsSync(dest)).toBe(false);
      const reader = url.split(",")[0];
      expect(call(["cp", fromRemote, "copy"], 3, reader).error.code).toBe(
        "READ_ONLY",
      );
      call(["daemon", "stop"], 0, reader);
      expect(call(["cp", ":" + big, "copy"], 2).error).toMatchObject(tooLarge);
      expect(readdirSync(local)).toEqual(["big"]);
      const data = randomBytes(large ? DEFAULT_MAX_SIZE : 2 * BLOCK + 197);
      for (let i = 0; i < 256; i++) data[i] = i;
      const digest = createHash("sha256").update(data).digest("hex");
      writeFileSync(join(local, "source"), data);
      const expected = {
        status: "copied",
        sha256: digest,
        bytes: data.length,
        resumed_from: 0,
      };
      expect(call(["cp", "source", fromRemote])).toEqual(expected);
      expect(readFileSync(dest).equals(data)).toBe(true);
      expect(call(["cp", fromRemote, "copy", "--sha256", digest])).toEqual(
        expected,
      );
      expect(readFileSync(join(local, "copy")).equals(data)).toBe(true);
      // A previous download died between writes. Only a verified prefix can be reused.
      const partial = (target: string) => {
        const key = createHash("sha256")
          .update(target)
          .update("\0")
          .update(digest)
          .digest("hex")
          .slice(0, 32);
        return join(
          target.slice(0, target.lastIndexOf("/")),
          ".sshxctl-" + key + ".partial",
        );
      };
      const down = join(local, "resume");
      writeFileSync(partial(down), data.subarray(0, BLOCK + 3));
      expect(call(["cp", fromRemote, down])).toEqual({
        ...expected,
        resumed_from: BLOCK,
      });
      expect(readFileSync(down).equals(data)).toBe(true);
      const up = join(remote, "resume");
      writeFileSync(partial(up), data.subarray(0, BLOCK + 3));
      expect(call(["cp", "source", ":" + up])).toEqual({
        ...expected,
        resumed_from: BLOCK + 3,
      });
      expect(readFileSync(up).equals(data)).toBe(true);
      const broken = join(local, "broken");
      writeFileSync(partial(broken), Buffer.alloc(BLOCK));
      expect(call(["cp", fromRemote, broken], 1).error.code).toBe("PARTIAL");
      expect(existsSync(broken)).toBe(false);
      if (large) {
        const bigger = ":" + join(remote, "bigger");
        const override = ["--max-size", "65MiB"];
        const up = call(["cp", big, bigger, ...override]);
        expect(up.bytes).toBe(DEFAULT_MAX_SIZE + 1);
        expect(call(["cp", bigger, "higher"], 2).error.code).toBe(
          "FILE_TOO_LARGE",
        );
        expect(call(["cp", bigger, "higher", ...override])).toEqual(up);
        expect(
          readFileSync(join(local, "higher")).equals(readFileSync(big)),
        ).toBe(true);
      }
      expect(call(["cp", "source", fromRemote]).status).toBe("unchanged");
      expect(call(["cp", fromRemote, "copy"]).status).toBe("unchanged");
      expect(
        call(["cp", fromRemote, "no", "--max-size", "1KiB"], 2).error.code,
      ).toBe("FILE_TOO_LARGE");
      expect(
        call(["cp", fromRemote, "no", "--sha256", "0".repeat(64)], 1).error
          .code,
      ).toBe("CHECKSUM");
      expect(existsSync(join(local, "no"))).toBe(false);
      writeFileSync(join(local, "empty"), "");
      expect(call(["cp", "empty", fromRemote], 1).error.code).toBe(
        "DEST_EXISTS",
      );
      expect(call(["cp", fromRemote, "empty"], 1).error.code).toBe(
        "DEST_EXISTS",
      );
      expect(call(["cp", "empty", ":" + join(remote, "empty")]).bytes).toBe(0);
      expect(call(["cp", ":" + join(remote, "empty"), "zero"]).bytes).toBe(0);
      expect(call(["ls"]).windows).toEqual([]);
      expect(call(["daemon", "status"]).subscriptions).toBe(0);
    } finally {
      if (url)
        Bun.spawnSync([cli, "daemon", "stop"], {
          cwd: local,
          env: { ...env, SSHX_URL: url },
          timeout: 2000,
        });
      if (host) {
        host.kill("SIGINT");
        await host.exited;
      }
      server.kill();
      await server.exited;
      rmSync(dir, { recursive: true, force: true });
    }
  },
  large ? 480000 : 50000,
);
