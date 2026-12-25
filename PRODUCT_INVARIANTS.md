# Product Invariants（核心不变产品原则）

> 本文档是本项目的最高产品宪法。技术栈、命令名、UI 形态、适配器实现都可以演进，但以下核心范式与边界不得随意动摇；任何需要打破其中某一条的改动，都必须先显式讨论并修订本文档。

---

## 一句话定位（North Star）

把**「人（跨项目持续进化的专家 Bot）」**与**「事（长期沉淀的项目与短期交付迭代）」**正交解耦，在 ACP / CLI 基座上统一编排现有 Coding Agents（Codex、Claude Code、AGY、Pi 等）：

- **项目沉淀事实与进程**，换 Bot 不丢上下文；
- **Bot 沉淀品味与价值观**，换项目不失忆；
- **多 Bot 在项目内协同推进**，发挥视角隔离与多模型异构红利。

---

## 七条核心不变原则（Invariants）

### 1. Bot × Project 多对多正交解耦（M:N Orthogonality）
- **Bot 是独立的一等公民**：拥有自己的目录与终身演化周期（`SOUL`、跨项目品味/价值观、技能、默认底层 Agent 配置），不隶属于任何单一仓库。
- **Project 是独立的一等公民**：对应一个软件、多仓库集合或业务域，拥有自己的目录与长期沉淀（架构事实、仓库映射、ADR 决策、领域共识）。
- **任意绑定**：一个 Project 可绑定 `0 / 1 / N` 个 Bot（如 方案 Bot、编码 Bot、自测 Bot）；一个 Bot 可同时赋能 `1..M` 个 Project。

### 2. 三层生命周期严格分离（Bot / Project / Run）
绝不把「长期项目」和「单次需求迭代」揉进同一个平面目录：

| 层级 | 生命周期 | 承载内容 | 变更方式 |
| --- | --- | --- | --- |
| **Bot** | 终身（跨项目） | 角色身份（`SOUL`）、跨项目品味与价值观（`taste`）、方法论、默认 harness | 仅经复盘提纯 + 显式确认晋升 |
| **Project** | 长期（跨迭代） | 多仓库拓扑、系统架构、领域事实、长期决策（ADR）、默认 Bot 阵容 | 随关键迭代收尾归档更新 |
| **Run** | 短期（单次交付） | 单个需求/Bug 的工作区（worktree）、当前进度、临时工件与 Bot 间协作记录 | 执行期实时写入，结束后归档清理 |

### 3. 双轴写分离与带证据链的品味晋升（Write Separation & Evidence-Backed Distill）
- **执行期写隔离**：Bot 在执行 Run 期间**只写 Project / Run 级状态与工件**，禁止在干活中途随意往自身全局记忆写入项目特定细节，防止跨项目记忆污染。
- **异步提纯晋升（Distill）**：跨项目品味、价值观与红线共识必须通过收尾复盘（对比 Bot 原交付 vs 人类修正/拍板）提取为候选规则，附带**来源证据链（Run / Diff / 决策记录）**，经显式审批闸门后才能写入 Bot 的长期品味库。
- **短小锋利可衰减**：Bot 的品味库必须保持高密度、可读、可 diff、可裁剪，拒绝无限膨胀成黑盒流水账。

### 4. 工件驱动 + 有限轮对抗的多 Bot 协作（Artifact-First, Bounded Debate）
- **工件为唯一事实源**：同一 Project / Run 内多个 Bot 协同推进时，以共享工件（如 `spec.md`、代码 Diff、`verify-report.md`）作为交接与对齐锚点。
- **单一写者原则（Single Writer）**：同一阶段、同一工件只允许一个 Bot 拥有写权限（或运行在隔离 worktree 中），杜绝并发踩踏。
- **有边界的对话推进**：允许项目内多个 Bot 互相沟通、质询与打回返工，但必须受**最大轮次上限**与**人类升级拍板闸门**约束，拒绝无休止的自由群聊空转与 Token 表演。

