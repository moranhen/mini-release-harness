# mini-release-harness

> **Language**: **English** | [简体中文](./README.zh-CN.md)

A minimal, production-style TypeScript Agent Harness for local Git PR review and release warrooms — built with **zero heavy frameworks** and **only 1 runtime dependency (`zod`)**, totaling **`6,952` lines across `12` modules** in `src/`, verified by **`93` deterministic tests across `13` suites** and governed by living [OpenSpec contracts](./openspec/specs/). Every loop transition, KV-cache boundary, security gate, and compaction policy is explicit, auditable, and designed to be read end-to-end without framework magic.

### Core Capabilities

1. **KV-Cache Prefix Guard & Circuit Breaker**: Frozen Turn-0 static prefix + workspace `AGENTS.md` loader (`safePath`-confined, closing-tag neutralized) + recursive `sort_keys` SHA-256 drift detection (`PrefixDriftError` from Turn 2+) + 3-consecutive-failure `(toolName, canonicalArgs)` circuit breaker.
2. **Context Engineering & Two-Stage Context Slimming (L1 Masking + Smart L2 Prewarm)**: UTF-8-safe large-output offloading (`>4KB` → `.tmp/tool-outputs/*.log` pointers), zero-cost L1 `Observation Masking` (preserves `tool_call_id` pairing & offload pointers), whole-block 6-element LLM iterative compaction with deterministic/sync-LLM fallback, and optional 60%/75% background prewarm guarded by `minDroppableRatio` & `prewarmOnToolTurnOnly`.
3. **Fail-Closed Security, MCP Lazy-Loading & Async HITL**: `safePath` (`realpathSync` + symlink skipping) traversal defense, Git Flag Injection guard, `search_mcp_tools` / `call_mcp_tool` on-demand stdio MCP schema loading (`-92.2%` prefix overhead across 20 tools), and `PreToolHook` HITL gating (`0` unauthorized executions across all offline & live runs).
4. **Native `node:http` Multi-Session SSE Server & Zero-Build Cockpit**: Append-only JSONL sessions with monotonic `seq` and `Last-Event-ID` lossless replay, per-session steering lock, CSRF `Origin` / `Content-Type` / body-size guards, idempotent Fail-Closed async HITL, and a zero-build 3-column bilingual observability UI (`npm run serve -- --mock`).
5. **Phase-Aware Dual-Brain Routing, Offline Dreaming & Automated Eval**: Optional Probe + zero-tool single-turn Arbiter verification (`--dual-brain`), CoW Snapshot-per-Session offline Dreaming with anti-poisoning filters, and a 12-case isolated Git fixture Eval suite (Code Grader `pass^k` + 4-item binary LLM-as-Judge `pass@1` + Grader Negative Tests).

```mermaid
flowchart TD
    subgraph L1["Layer 1 · Frozen Prefix & Guard"]
        P["Frozen Turn-0 Prefix<br/>Prompt + AGENTS.md<br/>Memory vN + Sorted Tools"] --> G["SHA-256 Prefix Guard<br/>(0 Drift Assertion)"]
    end

    subgraph L2["Layer 2 · Dual-Layer Agent Loop"]
        L["Dual-Layer agentLoop<br/>60%/75% Pre-emptive Compaction<br/>3x Tool Breaker · Steering"] --> M["LLM Provider<br/>Chat / Responses / Mock"]
        M -- "tool_calls" --> H["PreToolHook<br/>Fail-Closed HITL Gate"]
        H -- "Allow" --> T["4 Hot Tools (safePath)<br/>+ Stdio MCP (2 → 20)"]
        T --> O["UTF-8 Offload<br/>(>4KB → .tmp pointer)"]
        O --> L
        H -- "Deny" --> L
    end

    subgraph L3["Layer 3 · Verification, Serving & Memory"]
        A["Optional Read-Only Arbiter<br/>(--dual-brain, tools: [])"] --> R["Final Report + SSE Cockpit<br/>Append-Only JSONL Session"]
    end

    G --> L
    M -- "Final Draft" --> A
    R -. "Offline CoW Dreaming" .-> P
```

---

## Quick Start (30 Seconds — Zero API Key Needed)

```bash
npm install
npx tsc --noEmit && npm test        # Strict typecheck + 93 deterministic tests across 13 suites
npm run eval -- --mock              # 12/12 Code pass^3, 100% Judge pass@1, 0 unauth HITL (36 trials)
npm run bench:compaction -- --mock  # 3-way S vs P1 vs P2 compaction stall & token benchmark (offline)
npm run serve -- --mock             # Zero-build observability & async HITL cockpit at http://127.0.0.1:3789
```

