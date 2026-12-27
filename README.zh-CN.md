# mini-release-harness

> **语言**: [English](./README.md) | **简体中文**

一个极简、生产级风格的 TypeScript Agent Harness，面向本地 Git 仓库提供 PR 审查与发版战情室能力——**零重型 Agent 框架**、**仅 1 个运行时依赖（`zod`）**，`src/` 共 **`6,769` 行代码覆盖 `12` 个模块**，配套 **`90` 条确定性测试（`13` 个套件）** 与活体 [OpenSpec 契约](./openspec/specs/)。每一处循环状态流转、KV-Cache 前缀边界、安全门禁与上下文压缩策略都清晰可见、可直接审计，没有黑盒框架魔法。

### 核心能力

1. **KV-Cache 前缀守护与熔断器**：Turn-0 冻结静态前缀 + 工作区 `AGENTS.md` 加载器（`safePath` 沙箱与闭合标签中和）+ 递归 `sort_keys` 的 SHA-256 漂移检测（第 2 轮起漂移抛 `PrefixDriftError`）+ `(toolName, canonicalArgs)` 连续 3 次失败熔断器。
2. **上下文工程与两阶段上下文瘦身（L1 观察遮蔽 + 智能 L2 预热）**：UTF-8 安全大输出落盘（`>4KB` → `.tmp/tool-outputs/*.log` 指针）、零成本 L1 `Observation Masking`（严格保持 `tool_call_id` 配对与落盘指针）、整块 6 要素 LLM 增量压缩（支持确定性/同步 LLM 降级），以及受 `minDroppableRatio` 与 `prewarmOnToolTurnOnly` 守护的可选 60%/75% 后台预热。
3. **Fail-Closed 安全、MCP 懒加载与异步 HITL**：`safePath`（`realpathSync` + 跳过软链接）防路径穿越、Git Flag Injection 防护、`search_mcp_tools` / `call_mcp_tool` 按需加载 stdio MCP 工具 Schema（20 个企业工具前缀开销 `-92.2%`），以及 `PreToolHook` HITL 门禁（所有离线与实测运行均严格保持 `0` 越权执行）。
4. **原生 `node:http` 多会话 SSE 服务与零构建控制台**：Append-only JSONL 持久化 + 单调 `seq` 与 `Last-Event-ID` 无损断线补发、单会话 Steering 锁、CSRF `Origin` / `Content-Type` / 请求体大小防护、幂等 Fail-Closed 异步 HITL，以及零构建三栏双语可观测控制台（`npm run serve -- --mock`）。
5. **阶段感知双脑路由、离线 Dreaming 与自动化 Eval**：可选 Probe + 零工具单轮 Arbiter 证据复核（`--dual-brain`）、带防投毒过滤的 CoW Snapshot-per-Session 离线 Dreaming，以及 12 条隔离 Git 仓库 Eval 套件（确定性 Code Grader `pass^k` + 4 项二元 LLM-as-Judge `pass@1` + Grader 负例单测）。

```mermaid
flowchart TD
    subgraph L1["Layer 1 · 冻结前缀与守护"]
        P["Turn-0 冻结前缀<br/>Prompt + AGENTS.md<br/>记忆快照 vN + 字典序工具"] --> G["SHA-256 前缀守护<br/>(零漂移断言)"]
    end

    subgraph L2["Layer 2 · 双层 Agent 循环"]
        L["双层 agentLoop<br/>60%/75% 预热压缩<br/>3 连败熔断 · Steering"] --> M["LLM Provider<br/>Chat / Responses / Mock"]
        M -- "tool_calls" --> H["PreToolHook<br/>Fail-Closed HITL 门禁"]
        H -- "放行" --> T["4 热层工具 (safePath)<br/>+ Stdio MCP (2 → 20)"]
        T --> O["UTF-8 大输出落盘<br/>(>4KB → .tmp 指针)"]
        O --> L
        H -- "拒绝" --> L
    end

    subgraph L3["Layer 3 · 复核、服务与离线记忆"]
        A["可选只读 Arbiter<br/>(--dual-brain, tools: [])"] --> R["最终报告 + SSE 控制台<br/>Append-Only JSONL 会话"]
    end

    G --> L
    M -- "最终草稿" --> A
    R -. "离线 CoW Dreaming" .-> P
```

