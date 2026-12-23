import { name, version } from "../package.json";
import { run, serve } from "./daemon";
import { CliError, helpFor, options } from "./options";

function text(result: Awaited<ReturnType<typeof run>>) {
  if ("sha256" in result)
    return `${result.status} ${result.bytes} bytes, SHA-256 ${result.sha256}\n`;
  if ("running" in result) {
    if (!result.running) return "Stopped\n";
    const state = result.connected ? "connected" : "connecting";
    return `Daemon ${result.pid} (${
      result.version ?? "unversioned"
    }) ${state}, ${result.subscriptions} subscribed windows\n`;
  }
  if ("windows" in result) {
    if (!result.can_write) console.error("Read-only link");
    const rows = result.windows.map((w) =>
      [w.id, w.cols, w.rows, w.x, w.y].join("\t"),
    );
    return ["ID\tCOLS\tROWS\tX\tY", ...rows, ""].join("\n");
  }
  if ("output" in result) {
    if (result.truncated) console.error("Output truncated");
    if (
      !result.output.endsWith("\n") &&
      (!("exit_code" in result) || process.stdout.isTTY)
    )
      return result.output + "\n";
    return result.output;
  }
  return result.id + "\n";
}

const args = process.argv.slice(2);
const flags = args.slice(
  0,
  args.includes("--") ? args.indexOf("--") : args.length,
);
if (args.length === 1 && args[0] === "--daemon-child") {
  try {
    await serve();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EADDRINUSE")
      process.exitCode = 1;
  }
} else if (!args.length || flags.includes("--help") || flags.includes("-h")) {
  console.log(helpFor(flags));
} else if (flags.some((arg) => ["--version", "-V", "-v"].includes(arg))) {
  console.log(
    flags.includes("--json")
      ? JSON.stringify({ name, version })
      : `${name} ${version}`,
  );
} else {
  try {
    const { command, timeout, json } = await options(args);
    const result = await run(command, timeout);
    await Bun.write(
      Bun.stdout,
      json ? JSON.stringify(result) + "\n" : text(result),
    );
    if ("exit_code" in result) process.exitCode = result.exit_code;
  } catch (cause) {
    // Never print an exception from URL parsing, transport or the remote host.
    const error =
      cause instanceof CliError
        ? cause
        : new CliError("INTERNAL", "Unexpected sshxctl failure.");
    if (
      flags.includes("--json") ||
      (!flags.includes("--text") && !process.stdout.isTTY)
    ) {
      console.error(
        JSON.stringify({
          error: { code: error.code, message: error.message, ...error.details },
        }),
      );
    } else {
      console.error(`sshxctl: ${error.message}`);
    }
    process.exitCode = error.status;
  }
}
