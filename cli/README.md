# sshxctl

用命令行加入已有的 [sshx](https://github.com/ekzhang/sshx) 会话。你可以和网页上
的协作者共用终端，也可以给每个 Agent 单独开一个窗口，执行命令并读取 JSON 结果。

`sshx` 在远程主机上创建会话并生成链接。`sshxctl` 在本机使用这个链接，沿用网页端
的端到端加密和读写权限，无需修改服务端。

## 安装

如果已经能运行 `sshxctl --help`，直接跳到[配置会话](#配置会话)。

在 macOS 或 Linux 上安装 Bun（已用 1.4.2 验证），然后从仓库根目录构建并安装
`sshxctl`。

```sh
(cd cli && bun install --frozen-lockfile && bun run build)
mkdir -p "$HOME/.local/bin"
install -m 755 cli/dist/sshxctl "$HOME/.local/bin/sshxctl"
export PATH="$HOME/.local/bin:$PATH"
sshxctl --version
sshxctl --help
```

编译后的程序可在相同系统和架构上独立运行，无需安装 Bun。

`sshxctl --version` 可以离线查看本机 CLI 版本，无需配置会话。脚本可以使用
`sshxctl --version --json`。CLI 与上游 `sshx` 独立编号。

如果新终端找不到 `sshxctl`，把 `export PATH` 一行加入 `~/.zshrc` 或
`~/.bashrc`。

## 配置会话

在**当前工作目录**的 `.env` 里填入完整的会话链接，保留 `#` 后面的密钥。

```dotenv
SSHX_URL="https://sshx.io/s/SESSION_ID#KEY"
```

`sshxctl` 按以下顺序读取 `SSHX_URL`。

1. 环境变量。即使设为空字符串，也会覆盖文件配置。
2. 当前工作目录的 `.env`。
3. 仅在本仓库的 `cli/` 目录运行且该目录没有 `.env` 时，才读取仓库根目录的
   `.env`。

其他目录不会逐级向上查找。想让不同项目各用自己的 `.env`，可以先执行
`unset SSHX_URL`，再切换到项目目录。只想临时检查当前目录的链接，可以运行
`env -u SSHX_URL sshxctl ls --json`。

**用 `ls` 确认连接和权限。**

```sh
sshxctl ls --json
```

```json
{
  "can_write": true,
  "windows": [{ "id": 1, "x": 0, "y": 0, "rows": 24, "cols": 80 }]
}
```

`can_write` 为 `true` 时可以直接操作窗口。为 `false` 时只能用 `ls` 和 `screen`。
如果主机端启用了 `sshx --enable-readers`，可写链接的末尾是 `#KEY,WRITE_KEY`。

请勿提交包含真实链接的 `.env`，也不要把链接写进日志。

## 跑通第一个任务

以下示例使用可写链接，新建一个窗口，调整大小，执行命令，最后读取屏幕。把
`new --text` 返回的窗口 ID 存到变量里，就不用猜窗口编号。

```sh
id=$(sshxctl new --text) &&
  sshxctl resize "$id" 120 36 &&
  sshxctl exec "$id" 'pwd && ls -la' --timeout 30s --json &&
  sshxctl screen "$id" --text
```

完成任务后，在同一个本地 Shell 里关闭刚才创建的窗口。 **关闭窗口会终止其中的
Shell，并影响所有协作者。**

```sh
sshxctl close "$id"
```

## 命令速查

以下示例假设窗口 1 处于空闲状态。请用 `sshxctl ls` 查到的实际窗口 ID 替换 `1`。

| 命令                               | 用途                                              |
| ---------------------------------- | ------------------------------------------------- |
| `sshxctl ls`                       | 列出窗口 ID、列数、行数和画布坐标                 |
| `sshxctl new`                      | 新建窗口。CLI 最多允许同时打开 14 个窗口          |
| `sshxctl resize ID COLS ROWS`      | 调整大小，先写列数（32–1000），再写行数（8–500）  |
| `sshxctl exec ID '命令'`           | 等待命令结束，返回本次输出和退出码                |
| `sshxctl send ID '文本' [--enter]` | 向当前程序输入文本，附加 `--enter` 才会自动按回车 |
| `sshxctl send ID --key ctrl-c`     | 发送单个按键，例如 Ctrl-C                         |
| `sshxctl screen ID`                | 读取窗口当前可见的文本                            |
| `sshxctl close ID`                 | 关闭指定窗口                                      |
| `sshxctl daemon status`            | 查看当前链接的本地进程、连接状态和订阅窗口数      |
| `sshxctl daemon stop`              | 断开当前链接的本地连接，保留远程窗口              |

### 需要结果和退出码时用 exec

在 Bash、Zsh 等 Shell 的空闲提示符下使用 `exec`。远程主机需要提供 `sh`。

每次调用都会启动独立的 `sh -c` 子进程。要让 `cd` 对后面的命令生效，可以用
`--stdin` 把多行脚本一次传入。

```sh
sshxctl exec 1 --stdin --json <<'SH'
cd /tmp || exit 1
printf '当前目录是 %s\n' "$PWD"
SH
```

`<<'SH'` 中的单引号会阻止本地 Shell 展开 `$PWD`，因此示例打印的是远程目录。

CLI 用随机标记识别输出边界。加上标记和转义后，输入行最多 4,000 字节。命令可能出
现在共享终端和 Shell 历史中。

### 需要保留状态或操作交互程序时用 send 和 screen

`send` 模拟在窗口里打字。下面的示例让窗口 1 的 Shell 切换到 `/tmp`，并保留这个工
作目录。

```sh
sshxctl send 1 'cd /tmp' --enter
sshxctl screen 1 --text
```

`send` 成功只表示服务端已将输入排队。操作 Vim、日志跟踪程序等交互界面时，用
`screen` 检查程序是否已响应，再发送下一次输入。

- 用 `--key` 发送 `ctrl-a` 到 `ctrl-z`、`enter`、`tab`、`escape`、`backspace` 或
  方向键 `up`、`down`、`left`、`right`。
- 用 `send ID --stdin` 通过管道传入最多 64 KiB 的 UTF-8 文本。
- 文本以短横线开头时，用 `--` 结束选项解析，例如 `sshxctl send 1 -- '-n'`。
- 首次对一个窗口使用 `screen` 或 `exec` 时，后台进程会订阅该窗口，回放服务端保留
  的最近约 2 MiB 历史。此后它持续处理新输出，`screen` 直接读取本地内存中的画面。
  历史裁剪或调整窗口大小后，画面可能与网页略有差异。

## 脚本和 Agent 调用

在交互终端中默认输出纯文本，接入管道或重定向时默认输出 JSON。脚本可以显式指定
`--json` 或 `--text`。并行任务建议各用一个窗口，避免输入和输出互相干扰。同一窗口
执行 `exec` 期间仍可使用 `screen` 和 `send`。同时发起第二个 `exec` 会返回
`BUSY`。同一窗口的其他同类写操作和同一链接上的 `new` 也请逐次执行。

```sh
sshxctl exec 1 'echo hello' --json
```

```json
{ "id": 1, "output": "hello\n", "exit_code": 0, "truncated": false }
```

- `output` 合并了远程终端的标准输出和标准错误。`exec` 会去掉终端样式，并将 CRLF
  换行转换为 LF。
- `exit_code` 是远程命令的退出码。`sshxctl` 会以相同状态退出。即使命令返回非零，
  结果仍写入本地标准输出。
- `exec` 的 `truncated` 为真时，CLI 只保留前 4 MiB 输出，并继续等待退出码。
- `screen` 的 `truncated` 为真时，说明服务端已裁剪早期历史。

CLI 自身失败时会将错误写入本地标准错误。下面的 JSON 表示窗口 1 不存在。

```json
{ "error": { "code": "NO_WINDOW", "message": "Window 1 does not exist." } }
```

| CLI 退出码 | 含义                 | 排查方式                                    |
| ---------- | -------------------- | ------------------------------------------- |
| `1`        | 连接、会话或窗口异常 | 查看 `error.code`，用 `ls` 确认窗口是否存在 |
| `2`        | 参数或配置错误       | 检查 `--help`、当前目录和 `SSHX_URL`        |
| `3`        | 认证失败或链接只读   | 检查链接中的密钥和 `can_write`              |
| `124`      | 等待超时             | 先读取屏幕，确认远程命令的状态              |

默认等待 30 秒。`--timeout` 支持 `500ms`、`30s`、`2m` 等写法。

**超时不会自动停止远程命令。** CLI 也不会自动重发写操作。需要中断前台程序时，可
以执行 `sshxctl send 1 --key ctrl-c`。

`NOT_FOUND` 表示服务端找不到对应会话。先核对正在使用的链接和分享端的 `sshx` 进程
。分享端重新创建会话后，需要换用新链接。`AUTH` 表示验证密钥或写入密码失败。

## 连接复用和后台进程

第一次执行会话命令时，`sshxctl` 自动启动本地后台进程（Daemon），在网页中显示为
`Agent`。同一系统用户使用同一链接时，各目录、各终端的调用通过 Unix Socket 共用一
条 WebSocket 连接。不同会话以及同一会话的只读、可写链接各自独立。

以下两个命令只管理当前 `SSHX_URL` 对应的后台进程，不会启动新连接。

```sh
sshxctl daemon status --json
sshxctl daemon stop
```

`status` 返回 `{"running":false}` 表示当前没有后台进程。运行时可查看后台进程的
`version`、`pid`、 `connected`、`user_id`、`subscriptions` 和
`idle_timeout_ms`。服务端为每条新连接分配递增的用户编号，因此断线重连或重启后
`user_id` 可能改变。操作窗口仍使用 `ls` 或 `new` 返回的窗口 ID。

最后一条命令结束后，默认空闲 10 分钟自动退出。查看状态、心跳和远程输出不会延长空
闲时间。需要调整时，在首次调用前设置 `SSHXCTL_IDLE_TIMEOUT`，例如
`SSHXCTL_IDLE_TIMEOUT=2m sshxctl ls`。已有进程会保留启动时的设置。 `stop` 会结束
本地等待并释放内存，不会关闭窗口或中断远程命令。

连接中断后，后台进程会自动重连，按数据块编号续订。早期历史已被裁剪、无法确定编号
时，会重新读取保留的历史并按字节偏移去重。如果写操作在收到确认前断线，本次调用会
返回错误，不会自动重发。请先检查 `screen` 或 `ls` 再决定是否重试。

## 开发与测试

安装依赖后，在仓库根目录直接运行 TypeScript 入口，或执行类型检查和单元测试。

```sh
bun --no-env-file cli/src/main.ts --help
(cd cli && bun run check && bun run test)
```

只想试用开发版时，可以单独构建到 `cli/dist/preview/`，保留原有可执行文件。

```sh
(cd cli && bun run build:preview)
./cli/dist/preview/sshxctl --help
```

本地集成测试需要 Unix 环境、Bash、Rust 和 `protoc`。测试会启动临时的本地服务端和
真实终端，分别验证普通链接及读写分离链接，不会连接你在 `.env` 中配置的会话。

```sh
cargo build --locked --bin sshx-server --bin sshx
(cd cli && bun run test:local)
```