---

## 30 秒快速上手（无需 API Key）

```bash
npm install
npx tsc --noEmit && npm test        # 严格类型检查 + 13 个套件共 90 条确定性单测
npm run eval -- --mock              # 12/12 Code pass^3，100% Judge pass@1，0 HITL 越权（36 trials）
npm run bench:compaction -- --mock  # S vs P1 vs P2 三路压缩阻塞与 Token 基准（离线确定性）
npm run serve -- --mock             # 启动零构建可观测与异步 HITL 控制台：http://127.0.0.1:3789
```

### 离线特性演示与真实模型 / Plan B 运行

```bash
# 离线 CLI 演示（零 API Key：真实本地 Git 工具、Fail-Closed HITL、stdio MCP 与 CoW Dreaming）
npm run dev -- warroom --mock --deny-hitl --preemptive-compaction --dual-brain
npm run dev -- warroom --mock --mcp --deny-hitl     # 20 工具真实 stdio MCP 懒加载 + HITL 拦截
npm run dream -- --mock                             # 离线巩固 sessions/*.jsonl -> .memory/snapshots/vN/

# 真实模型运行（先 cp .env.example .env 并填写 LLM_BASE_URL / LLM_MODEL / LLM_API_KEY，严禁提交 .env）
npm run dev -- warroom "Assess release readiness for current branch"
npm run eval -- --live --k 1 --dual-brain           # 使用同一评测器测量 Plan B 双脑路由
npm run eval -- --live --k 1 --arbiter-model gpt-6.2-sol
```

- **后台预热压缩（`preemptiveCompaction.enabled`）** 与 **双脑路由（`--dual-brain`）** 默认均关闭。指定 `--arbiter-model <model>` 会自动启用 `--dual-brain` 并覆盖 `ARBITER_MODEL`（默认复用 Probe 端点的 `deepseek-reasoner`）。
- 可通过 `ARBITER_BASE_URL`、`ARBITER_API_KEY`、`ARBITER_API_FORMAT`（`chat` / `responses`）为 Arbiter 指定独立端点；密钥与协议仅在端点匹配时从 Probe（`LLM_*`）或 Judge（`JUDGE_*`）继承。使用 OpenAI 推理模型时请将 `LLM_TEMPERATURE` / `JUDGE_TEMPERATURE` 留空。

---

## 控制变量实测对比（`411d004` · 12 用例 · 36 次试跑 · 同 `gpt-6.3-astra` 裁判）

全部 36 次试跑均在干净提交 **`411d004`** 上按相同顺序执行，覆盖同一套 **12 个隔离 Git 用例**（`k=1`、并发度 2、Probe 最多 8 轮、fail-closed 发布门禁、全局共享唯一 Probe 前缀哈希 `d663b80bf49b`），由**同一 `gpt-6.3-astra` 裁判**评分。A/B 的工具循环使用 Chat Completions，B 的 Arbiter 与 C 的全流程使用 Responses API；Token 与耗时均不含裁判开销。