### 5. 基座中立与异构原生（Harness-Agnostic & Heterogeneous by Design）
- **复用现有 Agent 生态**：通过 ACP 或标准 CLI 控制本机已有的 Agent（如 Codex、Claude Code、AGY、Pi 等），不自造模型 SDK、不要求用户把订阅换成中转 API Key。
- **异构协作是核心红利**：同一项目内的不同 Bot 可绑定不同的底层 Agent / 模型（例如编码 Bot 用 Codex，独立盲审/方案 Bot 用 AGY/Claude，评测自测 Bot 用 Pi），把**上下文隔离（破除确认偏误）+ 不同模型长板**转化为真实交付质量提升，而非形式主义拆角色。

### 6. 纯文本开放协议与透明上下文编译（Git-Native Protocol & Explainable Assembly）
- **文件即协议**：Bot、Project、Run 全部采用人类可读、Git 友好的纯文本目录结构（Markdown + 轻量 manifest），零黑盒数据库锁定，天然支持版本控制与社区分享/复用专家 Bot 配方。
- **上下文装配可解释**：每次唤醒底层 Agent 时，系统把 `Bot(SOUL + taste) + Project(facts + ADR) + Run(goal + artifacts)` 编译注入目标 harness；必须提供可观测/干跑能力（`explain` / `dry-run`），清楚展示注入了哪些片段、优先级与体量，拒绝黑盒 prompt 魔法。

### 7. 轻内核 + 可观测优先（Thin Core, Observable First）
- **内核极简稳固**：核心能力以轻量化 CLI / 本地运行时实现，确保协议清晰、适配器解耦、能第一时间用于**自举开发本项目自身（Dogfooding）**。
- **轻量可视化作为观测与审批面**：面向日常使用与开源体验，在内核之上提供轻量本地观测/审批界面（Project × Bot 绑定矩阵、Run 工件泳道、Distill 品味 diff 审批台），不做重型桌面客户端竞争。

---

## 明确的不做什么（Non-Goals）

1. **不做**重型 Electron/Tauri 全功能 IDE、终端模拟器或另一个全量桌面壳（不与 Orca / Cursor 拼前端体力活）。
2. **不做**自研大模型推理代理、API Key 聚合平台或强绑单一厂商的封闭生态。
3. **不把**“无约束多 Agent 自由群聊”当作核心卖点（协作必须落到工件、明确状态流转和有限轮次）。
4. **不做**不可审计的黑盒向量记忆池（Bot 品味与 Project 决策必须人类可读、可 diff、可一键否决）。
5. **不在** v0.1 铺开大而全的十几个适配器（先打透少数真实高频 CLI/ACP，保证接口干净可扩展）。

---

## 概念目录边界（Conceptual Layout）

> 具体文件名与字段格式在协议设计阶段定稿，以下只锁死三层职责边界：

```text
~/.<tool>/
  bots/
    <bot-id>/                  # 独立 Bot：跨项目终身演化
      SOUL.md                  # 角色定位、职责边界、工作方式
      taste.md                 # 经 Distill 确认的跨项目品味/价值观/红线（带证据索引）
      harness.toml             # 默认绑定的底层 CLI/ACP、模型与思考强度
      skills/                  # 该 Bot 专属技能

  projects/                    # 或放于项目根目录 .<tool>/
    <project-id>/              # 独立 Project：跨迭代长期沉淀
      project.md               # 软件目标、多仓库映射、系统架构
      roster.toml              # 绑定的 0/1/N 个 Bot 及各自角色覆盖
      decisions/               # 长期架构与业务决策（ADR）
      memory/                  # 项目级长期领域事实
      runs/
        <run-id>/              # 单次需求/任务迭代（短期工作区）
          goal.md              # 本次目标与验收标准
          artifacts/           # spec.md / diff / verify-report.md
          thread.jsonl         # 本次多 Bot 结构化协作与评审记录
          distill/             # 迭代结束生成的候选品味提纯提案
```

---

## 开源代表作验收标准（Definition of Done for v0.1）

1. **真实自举**：本项目自身的后续功能开发与评审，使用本工具绑定至少 2 个异构 Bot 跑通完整闭环。
2. **3 秒视觉钩子**：README 首页通过清晰架构图 + 短演示（GIF/视频）一眼讲清「Project × Bot 矩阵 + 异构工件接力 + Distill 跨项目品味进化」。
3. **5 分钟跑通**：任何装有 Codex / Claude Code / ACP Agent 的开发者，按 Quickstart 5 分钟内即可给自己的仓库挂上 2 个 Bot 并跑通一次 `run -> review -> distill`。
