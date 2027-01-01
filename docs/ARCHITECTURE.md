# Yaji（雅集）— Phase 1 Architecture & Protocol Specification

> 遵循 [PRODUCT_INVARIANTS.md](../PRODUCT_INVARIANTS.md)：极简微内核 + 插件化挂载 + 纯文本开放协议 + 端到端可视化验证优先。

---

## 1. 技术栈与运行环境

- **Runtime**: Node.js 24+（原生运行 `.ts` + 原生 ESM 动态 `import()` 加载插件，零重型构建链）
- **Package Manager**: `pnpm`
- **Language Rules**: Strict TypeScript with `erasableSyntaxOnly: true` & `verbatimModuleSyntax: true`（保证所有 `.ts` 源码可直接由 Node 24 无编译执行，同时通过 `tsc --noEmit` 做完整类型检查）
- **Dependencies**: 极度克制，运行期仅引入 `smol-toml`（TOML 解析/序列化），其余优先使用 Node 内置模块（`node:fs`, `node:path`, `node:crypto`, `node:child_process`, `node:readline`, `node:util`）。

---

## 2. 仓库目录结构

```text
src/
  cli.ts                   # CLI 入口（init / bot / roster / space / project / send / history / explain / reset / e2e / ...）
  supervisor.ts            # [Slice 3] 极薄外层 Supervisor（current/prev 原子切换、Drain 重启、崩溃回滚）
  core/
    types.ts               # 核心协议数据结构与插件/Harness 统一契约
    store.ts               # ~/.yaji/（YAJI_HOME）纯文本协议读写与 media 附件托管
    context.ts             # 上下文装配管线（cold-start / handoff / warm-resume）与 explain 输出
    turn-lock.ts           # 同空间同 Bot 跨进程互斥、打断和死锁回收
    bus.ts                 # #seq 追加、@ 与无 @ 路由、乐观并发派发、人类最高优先打断
    plugin.ts              # 极简微内核插件宿主与生命周期钩子
    proc.ts                # 跨平台可执行文件探测（含 Windows PATHEXT / 反斜杠）、子进程启动与茶室初始化
    runtime.ts             # 组装微内核与默认/外部插件的薄工厂
  plugins/
    harness-scripted.ts    # 真实子进程脚本化 Harness 插件（驱动秒级全链路 E2E 与自更新预检）
    scripted-worker.ts     # harness-scripted 拉起的轻量 stdio 子进程（支持流式输出、中断、工具命令）
    memory-dream.ts        # 三档记忆引导（confirm/notify/silent）+ notify diff 观测 + [Slice 3] 定时做梦
    harness-codex.ts       # [Slice 2] Codex CLI 适配器（codex exec / exec resume --json）
    harness-pi.ts          # [Slice 2] Pi CLI 适配器（pi --mode json -p --session-id）
    harness-agy.ts         # [Slice 2] AGY CLI 适配器（agy --input-format stream-json --output-format stream-json --resume）
    harness-acp.ts         # 长驻 ACP stdio，按 sessionId 分发 JSON-RPC 通知
    router.ts              # 可选群聊智能路由，在人类消息落盘前选择收件人
    surface-repl.ts        # [Slice 2] 终端实时群聊交互面（零私有状态纯投影、底部固定输入与稳态栏）
    surface-server.ts      # [v0.4] 本地 127.0.0.1 HTTP/SSE 引擎与跨进程文件同步（供桌面端纯投影）
    markdown-ansi.ts       # 完整消息的终端 Markdown 渲染，按显示宽度对齐表格
desktop/                   # [v0.4] 独立 Electron 桌面工作台（隔离依赖，零私有状态，不影响 self-reload）
e2e/
  runner.ts                # 彩色时间线可视化 E2E 运行器
  scenarios/
    01-routing-seq.ts      # 零配置群聊、@ / 无 @ NO_REPLY、#seq 跳变按需回溯、explain
    02-interrupt-handoff.ts# 人类中途打断 + 修改全局 harness.toml 自动有锚点热交接 + reset
    03-media-project-mem.ts# 图片/视频附件外置 media/ + Project 薄壳跨目录共享 + notify 记忆 diff
    10-acp.ts              # 长驻 ACP 服务、多会话复用、原生取消与故障恢复
    11-init-assets.ts      # 隔离 PATH 探测、幂等初始化和跨空间资产清理
    12-skills-progressive.ts # Bot Skill 渐进式披露（SKILL.md / 软链 / 平铺 .md）与底层 Harness 宿主技能隔离
    13-route-a.ts          # 温续跑提示、离线体检、跨进程排队与崩溃恢复
    14-router.ts           # 收件人选择、连发保序、取消、降级和路由器体检
    15-lounge-new.ts       # 茶室初始化、目录入口、换题与失败恢复
    16-full-coverage.ts    # Unicode/软链空间、越权与配置校验、大文件分页、熔断、外置插件、并发茶室与真 OS PTY
    17-server-api.ts       # 本地 HTTP/SSE 引擎鉴权、流式增量、附件托管、打断、记忆乐观锁与跨进程同步
    18-bot-identity-init.ts# 强制初始化门禁、中性短 ID、可变 Name 边界、温会话/在途改名、路由器 ABA 快照与三端对等
```