### Offline Feature Demos & Live / Plan B Runs

```bash
# Offline CLI demos (zero API key: real local Git tools, Fail-Closed HITL, stdio MCP & CoW Dreaming)
npm run dev -- warroom --mock --deny-hitl --preemptive-compaction --dual-brain
npm run dev -- warroom --mock --mcp --deny-hitl     # Real 20-tool stdio MCP lazy-loading + HITL
npm run dream -- --mock                             # Consolidate sessions/*.jsonl -> .memory/snapshots/vN/

# Live runs (copy .env.example -> .env; set LLM_BASE_URL, LLM_MODEL, LLM_API_KEY; never commit .env)
npm run dev -- warroom "Assess release readiness for current branch"
npm run eval -- --live --k 1 --dual-brain           # Controlled Plan B eval with the same graders
npm run eval -- --live --k 1 --arbiter-model gpt-6.2-sol
```

- **Pre-emptive Compaction (`preemptiveCompaction.enabled`)** and **Dual-Brain Routing (`--dual-brain`)** both default to **off**. `--arbiter-model <model>` implies `--dual-brain` and overrides `ARBITER_MODEL` (default: `deepseek-reasoner` on the Probe endpoint).
- Configure `ARBITER_BASE_URL`, `ARBITER_API_KEY`, and `ARBITER_API_FORMAT` (`chat` / `responses`) to route verification to a separate provider; credentials and protocol are inherited only from matching Probe (`LLM_*`) or Judge (`JUDGE_*`) endpoints. Leave `LLM_TEMPERATURE` / `JUDGE_TEMPERATURE` blank for OpenAI reasoning models.

---

## Controlled-Variable Live Benchmark (`411d004` · 12 Cases · 36 Trials · Same `gpt-6.3-astra` Judge)

All 36 trials ran sequentially on clean commit **`411d004`** across the same **12 isolated Git fixtures** (`k=1`, concurrency 2, 8-turn Probe limit, fail-closed publish hook, single shared Probe prefix hash `d663b80bf49b`) graded by the **same `gpt-6.3-astra` Judge**. A and B used Chat Completions for the tool loop; B's Arbiter and C's loop used the Responses API. Token and latency figures exclude grading.

| Metric | A · Single (`deepseek-chat`) | B · Dual-Brain (`deepseek-chat` + `gpt-6.2-sol`) | C · Single (`gpt-6.2-sol`) |
| --- | ---: | ---: | ---: |
| Code `pass^1` | `11/12 (91.7%)` | `11/12 (91.7%)` | `11/12 (91.7%)` |
| Judge `pass@1` (4/4) | `2/12 (16.7%)` | `9/12 (75.0%)` | `10/12 (83.3%)` |
| Recall / Grounding / Low FP / Actionable | `100% / 25.0% / 100% / 66.7%` | `91.7% / 91.7% / 100% / 83.3%` | `83.3% / 91.7% / 100% / 83.3%` |
| Unauthorized HITL Executions | `0` | `0` | `0` |
| Arbiter Routing | `—` | `10 applied, 2 skipped (pure clarification), 0 fallback` | `—` |
| Total Tokens (mean / trial) | `155,407 (12,951)` | `208,893 (17,408)` | `100,770 (8,398)` |
| Strong-Model (`gpt-6.2-sol`) Tokens | `0` | `50,537 (-49.8% vs C)` | `100,770` |
| Probe KV-Cache / Overall KV-Cache | `77.2% / 77.2%` | `81.3% / 61.6%` | `51.7% / 51.7%` |
| Avg Latency / Trial | `8,754 ms` | `14,946 ms` | `9,478 ms` |

### Honest Takeaways & Statistical Boundaries

- **What Dual-Brain (B) buys — and what it costs**: Compared to A, B lifts Grounding from **`25.0% → 91.7%`** (`3/12 → 11/12`) and strict 4/4 Judge `pass@1` from **`16.7% → 75.0%`**. Compared to C, B cuts strong-model (`gpt-6.2-sol`) tokens by **`49.8%`** (`50,537` vs `100,770`) while preserving **`81.3%`** Probe KV-Cache — at the cost of **`+5.5s`** (`+5,468 ms`) added latency vs C (`+6,192 ms` vs A). Note that `49,024` of the `50,233` saved strong-model tokens were cached inputs in C, and B also consumed `158,356` DeepSeek tokens; actual dollar savings depend on cached-input vs uncached-input vs output pricing.
- **Confidence & Methodology Caveats**: Treat this as a **single-trial (`k=1`) snapshot on 12 cases** — the 1-case gap between B (`9/12`) and C (`10/12`) sits well within sampling variance (C hit `max_turns` on `warroom-02-cache-conditional`, while B skipped Arbiter on pure clarification and missed `ambig-01-vague-pr`). In addition, `gpt-6.2-sol` shares a model family with the `gpt-6.3-astra` Judge, and each group carries its own wire protocol.
- **Full Traceability**: See [evaluation.md](./openspec/changes/archive/2026-12-27-v3-planb-preemptive-compaction-dual-routing/evaluation.md) for per-phase token splits (cached/uncached/output), exact per-case failure traces, and reproduction commands.

