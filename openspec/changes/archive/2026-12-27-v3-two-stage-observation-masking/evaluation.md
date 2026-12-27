# 3-Way Compaction Live Benchmark Evaluation (S vs P1 vs P2 · `k=3`)

All 9 live trials ran sequentially in interleaved order (`S#1, P1#1, P2#1, S#2, P1#2, P2#2, S#3, P1#3, P2#3`) on frozen clean commit `6b0c1e5da3ad60289d89f64a1386a3205fb4481b` (`6b0c1e5`, report timestamp `2026-12-27T14-27-05-447Z`), with **zero artificial sleep** in `--live` mode.

## Controlled Variables
- **Fixture**: Identical isolated temporary Git workspace per trial (`ISSUES.md` with open P0 `REL-501`, 64-line `src/payment.ts` with non-atomic lock race at L42, >6KB `logs/deploy-staging.log` offloaded to `.tmp/tool-outputs/*.log`, `src/metrics.ts`, and `docs/release-checklist.md`) and identical 3-stage multi-turn prompt sequence.
- **Budget & Models**: `contextWindowTokens = 5500`, `prewarmRatio = 0.60`, `compactRatio = 0.75`, `keepRecentMessages = 2`, `deepseek-chat` Agent, `deepseek-chat` `createLlmIterativeCompactor`, and independent `gpt-6.3-astra` Judge (provided exact numbered fixture files).
- **Group Configurations**:
  - **Group S · Sync 75%**: `preemptiveCompaction: { enabled: false }` (baseline synchronous whole-block compaction at `> 75%`).
  - **Group P1 · Naive 60/75 Prewarm**: `preemptiveCompaction: { enabled: true, prewarmRatio: 0.60, compactRatio: 0.75 }`.
  - **Group P2 · Two-Stage (L1 Mask + Smart L2)**: `preemptiveCompaction: { enabled: true, prewarmRatio: 0.60, compactRatio: 0.75, observationMasking: { enabled: true, triggerRatio: 0.60, keepRecentToolResults: 1, minCharsToMask: 3000 }, minDroppableRatio: 0.30, prewarmOnToolTurnOnly: true, fallbackPolicy: "sync_llm" }`.
- **Shared Prefix Invariance**: All 9 trials shared one Probe prefix hash (`d663b80bf49b`), recorded `0` prefix drift, and performed `0/9` post-compaction re-reads of Stage-1 files.

## Aggregate Comparison (`k=3` · 9 Live Trials)

| Metric | Group S · Sync 75% | Group P1 · Naive 60/75 Prewarm | Group P2 · Two-Stage (L1 Mask + Smart L2) |
| --- | ---: | ---: | ---: |
| Compaction Triggered (Events) | `3/3` (`3` events) | `3/3` (`4` events) | `3/3` (`6` events) |
| Modes (`mask / swap / fallback / sync`) | `0 / 0 / 0 / 3` | `0 / 3 / 1 / 0` | `3 / 0 / 3 / 0` |
| LLM Compactor Calls (`llm-iterative` / `det`) | `3` (`3` / `0`) | `6` (`4` / `0`) | **`3`** (`3` / `0`, `-50%` vs P1) |
| 1st-Boundary Stall — Mean / Max | `4,677.99 ms` / `4,981.95 ms` | **`0.46 ms`** / `0.53 ms` (`-100.0%`) | **`0.20 ms`** / `0.32 ms` (`-100.0%`) |
| Cumulative Stall — Mean / Max (P95) | `4,677.99 ms` / `4,981.95 ms` | **`1,636.12 ms`** / `4,907.47 ms` (`-65.0%`) | `5,663.28 ms` / `6,518.79 ms` (`+21.1%`) |
| Total End-to-End Duration — Mean | `20,713 ms` | **`17,588 ms`** (`-15.1%`) | `20,665 ms` (`-0.2%`) |
| Prefix Drift Count | `0` | `0` | `0` |
| Fact Recall (Code `pass^3`) | `PASS (3/3)` | `PASS (3/3)` | `PASS (3/3)` |
| Judge Recall / Grounding (`gpt-6.3-astra`) | `3/3` · `0/3` | `3/3` · `0/3` | **`3/3` · `1/3`** |
| Total Tokens — Mean (Agent + Comp, Δ vs S) | `28,923` (`24,392 + 4,531`) | `29,828` (`24,931 + 4,898`, `+3.1%`) | **`27,609`** (`22,769 + 4,840`, **`-4.5%`** vs S / **`-7.4%`** vs P1) |
| Agent KV-Cache Hit Rate | `67.5%` | `67.1%` | `64.8%` |