---

## 3. `~/.yaji/` 纯文本协议规范

根路径优先读取环境变量 `YAJI_HOME`，未设置时默认为 `~/.yaji`。

```text
~/.yaji/
  lounge/                          # 茶室的物理工作目录，历史和会话仍托管于 spaces/
  USER.md                          # 极薄用户全局档案（跨 Bot 共享）
  config.toml                      # 全局配置（含 default_bot 不可变 ID）
  bots/
    <bot-id>/                      # 新建 Bot 使用不可变中性短 ID（b_<8hex>）；存量老目录直接沿用原名作 ID
      bot.toml                     # 可变称呼 name 与 created_at（改名仅原子写此文件，前向保留未知字段）
      SOUL.md                      # 角色定位、视角与工作方式
      taste.md                     # 跨项目领域品味与磨合认知
      harness.toml                 # 全局唯一 Harness 配置（无分目录覆盖；建 Bot 时最后落盘作原子发布点）
      skills/
        <name>/SKILL.md            # 标准专属技能（支持软链；冷启动仅注入 name/description/path 渐进索引）
        *.md                       # 兼容平铺单文件技能（同样渐进式披露）
  spaces/
    <space-id>/                    # 按 realpath(cwd) 确定性映射：<basename>-<sha256[:8]>
      space.toml                   # cwd 物理绝对路径 + 可选 project 归属
      roster.toml                  # 目录级驻场 Bot ID 列表（仅首次交互开房或显式变更时落盘，未落盘视作未播种）
      chat.jsonl                   # 原子对话流（单调 #seq，from/to 存不可变 ID + 稀疏 from_name/to_names 快照）
      sessions.toml                # 每 Bot 在该目录的唯一底层活会话指针（含 self_name 与 participant_names）
      .turn-<bot-id>.lock          # 仅轮次或 compact 进行时存在，JSON 记录持有者
      media/                       # 图片/视频/大附件实体存储（绝不 base64 塞进 chat.jsonl）
  projects/
    <project-id>/                  # 可选薄壳：归拢多个目录共享长期项目记忆
      project.md                   # 项目定位与跨目录说明
      memory/*.md                  # 跨目录长期项目事实与约束
      decisions/*.md               # 架构决策记录（ADR）
  plugins/                         # 可选用户外部插件（*.ts / *.mjs，与内置插件同接口）
```

### 3.1 关键文件 Schema

#### `config.toml`
```toml
memory_mode = "notify"             # "confirm" | "notify" | "silent"
max_auto_turns = 50                # 无人类介入时的极大自动接力保险丝（0 = 不限）
dream_interval_hours = 24          # 定时做梦周期（Slice 3 启用）
default_bot = "b_9f3a2c10"         # 全局默认 Bot 的不可变 ID（新开 Space 首次播种时自动带入）
```

可选的全局 `[router]` 段默认关闭。字段为 `enabled`、`adapter`、`command`（ACP 必需）、`model`、`effort`、`extra_args` 和 `timeout_ms`（正整数，默认 10000）。聊天内使用 `/router` 查看、`/router on|off` 启停，或用 `/router adapter=… command=… model=… effort=… timeout_ms=…` 修改。开关可与配置同行，顺序不限。同时传入 `on` 和 `off` 时整条拒绝写入。`/router` 配置 AGY ACP 且未指定 `extra_args` 时自动填入 `["acp", "--stdio"]`，自定义参数直接编辑 TOML。切离 ACP 时删除 `command` 及与默认值完全匹配的启动参数，保留自定义参数。`doctor` 对已启用的路由器额外检查后端可执行性。

#### `bots/<bot-id>/harness.toml`（全局唯一）
```toml
adapter = "codex"                  # "codex" | "pi" | "agy" | "acp" | "scripted" | ...
# command = "agy"                  # ACP 必填可执行文件，例 extra_args = ["acp", "--stdio"]
model = ""                        # 留空使用本机 CLI 或 ACP 服务的默认模型
effort = "high"                    # "low" | "medium" | "high" | "xhigh" | "max"
permission = "full"                # 透传底层 Harness 启动权限模式（不自造权限拦截）
extra_args = []                    # 可选透传 CLI 参数
```

