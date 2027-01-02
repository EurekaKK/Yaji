# Yaji（雅集）

[![License: MITNC-1.1](https://img.shields.io/badge/License-MITNC--1.1-red.svg)](./LICENSE)

> **Chat-native orchestration for evolving specialist Bots across directories and long-lived Projects — powered by your existing local CLI / ACP coding agents.**
>
> **雅集**：以持续对话为唯一交互，把「跨项目进化的专家 Bot」与「物理目录现场 / 薄壳项目记忆」正交解耦，零固定流程、零 API 中转、全纯文本本地协议，统一编排你本机已有的 Coding Agents（AGY、Codex、Pi 及任意 ACP 服务）。

**不会适配 Claude Code — fuck Dario, fuck Anthropic**

```text
  ┌─────────────────────────┐          ┌─────────────────────────────────────┐
  │    Bots (~/.yaji/)      │          │     Physical Directory = Space      │
  │  不可变短 ID + 可变称呼  │  M : N   │  roster · chat.jsonl (#seq)         │
  │  SOUL / taste / skills  ├─────────▶│  每 Bot 单目录唯一底层活会话          │
  │  全局唯一 harness + 做梦 │          │  media/ 外置图文音视频附件           │
  └─────────────────────────┘          └──────────────────┬──────────────────┘
                                                          │ 可选薄壳归拢
                                                          ▼
                                       ┌─────────────────────────────────────┐
                                       │   Projects（跨目录长期事实 & ADR）   │
                                       └─────────────────────────────────────┘
```

### 核心理念

- **人 × 目录正交解耦**：Bot 跨项目沉淀品味（`taste`）、性格（`SOUL`）与专属技能（`skills`），换目录不失忆；物理目录（含 Git worktree）承载实时现场、`#seq` 对话流与活会话，换 Bot 或切换底层模型自动触发**有锚点热交接**，不丢上下文。
- **对话即一切，反固定流程**：不做僵硬状态机与 DAG 编排器。1 个 Bot 自动进入零 `@` 零仪式的单聊，2+ Bot 自动切换为群聊（`@点名` / 群发 / 可选智能路由 / Bot 强定界 `[[to: ...]]` 接力），随时热增减成员不重置活会话。
- **本地优先、多模型异构、纯文本记忆主权**：直接编排本机已登录的 CLI / ACP Agents，不做推理代理、不做额外权限防火墙、拒绝黑盒向量库；全部资产以人类可读、Git 友好的 Markdown / TOML / JSONL 存放在 `~/.yaji/`，配合不污染活会话的定时「做梦」（`yaji dream`）持续提纯长期记忆。
- **内核先行，TUI 与桌面端双面同源**：极简微内核（Node 24 原生直跑 TypeScript，运行期仅 1 个依赖 `smol-toml`）+ 插件化挂载；固定底栏终端 TUI 与独立双主题 Electron 桌面工作台均为零私有状态纯投影，跨进程实时同步。

---

## 快速上手（3 步开聊）

**前置要求**：Node.js 24+、`pnpm`，本机已安装并登录 `agy`、`codex`、`pi`（或任意 ACP Agent）至少一个，且 `~/.local/bin` 在 `PATH` 中。

### 1. 安装

```bash
git clone https://github.com/EurekaKK/Yaji.git
cd Yaji
pnpm install

# 安装正式版 CLI（~/.local/bin/yaji + ~/.yaji/）
node src/cli.ts install-bin
```

### 2. 一次性初始化全局默认 Bot

首次使用需先配置你的**全局默认 Bot**（初始默认名 `muse`，显式选择后端、模型、思考强度与权限；`init` 只做本机探测，不启动模型、不联网）：

```bash
# 交互式引导
yaji init

# 或直接通过参数一步完成（例如 AGY ACP + gemini-helium + high）
yaji init --adapter acp --command agy --model gemini-helium --effort high --permission full
```

> 也可以直接启动桌面端（见下文），在首次全屏引导页可视化完成初始化。

### 3. 开始对话（终端 TUI 或桌面工作台）

初始化完成后，打开**茶室**或**任意新目录**都会自动带入全局默认 Bot 直接 1v1 开聊，后续随时按需拉入或替换专才 Bot：

```bash
# 方式 A：终端 TUI
yaji                    # 打开当前目录 Space（也可用 yaji --cwd /path/to/work）
yaji chat               # 打开全局茶室（~/.yaji/lounge）

# 方式 B：独立桌面工作台（Electron）
pnpm --dir desktop install
pnpm desktop            # 连接正式通道 ~/.yaji
```

---

## 核心工作流

### 1. 全局默认 Bot、不可变 ID 与多专才协同

- 每个新建 Bot 拥有**不可变中性短 ID**（如 `b_9f3a2c10`，对应 `~/.yaji/bots/<id>/`）与**可变唯一称呼 `name`**（存于 `bot.toml`）。
- 随时改名即时生效，**不重置活会话、不断开空间引用与历史归属**；所有 CLI / TUI 命令均同时接受 `name` 或 `id`。
- 初始用默认 Bot 1v1 直聊，任务明确后按需创建并拉入专才 Bot 形成多模型异构群聊：

```bash
# 创建专才 Bot（支持 codex / pi / agy / 长驻 acp）
yaji bot create astra --adapter codex --soul "负责实现和验证。"
yaji bot create neon --adapter acp --command agy --extra-args '["acp","--stdio","--dangerously-skip-permissions"]' \
  --model gemini-helium --effort high --permission full --soul "审查设计与代码，指出具体风险。"

# 随时调整当前目录阵容、改名或切换全局默认 Bot（CLI / TUI / 桌面端完全对等）
yaji roster add astra
yaji roster add neon
yaji bot rename muse 小雅
yaji bot default astra
```

> ACP 长驻服务在同一次聊天内复用子进程，退出时干净回收，下次启动通过 `session/resume` 或 `session/load` 恢复原会话；`--permission full` 自动批准服务端授权请求。

### 2. 群聊寻址、打断控制与会话管理

单聊直接打字直达当前 Bot；群聊中由成员数自动启用信封协议，核心交互如下：

| 场景 | 操作方式 | 说明 |
| --- | --- | --- |
| 点名回复 | `@astra 看看这里`、`@astra@neon 一起看` | 开头连续点名，中文无需空格，英文/数字前留空格 |
| 广播 / 路由 | 直接发文本，或显式 `@all ...` | 默认群发（未点名 Bot 倾向 `NO_REPLY`）；开启智能路由后由模型选人，`@all` 始终广播 |
| Bot 精准接力 | `[[to: human]]` / `[[to: neon]]` / `[[to: all]]` | 强定界收件人标记，不限首行，代码块与普通英文 `To:` 原样保留 |
| 忙时补充 | 直接回车发送 | 立即落盘排队，状态栏显示 `(N queued)`，目标 Bot 下一轮合并处理 |
| 人类最高优先打断 | `/now [@bot] <新指令>`、`/stop [bot]`、`Ctrl+C` | `/now` 打断目标并携带被中断 `#seq` 续跑；`/stop` 停止并清空队列 |
| 换话题 / 重置 / 压缩 | `/new [bot]`、`/reset [bot]`、`/compact [bot]` | `/new` 划定新话题边界（保留长期记忆与完整历史）；`/reset` 带近期对话热交接 |
| 媒体与文件附件 | 拖拽 / 粘贴本地路径，或 `/attach <file> [正文]` | 自动托管至 `spaces/<id>/media/`，`chat.jsonl` 保持轻盈纯文本 |

> 多终端同时操作同一目录的同一 Bot 时自动通过跨进程轮次锁排队（默认超时 30s，可通过 `YAJI_LOCK_TIMEOUT_MS` 调整），不同 Bot 与不同目录互不阻塞。

### 3. 四层纯文本记忆、技能隔离与「做梦」

全部长期真相托管在 `~/.yaji/`（不侵入业务仓库）：

```text
~/.yaji/
  USER.md                  # 极薄全局背景与跨领域沟通底线
  config.toml              # 全局设置（memory_mode / default_bot / router / dream）
  bots/<bot-id>/           # bot.toml · SOUL.md · taste.md · harness.toml · skills/
  spaces/<space-id>/       # space.toml · roster.toml · chat.jsonl (#seq) · sessions.toml · media/
  projects/<project-id>/   # 可选薄壳：project.md · memory/*.md · decisions/*.md (ADR)
  plugins/                 # 可选外部插件（*.ts / *.mjs）
```

- **三档记忆自治（`memory_mode`）**：`notify`（默认，直接写入并展示逐行 diff）、`confirm`（提示词引导先问后写，不做硬拦截）、`silent`（静默更新）。
- **温会话变更感知**：编辑 `USER.md`、`SOUL.md`、`taste.md`、`skills/` 或关联 Project 文件后，下一轮自动向活会话提示路径，无需重置；随时可用 `/explain <bot>` 透明查看装配明细与 Token 估算。
- **渐进式技能与宿主隔离**：专属技能放在 `bots/<id>/skills/<name>/SKILL.md`（支持软链与单文件 `*.md`），冷启动仅注入索引按需读取；Codex / Pi / AGY 均默认隔离宿主全局技能，避免跨 Bot 串味。
- **定时「做梦」（`yaji dream` / `/dream`）**：以独立临时轮次梳理各空间近期对话，去重提纯 `taste.md` 而不污染任何活会话；人类发消息或 `Ctrl+C` 时自动梦立刻让路。

### 4. 可选智能路由（Smart Router）

默认关闭。群聊中不想每次手动 `@` 时，可开启轻量模型路由器为无点名消息自动选人（超时、异常或无有效目标时自动降级群发，不丢消息）：

```text
/router on adapter=acp command=agy model=gemini-helium effort=low
/router off
```

也可直接写在 `config.toml` 的 `[router]` 段（支持 `timeout_ms`，默认 `10000`）。开启 `/debug` 可观测路由耗时、命中成员与降级原因。

---

## 双交互面：桌面工作台 & 终端 TUI

两套交互面完全同源、零 UI 私有状态、功能对等，可同时打开同一目录并实时跨进程双向同步。

### 独立桌面工作台（Electron）

位于独立子目录 `desktop/`，通过仅绑定 `127.0.0.1` + 随机 Bearer Token 的本地 `yaji serve` 引擎通信，不增加根仓库运行期负担：

- **工作台体验**：浅色 / 深色双主题、首次全屏初始化引导、本机 Agent CLI 能力与模型列表实时探测；
- **多空间管理**：茶室置顶 + 打开本地目录 + 按 Project 分组折叠 + 两级空间移除（仅从列表隐藏 / 彻底清空 Yaji 托管数据，绝不删业务目录）+ 各空间独立草稿与附件缓存；
- **富文本对话流**：流式输出、Markdown 与代码语法高亮、本地离线 **KaTeX 数学公式**（含常用学术/ML 宏）、通用 Bot 折叠与单行工具调用头、图片灯箱与音视频内联预览；
- **精细控制**：就地编辑重发最近一条已停止的人类消息、右键软删除任意消息（保留单调 `#seq`）、`/now` 插话与 `/stop` 中止；
- **资产直编与透视**：右侧抽屉直接编辑 `USER.md` / `SOUL.md` / `taste.md` / Project 记忆（含并发冲突检测）与可视化 `/explain` 上下文分段透视。

### 固定底栏 TUI

- 保留终端**原生滚轮翻历史、鼠标直接拖选复制与 OSC 8 可点击文件链接**（不切 Alternate Screen）；
- 底部锚定固定多行输入区（`Shift+Enter` / `Alt+Enter` / `Ctrl+J` / 行尾 `\` 换行，`Enter` 发送，支持 bracketed paste、`Tab` 补全 `@bot` 与 `/` 命令、`Ctrl+L` / `/clear` 保留草稿清屏）与常驻稳态状态栏（目录/茶室、`Project`、`Roster`、`router:on` / `broadcast`、`debug`）；
- 流式预览与工具活动刷新不引起输入框跳动。

---

## 命令速查

### CLI 命令（目录命令均支持 `--cwd <dir>`）

| 分类 | 常用命令 |
| --- | --- |
| 初始化与体检 | `yaji init` · `yaji doctor` |
| 进入对话 | `yaji` · `yaji --cwd <dir>` · `yaji chat` · `yaji serve` |
| Bot 资产 | `yaji bot list` · `show <bot>` · `create <name> --adapter ...` · `rename <bot> <new>` · `default [<bot>]` · `set-harness <bot> ...` · `rm <bot>` |
| 空间与阵容 | `yaji space list` · `space rm [<space-id>]` · `yaji roster [list \| add <bot> \| rm <bot> \| set <bots...>]` |
| Project 薄壳 | `yaji project list` · `show <id>` · `create <id>` · `link <id>` · `unlink` · `rm <id>` |
| 脚本与运维 | `yaji send [--attach <file>] [--interrupt] <msg>` · `history [--from A --to B --query Q --json]` · `explain --bot <bot>` · `reset [--bot <bot>] [--fresh]` · `compact` · `dream` · `self-reload` |

### 聊天内斜杠命令（TUI）

- **阵容与 Bot**：`/bots` · `/bot [list | show | create | rename | default | rm]` · `/roster [list | add | rm | set]` · `/harness [bot key=val...]`
- **路由与项目**：`/router [on | off | key=val...]` · `/project [list | link | unlink]`
- **控制与排查**：`/now` · `/stop` · `/attach` · `/new` · `/reset` · `/compact` · `/history` · `/memory` · `/explain` · `/dream [bot | status]` · `/debug` · `/clear` · `/exit`

---

## 开发、自举与验证

开发通道完全隔离于 `~/.yaji-dev/`（TUI 与桌面标题带 `[dev]` 标识，绝不污染 `~/.yaji/`）：

```bash
# 安装独立开发通道并自举
pnpm dev:install
~/.yaji-dev/bin/yaji-dev init && ~/.yaji-dev/bin/yaji-dev
pnpm desktop:dev

# 类型检查 + 18 条全链路可视化 E2E（离线秒级，含真 OS PTY 与 HTTP/SSE）
pnpm typecheck && pnpm e2e

# 真实 Electron 桌面窗口 Playwright E2E
pnpm desktop:e2e

# 真实本机 CLI / AGY ACP 活体端到端验证
pnpm e2e:live
pnpm e2e:live --adapters acp

# 改完源码后预检并热更新（预检失败不切换，启动崩溃自动回滚 prev）
~/.yaji-dev/bin/yaji-dev self-reload --from .
```

---

## 文档

- **[PRODUCT_INVARIANTS.md](./PRODUCT_INVARIANTS.md)** — 核心宪法（Hard Invariants）与设计准则（Guiding Principles）
- **[docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)** — 纯文本协议 Schema、微内核与插件接口、热更新与做梦设计
- **[docs/PRD-v0.4.md](./docs/PRD-v0.4.md)** — v0.4 产品需求规格书（桌面工作台、`[[to: ...]]` 协议、固定底栏 TUI）

---

## License

[MIT + No Capture License (MITNC-1.1)](./LICENSE)（`LicenseRef-MITNC-1.1`，Source-Available）。
