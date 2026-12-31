# Yaji（雅集）v0.4 产品需求规格书（PRD）

> **状态**：已对齐定稿（待确认后启动 Stage 1 开发）  
> **日期**：2026-12-30  
> **上游宪法**：[PRODUCT_INVARIANTS.md](../PRODUCT_INVARIANTS.md)  
> **当前架构基线**：[ARCHITECTURE.md](./ARCHITECTURE.md)（v0.3）

---

## 1. 版本目标与宪法对齐

v0.4 围绕日常高强度自举中暴露的 4 个核心体验痛点展开，按**两阶段**推进：

- **Stage 1（内核路由可靠性 + TUI 体验打磨）**：先彻底收口群聊地址提示错误、Bot 收件人头字段跨基座解析失稳、以及 TUI 输入框跳动与状态不可见问题，让命令行自举体验达到稳定顺手。
- **Stage 2（独立桌面 App — Electron）**：在稳定的微内核协议与事件流之上，交付 Local-First、零私有状态的独立桌面工作台，释放多空间切换、图文混排、记忆资产读写与上下文透视的图形界面红利。

### 1.1 产品宪法与设计准则核验

| 宪法 / 准则条款 | v0.4 落地约束 |
| --- | --- |
| **宪法 #1 对话为原子，反固定流程** | 桌面端以持续群聊/单聊为核心交互，绝不做工作流画布、节点编排器或强审批状态机。 |
| **宪法 #3 四层纯文本记忆分界** | 桌面端记忆查看与编辑直接读写 `~/.yaji/` 下的纯文本 Markdown/TOML，不引入黑盒数据库或向量池。 |
| **宪法 #4 基座中立、人类最高优先** | 收件人协议不依赖特定 Harness 的工具/MCP 能力，全基座通用；TUI 与桌面端均保留人类随时 `/now` 打断、`/stop` 中止与重置权。 |
| **宪法 #5 本地优先、微内核解耦、UI 零私有状态** | 桌面端采用「本地 Node 24 HTTP/WS API + 前端投影 + Electron 薄壳」，不产生任何 UI 私有持久化状态；桌面工程独立存放于 `desktop/`，不破坏 `src/` 的零构建执行与 `yaji self-reload` 秒级快照热更新。 |
| **准则 #2 信模型，少枷锁** | 单聊保持零仪式；群聊采用零额外 tool-call 的强定界标记；彻底无标记时维持默认群发（带 `NO_REPLY` 引导）。 |
| **准则 #5 端到端可观测验证优先** | Stage 1 补齐离线 + 真实 PTY + 跨适配器 E2E 场景；Stage 2 借助 Electron + Playwright 建立真桌面窗口自动化 E2E 验证。 |

---

## 2. 版本规划与交付节奏

| 阶段 | 编号 | 需求模块 | 优先级 | 核心产出 |
| --- | --- | --- | --- | --- |
| **Stage 1** | **R4** | 智能模式与单聊模式提示文案修正 | P0 | 修复所有与路由/单聊状态冲突的报错与引导文案 |
| **Stage 1** | **R2** | Bot 收件人头字段协议重构 + 跨适配器分段修复 | P0 | `[[to: ...]]` 强定界标记（不限首行、严格校验）+ 修复 ACP/Pi/AGY 工具调用拼接问题 |
| **Stage 1** | **R3** | TUI 固定输入框 + 底部稳定状态栏 | P1 | 保留终端原生滚轮与鼠标直接选字复制，输入框锚定不动，稳态信息常驻底栏 |
| **Stage 2** | **R1** | 独立桌面工作台（Electron） | P1 | 本地 Yaji HTTP/WS 引擎 + Electron 完整工作台 MVP（macOS 优先）+ 与 TUI 跨进程同步 |

---

## 3. 需求详述

---

### Stage 1 · R4：智能模式与单聊模式提示文案修正（P0）

#### 3.1 问题背景
在群聊开启智能路由（`/router on`）或处于单聊模式（`roster.length === 1`）时，若用户输入了拼写相近的未知 `@token`，`src/core/bus.ts` 当前固定抛出：
> `Unknown @foo — did you mean @bar? (start without @ or use @all to broadcast)`