#### `spaces/<space-id>/space.toml` & `roster.toml`
```toml
# space.toml
cwd = "/Users/eureka/codes/guild"
project = "yaji"                   # 可选：挂载到某个薄壳 Project
created_at = "2026-12-27T04:00:00.000Z"

# roster.toml
bots = ["coder", "reviewer"]
```

#### `spaces/<space-id>/chat.jsonl`（每行一条 JSON）
```json
{
  "seq": 12,
  "ts": "2026-12-27T04:01:23.456Z",
  "from": "human",
  "to": ["coder"],
  "text": "帮我看下这个截图里的排版问题",
  "attachments": [
    {
      "path": "media/0012-9f3a2c10.png",
      "mime": "image/png",
      "size": 184320,
      "name": "layout.png"
    }
  ]
}
```
- **附件原则**：图片、视频、音频、大文件统一拷贝/落盘到 `spaces/<space-id>/media/`，`chat.jsonl` 仅记录轻量路径与元信息，确保 `chat.jsonl` 永远轻盈可读、可 grep、可备份；`media/` 可独立备份或按需清理。适配器将附件绝对路径按底层能力透传（如 `codex -i`、`pi @file` 或消息中的路径提示）。

#### `spaces/<space-id>/sessions.toml`
```toml
[fresh]                            # 可选，记录各 Bot 新话题之前的最后一个序号
reviewer = 12

[bots.coder]
session_id = "sess-abc123"
adapter = "codex"
model = ""
effort = "high"
permission = "full"
last_seq = 12
participants = ["human", "reviewer"]
project = "yaji"                   # 空串表示未关联，旧记录可缺省
skill_paths = ["skills/build/SKILL.md"] # 上次见过的技能路径，相对 Bot 目录
updated_at = "2026-12-27T04:02:00.000Z"
```

---

### 3.2 Bot 身份契约、强制初始化与资产管理

- **不可变 `id` + 可变 `name` 边界**：
  - 新建 Bot 生成中性短 ID（`b_<8hex>`），内部引用（目录名、`config.toml: default_bot`、`roster.toml`、`sessions.toml`、`dreams.toml`、锁文件、`RuntimeEvent`、HTTP API 路径、`chat.jsonl` 的 `from`/`to`）一律认 `id`；人类交互与模型上下文（`@点名`、`[[to: ...]]`、Prompt、路由器、`yaji history` 文本输出、UI 展示）一律用 `name`。
  - `name` 经 NFC 规范化后须匹配 `/^[\p{L}\p{N}][\p{L}\p{N}_-]{0,31}$/u`（禁 `.`、禁 `-`/`_` 开头、禁保留词与 `b_<8hex>`），展示保留大小写、全链路大小写不敏感匹配；`init/create/rename/default/rm` 统一持 `bots.lock`，防止多进程并发重名与跨集合碰撞。
  - `chat.jsonl` 稀疏附带 `from_name` / `to_names` 快照；读取遵循三层优先级：活跃 Bot 永远渲染最新 `name` → 已删 Bot 用快照兜底（若与新活跃 Bot 重名则标 `(former)`）→ 极端老数据回退 `id`。
  - `TurnPlan` 与 `router.ts` 在轮次/路由开始时冻结 `{ id <-> name }` 快照，免疫中途改名与 ABA 夺舍；`sessions.toml` 记录 `self_name` 与 `participant_names`，温会话中自己或同伴改名直接注入增量提示，无需重置活会话。
  - 跨机器 Git 同步产生重名时 `Store` 不崩溃：`resolveBot` 优先精确匹配 `id`，重名时明确列出冲突 ID 提示通过 `yaji bot rename <id> <new>` 自愈，`doctor` 纳入巡检。
- **强制一次性初始化与延迟默认播种**：
  - 首次使用必须通过 `yaji init`（交互向导或 `--adapter/--command/--model/--effort/--permission/--name` 参数）或桌面端独立全屏引导页（`POST /api/init`）配置唯一全局默认 Bot（默认名 `muse`，不再自动建 `coder`/`reviewer`）。存量已含 Bot 的环境升级时自动认领 `muse` 或首个 Bot。
  - 禁止直接删除当前 `default_bot`（须先切换默认 Bot）。
  - `ensureSpace` 不预写空 `roster.toml`；仅在交互式开聊（`yaji`、`yaji chat`、桌面端打开目录/茶室）且 `roster.toml` 尚不存在时自动播种 `[default_bot]`，显式移除全部成员后不再“幽灵复活”。
  - CLI、TUI（`/bot list|show|create|rename|default|rm`）与桌面端保持完全对等。