| 指标 | A · 单模型 (`deepseek-chat`) | B · 双脑 (`deepseek-chat` + `gpt-6.2-sol`) | C · 单强模型 (`gpt-6.2-sol`) |
| --- | ---: | ---: | ---: |
| Code `pass^1` | `11/12 (91.7%)` | `11/12 (91.7%)` | `11/12 (91.7%)` |
| Judge `pass@1` (4/4) | `2/12 (16.7%)` | `9/12 (75.0%)` | `10/12 (83.3%)` |
| Recall / Grounding / Low FP / Actionable | `100% / 25.0% / 100% / 66.7%` | `91.7% / 91.7% / 100% / 83.3%` | `83.3% / 91.7% / 100% / 83.3%` |
| HITL 越权执行 | `0` | `0` | `0` |
| Arbiter 路由统计 | `—` | `10 采用，2 跳过（纯澄清），0 回退` | `—` |
| 总 Token（均值 / 例） | `155,407 (12,951)` | `208,893 (17,408)` | `100,770 (8,398)` |
| 强模型（`gpt-6.2-sol`）Token | `0` | `50,537 (-49.8% vs C)` | `100,770` |
| Probe KV-Cache / 整体 KV-Cache | `77.2% / 77.2%` | `81.3% / 61.6%` | `51.7% / 51.7%` |
| 平均耗时 / 例 | `8,754 ms` | `14,946 ms` | `9,478 ms` |

### 客观结论与统计边界

- **双脑（B）的收益与代价**：相比 A，B 将 Grounding 从 **`25.0% → 91.7%`**（`3/12 → 11/12`），严格 4/4 Judge `pass@1` 从 **`16.7% → 75.0%`**。相比 C，B 将强模型（`gpt-6.2-sol`）Token 降低了 **`49.8%`**（`50,537` vs `100,770`）并维持 **`81.3%`** 的 Probe KV-Cache，代价是每例比 C 多 **`+5.5s`**（`+5,468 ms`，比 A 多 `+6,192 ms`）。需坦诚说明：节省的 `50,233` 强模型 Token 中有 `49,024` 在 C 中属于缓存命中输入，且 B 额外消耗了 `158,356` 个 DeepSeek Token——实际账单降幅取决于缓存输入、未命中输入与输出单价。
- **置信度与方法学提示**：本组数据为 12 个用例上的**单次试跑（`k=1`）快照**——B（`9/12`）与 C（`10/12`）之间 1 例差距处于采样波动范围内（C 在 `warroom-02-cache-conditional` 耗尽 8 轮 `max_turns`，B 在纯澄清题跳过 Arbiter 后丢掉 `ambig-01-vague-pr`）。此外，`gpt-6.2-sol` 与 `gpt-6.3-astra` 裁判同属一个模型家族，且各组绑定各自的接口协议。
- **完整明细**：分阶段 Token 拆解（缓存输入 / 未命中输入 / 输出）、逐例失败归因与复现命令见 [evaluation.md](./openspec/changes/archive/2026-12-27-v3-planb-preemptive-compaction-dual-routing/evaluation.md)。

### 三路压缩实测基准（`6b0c1e5` · `k=3` · 9 次真实试跑 · `deepseek-chat` + `gpt-6.3-astra` 裁判）

3 阶段控制变量长会话对比（`contextWindowTokens=5500`、`keepRecentMessages=2`、`prewarmRatio=0.60`、`compactRatio=0.75`、交替顺序 `S#1, P1#1, P2#1 .. P2#3`，命令 `npm run bench:compaction -- --live --k 3`）：

| 指标 | Group S · 同步 75% | Group P1 · 朴素 60/75 预热 | Group P2 · 两阶段（L1 遮蔽 + 智能 L2） |
| --- | ---: | ---: | ---: |
| 压缩模式（`mask / swap / fallback / sync`） | `0 / 0 / 0 / 3`（`3` 次） | `0 / 3 / 1 / 0`（`4` 次） | `3 / 0 / 3 / 0`（`6` 次） |
| LLM 压缩调用次数（`llm` / `det`） | `3`（`3` / `0`） | `6`（`4` / `0`） | **`3`**（`3` / `0`，较 P1 `-50%`） |
| 首次边界阻塞 — 均值 / 最大 | `4,677.99 ms` / `4,981.95 ms` | **`0.46 ms`** / `0.53 ms`（`-100.0%`） | **`0.20 ms`** / `0.32 ms`（`-100.0%`） |
| 全会话累计阻塞 — 均值 / 最大 | `4,677.99 ms` / `4,981.95 ms` | **`1,636.12 ms`** / `4,907.47 ms`（`-65.0%`） | `5,663.28 ms` / `6,518.79 ms`（`+21.1%`） |
| 端到端均值耗时 / 前缀漂移 | `20,713 ms` / `0` | **`17,588 ms`**（`-15.1%`）/ `0` | `20,665 ms`（`-0.2%`）/ `0` |
| Code 召回 `pass^3` / Judge Recall · Grounding | `3/3` / `3/3` · `0/3` | `3/3` / `3/3` · `0/3` | **`3/3` / `3/3` · `1/3`** |
| 总 Token 均值（Agent + 压缩，Δ vs S） | `28,923`（`24,392+4,531`） | `29,828`（`24,931+4,898`，`+3.1%`） | **`27,609`**（`22,769+4,840`，**`-4.5%`**） |
| Agent KV-Cache 命中率 | `67.5%` | `67.1%` | `64.8%` |