- **智能模式下误导**：开启 `/router on` 后，不带 `@` 实际触发的是**智能选人（auto-route）**，只有 `@all` 才是广播；原提示容易让用户误判路由器未生效。
- **单聊模式下违和**：单聊没有 `@all` 广播概念，直接省略 `@` 即可。

#### 3.2 功能规格
1. **`Unknown @<token>` 纠错提示按房间与路由状态分流**：
   - **单聊（`roster.length === 1`）**：  
     `Unknown @<token> — did you mean @<closest>? (or omit @ in 1-on-1 chat)`
   - **群聊 + 智能路由关闭**：  
     `Unknown @<token> — did you mean @<closest>? (start without @ or use @all to broadcast)`
   - **群聊 + 智能路由开启**（`config.router?.enabled === true`）：  
     `Unknown @<token> — did you mean @<closest>? (start without @ to auto-route, or use @all to broadcast)`
2. **全量关联提示核查统一**：
   - `Missing space after @<prefix>`：单聊提示省略 `@`，群聊保持清晰语义（用 `@<prefix> ...` 点名，或用 `@all ...` 原样广播带 `@` 开头的字面文本）。
   - `/roster` 切换至群聊时的反馈明确标出当前路由模式：  
     - 路由开启：`Switched to group chat (<N> bots · smart routing)`
     - 路由关闭：`Switched to group chat (<N> bots · broadcast)`
   - `/help` 中补充一行简明说明，区分无 `@`（默认群发或智能路由）与 `@all`（强制群发）。
   - 与 R3 底部稳定状态栏保持统一术语：`1-on-1` / `broadcast` / `router:on`。

#### 3.3 验收标准（DoD）
- 开启 `/router on` 后输入未知 `@` 近似名，报错文案明确提示 `start without @ to auto-route, or use @all to broadcast`。
- 单聊下输入未知 `@` 近似名，不再出现 `@all to broadcast`。
- `/router off` 状态下维持原广播提示，不引入回归。
- 覆盖对应 E2E 断言。

---

### Stage 1 · R2：Bot 收件人头字段协议重构 + 跨适配器分段修复（P0）

#### 3.1 问题背景
当前 Bot 寻址使用裸 `to: <recipients>` 协议，存在两类严重失稳问题：
1. **跨 Agent“不在第一行 / 文本粘连”导致解析失效（漏解析）**：
   - 在 `harness-acp.ts` 中，Agent 在调用工具前先输出过渡说明（如“我先查一下代码”），调用工具后再输出正式回复 `to: human\n改好了`，当前直接 `turn.text += content.text`，**两段间甚至未补换行**，拼接成 `我先查一下代码to: human\n改好了`，导致任何行首正则彻底失灵，不仅把 `to: human` 泄漏到正文里，还因收件人为空意外触发群发。
   - `harness-pi.ts`、`harness-agy.ts` 在多段工具调用时同样存在流式片段与最终回复切分不一致的风险。
2. **裸 `to:` 与自然语言高频冲突（误解析）**：
   - 首行目前未严格校验名单，英文回复/邮件模板若以 `To: ...` 开头会被整行误删并意外群发；
   - 正文中间独立行若碰巧写成 `To: all` / `To: user` / `To: reviewer`，会被悄悄删掉并劫持整条消息的收件人。

#### 3.2 核心方案：强定界专用标记 `[[to: ...]]` + 适配器分段修复
采用**零额外 tool-call 延迟、全基座通用**的强定界信封标记，彻底取代裸 `to:` 协议：

