import { existsSync, readFileSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { basename, resolve } from "node:path";
import { parseArgs } from "node:util";

export class CliError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 1,
    readonly details?: { size_bytes: number; limit_bytes: number },
  ) {
    super(message);
  }
}

export const DEFAULT_MAX_SIZE = 64 * 1024 * 1024;
const defaultMiB = DEFAULT_MAX_SIZE / (1024 * 1024);
const copyTimeout = "30m";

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
  cp SOURCE DEST [--max-size ${defaultMiB}MiB]      Copy a single file to or from :/path
     [--sha256 HEX]                      Optionally require this SHA-256 digest
  daemon status                          Inspect this link's local daemon
  daemon stop                            Disconnect it without closing windows
  -V, -v, --version                      Show the local CLI version without connecting

Connections are reused automatically and expire after 10 idle minutes.
cp defaults to ${defaultMiB} MiB per file and a ${copyTimeout} timeout. See sshxctl cp --help
for examples. Downloads are visible to viewers of the shared session.

Use --stdin in place of text or command. Pass -- before a leading dash.
SSHX_URL comes from the environment or .env. JSON is the default when piped.
exec returns the remote exit status. A timeout (124) does not stop the command.`;

const copyHelp = `sshxctl cp SOURCE DEST [options]

Copy one regular file. Prefix the remote absolute path with :/ and give
both file names. The destination directory must already exist.

Examples
  sshxctl cp ./app.zip :/tmp/app.zip
  sshxctl cp :/tmp/app.zip ./app.zip --json
  sshxctl cp :/tmp/large.bin ./large.bin --max-size 256MiB

Options
  --max-size SIZE  Limit this copy only. Default ${defaultMiB} MiB of original file data.
                   Use a positive byte count or an integer with a unit
                   (KiB, MiB, GiB, KB, MB, GB). The limit is inclusive.
  --sha256 HEX     Require a specific SHA-256 digest (64 hex digits).
  --timeout TIME   Total timeout (default ${copyTimeout}). A stalled request stops after 90s.
  --json | --text  Print JSON (default when piped) or plain text.

Oversized files fail with FILE_TOO_LARGE (exit 2) before data transfer.
Rerun the same command to resume. SHA-256 is checked automatically.
Identical files are skipped. Different existing files are never overwritten.

Both directions require a writable SSHX_URL and a free terminal window.
The remote host needs sh and common Unix tools. No Python is required.
Session viewers can see the downloaded data.`;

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

export type CopyCommand = {
  kind: "cp";
  upload: boolean;
  local: string;
  remote: string;
  maxSize: number;
  expected?: string;
};

export type Command =
  | CopyCommand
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

export function parseSize(input: string): number {
  const match = /^(\d+)(b|[kmg]i?b)?$/i.exec(input);
  if (match) {
    const unit = match[2]?.toLowerCase() ?? "b";
    const scale: Record<string, number> = {
      b: 1,
      kb: 1000,
      mb: 1e6,
      gb: 1e9,
      kib: 1024,
      mib: 1024 ** 2,
      gib: 1024 ** 3,
    };
    const size = Number(match[1]) * scale[unit];
    if (Number.isSafeInteger(size) && size > 0) return size;
  }
  return usage("Invalid --max-size. Use a positive byte count, 64MiB or 1GiB.");
}

export function checkSize(bytes: number, limit: number) {
  if (
    !Number.isSafeInteger(bytes) ||
    bytes < 0 ||
    !Number.isSafeInteger(limit) ||
    limit < 1
  )
    throw new CliError("SIZE", "Invalid file size or copy limit.");
  if (bytes > limit)
    throw new CliError(
      "FILE_TOO_LARGE",
      `File has ${bytes} bytes, limit is ${limit} bytes. To allow this file use --max-size ${bytes}.`,
      2,
      { size_bytes: bytes, limit_bytes: limit },
    );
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

const flags = {
  json: { type: "boolean" },
  text: { type: "boolean" },
  timeout: { type: "string" },
  key: { type: "string" },
  enter: { type: "boolean" },
  stdin: { type: "boolean" },
  "max-size": { type: "string", multiple: true },
  sha256: { type: "string" },
} as const;

export function helpFor(args: string[]) {
  // Allow incomplete commands and show help before opening files or a session.
  const { positionals } = parseArgs({
    args,
    options: flags,
    allowPositionals: true,
    strict: false,
  });
  return positionals[0] === "cp" ? copyHelp : help;
}

export async function options(args: string[]) {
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
  const timeout = parseDuration(
    values.timeout ?? (kind === "cp" ? copyTimeout : "30s"),
  );
  if (kind !== "cp" && (values["max-size"] || values.sha256 !== undefined))
    usage("--max-size and --sha256 require cp.");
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
      "cp",
    ].includes(kind)
  )
    usage("Unknown command.");

  function count(n: number) {
    if (params.length !== n) usage("Wrong number of arguments.");
  }
  let command: Command | Control;
  if (kind === "cp") {
    count(2);
    const [src, dest] = params;
    const upload = dest.startsWith(":/");
    if (
      upload === src.startsWith(":/") ||
      params.some((p) => !p || p.endsWith("/") || /[\x00-\x1f\x7f]/.test(p))
    )
      usage(
        "Specify two file names and exactly one remote path starting with :/.",
      );
    const local = resolve(upload ? src : dest);
    const remote = (upload ? dest : src).slice(1);
    const sizes = values["max-size"];
    if (sizes && sizes.length !== 1) usage("Specify --max-size only once.");
    const maxSize = sizes ? parseSize(sizes[0]) : DEFAULT_MAX_SIZE;
    const expected = values.sha256?.toLowerCase();
    if (expected !== undefined && !/^[0-9a-f]{64}$/.test(expected))
      usage("Expected a 64-character SHA-256 hex digest.");
    if (upload) {
      // Reject oversize uploads even before resolving SSHX_URL or starting a daemon.
      const source = await lstat(local).catch(() => undefined);
      if (!source?.isFile())
        throw new CliError("SOURCE", "Expected a local regular file.");
      checkSize(source.size, maxSize);
    }
    command = { kind, local, remote, upload, maxSize, expected };
  } else if (kind === "daemon") {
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
