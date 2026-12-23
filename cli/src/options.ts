import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { parseArgs } from "node:util";

export class CliError extends Error {
  constructor(readonly code: string, message: string, readonly status = 1) {
    super(message);
  }
}

export const help = `sshxctl <command> [--json | --text] [--timeout 30s]

  ls                                     List windows and server permissions
  screen ID                              Render the current viewport
  new                                    Create a window and print its ID
  resize ID COLS ROWS                    Resize a window, preserving its position
  exec ID 'command'                      Run sh -c at an idle POSIX shell prompt
  send ID 'text' [--enter]               Type text, optionally pressing Enter
  send ID --key ctrl-c                   Send a key (ctrl-a..z, enter, tab,
                                         escape, backspace, up/down/left/right)
  close ID                               Close a window
  daemon status                          Inspect this link's local daemon
  daemon stop                            Disconnect it without closing windows
  -V, -v, --version                      Show the local CLI version without connecting

Connections are reused automatically and expire after 10 idle minutes.

Use --stdin in place of text or command. Pass -- before a leading dash.
SSHX_URL comes from the environment or .env. JSON is the default when piped.
exec returns the remote exit status. A timeout (124) does not stop the command.`;

export function parseLink(value: string | undefined) {
  if (!value) {
    throw new CliError("CONFIG", "Set SSHX_URL in the environment or .env.", 2);
  }
  const invalid = new CliError(
    "CONFIG",
    "Expected SSHX_URL in the form https://host/s/id#key[,writeKey].",
    2,
  );
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw invalid;
  }
  const path = /^\/s\/([a-zA-Z0-9_-]+)\/?$/.exec(url.pathname);
  const keys = /^#([a-zA-Z0-9_-]+)(?:,([a-zA-Z0-9_-]+))?$/.exec(url.hash);
  if (
    !path ||
    !keys ||
    url.username ||
    url.password ||
    !["http:", "https:"].includes(url.protocol)
  ) {
    throw invalid;
  }
  const protocol = url.protocol === "https:" ? "wss" : "ws";
  return {
    endpoint: `${protocol}://${url.host}/api/s/${path[1]}`,
    key: keys[1],
    writeKey: keys[2],
  };
}

export function loadLink() {
  if (process.env.SSHX_URL !== undefined)
    return parseLink(process.env.SSHX_URL);
  const path =
    !existsSync(".env") &&
    basename(process.cwd()) === "cli" &&
    existsSync("../src/lib/protocol.ts")
      ? "../.env"
      : ".env";
  if (!existsSync(path)) return parseLink(undefined);
  let source: string;
  try {
    source = readFileSync(path, "utf8");
  } catch {
    throw new CliError("CONFIG", "Could not read .env.", 2);
  }
  return parseLink(envURL(source));
}

// Read only this setting. A bare '#' is part of an sshx URL, even without quotes.
export function envURL(source: string) {
  const match =
    /^[ \t]*(?:export[ \t]+)?SSHX_URL[ \t]*=[ \t]*(?:"([^"\r\n]*)"|'([^'\r\n]*)'|(\S+))[ \t]*(?:#.*)?$/m.exec(
      source,
    );
  return match?.[1] ?? match?.[2] ?? match?.[3];
}

export type Command =
  | { kind: "ls" }
  | { kind: "new" }
  | { kind: "screen"; id: number }
  | { kind: "close"; id: number }
  | { kind: "resize"; id: number; cols: number; rows: number }
  | { kind: "send" | "exec"; id: number; text: string };

export type Control = { kind: "daemon"; action: "status" | "stop" };

function usage(message: string): never {
  throw new CliError("USAGE", message + " See sshxctl --help.", 2);
}

function integer(text: string, label: string, min: number, max: number) {
  const value = Number(text);
  if (!/^\d+$/.test(text) || value < min || value > max) {
    usage(`Expected ${label} between ${min} and ${max}.`);
  }
  return value;
}

function keypress(name: string): string {
  const key = name.toLowerCase();
  if (/^ctrl-[a-z]$/.test(key))
    return String.fromCharCode(key.charCodeAt(5) - 96);
  const keys = new Map([
    ["enter", "\r"],
    ["tab", "\t"],
    ["escape", "\x1b"],
    ["backspace", "\x7f"],
    ["up", "\x1b[A"],
    ["down", "\x1b[B"],
    ["right", "\x1b[C"],
    ["left", "\x1b[D"],
  ]);
  return keys.get(key) ?? usage("Unknown key.");
}

async function readInput() {
  if (process.stdin.isTTY) usage("Pipe input when using --stdin.");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > 65536) usage("Input exceeds 64 KiB.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString();
}

export async function options(args: string[]) {
  const flags = {
    json: { type: "boolean" },
    text: { type: "boolean" },
    timeout: { type: "string" },
    key: { type: "string" },
    enter: { type: "boolean" },
    stdin: { type: "boolean" },
  } as const;
  function parse() {
    try {
      return parseArgs({ args, options: flags, allowPositionals: true });
    } catch {
      usage("Invalid option or missing value.");
    }
  }
  const {
    values,
    positionals: [kind, ...params],
  } = parse();
  const timeout = parseDuration(values.timeout ?? "30s");
  if (values.text && values.json) usage("Choose --text or --json.");
  if (kind !== "send" && (values.key !== undefined || values.enter))
    usage("--key and --enter require send.");
  if (kind !== "send" && kind !== "exec" && values.stdin)
    usage("--stdin requires exec or send.");
  if (
    ![
      "ls",
      "screen",
      "new",
      "close",
      "resize",
      "exec",
      "send",
      "daemon",
    ].includes(kind)
  )
    usage("Unknown command.");

  function count(n: number) {
    if (params.length !== n) usage("Wrong number of arguments.");
  }
  let command: Command | Control;
  if (kind === "daemon") {
    count(1);
    const action = params[0];
    if (action !== "status" && action !== "stop")
      usage("Expected daemon status or daemon stop.");
    command = { kind, action };
  } else if (kind === "ls" || kind === "new") {
    count(0);
    command = { kind };
  } else {
    const id = integer(params[0], "window ID", 1, 0xffffffff);
    if (kind === "screen" || kind === "close") {
      count(1);
      command = { kind, id };
    } else if (kind === "resize") {
      count(3);
      command = {
        kind,
        id,
        cols: integer(params[1], "columns", 32, 1000),
        rows: integer(params[2], "rows", 8, 500),
      };
    } else if (values.key !== undefined) {
      count(1);
      if (values.stdin || values.enter) usage("Use --key on its own.");
      command = { kind: "send", id, text: keypress(values.key) };
    } else {
      count(values.stdin ? 1 : 2);
      const text =
        (values.stdin ? await readInput() : params[1]) +
        (values.enter ? "\r" : "");
      if (!text || Buffer.byteLength(text) > 65536)
        usage("Input must be 1 byte to 64 KiB.");
      command = { kind: kind === "exec" ? "exec" : "send", id, text };
    }
  }
  return {
    command,
    timeout,
    json: values.json || (!values.text && !process.stdout.isTTY),
  };
}

export function parseDuration(value: string) {
  const duration = /^(\d+)(ms|s|m)?$/.exec(value);
  if (!duration) usage("Invalid timeout. Use 500ms, 30s or 1m.");
  const timeout =
    Number(duration[1]) *
    (duration[2] === "ms" ? 1 : duration[2] === "m" ? 60000 : 1000);
  if (timeout < 1 || timeout > 86400000) usage("Timeout must be 1ms to 24h.");
  return timeout;
}
