# Yaji（雅集）

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](./LICENSE)

> **Chat-native orchestration for evolving specialist Bots across directories and long-lived Projects, powered by your existing CLI / ACP coding agents.**
>
> 雅集：以持续对话为原子，把「跨项目进化的专家 Bot」与「目录现场 / 薄壳项目记忆」正交解耦，统一编排你本机现有的 Coding Agents（Codex、Pi、AGY 等），零固定流程、零 API 中转、全纯文本协议。

**不会适配 Claude Code — fuck Dario, fuck Anthropic**

```text
  ┌───────────────────┐          ┌──────────────────────────────────┐
  │  Bots (~/.yaji/)  │          │   Physical Directory = Space     │
  │  SOUL / taste     │  M : N   │   roster · chat.jsonl (#seq)     │
  │  skills / harness ├─────────▶│   1 live CLI session per Bot     │
  │  + Dreaming       │          │   media/ (images, videos, files) │
  └───────────────────┘          └───────────────┬──────────────────┘
                                                 │ optional thin shell
                                                 ▼
                                 ┌──────────────────────────────────┐
                                 │  Projects (cross-dir facts/ADR)  │
                                 └──────────────────────────────────┘
```

- **对话为原子，反一切固定流程**：不设僵硬状态机；由目录内 Bot 数量自动切换**单聊**（1 个 Bot，零 `@` 零仪式直聊）与**群聊**（2+ Bot，开头 `@` 点名 / 无 `@` 默认群发或智能路由 + Bot 强定界 `[[to: ...]]` 信封寻址），随时 `/roster add` / `/roster rm` 热切换不重置活会话。
- **单目录单活会话 + `#seq` 按需回溯**：每个 Bot 在每个目录维护一个真实底层会话，跨 `reset` 或切换底层 Harness（如 `codex → agy`）自动触发**有锚点热交接**；错过的消息凭 `#seq` 跳号按需 `yaji history --from A --to B` 回溯。
- **双轴纯文本记忆 + 定时“做梦”**：`User / Bot(taste) / Project / Chat Log` 四层分界、零黑盒向量库；支持 `confirm / notify（默认）/ silent` 三档自治写入，以及不污染活会话的 `yaji dream` 定期记忆梳理。
- **极简微内核 + 插件化 + 安全热更新**：Node 24 原生直跑 TypeScript，运行期仅 1 个依赖（`smol-toml`）；自带不可变快照预检、Drain 平滑重启与启动崩溃自动回滚（`yaji self-reload`）。

---

## 5 分钟快速上手

准备 Node.js 24+、`pnpm`，并在本机安装、登录 `codex`、`agy` 或 `pi` 至少一个。确保 `~/.local/bin` 在 `PATH` 中。

```bash
git clone https://github.com/EurekaKK/Yaji.git
cd Yaji
pnpm install

# 安装正式版（~/.local/bin/yaji + ~/.yaji/）
node src/cli.ts install-bin
```

### 首次初始化（全局默认 Bot）

首次使用前需完成一次性初始化，配置你的**全局默认 Bot**（初始默认名为 `muse`，可自由改名，显式选择底层后端、模型与思考强度）。未完成初始化时，`yaji`、`yaji chat` 与桌面端都会先引导你完成这一步：

```bash
# 交互式引导（选择后端、模型、思考强度与权限）
yaji init

# 或直接用参数一次性完成（例如 AGY ACP + gemini-helium + high）
yaji init --adapter acp --command agy --model gemini-helium --effort high --permission full
```

`init` 只检查本机 PATH，不启动模型、不联网，仅创建 `USER.md` 与这一个全局默认 Bot（写入 `config.toml` 的 `default_bot`，不再额外自动创建 `coder`/`reviewer`）。重复执行保持幂等，保留既有文件与配置。

### 随手聊 & 在项目目录工作

初始化完成后，打开任意新空间都会自动带入全局默认 Bot（默认 1v1 零仪式直聊），后续可随时通过 `/roster add` / `/roster rm` 增减该空间绑定的专才 Bot：

- **全局茶室**：在任意位置运行 `yaji chat` 进入当前通道的全局茶室（默认 `~/.yaji/lounge`，开发版 `~/.yaji-dev/lounge`）；
- **项目目录**：直接运行 `yaji` 或 `yaji --cwd /path/to/work` 打开任意物理目录（首次打开自动带入默认 Bot；若手动移除了全部成员，再次打开保持空阵容，不会强行加回）。

