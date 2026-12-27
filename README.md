# Yaji（雅集）

> **Chat-native orchestration for evolving specialist Bots across directories and long-lived Projects, powered by your existing CLI / ACP coding agents.**
>
> 雅集：以持续对话为原子，把「跨项目进化的专家 Bot」与「目录现场 / 薄壳项目记忆」正交解耦，统一编排你本机现有的 Coding Agents（Codex、Pi、AGY 等），零固定流程、零 API 中转、全纯文本协议。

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

- **对话为原子，反一切固定流程**：不设僵硬状态机；由目录内 Bot 数量自动切换**单聊**（1 个 Bot，零 `@` 零仪式直聊）与**群聊**（2+ Bot，开头 `@` 点名 / 无 `@` 群发 + Bot 显式 `to:` 信封寻址），随时 `/roster add` / `/roster rm` 热切换不重置活会话。
- **单目录单活会话 + `#seq` 按需回溯**：每个 Bot 在每个目录维护一个真实底层会话，跨 `reset` 或切换底层 Harness（如 `codex → agy`）自动触发**有锚点热交接**；错过的消息凭 `#seq` 跳号按需 `yaji history --from A --to B` 回溯。
- **双轴纯文本记忆 + 定时“做梦”**：`User / Bot(taste) / Project / Chat Log` 四层分界、零黑盒向量库；支持 `confirm / notify（默认）/ silent` 三档自治写入，以及不污染活会话的 `yaji dream` 定期记忆梳理。
- **极简微内核 + 插件化 + 安全热更新**：Node 24 原生直跑 TypeScript，运行期仅 1 个依赖（`smol-toml`）；自带不可变快照预检、Drain 平滑重启与启动崩溃自动回滚（`yaji self-reload`）。

---

## 5 分钟快速上手

前提：Node.js 24+、`pnpm`，以及本机已登录至少 1 个支持的 CLI（`codex`、`pi`、`agy`）。

```bash
git clone https://github.com/EurekaKK/Yaji.git
cd Yaji
pnpm install

# 安装正式版（~/.local/bin/yaji + ~/.yaji/）
node src/cli.ts install-bin

# 如果是在开发/自举阶段，请装到完全隔离的开发通道（不碰 ~/.local/bin 与 ~/.yaji/）：
pnpm dev:install            # 安装到 ~/.yaji-dev/bin/yaji-dev，数据隔离在 ~/.yaji-dev/
~/.yaji-dev/bin/yaji-dev chat   # 或仓库内直接 pnpm dev -- chat（顶部显示 雅集 [dev]）
```

在任意代码目录创建两个异构 Bot 并立刻开聊：

```bash
# 1. 创建两个专家 Bot（全局唯一 harness 配置，跨目录复用）
yaji bot create astra --adapter codex --model gpt-6.3-astra --effort medium \
  --soul "务实的后端与系统编码专家，回答简短直接。"
yaji bot create neon  --adapter agy   --model gemini-4-neon  --effort high \
  --soul "犀利的架构评审专家，直指边界问题与隐含假设。"

# 2. 拉进当前目录并开始群聊
yaji roster set astra neon
yaji chat
```

进入 `yaji chat` 后：
- 直接打字 → 群发给房间内所有 Bot（并发回复，无关者静默 `NO_REPLY`）
- `@astra 看看这个实现` → 只点名 `astra`（仅解析开头 `@`，支持中文逗号/冒号/顿号，句中代码 `@decorator` 不误触发）
- 行首 `@` 和 `/` 可用 Tab 补全。支持 bracketed paste 的终端可一次粘贴多行，按 Enter 整段发送。手动换行用行尾 `\` 加 Enter。
- 状态行显示各 Bot 的工具活动和回复预览。人类消息原样回显，Bot 回复与历史回放支持 Markdown。支持 OSC 8 的终端可点击文件名和网页标签，实际跳转由终端和系统处理。设置 `NO_COLOR` 可关闭样式与超链接，`chat.jsonl` 保留原文。
- `/attach ./screenshot.png @neon 看看排版` → 媒体落盘至 `media/`，轻量引用进 `chat.jsonl`
- `/explain astra` → 透明查看上下文装配明细、体量与热交接状态
- `/dream astra` → 让 Bot 独立梳理整合 `taste.md`（不污染当前目录活会话）
- `/roster add <bot>` / `/roster rm <bot>` → 随时在 1v1 单聊与多 Bot 群聊间热切换，不重置活会话
- `/reset`、`/compact`、`/history`、`/debug`、`/bots`、`Ctrl+C`（打断正在思考的 Bot，不退出聊天）

---

## 常用命令与自举验证

```bash
# 全局只读巡检，不创建当前目录的空间
yaji space list
yaji bot show astra
yaji project list
yaji project show <id>

# 完整类型检查 + 8 条可视化端到端验证（含终端粘贴、Markdown、活动预览和并发失败）
pnpm typecheck && pnpm e2e

# 真实本机 CLI 活体端到端验证（codex + pi + agy）
pnpm e2e:live

# 改完 Yaji 源码后模型自主预检并热更新（预检失败不切换，启动崩溃自动回滚 prev）
yaji self-reload
```

---

## 文档

- **[PRODUCT_INVARIANTS.md](./PRODUCT_INVARIANTS.md)** — 核心宪法（Hard Invariants）与设计准则（Guiding Principles）
- **[docs/ARCHITECTURE.md](./docs/ARCHITECTURE.md)** — 纯文本协议 Schema、微内核与插件接口、热更新与做梦设计

## Status

`v0.1 — Core Microkernel, Real CLI Adapters (codex / pi / agy), Interactive Chat, Self-Reload Supervisor & Dreaming Ready`