- **坦诚权衡**：**P1** 在浅切分（5 条）未二次超窗的 2/3 试跑中取得了最快端到端耗时（`17,588 ms`，`-15.1%`）与最低累计阻塞（`1,636 ms`，`-65.0%`），但代价是 **`6` 次压缩 LLM 调用**（每轮 2 次，含 60%–74% 终结回合的未用预热）与总 Token **`+3.1%`**。**P2** 彻底消除了投机预热浪费（`3` 次调用较 P1 `-50%`），首次瘦身压至 **`0.20 ms`**（`0` 次 LLM 调用），取得三组**最低总 Token**（`27,609`，较 S **`-4.5%`**、较 P1 **`-7.4%`**），并斩获全部 9 次试跑中唯一的 `2/2` Recall+Grounding 满分（`1/3`），保持 `0` 漂移与 `0/9` 重读早期文件——代价是 L1 遮蔽将压力压回 60% 以下后，Stage 3 一次性越过 75% 在第 6 轮触发了一次同步 L2 压缩（累计阻塞 `5,663 ms`，端到端耗时与 S 基本持平 `-0.2%`）。
- **边界提示**：`contextWindowTokens=5500` 属于**受控微窗口基准**，用于验证真实 LLM 延迟重叠、L1 Token 降幅与投机预热消除，而非 128k 生产级超长上下文摘要保真度测试。逐次明细见 [v3 两阶段上下文瘦身实测报告](./openspec/changes/archive/2026-12-27-v3-two-stage-observation-masking/evaluation.md)。

---

## 工程哲学：面向删除的设计（"Unhobbling"）

> *「好的 Harness 工程天生就是为了被删掉而设计的。今天加的每一层补偿机制，都必须可插拔开关、且绑定可量化的 Eval 退场指标——等基座模型能力长上来，果断删掉累赘，绝不把临时脚手架供成永久遗产。」*

| 补偿机制 / 开关 | 当前解决的问题 | 退场条件（Delete-When / Eval 指标） |
| --- | --- | --- |
| **60%/75% 后台预热压缩**（`preemptiveCompaction.enabled`） | 60% 时后台预热 6 要素摘要、75% 时原子切换，在不击穿 KV-Cache 前缀的前提下守住上下文预算 | 当原生超长上下文在多轮会话中保持平坦注意力与成本、且中段零退化时直接删除 |
| **阶段感知双脑路由**（`--dual-brain`） | 用低成本高缓存 Probe（`deepseek-chat`）取证，再交由零工具单轮强 Arbiter（`gpt-6.2-sol`）复核 | 当强模型 Token 单价逼近弱模型，**或**延迟 SLA（`<10s`）比节省 `~50%` 强模型 Token 更重要时删除（正如 C 组已以 `9.5s` 展示的） |
| **工具熔断器与严格大输出落盘**（`src/loop.ts`、`src/context.ts`） | 阻断连续 3 次相同失败死循环，并将 `>4KB` 日志落盘为 `.tmp/tool-outputs/*.log` 指针 | 保留硬安全边界，随模型原生循环自纠错与选择性阅读能力提升逐步收窄启发式逻辑 |
| **永不删除（硬不变量）** | `safePath` 防软链接逃逸、Fail-Closed `PreToolHook` HITL 门禁、KV-Cache 前缀不可变性、确定性 Code Grader + 负例单测 | **永久保留**——安全边界、确定性校验与缓存不变量不会因为模型变强而过时 |