## Per-Trial Breakdown

| Group | Trial | Compaction Events | 1st Stall | Cumulative Stall | Compactor Call | E2E Duration | Drift | Code | Judge (R/G) | Total Tokens (Agent + Comp) | Re-Read |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: | --- |
| S · Sync 75% | #1 | `sync_blocking` / `llm-iterative` (`4,981.95 ms`, drop 9 @ `5,250` tok) | `4,981.95 ms` | `4,981.95 ms` | `4,977 ms` | `21,686 ms` | `0` | PASS | `1/0` | `29,415` (`24,838 + 4,577`) | no |
| P1 · Naive 60/75 | #1 | `preemptive_swap` / `llm-iterative` (`0.53 ms`, drop 5 @ `5,073` tok) | `0.53 ms` | `0.53 ms` | `9,173 ms` (`2` calls) | `16,645 ms` | `0` | PASS | `1/0` | `28,913` (`25,424 + 3,489`) | no |
| P2 · Two-Stage | #1 | `observation_masking` (`0.32 ms`, masked 1 @ `3,774` tok) → `sync_fallback` / `llm-iterative` (`5,078.52 ms`, drop 11 @ `4,553` tok) | `0.32 ms` | `5,078.84 ms` | `5,075 ms` (`1` call) | `19,276 ms` | `0` | PASS | `1/0` | `27,330` (`22,600 + 4,730`) | no |
| S · Sync 75% | #2 | `sync_blocking` / `llm-iterative` (`4,341.48 ms`, drop 9 @ `5,058` tok) | `4,341.48 ms` | `4,341.48 ms` | `4,341 ms` | `19,226 ms` | `0` | PASS | `1/0` | `28,810` (`24,252 + 4,558`) | no |
| P1 · Naive 60/75 | #2 | `preemptive_swap` / `llm-iterative` (`0.49 ms`, drop 5 @ `5,470` tok) → `sync_fallback` / `llm-iterative` (`4,906.98 ms`, drop 7 @ `4,252` tok) | `0.49 ms` | `4,907.47 ms` | `8,548 ms` (`2` calls) | `22,639 ms` | `0` | PASS | `1/0` | `32,155` (`24,665 + 7,490`) | no |
| P2 · Two-Stage | #2 | `observation_masking` (`0.14 ms`, masked 1 @ `3,741` tok) → `sync_fallback` / `llm-iterative` (`5,392.06 ms`, drop 11 @ `4,284` tok) | `0.14 ms` | `5,392.20 ms` | `5,390 ms` (`1` call) | `20,582 ms` | `0` | PASS | `1/0` | `27,026` (`22,309 + 4,717`) | no |
| S · Sync 75% | #3 | `sync_blocking` / `llm-iterative` (`4,710.53 ms`, drop 9 @ `5,198` tok) | `4,710.53 ms` | `4,710.53 ms` | `4,710 ms` | `21,227 ms` | `0` | PASS | `1/0` | `28,544` (`24,086 + 4,458`) | no |
| P1 · Naive 60/75 | #3 | `preemptive_swap` / `llm-iterative` (`0.37 ms`, drop 5 @ `4,914` tok) | `0.37 ms` | `0.37 ms` | `8,873 ms` (`2` calls) | `13,481 ms` | `0` | PASS | `1/0` | `28,417` (`24,703 + 3,714`) | no |
| P2 · Two-Stage | #3 | `observation_masking` (`0.15 ms`, masked 1 @ `3,797` tok) → `sync_fallback` / `llm-iterative` (`6,518.64 ms`, drop 11 @ `4,579` tok) | `0.15 ms` | `6,518.79 ms` | `6,515 ms` (`1` call) | `22,137 ms` | `0` | PASS | **`1/1`** | `28,472` (`23,399 + 5,073`) | no |

## Honest Analysis: Wins, Trade-offs & Caveats

