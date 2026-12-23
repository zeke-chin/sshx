import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// Only use Rust binaries from this checkout and a fresh loopback session.
// Never pass the operator's environment or home directory to the shell.
test.each(["split", "single"])(
  "compiled CLI with two PTYs and %s access links",
  async (mode) => {
    const readers = mode === "split";
    const home = mkdtempSync(join(tmpdir(), "sshxctl-"));
    const env = { HOME: home, PATH: "/usr/bin:/bin", LANG: "en_US.UTF-8" };
    const bin = resolve(import.meta.dir, "../../target/debug");
    const cli = resolve(import.meta.dir, "../dist/preview/sshxctl");
    const listener = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: { data() {} },
    });
    const port = String(listener.port);
    listener.stop();
    const origin = `http://127.0.0.1:${port}`;
    const server = Bun.spawn(
      [join(bin, "sshx-server"), "--listen", "127.0.0.1", "--port", port],
      {
        cwd: home,
        env,
        stdout: "ignore",
        stderr: "ignore",
      },
    );
    try {
      for (let i = 0; ; i++) {
        try {
          const response = await fetch(origin);
          await response.body?.cancel();
          break;
        } catch {
          if (i >= 80) throw new Error("Local sshx-server did not start");
          await Bun.sleep(30);
        }
      }
      const host = Bun.spawn(
        [
          join(bin, "sshx"),
          "--server",
          origin,
          "--quiet",
          ...(readers ? ["--enable-readers"] : []),
          "--shell",
          !readers && existsSync("/bin/zsh") ? "/bin/zsh" : "/bin/bash",
        ],
        {
          cwd: home,
          env,
          stdout: "pipe",
          stderr: "ignore",
        },
      );
      const links = new Set<string>();
      try {
        const { value } = await host.stdout.getReader().read();
        const url = new TextDecoder().decode(value).trim();
        if (!url.startsWith(origin + "/s/") || url.includes(",") !== readers)
          throw new Error("No local write link");
        const reader = url.split(",")[0];
        links.add(url);
        links.add(reader);
        writeFileSync(join(home, ".env"), `SSHX_URL="${url}"\n`);
        const call = (
          args: string[],
          status = 0,
          link?: string,
          input?: string,
        ) => {
          if (link) links.add(link);
          const result = Bun.spawnSync([cli, ...args], {
            env: link ? { ...env, SSHX_URL: link } : env,
            cwd: home,
            maxBuffer: 8 << 20,
            timeout: 6000,
            stdin: input === undefined ? "ignore" : Buffer.from(input),
          });
          const out = result.stdout.toString();
          const err = result.stderr.toString();
          if ((out + err).includes(url.split("#")[1].split(",")[0]))
            throw new Error("Session key leaked");
          expect(result.exitCode, err || out.slice(0, 200)).toBe(status);
          return JSON.parse(out || err);
        };
        expect(call(["daemon", "status"])).toEqual({ running: false });
        expect(call(["ls", "--json"])).toEqual({
          can_write: true,
          windows: [],
        });
        const daemon = call(["daemon", "status"]);
        expect(daemon).toMatchObject({
          connected: true,
          running: true,
          idle_timeout_ms: 600000,
          subscriptions: 0,
        });
        if (readers) {
          expect(call(["ls"], 0, reader).can_write).toBe(false);
          expect(call(["daemon", "status"], 0, reader).pid).not.toBe(
            daemon.pid,
          );
          expect(call(["new"], 3, reader).error.code).toBe("READ_ONLY");
          expect(call(["ls"], 3, url + "bad").error.code).toBe("AUTH");
        }
        expect(call(["ls"], 3, reader + "bad").error.code).toBe("AUTH");
        expect(call(["ls"], 1, origin + "/s/nonexistent#test").error.code).toBe(
          "NOT_FOUND",
        );

        const a = String(call(["new", "--text"]));
        const b = String(call(["new"]).id);
        expect(a).not.toBe(b);
        expect(call(["ls"]).windows.length).toBe(2);
        expect(call(["resize", a, "96", "30"])).toMatchObject({
          cols: 96,
          rows: 30,
        });
        expect(call(["exec", a, "stty size"]).output).toBe("30 96\n");
        expect(
          call(
            [
              "exec",
              b,
              "printf '\\033[32mhello世界\\033[0m'; echo err >&2; exit 17",
            ],
            17,
          ),
        ).toMatchObject({
          exit_code: 17,
          output: "hello世界err\n",
          truncated: false,
        });
        expect(
          call(
            ["exec", b, "--stdin"],
            0,
            url,
            "v='two words'\nprintf '%s' \"$v\"",
          ).output,
        ).toBe("two words");
        expect(
          call(["send", a, "echo $((21 * 2))", "--enter"]).sent_bytes,
        ).toBeGreaterThan(0);
        await Bun.sleep(100);
        expect(call(["screen", a], 0, reader).output).toContain("\n42\n");
        expect(call(["screen", b]).output).not.toContain("\n42\n");
        expect(call(["daemon", "status"])).toMatchObject({
          ...daemon,
          subscriptions: 2,
        });
        if (!readers) {
          const running = Bun.spawn(
            [cli, "exec", a, "printf 'cli%s\\n' ACTIVE; sleep 1.5; echo done"],
            {
              env,
              cwd: home,
              stdout: "pipe",
              stderr: "pipe",
              timeout: 6000,
            },
          );
          for (let attempt = 0; attempt < 20; attempt++) {
            if (call(["screen", a]).output.includes("cliACTIVE")) break;
            await Bun.sleep(20);
          }
          expect(call(["exec", a, "echo overlap"], 1).error.code).toBe("BUSY");
          expect(call(["exec", b, "printf parallel"]).output).toBe("parallel");
          expect(running.exitCode).toBeNull();
          expect(await running.exited).toBe(0);
          expect(
            JSON.parse(await new Response(running.stdout).text()).output,
          ).toBe("cliACTIVE\ndone\n");
        }
        if (readers) {
          const large = call([
            "exec",
            b,
            "head -c 2200000 /dev/zero | tr '\\000' X",
          ]);
          expect(large.output.length).toBe(2200000);
          expect(large.truncated).toBe(false);
          expect(call(["screen", b]).truncated).toBe(true);
        }
        expect(
          call(["exec", a, "sleep 8", "--timeout", "500ms"], 124).error.code,
        ).toBe("TIMEOUT");
        expect(call(["send", a, "--key", "ctrl-c"]).sent_bytes).toBe(1);
        expect(
          call(["exec", a, "printf ready", "--timeout", "2s"]).output,
        ).toBe("ready");
        expect(call(["daemon", "stop"])).toEqual({ running: false });
        expect(call(["ls"]).windows.length).toBe(2);
        const restarted = call(["daemon", "status"]);
        expect(restarted.pid).not.toBe(daemon.pid);
        expect(restarted.user_id).not.toBe(daemon.user_id);
        expect(call(["close", a]).closed).toBe(true);
        expect(call(["screen", a], 1).error.code).toBe("NO_WINDOW");
        expect(call(["close", b]).closed).toBe(true);
        expect(call(["ls"]).windows).toEqual([]);
        expect(call(["daemon", "status"])).toEqual(restarted);
        expect(call(["daemon", "stop"])).toEqual({ running: false });
        expect(call(["daemon", "status"])).toEqual({ running: false });
      } finally {
        for (const link of links)
          Bun.spawnSync([cli, "daemon", "stop"], {
            env: { ...env, SSHX_URL: link },
            cwd: home,
            timeout: 1500,
          });
        host.kill("SIGINT");
        await host.exited;
      }
    } finally {
      server.kill();
      await server.exited;
      rmSync(home, { recursive: true, force: true });
    }
  },
  30000,
);