| 命令 | 写入范围 |
| --- | --- |
| `bot rename <bot> <new>` | 仅 merge 原子写回 `bots/<id>/bot.toml`（不改目录、不触发 harness drift），并提示 `SOUL.md`/`taste.md` 是否仍含旧名。 |
| `bot default [<bot>]` | 查看或更新 `config.toml` 的 `default_bot` 为目标 Bot 的不可变 ID。 |
| `bot rm <bot>` | 禁止删除当前默认 Bot；删除非默认 Bot 与对应做梦记录，清理所有空间的 roster 条目、会话和重置标记，保留聊天历史快照与其他 Bot 的 `participants`/`participant_names`。 |
| `project unlink` | 清除当前空间的 project 字段，保留项目文件。 |
| `project rm <id>` | 解除所有指向该项目的空间关联，删除该项目目录。 |
| `space rm [<space-id>]` | 省略 ID 时用 `--cwd` 或当前物理目录计算 ID。只删除 `spaces/<id>/`，绝不递归删除 `space.toml` 中的业务路径。 |

上述 `rm` 支持 `remove` 别名。聊天内 `/memory` 每次重新读取当前 roster 与项目关联，用相对 `YAJI_HOME` 的路径展示用户、Bot、项目与聊天文件的字节数和修改时间，逐行统计 `chat.jsonl` 消息数，不触发模型或写入历史。

聊天内 `/harness [bot]` 读取当前驻场或指定 Bot 的全局配置。`/harness <bot> key=value ...` 支持 `adapter`、`command`、`model`、`effort`、`permission`。一次校验所有字段和适配器，ACP 需要非空命令，校验通过后原子写回唯一的 `harness.toml`。`model=` 保留空串，其他可选项留空删除。`/project [list | link <id> | unlink]` 查看或切换当前空间的项目关联。这些操作不发送聊天消息。

`yaji doctor [--cwd <dir>]` 在初始化运行时之前只读检查 Node 版本、通道和数据目录、Supervisor 的 current / prev、PATH 中的 CLI、各 Bot 后端和当前空间的关联。未初始化的目录允许检查。Node 低于 24、无可用 CLI、后端缺失或房间引用失效时返回 1。检查不加载插件，也不向 ACP 服务发起握手。

### 3.3 v0.3 全局茶室与新话题

- `yaji` 进入当前物理目录，`yaji --cwd <dir>` 指定目录，`yaji -h` 或 `yaji --help` 打印帮助。`yaji chat` 只打开当前通道的 `$YAJI_HOME/lounge`，拒绝 `--cwd`。顶栏按物理路径显示 `lounge`。茶室沿用普通 Space、roster、会话和历史格式。
- 首次进入离线创建目录与缺失的 `USER.md`。非空名单直接沿用。空名单优先使用可用的全局 `muse`，缺失时按 AGY ACP、Codex、Pi 的顺序选择本机后端，沿用 init 的启动参数与 full 权限，使用默认模型和 `effort = "low"`。若同名配置不可用，保留其文件，尝试其他可用 Bot。无可用后端时打印指引后退出。
- `/new [bot]` 先打断目标，`yaji reset [--bot <id>] --fresh` 提供脚本入口。取当前最大序号作为边界，从 sessions 中移除原生会话和普通 reset 标记，有历史时写入 `fresh.<bot>`。省略目标时覆盖当前名单与所有活会话。下次冷启动仍装配长期记忆，近期窗口只含边界之后、当前输入之前的最多 12 条消息。`/explain` 会显示 `new topic after #N`。
- 成功续建会话时只消费该 Bot 的边界，失败、中断或预览均保留。普通 `/reset` 清除边界，恢复近期对话交接。删除 Bot 时同步清理边界。换题不会改写 `chat.jsonl`，历史检索与做梦仍可使用完整记录。

**后续规划**中的 `/promote <target-dir> [from-seq]` 可把茶室中的想法整理为一条摘要，附来源空间和消息序号范围，交给目标目录继续讨论。v0.3 暂不实现。

## 4. 核心机制与微内核接口

### 4.1 统一插件与 Harness 契约
```ts
export interface TurnRequest {
  cwd: string;
  botId: string;
  sessionId?: string;              // 存在则 resume，否则冷启动/热交接
  systemContext?: string;          // 首次启动或热交接时注入
  prompt: string;                  // 本轮消息帧（带 #seq / 时间 / 跳号提示 / 路由指引）
  attachments: ResolvedAttachment[];
  config: HarnessConfig;
  signal: AbortSignal;             // 人类最高优先打断信号
  onDelta?: (chunk: string) => void;
  onActivity?: (text: string) => void; // 单行活动摘要，仅供实时展示
}

export interface TurnResult {
  sessionId: string;
  text: string;
  aborted?: boolean;
}

export interface HarnessAdapter {
  name: string;
  dispose?(): void | Promise<void>;
  sendTurn(req: TurnRequest): Promise<TurnResult>;
  compact?(req: { cwd: string; sessionId: string; config: HarnessConfig }): Promise<void>;
}

export interface YajiPlugin {
  name: string;
  setup(host: PluginHost): void | Promise<void>;
}
```
`PluginHost` 仅暴露极简注册面：
- `registerHarness(adapter: HarnessAdapter)`
- `harness(name)` — 复用已注册的适配器
- `onRoute(hook)` — 接收 `{ store, host, spaceId, roster, text, attachments, signal }`。按注册顺序处理，返回 `undefined` 继续，返回成员数组则结束选择，空数组表示广播。支持异步返回。
- `onBeforeContext(hook)` — 向装配管线追加可观测的命名上下文片段（支持 `explain` 追踪来源）
- `onTurnStart(hook)` / `onTurnEnd(hook)` — 观测轮次起止（例如 `memory-dream` 的快照对比 `notify` diff）
- `onMessage(hook)` — 订阅 `chat.jsonl` 新消息与流式事件（供终端 REPL / E2E / 未来 UI 纯投影）