想换个话题就输入 `/new`。下一次回复会带上长期记忆，省去上个话题的近期对话。想找回之前的灵感，可用 `/history` 或让 Bot 按消息序号回看。

用 `yaji doctor [--cwd <dir>]` 离线检查 Node、运行通道、版本指针、PATH、默认 Bot、重名巡检、所有 Bot 和已开启的路由器后端、当前房间。它不创建文件、不加载插件、不启动模型。ACP 只检查命令是否可执行。缺少可用 CLI、后端缺失、存在重名或房间引用失效时返回 1。

### Bot 唯一标识、改名与多专才协同

每个新建 Bot 都会获得一个**不可变的中性短 ID**（如 `b_9f3a2c10`，对应 `~/.yaji/bots/<id>/`），而称呼 `name` 存于 `bot.toml` 中，**随时可改名且不重置活会话、不破坏任何历史与空间引用**。所有 CLI/TUI 命令同时支持按当前 `name` 或不可变 `id` 定位 Bot。

按需创建专才 Bot 并加入当前目录：

```bash
yaji bot create astra --adapter codex --soul "负责实现和验证。"
yaji bot create neon --adapter agy --soul "审查代码，指出具体风险。"
yaji roster set astra neon

# 随时改名或切换全局默认 Bot（CLI / TUI / 桌面端完全对等）
yaji bot rename muse 小雅
yaji bot default astra
```

也可以接入长驻 ACP 服务。以下命令使用本机已登录的 AGY，`--command` 只填写可执行文件，启动参数用 JSON 字符串数组传入。

```bash
yaji bot create helium --adapter acp --command agy --extra-args '["acp","--stdio"]' \
  --model gemini-helium --effort low --permission full
yaji roster add helium
yaji
```

`--permission full` 会自动同意 ACP 服务发来的授权请求，其他设置会回复取消。服务本身的启动权限取决于 `--extra-args`。同一次聊天中的后续轮次复用进程。退出聊天时关闭进程，下次启动通过服务端的 `session/resume` 或 `session/load` 恢复原会话。