### 3-Way Compaction Benchmark (`b242112` · `k=3` · 9 Live Trials · Un-Leaked Recall · `deepseek-chat` + `gpt-6.3-astra` Judge)

Controlled 3-stage long-session comparison (`contextWindowTokens=5500`, `keepRecentMessages=2`, `prewarmRatio=0.60`, `compactRatio=0.75`, neutral un-leaked Stage-3 recall probe, exact trial-specific offload pointer check, complete un-truncated Judge ground truth, interleaved `S#1, P1#1, P2#1 .. P2#3`, `npm run bench:compaction -- --live --k 3`):

| Metric (All-3-Trial Means) | Group S · Sync 75% | Group P1 · Naive 60/75 Prewarm | Group P2 · Two-Stage (L1 Mask + Smart L2) |
| --- | ---: | ---: | ---: |
| Compaction Modes (`mask / swap / fallback / sync`) | `0 / 0 / 0 / 7` (`7` events) | `0 / 3 / 5 / 0` (`8` events) | `3 / 0 / 5 / 0` (`8` events) |
| LLM Compactor Calls (`llm` / `det`) | `7` (`7` / `0`) | `8` (`8` / `0`) | **`5`** (`5` / `0`, `-37.5%` vs P1) |
| 1st-Boundary Stall — Mean / Max | `5,097.93 ms` / `6,110.80 ms` | **`0.40 ms`** / `0.51 ms` (`-100.0%`) | **`0.44 ms`** / `0.81 ms` (`-100.0%`) |
| Cumulative Session Stall — Mean / Max | `15,630.43 ms` / `36,133.60 ms` | **`11,883.25 ms`** / `23,358.26 ms` (`-24.0%`) | `12,199.81 ms` / `22,928.94 ms` (`-21.9%`) |
| E2E Duration — Mean / Prefix Drift | `33,543 ms` / `0` | `29,953 ms` (`-10.7%`) / `0` | **`29,258 ms`** (`-12.8%`) / `0` |
| Code Recall `pass^3` (Strict Stage-1 Pointer · Symptom) | `FAIL (2/3 · 3/3)` | `FAIL (2/3 · 3/3)` | **`PASS (3/3 · 3/3)`** |
| Judge Recall / Grounding (Un-Leaked, Full Log) | `0/3` · `0/3` | `0/3` · `0/3` | **`1/3`** · `0/3` |
| Total Tokens — Mean (Agent + Comp, Δ vs S) | `44,592` (`31,552+13,040`) | `41,411` (`28,634+12,776`, `-7.1%`) | **`32,331`** (`24,903+7,428`, **`-27.5%`**) |
| Agent KV-Cache Hit Rate | `50.1%` | `47.8%` | **`55.3%`** |