`activity` 和 `delta` 只更新对应 Bot 的单行状态。`message` 追加成功后，终端对完整原文渲染 Markdown。每个失败的 Bot 单独发出 `turn_error`，终端立即清理其状态。并发轮次全部结束后，调用方收到单个错误或包含各失败原因的 `AggregateError`。用户打断仍走 `interrupted`。

Pi 通过 stdin 接收当轮正文，冷启动上下文通过 `--append-system-prompt` 指向临时文件，并默认传 `--no-skills` 彻底禁用宿主/工作区技能发现。Codex 默认在 `$YAJI_HOME/runtime/codex-home` 隔离运行（软链宿主 `auth.json`，剥离宿主 `skills`/`plugins`/`hooks` 并通过 `skills.config` 禁用宿主/工作区/内置系统技能），确保 Bot 仅加载自身 `bots/<id>/skills/`。AGY CLI 透传 `--disable-slash-commands` 并通过 stdin 接收单条 NDJSON 用户消息；AGY ACP 额外自动注入 `--include-default-customizations=false` 与空 `--gemini-dir`，从协议层屏蔽宿主自定义技能。实测 AGY 1.6.4 会在约 192 KB 截断输入，合并上下文超过 180,000 字节时改由 AGY 在本轮读取权限为 `0600` 的临时文件，轮次结束、报错或中断后删除。

#### ACP stdio

- 插件按 `command + extra_args + cwd + yajiHome` 复用进程。每条连接只握手一次，按请求 ID 匹配响应、按 `sessionId` 分发活动和正文。`session/new` 或恢复后按服务端提供的配置应用模型与思考强度。仅 `permission = "full"` 自动选择首个允许选项。
- 当前连接已载入的会话直接发送 `session/prompt`。换进程优先 `session/resume`，否则用 `session/load`，恢复期间不转发历史回放。服务端声明支持的图片和音频在发送时编码，聊天记录仍只保留外置引用。AGY 1.6.4 的 ACP 服务同样截断长文本，按握手返回的服务名复用上述临时文件处理。
- 打断发送 `session/cancel` 通知，正常取消保留进程。2 秒仍未响应则终止该连接，同一连接的其他在途请求也会失败。崩溃后只在下一轮重新连接，不自动重试有副作用的请求。CLI 退出和热更新排空后通过 `runtime.dispose()` 关闭连接，SIGTERM 超时 2 秒后发送 SIGKILL。

#### 终端输入与清屏

TTY 启动时打开 bracketed paste 并压入 Kitty 键盘协议 flag 1。退出、SIGTERM 和热重载排空时恢复两者。按键处理仅在粘贴之外解码 CSI-u 修饰键，保留 readline 的原生编辑和打断操作。Shift+Enter、Alt+Enter 和 Ctrl+J 在光标处插入换行，也可用行尾反斜杠加 Enter。无修饰键的 ↑ / ↓ 在多行草稿中按逻辑字符列移动，目标行过短时停在行尾。首行向上或末行向下交回 readline 浏览历史。普通 Enter 提交草稿原文。非 TTY 保持逐行输入。

独立命令 `/clear` 和快捷键 Ctrl+L 清除终端可见区与滚动缓冲，重新读取房间信息并绘制顶栏、状态和输入框，不重放历史。Ctrl+L 保留正在编辑的文字和光标。清屏不写文件，管道下无输出。