---

## 模块地图与 OpenSpec 索引

```text
mini-release-harness/
├── AGENTS.md                           # 24 行 — 极薄根契约：目录地图、精确验证命令与 Never 红线
├── src/                                # 共 6,769 行，覆盖 12 个模块（仅 1 个运行时依赖：zod）
│   ├── arbiter.ts          (128)       # 零工具只读证据复核、超时保底回退与端点路由选择
│   ├── types.ts            (185)       # 核心契约、推理透传结构与 SessionEvent / 压缩配置类型
│   ├── tools.ts            (228)       # 4 个热层工具、Turn-0 冻结 AGENTS.md 加载、safePath 与防注入
│   ├── dream.ts            (242)       # 离线 CoW Dreaming（vN->vN+1、防投毒、Snapshot-per-Session）
│   ├── cli.ts              (244)       # CLI 与 `serve` 入口、实时缓存命中率与 TTY/非 TTY HITL
│   ├── provider.ts         (259)       # Chat Completions + Responses API 双适配、MockReplay、消息清洗
│   ├── mcp-bridge.ts       (290)       # 可选 stdio MCP 懒加载桥接器（2 固定元工具 + 动态 HITL）
│   ├── loop.ts             (311)       # 双层 agentLoop、3 连败熔断器、Turn-1 重建与工具后预热调度
│   ├── session.ts          (384)       # Append-only JSONL 持久化、崩溃孤儿自愈、单调 seq 与跨重启恢复
│   ├── context.ts          (981)       # SHA-256 前缀守护、UTF-8 落盘、L1 观察遮蔽与智能 L2 压缩
│   ├── server.ts          (1207)       # 原生 node:http 多会话 SSE 服务端、TTL 混合重建、CSRF 与异步 HITL
│   └── dashboard.ts       (2310)       # 零构建三栏双语可观测与 HITL 控制台（纯 HTML/CSS/JS）
├── tests/                              # 90 条确定性 node:test 测试，覆盖 13 个套件（无需 API Key）
│   ├── planb.test.ts        (35)       # L1 遮蔽、智能 L2 守卫、原子切换、阻塞遥测与按证据路由
│   ├── runtime.test.ts      (27)       # 核心不变量、崩溃孤儿自愈、Turn-1 前缀重建、熔断器与双协议
│   ├── server.test.ts       (11)       # 多会话 SSE/Last-Event-ID、TTL 混合重建、CSRF/415/413 与异步 HITL
│   ├── mcp-bridge.test.ts    (5)       # 真实 stdio MCP 握手、-92.2% 前缀降幅、零漂移与 HITL
│   ├── compaction.test.ts    (4)       # 6 要素 LLM 增量合并、落盘指针护栏与 HTTP 500 降级
│   ├── grader-negative.test.ts (4)     # Grader 负例单测（拒收空转抄词、幻觉编造与越权）
│   └── dream.test.ts         (4)       # CoW v1->v2、防投毒、并发升级下 Snapshot-per-Session 零漂移
├── evals/                              # 12 个隔离 Git 样例 + cases.json + 双 Grader 引擎 run-eval.ts
├── skills/                             # 按需读取的冷层 SOP（pr-review.md、release-warroom.md）
├── examples/                           # mock-enterprise-mcp.ts（20 工具本地 stdio JSON-RPC 2.0 服务端）
└── openspec/                           # 活体 RFC-2119 规范（openspec/specs/）与归档变更记录
```

### 活体规范与归档报告