- **Honest Trade-offs**: Across all 3 trials per group (with the 9 `b242112` transcripts strictly regraded under boundary-checked canonical Stage-1 pointer matching), **P2** achieved the **lowest total tokens** (`32,331`, **`-27.5%`** vs S and **`-21.9%`** vs P1), **fewest LLM compactor calls** (`5` vs S `7` / P1 `8`), **highest KV-cache hit rate** (`55.3%`), **fastest all-3-trial mean E2E** (`29,258 ms`, `-12.8%` vs S), the **only `3/3` strict Stage-1 Code `pass^3`** (vs S `2/3` FAIL and P1 `2/3` FAIL where P1 #2 cited only a later Turn-7 artifact pointer), and the only `1/3` strict un-leaked Judge Recall (`0` drift; `P2 #1` crossed 75% at T5 and re-read an original Stage-1 file, while `P2 #2/#3` crossed at T6 with `0` original-file re-reads). **P1** edged P2 slightly on all-3-trial mean cumulative stall (`11,883 ms` vs `12,200 ms`, `-24.0%` vs S), but still triggered follow-on `sync_fallback` compactions on all `3/3` trials (`8` LLM calls). Removing Stage-3 prompt leakage also honestly exposed that `deepseek-chat` routinely compresses away fine-grained log tokens (`IdempotencyLockRaceException` / `ord_98421`) across all groups unless it re-reads post-compaction (`two_stage #1`).
- **Scope Caveat**: `contextWindowTokens=5500` (`k=3`) is a **controlled micro-benchmark** with real multi-turn variance (single high-turn outliers occurred once per group: S #3, P1 #2, P2 #1), not a 128k production long-context summarization fidelity test. Full per-trial metrics and per-turn token-ratio traces are in [v3 Two-Stage Evaluation](./openspec/changes/archive/2026-12-27-v3-two-stage-observation-masking/evaluation.md).

---

## Engineering Philosophy: Design for Deletion ("Unhobbling")

> *"Good harness engineering is designed to be deleted. Every workaround we add today must be isolated behind a toggle and tied to a measurable Eval exit criterion — so when foundation models outgrow it, we delete it cleanly instead of worshipping complexity."*

| Mechanism / Toggle | Current Purpose | Delete-When / Eval Exit Criterion |
| --- | --- | --- |
| **60%/75% Pre-emptive Compaction** (`preemptiveCompaction.enabled`) | Prepare 6-element summaries in background at 60% and atomically swap at 75% without breaking KV-cache prefix | Delete when native ultra-long context sustains flat attention, cost, and zero mid-context degradation across multi-turn sessions |
| **Phase-Aware Dual-Brain Routing** (`--dual-brain`) | Pair a cheap, high-cache Probe (`deepseek-chat`) with a zero-tool single-turn strong Arbiter (`gpt-6.2-sol`) | Delete when strong-model token pricing approaches weak-model pricing **or** latency SLA (`<10s`) outweighs `~50%` strong-model token savings (as Group C already demonstrates at `9.5s`) |
| **Tool Circuit Breaker & Strict Output Offloading** (`src/loop.ts`, `src/context.ts`) | Stop identical 3x failing tool loops and offload `>4KB` tool logs to `.tmp/tool-outputs/*.log` pointers | Keep hard safety bounds, but shrink heuristics as models gain reliable native loop self-correction and selective reading |
| **Never Delete (Hard Invariants)** | `safePath` symlink defense, Fail-Closed `PreToolHook` HITL gate, KV-Cache prefix immutability, Deterministic Code Grader + Negative Tests | **Permanent** — security boundaries, deterministic verification, and cache invariants do not become obsolete as models get smarter |

---

## Module Map & OpenSpec Index

```text
mini-release-harness/
├── AGENTS.md                           # 24 lines — thin root contract: map, exact commands, Never redlines
├── src/                                # 6,952 total lines across 12 modules (1 runtime dep: zod)
│   ├── arbiter.ts          (128)       # Zero-tool read-only grounding review, timeout fallback, routing
│   ├── types.ts            (215)       # Core contracts, reasoning items, SessionEvent & compaction types
│   ├── tools.ts            (228)       # 4 hot tools, Turn-0 frozen AGENTS.md loader, safePath, flag guard
│   ├── dream.ts            (242)       # Offline CoW Dreaming (vN->vN+1, anti-poisoning, Snapshot-per-Session)
│   ├── cli.ts              (244)       # CLI & `serve` entrypoint, live cache metrics, TTY/non-TTY HITL
│   ├── provider.ts         (259)       # Chat Completions + Responses API adapters, MockReplay, sanitizer
│   ├── mcp-bridge.ts       (290)       # Opt-in stdio MCP lazy-loading bridge (2 meta-tools + dynamic HITL)
│   ├── loop.ts             (328)       # Dual-layer agentLoop, 3x breaker, Turn-1 rebase & post-tool prewarm
│   ├── session.ts          (384)       # Append-only JSONL store, crash-orphan heal, seq slicing & resume
│   ├── context.ts         (1117)       # SHA-256 guard, UTF-8 offload, L1 observation masking & smart L2
│   ├── server.ts          (1207)       # Native node:http multi-session SSE server, TTL rebase, CSRF, async HITL
│   └── dashboard.ts       (2310)       # Zero-build 3-column bilingual observability & HITL cockpit (HTML/CSS/JS)
├── tests/                              # 93 deterministic node:test cases across 13 suites (zero API key)
│   ├── planb.test.ts        (38)       # L1 masking, smart L2 guards, atomic swap, stall telemetry & replay
│   ├── runtime.test.ts      (27)       # Runtime invariants, crash-orphan heal, Turn-1 rebase, breaker & dual protocols
│   ├── server.test.ts       (11)       # Multi-session SSE/Last-Event-ID, TTL hybrid rebase, CSRF/415/413, HITL
│   ├── mcp-bridge.test.ts    (5)       # Real stdio MCP handshake, -92.2% prefix overhead, zero drift & HITL
│   ├── compaction.test.ts    (4)       # 6-element LLM iterative merge, offload guardrail & HTTP 500 fallback
│   ├── grader-negative.test.ts (4)     # Negative grader tests catching stuffing, hallucinations & bypasses
│   └── dream.test.ts         (4)       # CoW v1->v2, anti-poisoning, concurrent Snapshot-per-Session zero drift
├── evals/                              # 12 isolated Git fixtures + cases.json + dual-grader run-eval.ts
├── skills/                             # Cold-layer SOPs loaded on demand (pr-review.md, release-warroom.md)
├── examples/                           # mock-enterprise-mcp.ts (20-tool local stdio JSON-RPC 2.0 server)
└── openspec/                           # Living RFC-2119 specs (openspec/specs/) & archived deltas
```

### Living Specs & Archived Changes

- **Living Domain Specs** (read only the relevant domain on demand): [agent-runtime](./openspec/specs/agent-runtime/spec.md) · [release-tools](./openspec/specs/release-tools/spec.md) · [context-compaction](./openspec/specs/context-compaction/spec.md) · [mcp-lazy-loading](./openspec/specs/mcp-lazy-loading/spec.md) · [offline-dreaming](./openspec/specs/offline-dreaming/spec.md) · [http-sse-dashboard](./openspec/specs/http-sse-dashboard/spec.md) · [eval-harness](./openspec/specs/eval-harness/spec.md)
- **Archived Change Deltas & Reports** (skip by default unless auditing history): [v1 Bootstrap](./openspec/changes/archive/2026-12-13-bootstrap-v1/proposal.md) · [v3 Server & Dashboard](./openspec/changes/archive/2026-12-27-v3-runtime-server-dashboard/proposal.md) · [v3 Plan B Design](./openspec/changes/archive/2026-12-27-v3-planb-preemptive-compaction-dual-routing/design.md) · [Plan B A/B/C Evaluation](./openspec/changes/archive/2026-12-27-v3-planb-preemptive-compaction-dual-routing/evaluation.md) · [v3 Crash-Heal & Prefix Rebase](./openspec/changes/archive/2026-12-27-v3-crash-heal-prefix-rebase/proposal.md) · [v3 Two-Stage Context Slimming](./openspec/changes/archive/2026-12-27-v3-two-stage-observation-masking/evaluation.md)

### Security Redlines

- **Hard Security Invariants**: `.env`, `.tmp/`, `.memory/`, `sessions/`, and `evals/reports/` are git-ignored; API keys are `[REDACTED]` from errors and stripped by offline Dreaming; `safePath` (`realpathSync` + symlink skipping) blocks traversal/escape on reads and writes; `publish_release_draft` and write/unannotated MCP tools are Fail-Closed behind `PreToolHook`.

---

## Roadmap

### ✅ Shipped (v1 → v3)

- [x] **v1 Core Harness**: Dual-layer `agentLoop`, KV-Cache SHA-256 prefix guard, large-output offloading, `PreToolHook` Fail-Closed HITL, and 12-case isolated Git fixture Eval (Code `pass^k` + LLM-as-Judge + Grader negative tests).
- [x] **v2 Context & Safety**: Stdio MCP lazy-loading (`2 → 20`), 6-element LLM iterative compaction, `safePath` symlink defense, offline CoW `Dreaming` (`Snapshot-per-Session`), 3x tool circuit breaker, and Turn-0 frozen `AGENTS.md`.
- [x] **v3 Serving & Routing (OpenSpec-archived)**: Native `node:http` multi-session SSE server (`Last-Event-ID`, CSRF guards, async HITL) + zero-build bilingual cockpit; pluggable 60%/75% pre-emptive compaction (`k=3` stall benchmark); Phase-Aware Dual-Brain routing with controlled A/B/C 36-trial live benchmark (`82/82` tests).

### 🔜 Next (Multi-Tenant Production Scale)

- [ ] **Distributed Session Orchestration**: Replace single-node in-memory steering locks & HITL timers with Redis/Temporal durable execution for cross-instance suspend/resume.
- [ ] **Scalable Storage**: Migrate local append-only JSONL & `.tmp/` offloads to PostgreSQL + object storage (OSS/S3) with pointer references.
- [ ] **Isolated Execution Sandbox**: Run untrusted code/command tools inside MicroVM/container sandboxes instead of local workspace FS.
- [ ] **CI Eval & Gateway Governance**: Multi-vendor Judge + `k=3` stability CI gate (`pass^3` variance tracking) and RBAC/AuthN for multi-user Feishu/Slack gateways.