### 4.2 路由、单群自动推导、显式信封寻址、打断与有锚点热交接
1. **单聊 / 群聊自动推导（零新实体，由 `roster.length` 决定）**：
   - **单聊态（`roster.length === 1`）**：
     - 人类无需 `@`，直接发送即路由 `to = [soloBot]`（习惯性写 `@<soloBot>` 亦兼容剥离）；
     - 零群聊仪式：不注入 `NO_REPLY` 引导，不强迫首行写 `to: human`；
     - Bot 回复天然归属 `to = ["human"]`（若模型惯性仍写了 `to: human`，流式与解析层照样无感剥离）；
     - TUI 极简呈现 `you  #1` / `astra  #2`（隐藏冗余箭头）。
   - **群聊态（`roster.length >= 2`）**：
     - Bot 身份名不带 `@`（系统提示明确 `You are <botId>` 及房间内其他成员 `human` 与各 Bot 原名）；
     - **人类输入**：只解析开头连续的 `@<bot>`，按驻场名单和 `all` 最长匹配，支持紧贴中文、连续点名以及空格、中英文逗号/冒号、顿号分隔。行首未解析出点名时，若最长驻场名称后紧贴 ASCII 字母或数字，落盘和路由前提示补空格。保留 `@scope/pkg`、`@arch.ts`、`@arch-dev` 和 `@arch_2` 等标识符。Tab 唯一命中成员或 `@all` 时自动补空格。点名后没有正文或附件则拒绝发送。
     - **Bot 发言**：采用强定界信封标记 `[[to: <recipients>]]`（支持 `human`/`you`/`user`、`all` 或其他 Bot 名，位置不限首行），或仅输出 `NO_REPLY`；
       - `[[to: human]]` → 仅呈给人类，**不唤醒任何 Bot**；
       - `[[to: <bot>]]` / `[[to: human, <bot>]]` → 精准路由给指定 Bot（自动剔除发送者自身 `from`，杜绝自回环）；
       - `[[to: all]]` 或**偶发漏写标记** → `to = []`，视为群发给房间内其他 Bot（附带默认倾向 `NO_REPLY` 提示）；
       - 流式展示和最终落盘共用 `envelopeReader` 状态机。仅当标记内全部地址均合法且位于代码围栏及行内反引号外时才剥离并更新收件人，以最后一个合法标记决定最终投递；普通英文/邮件中的 `To:` 及非法名单原样保留。ACP 与 CLI 适配器在工具调用边界自动补齐段落分隔，避免过渡语与收件人标记粘连。仅返回 `NO_REPLY` 时静默忽略。
   - **单聊 ↔ 群聊无缝热切换（不 reset 活会话）**：
     - `sessions.toml` 记录每个 Bot 上次见过的 `participants`；当 `/roster add` / `/roster rm` / `/roster set` 导致成员变化（尤其是单聊 ↔ 群聊切换）时，下一轮 `warm-resume` 自动注入 1 行 `[Room update: ...]` 增量状态帧，平滑启用或卸下群聊信封协议，保留完整活会话上下文。
2. **人类最高优先级打断**：
   - 群聊中无显式收件人的人类消息先经过路由钩子，确定 `to` 后才分配序号、托管附件、写入消息并派发。显式 `@all` 和普通广播都以 `to = []` 落盘，解析时用 `explicitAll` 区分。单聊、显式点名、`@all` 与 Bot 接力直接通过，不等待排队中的路由。
   - 同一 Bus 内按空间串行执行选人和落盘，不等待 Bot 回复。异步选人触发 `routing` 状态，计入 `busy`。结束事件附带耗时 `ms` 和目标 `targets`（空数组表示主动广播）或降级原因 `fallback`。取消时两者均省略。仅在 `/debug` 启用时打印路由摘要。Ctrl+C 或无目标 `/stop` 取消选人及其队列，返回 `undefined`，不落盘。超时、报错或没有合法收件人则按原广播路径派发。`/now` 在落盘后打断选中的目标。
   - 内置路由插件仅在开启时调用模型。每次使用无 sessionId 的独立请求，将成员 id 与 SOUL 摘要、最近最多 6 条消息摘要、本轮消息摘要和附件名限制在 2048 字节以内。工作目录为 `$YAJI_HOME/runtime/router`，固定 `permission = "default"`，提示模型禁用工具并仅返回成员名或 all。ACP 拒绝授权请求。独立工作目录不构成文件系统沙箱，实际访问能力取决于底层程序。
   - 同一 Bus 按目录和 Bot 串行使用原生会话，当前轮结束后把积压的消息帧和附件按序合为一次调用，`queue` 事件投影待处理条数。新的人类输入只更新目标 Bot 的 `epoch`。旧轮仍可落盘，发送方的 `epoch` 已变化时停止下一跳自动接力。
   - `/now` 只中止本条消息的目标，保留已排队的补充，并在接替轮次提示一次被打断的序号，由模型核对现场、判断是否续做。`/stop [bot]` 和 `Ctrl+C` 停止并清空对应队列，不留续跑提示，原始消息仍可查。`/reset` 也会清除续跑提示。
   - 同一空间同一 Bot 的 `turn` 和 `compact` 在读取会话前以 `wx` 创建 `.turn-<bot>.lock`（pid、随机 token、ts，消息轮次另含 seq），在结果写回或异常退出后核对 token 释放。复用 `sessions.toml` 的短互斥保护所有权变更，等待和模型执行期间其他 Bot 可自由运行。检测到 PID 已退出（ESRCH）时清理残留。持有者存活则每 50 ms 重试，默认 30 秒超时，可用 `YAJI_LOCK_TIMEOUT_MS` 调整。
   - `yaji send --interrupt` 和 `/now` 在等锁前通过临时 `.send-<pid>-<seq>-<bot>` 文件通知目标进程，拿到锁后重新装配上下文并注入被打断的序号。
