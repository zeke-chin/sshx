# sshxctl

A TypeScript client for an existing sshx session. Each invocation opens one
WebSocket connection, authenticates, performs the operation, and disconnects.
The host keeps its windows running. No changes to sshx-server are required.

## Build and run

From the repository root with Bun 1.4.2 or later installed, run

```sh
(cd cli && bun install --frozen-lockfile && bun run build)
./cli/dist/sshxctl --help
```

The resulting executable runs on the build platform without Bun. For
development, use `bun --no-env-file cli/src/main.ts ls` after installing the
dependencies.

Set `SSHX_URL` in the environment or in a `.env` file in the working directory.
When running from `cli/`, the client also checks the repository root if there is
no local file. The environment takes precedence. Use the full session link,
including the fragment.

```dotenv
SSHX_URL="https://sshx.io/s/SESSION#KEY"
```

Permissions match the browser. With `sshx --enable-readers`, the writable link
ends in `#KEY,WRITE_KEY`. A read-only link permits `ls` and `screen`. The
fragment stays local. Treat the link as a secret.

## A window for one job

```sh
ctl=./cli/dist/sshxctl
"$ctl" ls --json
id=$("$ctl" new --text) || exit 1
"$ctl" resize "$id" 120 36
"$ctl" exec "$id" 'pwd && ls -la' --timeout 30s --json
"$ctl" screen "$id" --text
"$ctl" close "$id"
```

Use the ID returned by `new`. Give concurrent jobs separate windows so their
input and output stay separate. `close` terminates the window for all viewers.

- `exec ID 'command'` expects an idle POSIX-compatible prompt with `sh`
  available. It runs a child shell and captures output between unique markers.
  The PTY merges stdout and stderr. Commands typed into the shared terminal may
  appear in scrollback and shell history. For multiline input, pipe a script to
  `exec ID --stdin`. The wrapped input must fit in 4,000 bytes.
- `send ID 'cd /tmp' --enter` types directly into the current shell. Use this to
  persist directory changes or interact with a running program.
  `send ID --key ctrl-c` interrupts the foreground process. `send ID --stdin`
  accepts up to 64 KiB of UTF-8 text. The reply confirms the server queued the
  input.
- `screen ID` replays the retained history in a headless terminal and returns
  the visible rows. The server retains roughly 2 MiB per window. A pruned
  history or a resize can change the reconstructed screen.

## Agent output

Pipes default to JSON and terminals default to plain text. Use `--json` or
`--text` to override the default. An example `exec` result is

```json
{ "id": 2, "output": "hello\n", "exit_code": 0, "truncated": false }
```

`exec` strips terminal styling, normalizes CRLF, and keeps up to 4 MiB of output
while waiting for the exit code. A nonzero remote exit still produces a result
on stdout and becomes the local process status. `truncated` indicates an output
cap for `exec` or missing early history for `screen`.

CLI failures go to stderr as `{"error":{"code":"…","message":"…"}}` in JSON
mode. Status 1 indicates a session or transport failure, 2 invalid input, 3
authentication or permission failure, and 124 a timeout. The default timeout is
30 seconds. `--timeout` accepts `500ms`, `30s`, or `2m`. A timeout leaves the
remote command running if it was already submitted. Inspect the screen before
retrying. The client never replays a write automatically.

## Tests

```sh
(cd cli && bun run check && bun run test)
cargo build --locked --bin sshx-server --bin sshx
(cd cli && bun run test:local)
```

The integration tests need a Unix host with Bash, Rust and `protoc`. They use a
temporary home directory and loopback server, exercise single and split access
links, and never connect to the configured session.
