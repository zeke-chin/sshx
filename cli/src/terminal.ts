import { randomBytes } from "node:crypto";
import { stripVTControlCharacters } from "node:util";
import { Terminal } from "@xterm/headless";
import type { WsWinsize } from "../../src/lib/protocol";
import { CliError } from "./options";

export class Screen {
  private term: Terminal;
  constructor({ cols, rows }: WsWinsize) {
    checkSize(cols, rows);
    this.term = new Terminal({
      cols,
      rows,
      allowProposedApi: true,
      scrollback: 0,
    });
  }

  resize({ cols, rows }: WsWinsize) {
    checkSize(cols, rows);
    if (this.term.cols !== cols || this.term.rows !== rows)
      this.term.resize(cols, rows);
  }

  write(data: Uint8Array) {
    return new Promise<void>((done) => this.term.write(data, done));
  }

  text() {
    const buffer = this.term.buffer.active;
    const lines = Array.from(
      { length: this.term.rows },
      (_, i) =>
        buffer.getLine(buffer.viewportY + i)?.translateToString(true) ?? "",
    );
    return lines.join("\n").replace(/\n+$/, "");
  }

  dispose() {
    this.term.dispose();
  }
}

function checkSize(cols: number, rows: number) {
  if (rows < 1 || rows > 500 || cols < 2 || cols > 1000) {
    throw new CliError("SIZE", "Unsupported window dimensions.");
  }
}

// The PTY echoes the typed line. Only printf emits the actual OSC delimiters.
// Keep the input on one line so tabs and newlines don't trigger shell editing.
export function execution(command: string) {
  if (/[\x00-\x08\x0b-\x1f\x7f]/.test(command)) {
    throw new CliError(
      "USAGE",
      "exec cannot type control characters. Use send.",
      2,
    );
  }
  const token = randomBytes(16).toString("hex");
  const marker = `777;sshxctl;${token};`;
  const quoted = command
    .replaceAll("\\", "\\\\")
    .replaceAll("\n", "\\n")
    .replaceAll("\t", "\\t")
    .replaceAll("'", "'\\''");
  const input = `sh -c 'printf "\\033]${marker}start\\007"; sh -c "$(printf "%b" "$1")"; printf "\\033]${marker}%d\\007" "$?"' sshxctl '${quoted}'\r`;
  if (Buffer.byteLength(input) > 4000) {
    throw new CliError(
      "USAGE",
      "Wrapped exec command exceeds the 4000-byte terminal line limit.",
      2,
    );
  }
  return { input, capture: new Capture(`\x1b]${marker}`) };
}

const MAX_OUTPUT = 4 << 20;

export class Capture {
  private started = false;
  private pending = Buffer.alloc(0);
  private output = Buffer.alloc(MAX_OUTPUT);
  private size = 0;
  private truncated = false;

  constructor(private marker: string) {}

  private append(bytes: Buffer) {
    const count = bytes.copy(this.output, this.size);
    this.size += count;
    if (count < bytes.length) this.truncated = true;
  }

  push(bytes: Buffer) {
    let data = Buffer.concat([this.pending, bytes]);
    if (!this.started) {
      const start = this.marker + "start\x07";
      const index = data.indexOf(start);
      if (index < 0) {
        this.pending = data.subarray(1 - start.length);
        return;
      }
      this.started = true;
      data = data.subarray(index + start.length);
    }

    // Retain only a possible split delimiter. Continue scanning after truncation
    // so a large output still returns the command's exit status.
    const index = data.indexOf(this.marker);
    if (index >= 0) {
      const tail = data.subarray(index + this.marker.length);
      const status = /^(\d{1,3})\x07/.exec(tail.subarray(0, 4).toString());
      if (status) {
        this.append(data.subarray(0, index));
        // At the size limit the last UTF-8 character can be incomplete.
        const text = new TextDecoder().decode(
          this.output.subarray(0, this.size),
          {
            stream: this.truncated,
          },
        );
        const output = stripVTControlCharacters(text)
          .replace(/\r\n/g, "\n")
          .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
        return {
          output,
          exit_code: Number(status[1]),
          truncated: this.truncated,
        };
      }
    }
    const cut = Math.max(0, data.length - this.marker.length - 3);
    this.append(data.subarray(0, cut));
    this.pending = data.subarray(cut);
  }
}