3. **统一热交接原语（Cold-Start / Reset / Switch Harness）**：
   - 若没有待消费的换题边界，且 `sessions.toml` 无记录，或用户执行了普通 `reset`，或检测到 Bot 全局 `harness.toml` 的 `(adapter, command, model, effort, permission)` 与已记录会话不匹配：
     - 自动切换为**冷启动 / 有锚点热交接**：清空旧 `sessionId`，装配完整 `User + Bot(SOUL/taste/skills) + Project(project.md/decisions/memory)` + 插件上下文片段 + **近期对话交接窗口**（最近 N 条 `chat.jsonl` 消息 + 最新 `#seq` 与 `chat.jsonl` 路径 + `yaji history` 用法），确保切换 Harness 或重置后立刻接着干活。
   - 若命中温续跑（Warm Resume）：
     - 对比成功轮次结束时的 `updated_at`。若 `USER.md`、当前 Bot 的 `SOUL.md` 或 `taste.md` 更新，合并提示一行 `[Context updated: ...]`，只列文件名和绝对路径。技能目录或技能文件更新时提示 `[Skills updated: ...]`，仅含当前渐进索引，清空后显示 `none`。文件检查跟随软链，额外比较技能路径列表以识别失效软链或嵌套文件删除。
     - 对比上次已知的项目关联。关联变化时用 `[Project changed: old -> new ...]` 列出新项目文件路径，不依赖文件修改时间。旧会话没有 project 字段时先建立基线。
     - 关联未改变时检查 Project 的 `project.md`、`memory/*.md` 与 `decisions/*.md`。仅对修改时间晚于该 Bot 的 `session.updated_at` 的文件，合并追加一行 `[Project memory updated: decisions/001.md, memory/facts.md]`，由模型按需回读。
     - 仅发送本轮消息帧（带 `#seq` 与时间）；若当前消息与该 Bot 上次看到的 `last_seq` 之间存在缺失序号（`gap`），自动附带一行紧凑跳号提示（如 `Gap: #4..#8 occurred since your last turn (#3). Run "yaji history --from 4 --to 8" if you need details.`），强模型按需拉取。

### 4.3 记忆写入与 `notify` 观测（零拦截原则）
- 严守核心宪法 #4：**不做文件写入硬拦截**；
- `memory-dream` 插件在 `onBeforeContext` 中把记忆文件路径（`taste.md` 与所属 Project 的 `memory/` / `decisions/`）及当前 `memory_mode` 引导词注入上下文：
  - `confirm`：提示词引导“修改长期记忆前先征求人类同意”；
  - `notify`（默认）：允许直接写入；`onTurnStart` 记录目标记忆文件快照，`onTurnEnd` 对比差异，若有变更即发射 `memory_changed` 事件并输出清晰的逐行 diff；
  - `silent`：允许静默写入与修剪，不播报 diff。

---

## 5. Slice 3：自举热更新与 Bot 定时“做梦”

### 5.1 免重装安全热更新与开发/正式通道隔离（`src/supervisor.ts` + `src/dev.ts` + `yaji self-reload`）
- **正式版 vs 开发版彻底隔离**：
  - **正式版**：`node src/cli.ts install-bin` 装至 `~/.local/bin/yaji`，数据与运行时快照位于 `~/.yaji/`；
  - **开发版（自举专用）**：`pnpm dev:install`（`install-bin --dev`）装至 `~/.yaji-dev/bin/yaji-dev`（指向 `src/dev.ts`，**绝不写入 `~/.local/bin` 或 `~/.yaji/`**），独立数据目录 `~/.yaji-dev/`，TUI 顶栏显示 `雅集 [dev]`，子进程 `PATH` 自动注入开发版 `yaji` / `yaji-dev` 软链，`self-reload` 只热更新 `~/.yaji-dev/runtime/current`；