目录房间与茶室共用这些操作。
- 群聊直接打字默认群发，开启智能路由后由模型选择收件人。显式 `@all` 始终群发。
- `@astra看看这个实现`、`@astra@neon一起看看` → 开头可连续点名，中文无需空格。英文或数字前请留空格，如 `@astra fix`。行首 `@astrafix` 会提示补空格，不会误发。要原样群发可写 `@all @astrafix`。只点名、没有正文或附件时不会发送。
- Bot 先报告进度、再给出结论时，以最后一个合法的 `[[to: <recipients>]]` 标记决定收件人（不限第一行，代码围栏与行内反引号内的示例及普通英文 `To:` 原样保留）。
- TUI 保留终端原生滚轮和直接鼠标选字复制，底部锚定固定输入框与常驻稳定状态栏（目录/茶室、Project、Roster、路由模式 `router:on`/`broadcast`、`debug`），Bot 思考、流式预览与新消息到达不引起输入框跳动。
- 忙时直接回车，确定收件人后立即落盘，目标 Bot 在下一轮一起处理。状态行显示 `(N queued)`。
- `/now @astra先看这个` → 只打断 astra，带上被打断的消息序号和排队补充，由模型判断如何接着做。`/stop astra` 停止并清空它的待执行队列。省略目标时作用于全房。
- 行首 `@` 和 `/` 可用 Tab 补全。唯一命中 Bot 或 `@all` 时自动补一个空格。**Shift+Enter 换行，Enter 整段发送**。多行草稿中用 ↑ / ↓ 在行间移动，到首行向上、末行向下才翻历史。终端若把 Shift+Enter 当成普通回车，可用 Ctrl+J、Alt+Enter（终端需发送 Esc + 回车）或行尾 `\` 加 Enter。支持 bracketed paste 的终端可直接粘贴多行。
- `/clear` 清屏并重绘顶栏和当前状态，保留聊天记录和会话。编辑中按 Ctrl+L 清屏可保留草稿。正文里的 `/clear` 只当文字处理。
- 状态行显示各 Bot 的工具活动和回复预览。人类消息原样回显，Bot 回复与历史回放支持 Markdown。支持 OSC 8 的终端可点击文件名和网页标签，实际跳转由终端和系统处理。设置 `NO_COLOR` 可关闭样式与超链接，`chat.jsonl` 保留原文。
- 直接粘贴或拖入本地图片、音视频绝对路径即可托管到 `media/`，也可用 `/attach ./screenshot.png @neon 看看排版` 显式附加文件。`/attach` 和 `/now` 都支持多行正文。
- `/explain astra` → 透明查看上下文装配明细、体量与热交接状态
- `/memory` → 查看当前房间生效的用户、Bot、项目和聊天文件路径、大小、修改时间及消息数
- `/harness` 查看驻场 Bot 配置，`/harness astra` 查看单个 Bot。`/harness astra model=gpt-5.4 effort=high` 修改该 Bot 的**全局配置**，各目录下一轮自动带近期对话交接。用 `model=` 恢复默认模型，`effort=`、`permission=`、`command=` 删除对应字段。也可设置 `adapter`，ACP 必须指定 `command`。额外启动参数通过 `yaji bot set-harness` 的 `--extra-args` 设置。
- `/project` 查看关联和文件数，`/project list` 列出项目，`/project link demo` 和 `/project unlink` 仅修改当前目录的关联。下一轮提示变更，保留原生会话。
- `/dream astra` → 让 Bot 独立梳理 `taste.md`。用 `/dream status` 或 `yaji bot show astra` 查看最近一次做梦时间、变更行数和摘要。
- `/roster add <bot>` / `/roster rm <bot>` → 随时在 1v1 单聊与多 Bot 群聊间热切换，不重置活会话
- `/bot [list | show <bot> | create <name> adapter=… | rename <bot> <new> | default [bot] | rm <bot>]` → 与 CLI 和桌面端完全对等的 Bot 生命周期管理（含随时改名、切换全局默认 Bot）
- `/new [bot]` 开新话题，`/reset [bot]` 重置会话并带上近期对话。省略 Bot 时作用于全房。两者都保留原始记录。脚本可用 `yaji reset --fresh [--bot <id>]`，操作茶室时加 `--cwd ~/.yaji/lounge`。
- `/compact`、`/history`、`/debug`、`/bots`、`Ctrl+C`（打断正在思考的 Bot，不退出聊天）

多个终端同时使用同一目录的同一 Bot 时，后来的轮次等待会话释放，默认最多 30 秒，可用 `YAJI_LOCK_TIMEOUT_MS` 调整。`yaji send --interrupt "@astra 先看这个"` 会先通知旧轮停止。不同 Bot 和不同目录仍可并行。

### 可选的智能路由

默认关闭。路由器复用本机 CLI 或 ACP，在群聊中为没有点名的人类消息选择收件人。单聊、`@bot`、`@all` 和 Bot 之间的接力直接发送。可在聊天里输入 `/router on adapter=codex`。开关也可放在参数后面，如 `/router adapter=codex on`。使用 AGY ACP 时可直接输入 `/router on adapter=acp command=agy model=gemini-helium effort=low`，未指定启动参数时自动补上 `acp --stdio`。也可以在当前通道的 `config.toml` 中配置。

```toml
[router]
enabled = true
adapter = "acp"
command = "agy"
extra_args = ["acp", "--stdio"]
model = "gemini-helium"
effort = "low"
timeout_ms = 10000
```

`/router` 查看全局配置，`/router off` 关闭。可用 `/router model=gemini-helium effort=low timeout_ms=8000` 调整，`/router timeout_ms=` 恢复默认的 10 秒超时。路由器会收到成员职责摘要、最近最多 6 条消息摘要、当前消息摘要和附件名，不传附件内容。每次选人会增加一次模型调用。

开启 `/debug` 可以查看路由目标、耗时和降级原因。状态行显示 `routing…` 时，消息还没写入历史。按 Ctrl+C 或 `/stop` 可取消本次和排队中的选人，不留消息或附件。超时、报错或没有选出有效成员时自动群发。选人成功后，历史中的 `to` 记录实际收件人，`/now` 只打断这些成员。

### 记忆和技能何时生效

把技能放在 `~/.yaji/bots/<id>/skills/<name>/SKILL.md`，也支持软链和单文件 `skills/*.md`。模型先看到名称、说明和路径，需要时再读正文。Codex 使用独立的 `CODEX_HOME` 并禁用宿主和工作区技能，Pi 传入 `--no-skills`，AGY CLI 禁用斜杠命令，AGY ACP 默认禁用宿主自定义配置。其他 ACP 服务的隔离能力取决于服务本身。

上轮结束后修改 `USER.md`、`SOUL.md`、`taste.md` 或项目记忆，下一轮会提示文件路径。技能增删或修改会刷新技能索引。可用 `/explain astra` 预览提示，无需重置会话。

---

## 管理 Bot、项目和空间

`yaji space list` 列出空间 ID、物理目录、关联项目和驻场 Bot。`yaji bot list`、`yaji bot show coder`、`yaji project list` 和 `yaji project show demo` 可查看全局资产。

| 命令 | 影响 |
| --- | --- |
| `yaji bot rename muse 小雅` | 仅原子更新该 Bot 的 `bot.toml` 名称，保持不可变 `id`、活会话与所有空间引用不变 |
| `yaji bot default astra` | 切换全局默认 Bot（新打开的空间将自动带入该 Bot） |
| `yaji roster rm coder` | 仅让 coder 离开当前目录，保留全局 Bot |
| `yaji bot rm coder` | 删除非默认全局 Bot 文件与做梦记录，清理所有空间的名单和会话引用，保留历史发言快照（当前默认 Bot 需先切换默认后再删） |
| `yaji project create demo`、`yaji project link demo` | 创建项目，再将当前目录关联到该项目 |
| `yaji project unlink` | 仅解除当前目录的关联，保留项目记忆 |
| `yaji project rm demo` | 删除项目文件及记忆，解除所有关联 |
| `yaji space rm [space-id]` | 删除托管的聊天、附件和会话，保留业务目录。省略 ID 时删除当前目录对应的空间 |

`rm` 也可以写作 `remove`。删除命令立即生效。目录命令支持 `--cwd <dir>`。

## 独立桌面工作台（Electron）

桌面端位于独立目录 `desktop/`，作为微内核零私有状态纯投影运行（通过 `yaji serve` 仅绑定 `127.0.0.1` + 随机 Bearer Token），不影响根仓库零编译直跑和 `yaji self-reload`：

```bash
pnpm --dir desktop install
pnpm desktop       # 连接正式通道 ~/.yaji
pnpm desktop:dev   # 连接开发通道 ~/.yaji-dev
pnpm desktop:e2e   # 运行 Playwright Electron 真窗口端到端验证
```

功能涵盖多空间侧边栏（茶室 + 打开本地目录 + 按 Project 分组）、流式对话与 Markdown/代码高亮、拖拽与剪贴板贴图内联预览、`/now` 打断与 `/stop` 中止、Roster/Router/全局 Harness 控制、右侧纯文本记忆直接编辑与 `/explain` 上下文透视，以及与 TUI 的跨进程实时同步。

## 开发与自举验证

```bash
# 开发通道使用独立的 ~/.yaji-dev/
pnpm dev:install
~/.yaji-dev/bin/yaji-dev init && ~/.yaji-dev/bin/yaji-dev
~/.yaji-dev/bin/yaji-dev chat  # 开发版茶室

# 完整类型检查 + 18 条可视化端到端验证（含 Bot 身份/改名/引导门禁、本地 HTTP/SSE 引擎、茶室、新话题、跨进程锁与真 PTY 缩放覆盖）
pnpm typecheck && pnpm e2e

# 真实 Electron 桌面窗口 E2E 验证
pnpm desktop:e2e

# 真实本机 CLI 活体端到端验证（codex + pi + agy）
pnpm e2e:live

# 真 AGY ACP 读文件、同进程续跑、长输入与跨进程恢复
pnpm e2e:live --adapters acp

# 改完 Yaji 源码后模型自主预检并热更新（预检失败不切换，启动崩溃自动回滚 prev）
~/.yaji-dev/bin/yaji-dev self-reload --from .
```

---

## 文档

- **[PRODUCT_INVARIANTS.md](./PRODUCT_INVARIANTS.md)** — 核心宪法（Hard Invariants）与设计准则（Guiding Principles）
- **[docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)** — 纯文本协议 Schema、微内核与插件接口、热更新与做梦设计
- **[docs/PRD-v0.4.md](./docs/PRD-v0.4.md)** — v0.4 产品需求规格书（桌面工作台、`[[to: ...]]` 协议、固定 TUI、智能模式提示）

---

## License

[MIT + No Capture License (MITNC-1.1)](./LICENSE)（`LicenseRef-MITNC-1.1`，Source-Available）。