1. **新标记语法与解析规则（流式 `delta` 与最终落盘共用同一套状态机）**：
   - **格式**：`[[to: <recipients>]]`（示例：`[[to: human]]`、`[[to: coder, reviewer]]`、`[[to: all]]`）。
   - **容错细节**：
     - `to:` 前缀不区分大小写（支持 `[[to: ...]]` / `[[TO: ...]]`），容忍括号内外空白；
     - 多个收件人支持英文逗号、中文逗号、顿号或空白分隔；
     - 容忍可选 `@` 前缀（如 `[[to: @coder]]`）及 `you` / `user` → `human` 映射（在 `[[to: ...]]` 强定界保护下不再产生自然语言误撞）。
   - **位置不限第一行**：
     - 允许出现在回复开头、工具调用后的新段落、消息末尾，甚至与前段过渡语紧邻未换行的位置；
     - 一条回复内若出现**多个合法标记**（例如先报进度再发最终结论），**以最后一个合法标记决定最终收件人**，并剥离所有已识别的合法标记及其导致的冗余空白/多余空行（不破坏正常段落换行）。
   - **严格名单校验（杜绝误删与误路由）**：
     - 解析出的收件人列表必须非空，且**每一项**都必须合法（属于 `human`、`all` 或当前 `roster` 成员）；
     - 只要存在任一非法项（如正文举例写的 `[[to: alice]]`、`[[to: <recipients>]]`），**整段标记原样保留为普通正文**，既不剥离也不修改当前已解析的收件人。
   - **代码块与行内代码保护**：
     - Fenced code block（`` ``` `` / `~~~`）以及行内反引号（`` `[[to: human]]` ``）内的文本**一律跳过**，绝不解析、绝不剥离。
   - **彻底废弃裸 `to:` 解析**：
     - 普通正文或行首的 `to: ...` / `To: ...` 一律视为普通文本原样保留，彻底根治英文与邮件模板误解析。
   - **单聊与 `NO_REPLY` 与兜底规则**：
     - **单聊（`roster.length === 1`）**：继续零仪式，提示词不要求写标记；若模型惯性写出合法 `[[to: ...]]`，流式与落盘仍无感剥离，且 `to` 恒定归属 `["human"]`。
     - **`NO_REPLY`**：群聊中整条有效正文仅等于 `NO_REPLY` 时静默忽略不落盘；若伴随其他正文则视作普通文字。
     - **无标记兜底（已对齐决策）**：群聊中若整条回复未出现任何合法 `[[to: ...]]`，兜底为**默认群发（`to = []`）**，其他 Bot 收到时附带默认倾向 `NO_REPLY` 引导；始终自动剔除发送者自身 `from` 防止自回环。
   - **流式缓冲行为**：
     - 仅在遇到可能是 `[[to:` 开头或行首 `NO_REPLY` 前缀的极短边界时短暂缓冲，普通文字（包括以 `To:` 开头的英文句子）零延迟直出。

2. **跨适配器工具调用分段修复**：
   - **`harness-acp.ts`**：追踪单轮内是否经历了非文本阶段（如 `tool_call` / `tool_call_update` / `agent_thought_chunk`）；当工具调用结束后再次收到 `agent_message_chunk` 且已有前段正文未以换行结尾时，自动插入段落分隔换行（`\n\n`），同时同步发给 `onDelta` 与 `turn.text`，消除文字与标记粘连。
   - **`harness-pi.ts` / `harness-agy.ts` / `harness-codex.ts`**：统一审计并保证多段工具调用场景下，流式 `onDelta` 与最终 `result.text` 的段落边界和收件人解析结果完全一致。

3. **上下文提示词与存量会话平滑迁移（`src/core/context.ts`）**：
   - 群聊冷启动系统提示、单聊切群聊 `[Room update]`、以及 `warm-resume` 末尾格式提醒全部切换为 `[[to: <recipients>]]` 规范（并明确提示：若有工具调用产生多段输出，在最终结论处用 `[[to: ...]]` 声明收件人）。
   - 存量热会话（升级前已存在的 `sessions.toml`）无需强行 reset，通过 `warm-resume` 每轮轻提示自然切换到新标记。

#### 3.3 验收标准（DoD）
- 英文/中文邮件模板、以 `To: all` / `To: user` / `To: fix this` 开头的消息 100% 原样保留、不删字、不劫持路由。
- 代码块（`` ``` `` / `~~~`）与行内反引号内的 `[[to: all]]` 100% 原样保留、不触发路由。
- 非法名单如 `[[to: nonexistent]]`、`[[to: <recipients>]]` 原样保留不剥离。
- 模拟 ACP 工具调用前输出过渡语 + 工具调用 + `[[to: reviewer]]` 正式答复（含不带换行紧邻拼接边界），流式与最终落盘均准确剥离标记、段落清晰、精准路由至 `reviewer`。
- 多段输出含 `[[to: human]]` 后接 `[[to: coder]]`，最终路由至 `coder` 且两个标记均被干净剥离。
- 群聊完全无标记时兜底群发（`to = []`）；单聊无标记直达 `human`，惯性写 `[[to: human]]` 无感剥离。
- 离线 E2E 与真实多 Harness 联调全部通过。

---

### Stage 1 · R3：TUI 固定输入框 + 底部稳定状态栏（P1）

#### 3.1 问题背景
当前 [surface-repl.ts](file:///Users/eureka/codes/yaji-dev/src/plugins/surface-repl.ts) 把动态状态行（`routing…`、`thinking`、50ms 刷新的流式 preview、`dreaming…`）直接拼在 `rl.setPrompt()` 的 `you > ` 正上方并反复整块重绘，导致：
1. 输入框随动态行数变化频繁上下跳动、闪烁，打字和编辑多行草稿体验割裂；
2. 房间位置、关联 `project`、`roster` 只在启动首行 banner 打印一次，滚屏后消失；且 `router:on/off`、`debug` 等核心状态平时无处可见。

#### 3.2 产品设计与交互规格
1. **核心交互原则（已对齐决策）**：
   - **保留终端原生滚轮翻历史 & 鼠标直接拖选复制 & OSC 8 文件链接点击**——不切换到破坏原生滚动与选字的 Alternate Screen（不使用 `\x1b[?1049h`）。
2. **垂直视觉结构（自上而下）**：
   ```text
   [可原生滚动的消息历史区：完整渲染的对话、Markdown、附件、memory diff、系统反馈]
   [瞬态活动区（仅忙碌时显示，紧贴分隔线上方）：· routing… / · coder: reading src/bus.ts (1 queued) / · muse dreaming…]
   ────────────────────────────────────────────────────────────────────────
   you > 固定不动的输入区（支持多行草稿、Tab 补全、粘贴媒体、↑↓ 历史与行间移动）
   lounge · yaji · coder · reviewer · router:on                   (/help)
   ```
3. **输入框“不动”机制**：
   - 终端窗口在 TTY 下进入后，利用终端滚动区（DECSTBM `\x1b[1;<top>r`）将底部固定面板（分隔线 + 输入区 + 1 行稳定状态栏，随多行草稿平滑调整底部保留高度）锚定在终端最底部，上方消息与动态输出在滚动区内向上自然推入原生滚动缓冲；
   - 使用同步输出序列（Synchronized Output `\x1b[?2026h`…`\x1b[?2026l`）批量刷新，消除重绘闪烁；
   - 当新消息落盘、动态思考行增减或 50ms 流式 preview 刷新时，**输入行所在屏幕坐标绝对不动，用户正在输入的草稿与光标不受干扰**；
   - 动态思考行默认约束在固定槽位内展示（单行按宽字符截断，超多 Bot 并发时折叠摘要避免无限挤占高度）。
4. **底部稳定状态栏（常驻最底 1 行）**：
   - 固定展示稳态上下文，按优先级排版并基于真实终端显示宽度（含 CJK 宽字符）精准截断，**绝不折行**：
     - 空间标识：`lounge` 或当前目录短路径，dev 通道带 `[dev]` 标记；
     - 关联项目：已 link 时展示 `proj:<name>`；
     - 驻场成员：单聊显示 `<bot> · 1-on-1`，群聊显示 `<bot1> · <bot2>`（空阵容显示 `empty`）；
     - 路由模式：群聊时明确显示 `router:on`（高亮/醒目色）或 `broadcast`（弱色）；单聊不冗余显示；
     - 可选辅助态：`debug` 开启时显示 `debug`；`memory_mode` 非默认 `notify` 时显示 `mem:confirm` / `mem:silent`；右侧宽度允许时保留 `(/help)` 提示。
   - 当执行 `/roster`、`/router`、`/project`、`/debug` 等命令或跨进程配置文件变化后，底栏立即刷新。
5. **终端健壮性与清理**：
   - 监听 `SIGWINCH`（终端窗口缩放），实时重算滚动区、分隔线宽度、底栏截断与输入区布局；
   - 退出（`/exit`、`/quit`、空闲 `Ctrl+C`）、`SIGTERM`、以及 `self-reload` 排空重启前，**必须恢复终端滚动区（`\x1b[r`）与光标位置**、关闭 Kitty 键盘协议与 bracketed paste，确保退出后原 shell 完全正常；
   - 非 TTY（管道）与 `TERM=dumb` 自动降级为现有简洁线性输出，保证脚本化调用与 CI 环境无副作用。

#### 3.3 验收标准（DoD）
- 真实 OS PTY 测试与 macOS 终端（Ghostty / iTerm2 / Orca Terminal）手测验证：
  - Bot 持续 50ms 刷流式预览 + 工具活动切换 + 新消息落盘期间，输入行垂直位置保持固定、正在敲击的中英文/多行草稿零丢失、零乱码；
  - 鼠标滚轮可直接回翻历史消息，直接鼠标拖选可干净复制正文；
  - 底部稳定状态栏实时反映 `lounge/cwd`、`project`、`roster`、`router:on / broadcast`、`debug` 变化，任意窗口窄度下不折行；
  - 窗口缩放（resize）后界面不花屏；
  - 正常退出、`Ctrl+C` 退出、`self-reload` 热更新后，终端滚动区完全恢复正常。

---

### Stage 2 · R1：独立桌面工作台（Electron）（P1）

#### 4.1 架构定位与硬边界
- **形态**：基于 **Electron** 的独立桌面应用（首版优先 **macOS**），采用严格三层解耦：
  1. **本地 Yaji 引擎（`src/` 新增本地 HTTP + WebSocket 服务插件/入口，复用 `createRuntime`）**：
     - 仅监听 `127.0.0.1` 动态可用端口，强制校验单次启动生成的随机 Bearer Token（防止本机浏览器网页跨站访问本地 API）；
     - 所有业务能力、事件流、上下文装配、路由与做梦 100% 复用现有 `Store / Bus / Host / Plugins`。
  2. **独立 Web 前端工作台（`desktop/renderer/`）**：
     - 纯投影界面，**零 UI 私有持久化状态**（所有空间、消息、阵容、Bot、Project、配置、记忆文件全部通过本地 API 直连 `YAJI_HOME`）；
     - 与桌面壳低耦合，便于快速热开发与独立测试。
  3. **Electron 薄壳（`desktop/main/`）**：
     - 负责管理桌面窗口、自动拉起并托管本地 Yaji 引擎进程、退出时干净执行 `runtime.dispose()`（回收全部 ACP/子进程与服务，杜绝僵尸进程）、提供原生能力（目录选择对话框、拖拽文件拿真实路径、系统通知、在 Finder 中打开目录/文件、菜单栏快捷键）。
- **与 `src/` 隔离**：桌面端代码与依赖全部位于仓库独立子目录 `desktop/`，**不向根目录 `package.json` 引入重型前端/Electron 运行期依赖**，确保现有 CLI、TUI、`pnpm typecheck`、`pnpm e2e` 与 `yaji self-reload` 零负担。
- **双通道隔离**：支持以正式通道（`~/.yaji`）或开发通道（`--dev` → `~/.yaji-dev`，窗口标题带 `[dev]` 标识）启动，方便自举调试且互不污染。

#### 4.2 完整工作台 MVP 功能清单

##### (1) 左侧边栏：多空间与资产导航
- **快捷入口**：
  - `茶室 (Lounge)`：置顶常驻入口，首次点击自动走与 `yaji chat` 一致的离线初始化逻辑；
  - `+ 打开目录`：唤起 macOS 原生文件夹选择器，直接进入或零配置创建对应物理目录 `Space`。
- **空间列表**：
  - 支持按 `Project` 分组折叠，未归属 Project 的目录归入独立分组；
  - 每个空间展示目录名、驻场 Bot 简标、以及实时活跃状态点（`thinking` / `routing` / `dreaming` / 后台新消息未读点）；
  - 支持右键或更多菜单：在 Finder 打开目录、关联/取消关联 Project、移除空间记录（仅删 `spaces/<id>`，绝不删业务代码目录）。
- **底部全局管理入口**：
  - `Bots`：查看全部全局 Bot，支持创建/删除 Bot、编辑全局唯一 `harness.toml`（adapter / command / model / effort / permission / extra_args）、编辑 `SOUL.md` / `taste.md`、查看 `skills/` 与最近做梦状态；
  - `Projects`：创建/删除 Project、查看绑定空间与项目记忆文件；
  - `全局设置`：可视化配置 `config.toml`（`memory_mode`、`max_auto_turns`、`dream_interval_hours`、全局 `router` 开关与模型/超时参数）与 `doctor` 健康状态一眼查看。

##### (2) 主聊天区：原子对话流
- **顶部空间信息栏**：
  - 当前空间名与物理路径（点击复制或 Finder 打开）、所属 `Project` 快捷切换；
  - 驻场 `Roster` 胶囊条：展示每个 Bot 及当前模型摘要，支持一键 `+ 添加 Bot` / 移除成员（实时热切换单聊 ↔ 群聊，不重置活会话）；
  - `Smart Router` 快捷开关（群聊态展示当前 `router:on` / `broadcast`，点击快速启停）；
  - 快捷操作菜单：`/new`（新话题）、`/reset`（重置并保留近期交接）、`/compact`（压缩会话）、`/dream`（立即做梦）、打开右侧抽屉（记忆 / 上下文透视）。
- **消息流渲染**：
  - 按 `#seq` 顺序展示对话，首屏加载最近 N 条，向上滚动按 `#seq` 范围无缝加载更早历史，支持空间内按关键词搜索历史消息；
  - 单聊态隐藏冗余箭头，群聊态清晰展示 `from → to`（含 `all` 标识）与 `#seq` / 时间戳；
  - 完整 Markdown 渲染（标题、列表、表格、代码语法高亮与一键复制、本地文件链接点击在系统默认程序/Finder 中打开）；
  - 附件内联展示（图片缩略图 + 点击灯箱放大、音视频播放器、其他文件卡片与大小）；
  - 实时活动反馈：展示 `routing…`（开启 debug 可看耗时与选人/降级原因）、各 Bot 流式输出、工具 `activity` 实时状态、`queued` 排队数、`dreaming…`、`turn_error` 明确错误提示；
  - `memory_changed` 彩色 diff 卡片：内联展示 Bot 刚更新的记忆文件路径与增删行，点击直接打开右侧记忆编辑器定位该文件。
- **底部输入区**：
  - 自适应多行输入框：`Enter` 发送，`Shift+Enter` 换行，严格处理中文输入法（IME `isComposing`）防误发送；
  - 输入 `@` 弹出当前房间 Roster + `@all` 自动补全菜单（支持键盘上下选择与 Tab/Enter 确认）；
  - 媒体附件：支持拖拽本地文件进入窗口、剪贴板粘贴截图/图片、点击附件按钮选择文件，发送前显示待发附件预览条并可移除，发送后统一托管至 `spaces/<id>/media/`；
  - 人类最高优先控制：
    - 标准发送；
    - **插话打断发送（等价 `/now`）**：Bot 忙碌时提供明显按钮/快捷键，立即打断目标并接力；
    - **停止按钮（等价 `/stop`）**：一键全局中止或点击单个忙碌 Bot 的停止图标定向中止。

##### (3) 右侧可收起抽屉：记忆资产 & 上下文透视
- **Tab 1 · 记忆与资产（纯文本直读直写）**：
  - 分组列出与当前空间相关的全部纯文本真相文件：`USER.md`、当前 Roster 各 Bot 的 `SOUL.md` / `taste.md`（及 `skills/` 只读索引）、所属 Project 的 `project.md` / `decisions/*.md` / `memory/*.md`；
  - 支持直接编辑并原子保存回磁盘（写回后下次对话自然走温续跑 `[Context updated]` / `[Project memory updated]` 提示，零私有副本）；
  - 支持外部编辑器修改后自动刷新视图（有未保存编辑时提示冲突而非静默覆盖）。
- **Tab 2 · 上下文透视（等价 `/explain`）**：
  - 选择当前空间内任意 Bot（并可选填草稿文本），一键预览 `TurnPlan`：
    - 展示运行模式（`cold-start` / `handoff` / `warm-resume`）与原因；
    - 可视化展示各 Context Section 的来源路径、字节数、估算 token 占比；
    - 可展开查看完整装配后的 `systemContext` 与 `prompt`。

##### (4) 跨进程同步与桌面原生细节
- **与 TUI 实时双向同步**：
  - 服务端监听活跃空间的 `chat.jsonl` 及 `roster.toml` / `space.toml` / `config.toml` / `sessions.toml` 变更：用户在终端 TUI 里发的消息、Bot 在 TUI 里的回复、或命令行改的配置，桌面端无需刷新即可实时出现；
  - 桌面端与 TUI 同时对同一空间的同一 Bot 发起请求时，共用现有 `.turn-<bot>.lock` 跨进程互斥与 `.send-*` 打断通知机制，绝不损坏会话。
- **桌面原生细节**：
  - 窗口在后台/失焦时，Bot 回复完成或轮次报错可发送 macOS 系统通知（点击通知自动拉起窗口并定位到对应空间）；
  - 主菜单提供标准 macOS 编辑/视图/窗口快捷键，支持 `Cmd+K` 快速切换空间。

#### 4.3 首版明确不做（Non-Goals）
- 不做可视化工作流 / DAG 编排器；
- 不做内置终端模拟器或完整代码 IDE 编辑器；
- 不做云端账号、远端托管、多设备云同步；
- 不做公网暴露（本地引擎严格绑定 `127.0.0.1` + Token）；
- 不做自动更新分发与苹果公证签名（首版支持本地开发启动与本地打 `.app` 包运行）；
- 首版以 **macOS** 为验收基准，Windows / Linux 兼容打包留待后续版本。

#### 4.4 验收标准（DoD）
- `desktop/` 可独立安装启动，不干扰根目录 `pnpm typecheck`、`pnpm e2e` 与 `yaji self-reload`。
- Electron + Playwright 自动化 E2E 跑通以下完整链路（复用 `harness-scripted` 秒级执行）：
  1. 启动桌面端进入茶室与打开新目录空间，多空间切换与按 Project 分组正常；
  2. 单聊与群聊流式回复、Markdown 渲染、拖图/传附件、`/now` 打断、`/stop` 中止、`/new` 换题、`memory_changed` diff 卡片显示正常；
  3. 修改 Roster / Smart Router / 全局 Harness 后实时落盘至 `YAJI_HOME` 且重启桌面端状态完全还原（证明零 UI 私有状态）；
  4. 右侧抽屉编辑 `taste.md` / `project.md` 写回磁盘，且 `/explain` 透视面板准确显示装配模式与上下文分片；
  5. 同一空间并行通过 CLI `yaji send` 写入消息，桌面端实时同步展示；
  6. 关闭桌面应用后，本地引擎与 ACP 子进程 100% 干净退出，无残留进程。
- 真实 Harness（Codex / AGY ACP / Pi）在桌面端手工验收闭环通过。

---

## 5. 待确认后的执行顺序

PRD 确认无异议后，按如下顺序逐项推进与验证：

1. **Stage 1.1（R4）**：修正智能模式与单聊模式 `@` 纠错提示及相关文案 + E2E；
2. **Stage 1.2（R2）**：重构 `envelopeReader` / `parseBotEnvelope` 为 `[[to: ...]]` 强定界协议 + 修复 ACP/Pi/AGY 工具调用分段 + 更新 `context.ts` 提示词 + 离线/活体 E2E；
3. **Stage 1.3（R3）**：改造 `surface-repl.ts` 为底部固定输入区 + 稳定状态栏（保留原生滚动与选字复制）+ 真 OS PTY E2E 与终端实测；
4. **Stage 1 收口自举**：通过全量 `pnpm typecheck && pnpm e2e`，合入验证；
5. **Stage 2（R1）**：设计并实现本地 Yaji HTTP/WS API 服务 → 搭建 `desktop/` Electron + 前端工作台 MVP → 跨进程同步与记忆/`/explain` 抽屉 → Playwright Electron 真窗口 E2E 与真机体验验收。