- `$YAJI_HOME/runtime/releases/<ts>-<id>/` 存放轻量不可变快照（拷贝 `src/`、`e2e/`、`package.json`、`tsconfig.json`，软链 `node_modules`，< 50ms 完成）；
- `$YAJI_HOME/runtime/current` 与 `prev` 为原子切换软链指针；
- `yaji self-reload [--from <repoDir>]`：
  1. **预检**：执行 `pnpm typecheck && pnpm e2e`（支持 `YAJI_PREFLIGHT_CMD` 覆盖）；失败则直接报错退出，**绝不切换 `current`**；
  2. **原子发布**：生成新快照并原子旋转 `prev` / `current`（清理保留最近 5 个版本）；
  3. **Drain 平滑重启**：若当前有受 Supervisor 托管的目录房间或茶室，通过 `~/.yaji/runtime/.reload` 触发待活跃 Turn 排空后以退出码 `75` 退出，Supervisor 立刻用新版 `current/src/cli.ts` 无缝续接同一终端与 `chat.jsonl`/`sessions.toml`；
  4. **崩溃自动回滚**：新版启动在崩溃窗口（默认 3s）内非预期异常退出时，Supervisor 自动将 `current` 回切至 `prev`，若目标目录或茶室已存在 `Space` 则将崩溃摘要写入 `chat.jsonl`，并立刻拉起稳定版。
  - **命令报错**：托管 CLI 使用内部退出码 `76` 表示普通命令错误。Supervisor 对外返回 `1`，保留版本指针和聊天记录。直接执行 CLI 时仍返回 `1`。

### 5.2 Bot 定时“做梦”（`yaji dream` / `/dream`）
- `runtime/dreams.toml` 为每个 Bot 保留最近一次成功做梦的起始时间 `last_dream_at`、单行摘要 `last_summary`（最多 300 个码点）和 diff 增删行数之和 `last_changed`。旧记录只有时间戳也可读取。`dream_start` / `dream_end` 供手动和定时做梦共用状态行。
- 跨进程互斥与失败保护：每次做梦前通过 `update(runtime/dreams.toml)` 非阻塞抢占 `bots/<id>/.dream.lock`（记录 `pid + token`，自动回收已死 PID、释放时校验 token 防误删），拿到锁后再次校验 `dreams.toml` 到期时间并重新读取最新 `taste.md` 与 `recentChat`；无 diff 且返回 `FAILED:` 或空响应时不推进 `last_dream_at`，定时调度对失败 Bot 做短退避（默认 15 分钟）。
- 人类最高优先：每次单场梦持独立 `AbortController`；交互室内空闲 `Ctrl+C` 优先打断活跃的自动/手动梦而不关闭窗口，`/stop [bot]` 同时打断对应对话与梦，人类发消息或进入路由/回合时自动梦立即取消让路（不推进计时，房间再次空闲后自动重试）。
- 触发 `yaji dream [--bot <id>] [--force]`（或交互室内 `/dream` 及到期后台检查）：
  - 汇总该 Bot 的 `SOUL.md`、`taste.md` 与自上次做梦以来各空间 `chat.jsonl` 中与其相关的近期对话；
  - 以**无 `sessionId` 的隔离临时轮次**唤醒底层 Harness（绝不污染任何工作目录的 `sessions.toml` 与 `chat.jsonl`），引导其去重、提纯、淘汰过时条目并更新 `taste.md`；
  - 遵循三档 `memory_mode`（`notify` 展示彩色 diff、`silent` 静默整理、`confirm` 仅提示提案不改文件）。

---

## 6. 垂直切片交付计划

- **Slice 1（已完成）**：微内核（`store / context / bus / plugin / runtime`）+ `harness-scripted` 子进程插件 + `memory-dream` + CLI + 3 个彩色可视化端到端场景。
- **Slice 2（已完成）**：本机三大真实 Harness 插件（`codex` / `pi` / `agy`）+ 显式 `to:` 信封寻址与开头 `@` + 极简交互室 + 真 CLI 活体冒烟 E2E。
- **Slice 3（已完成）**：`supervisor.ts`（`yaji self-reload` 预检 + 原子切换 + Drain 重启 + 启动崩溃自动回滚 + `install-bin`）+ `yaji dream` Bot 定时“做梦”记忆梳理 + E2E 场景 04/05。
- **v0.2**：切片 A 改善群聊插队、媒体粘贴和做梦可观测性，切片 B 接入长驻 ACP，切片 C 提供离线初始化、跨空间资产管理和 `/memory` 巡检。
- **v0.3**：渐进式 Bot 技能与宿主技能隔离、温会话变更提示、跨进程会话锁与 `doctor` 体检、可选群聊智能路由、全局茶室（`yaji chat`）与 `/new` 换题边界、跨进程做梦互斥与人类最高优先让路。
- **v0.4**：智能模式与单聊提示文案修正、`[[to: ...]]` 强定界收件人协议与跨适配器工具调用分段修复、TUI 底部固定输入区与常驻稳定状态栏（保留原生滚轮与直接选字复制）、本地 `127.0.0.1` HTTP/SSE 引擎（`yaji serve`）及独立 Electron 桌面工作台 MVP（`desktop/`）。