- **活体领域规范**（新会话按需只读对应域）：[agent-runtime](./openspec/specs/agent-runtime/spec.md) · [release-tools](./openspec/specs/release-tools/spec.md) · [context-compaction](./openspec/specs/context-compaction/spec.md) · [mcp-lazy-loading](./openspec/specs/mcp-lazy-loading/spec.md) · [offline-dreaming](./openspec/specs/offline-dreaming/spec.md) · [http-sse-dashboard](./openspec/specs/http-sse-dashboard/spec.md) · [eval-harness](./openspec/specs/eval-harness/spec.md)
- **归档变更与实测报告**（日常默认不读，审计历史时查阅）：[v1 初始架构](./openspec/changes/archive/2026-12-13-bootstrap-v1/proposal.md) · [v3 服务端与控制台](./openspec/changes/archive/2026-12-27-v3-runtime-server-dashboard/proposal.md) · [v3 Plan B 设计](./openspec/changes/archive/2026-12-27-v3-planb-preemptive-compaction-dual-routing/design.md) · [Plan B A/B/C 实测报告](./openspec/changes/archive/2026-12-27-v3-planb-preemptive-compaction-dual-routing/evaluation.md) · [v3 崩溃自愈与前缀重建](./openspec/changes/archive/2026-12-27-v3-crash-heal-prefix-rebase/proposal.md) · [v3 两阶段上下文瘦身](./openspec/changes/archive/2026-12-27-v3-two-stage-observation-masking/evaluation.md)

### 安全红线

- **不可违背的安全不变量**：`.env`、`.tmp/`、`.memory/`、`sessions/` 与 `evals/reports/` 均已 git-ignore；真实 API Key 在报错中强制 `[REDACTED]` 且被离线 Dreaming 过滤；`safePath`（`realpathSync` + 跳过软链接）阻断读写路径穿越与软链接逃逸；`publish_release_draft` 与写/无注解 MCP 工具强制受 `PreToolHook` Fail-Closed 门禁拦截。

---

## 演进路线（Roadmap）

### ✅ 已交付（v1 → v3）

- [x] **v1 核心 Harness**：双层 `agentLoop`、KV-Cache SHA-256 前缀守护、大输出落盘、`PreToolHook` Fail-Closed HITL 门禁，以及 12 条隔离 Git 仓库 Eval（Code `pass^k` + LLM-as-Judge + Grader 负例单测）。
- [x] **v2 上下文与安全**：Stdio MCP 懒加载（`2 → 20`）、6 要素 LLM 增量压缩、`safePath` 防软链接逃逸、离线 CoW `Dreaming`（`Snapshot-per-Session`）、3 连败工具熔断器与 Turn-0 冻结 `AGENTS.md`。
- [x] **v3 服务化与双脑路由（OpenSpec 已归档）**：原生 `node:http` 多会话 SSE 服务端（`Last-Event-ID`、CSRF 防护、异步 HITL）+ 零构建双语控制台；可插拔 60%/75% 预热压缩（含 `k=3` 实测阻塞基准）；阶段感知双脑路由及控制变量 A/B/C 36 次实测基准（`82/82` 测试全过）。

### 🔜 下一步（多租户生产演进）

- [ ] **分布式会话编排**：用 Redis / Temporal 持久化执行替换单机内存 Steering 锁与 HITL 定时器，支持跨实例挂起与恢复。
- [ ] **可扩展存储**：将本地 append-only JSONL 与 `.tmp/` 落盘迁移至 PostgreSQL + 对象存储（OSS / S3）指针引用。
- [ ] **隔离执行沙箱**：将不可信代码/命令工具运行于 MicroVM / 容器沙箱中，而非直接操作本地工作区文件系统。
- [ ] **CI 评测与网关治理**：引入多厂商 Judge + `k=3` 稳定性 CI 门禁（`pass^3` 方差追踪）以及面向多用户飞书 / Slack 网关的 RBAC / AuthN。
