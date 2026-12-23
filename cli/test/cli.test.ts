import { expect, test } from "bun:test";
import { cipher } from "../src/connection";
import {
  checkSize,
  DEFAULT_MAX_SIZE,
  envURL,
  options,
  parseLink,
  parseSize,
} from "../src/options";
import { Capture, execution, Screen } from "../src/terminal";

test("keep both secrets in the fragment, out of the WebSocket URL", () => {
  const link = "https://example.test:8051/s/room#key,pass";
  for (const quote of ["", "'", '"']) {
    const source = `OTHER=test\n export SSHX_URL = ${quote}${link}${quote} # comment\r\n`;
    expect(parseLink(envURL(source))).toEqual({
      endpoint: "wss://example.test:8051/api/s/room",
      key: "key",
      writeKey: "pass",
    });
  }
  expect(parseLink("http://localhost/s/id/#k").endpoint).toBe(
    "ws://localhost/api/s/id",
  );
  for (const bad of [
    "https://example.test/s/id",
    "https://name:pass@example.test/s/id#k",
    "bad#secret",
  ]) {
    expect(() => parseLink(bad)).toThrow("Expected SSHX_URL");
  }
});

test("match the Rust authentication vector and seek unaligned output", async () => {
  const key = await cipher("test");
  expect(Array.from(await key.zeros())).toEqual([
    198, 3, 249, 238, 65, 10, 224, 98, 253, 73, 148, 1, 138, 3, 108, 143,
  ]);
  const data = Buffer.from("one \t two 你好 three four");
  const encrypted = await key.segment(0x100000001n, 0n, data);
  const tail = await key.segment(0x100000001n, 7n, encrypted.slice(7));
  expect(Buffer.from(tail)).toEqual(data.subarray(7));
});

test("validate command arguments and decode key names", async () => {
  for (const args of [
    ["screen", "1", "--key", "ctrl-c"],
    ["screen", "-1"],
    ["ls", "--timeout", "0"],
    ["send", "1", "--key", "constructor"],
    ["exec", "1", "--key", "enter"],
    ["resize", "1", "20", "24"],
    ["exec", "1", "a", "b"],
  ])
    await expect(options(args)).rejects.toThrow();
  const { command, timeout } = await options([
    "--timeout",
    "250ms",
    "send",
    "2",
    "--key",
    "Ctrl-C",
  ]);
  expect(command).toEqual({ kind: "send", id: 2, text: "\x03" });
  expect(timeout).toBe(250);
});

test("copy limit is inclusive and scoped to one file in one invocation", async () => {
  const args = ["cp", ":/tmp/file", "./file"];
  expect(DEFAULT_MAX_SIZE).toBe(67108864);
  expect(parseSize("64mib")).toBe(DEFAULT_MAX_SIZE);
  expect(parseSize("64MB")).toBe(64000000);
  expect(parseSize("1024")).toBe(1024);
  expect(parseSize("2GiB")).toBe(2147483648);
  checkSize(0, DEFAULT_MAX_SIZE);
  checkSize(67108864, DEFAULT_MAX_SIZE);
  expect(() => checkSize(67108865, DEFAULT_MAX_SIZE)).toThrow(
    "--max-size 67108865",
  );
  expect(
    (await options([...args, "--max-size", "128MiB"])).command,
  ).toMatchObject({ maxSize: 134217728 });
  expect((await options(args)).command).toMatchObject({
    maxSize: DEFAULT_MAX_SIZE,
    upload: false,
    remote: "/tmp/file",
  });
  for (const size of [
    "0",
    "0GiB",
    "1.5MiB",
    "unlimited",
    "-1",
    "1m",
    "",
    "9007199254740992",
    "9999999999GiB",
  ])
    expect(() => parseSize(size)).toThrow();
  for (const invalid of [
    ["ls", "--max-size", "1GiB"],
    [...args, "--max-size", "1GiB", "--max-size", "2GiB"],
    [...args, "--sha256", "bad"],
    ["cp", ":/file", ":/other"],
    ["cp", "file", "other"],
    ["cp", ":/tmp/file\nextra", "other"],
  ])
    await expect(options(invalid)).rejects.toThrow();
});

test("exit markers survive splits at every byte, including inside UTF-8", () => {
  const marker = "\x1b]777;test;";
  const input = Buffer.from(
    `old output\\033]777;test;start\\007${marker}start\x07\x1b[35m你好\x1b[0m\r\n${marker}127\x07prompt`,
  );
  for (let i = 1; i < input.length; i++) {
    const capture = new Capture(marker);
    const result =
      capture.push(input.subarray(0, i)) ?? capture.push(input.subarray(i));
    expect(result).toEqual({
      output: "你好\n",
      exit_code: 127,
      truncated: false,
    });
  }
});

test("continue looking for status after the output limit", () => {
  const capture = new Capture("marker");
  capture.push(Buffer.from("markerstart\x07"));
  capture.push(Buffer.alloc((4 << 20) - 1, 97));
  capture.push(Buffer.from("你" + "a".repeat(100)));
  capture.push(Buffer.from("more output"));
  const result = capture.push(Buffer.from("marker0\x07"));
  expect(result?.truncated).toBe(true);
  expect(result?.output.length).toBe((4 << 20) - 1);
  expect(result?.exit_code).toBe(0);
});

test("reject control keys and oversized exec lines before sending", () => {
  expect(() => execution("printf hi\x03")).toThrow("control");
  expect(() => execution("x".repeat(4000))).toThrow("4000");
});

test("screen resolves cursor motion, colors and the alternate buffer", async () => {
  const size = { cols: 80, rows: 24, x: 0, y: 0 };
  const data = Buffer.from(
    "old text\x1b[?1049h\x1b[Hfirst\r\x1b[2K\x1b[31mfinal\x1b[0m\r\n你好",
  );
  const screen = new Screen(size);
  await screen.write(data);
  expect(screen.text()).toBe("final\n你好");
  screen.dispose();
});