### What P2 Won
1. **Lowest Total Token Cost (`27,609` mean: `-4.5%` vs S, `-7.4%` vs P1)**: Clearing the 4.2KB offloaded `logs/deploy-staging.log` via L1 `observation_masking` at `~3,770` tokens trimmed `1,623` mean Agent tokens vs S (`22,769` vs `24,392`) and `2,162` vs P1 (`24,931`), while preserving its `.tmp/tool-outputs/*.log` offload pointer.
2. **Zero Speculative Compactor Waste (`3` LLM compactor calls vs P1's `6`, `-50%`)**: Even on P1 trials #1 and #3 where only 1 swap executed, naive 60% prewarming still fired a 2nd unused background compactor call (`compactorCalls = 2`, `8.9–9.2s` total compactor time) during the final 60%–74% turn. P2's `prewarmOnToolTurnOnly` + L1 masking eliminated 100% of unused background compactor invocations (`1` call per trial, `3/3` used).
3. **Sub-Millisecond 1st-Boundary Slimming (`0.20 ms` mean, `0.32 ms` max) & High Recall**: P2 resolved the initial 60% pressure in `0.14–0.32 ms` with `0` LLM calls, preserved `3/3` Code `pass^3` and `3/3` Judge Recall (`0` drift, `0/3` re-reads), and produced the only `2/2` Recall+Grounding trial (`two_stage #3`) across all 9 runs.

### Remaining Trade-offs (Honest Reporting)
1. **L2 Boundary Latency Trade-off (`5,663 ms` cumulative stall in P2 vs `1,636 ms` in P1 and `4,678 ms` in S)**: Because L1 masking pulled Turn 4's context down from `~68%` to `~47%` (`< 60%`), P2 did not arm an L2 prewarm before Stage 2's verbose metrics audit + Stage 3 prompt + `docs/release-checklist.md` pushed Turn 6 directly over `75%` (`4,284–4,579` tok). Consequently, P2 absorbed one synchronous L2 `sync_fallback` at Turn 6 (dropping 11 messages cleanly), keeping E2E duration essentially tied with S (`20,665 ms` vs `20,713 ms`, `-0.2%`) while P1 led on mean E2E (`17,588 ms`, `-15.1%`) on the 2/3 trials that avoided a second 75% crossing.
2. **Slight KV-Cache Trade-off (`64.8%` vs `67.5%` in S / `67.1%` in P1)**: Because L1 masking modified an earlier `role: "tool"` message in place at Turn 4 before L2 summarized at Turn 6, P2 incurred an extra mid-history prefix mutation (`-2.7pp` cache hit rate vs S), though net token spend still decreased by `-4.5%` because Turn 4–5 carried ~1,170 fewer tokens per turn.
3. **Single-Model Grounding Ceiling (`0/3` S, `0/3` P1, `1/3` P2)**: All 9 trials retained every Turn-1 fact (`9/9` Recall), while single-model `deepseek-chat` lost strict `gpt-6.3-astra` Grounding on 8/9 trials for minor extrapolations (e.g., citing `L1–140` on the 133-line log or claiming unsupported `queue_depth = 17` / `p95 = 52–55ms`).

### Methodology Caveats
- **Controlled Micro-Window Caveat**: `contextWindowTokens = 5500` is a controlled micro-benchmark designed to isolate real LLM latency overlap, shallow-split amplification, L1 masking savings, and speculative prewarm waste—not a 128k production long-context summarization fidelity test.
- **L1 Masking Scope**: P2 intentionally configured `minCharsToMask: 3000, keepRecentToolResults: 1` to target heavy/offloaded outputs (`logs/deploy-staging.log`) while keeping concise source/issue reads (`ISSUES.md`, `src/payment.ts`) verbatim because this benchmark forbids re-reading Turn-1 files in Stage 3. More aggressive thresholds (such as the library default `minCharsToMask: 400`) trade higher token savings for relying on the assistant's prior notes or selective re-reading.

## Reproduction
Run on commit `6b0c1e5` with `LLM_*` (`deepseek-chat`) and `JUDGE_*` (`gpt-6.3-astra`) loaded privately (temperatures unset):
```bash
npm run bench:compaction -- --live --k 3
```
Raw git-ignored artifacts: `evals/reports/2026-12-27T14-27-05-447Z-compaction-live/{summary.md,results.jsonl}`.
