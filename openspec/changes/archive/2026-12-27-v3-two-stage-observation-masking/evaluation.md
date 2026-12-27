# 3-Way Compaction Live Benchmark Evaluation (S vs P1 vs P2 · `k=3` · Un-Leaked Recall)

All 9 live trials ran sequentially in interleaved order (`S#1, P1#1, P2#1, S#2, P1#2, P2#2, S#3, P1#3, P2#3`) on frozen clean commit `b2421123a7404743ae816a8128daff090edd4b68` (`b242112`, report timestamp `2026-12-27T14-43-16-375Z`), with **zero artificial sleep** in `--live` mode, a **strictly neutral un-leaked Stage-3 recall probe**, **complete un-truncated numbered ground-truth files** supplied to the Judge, and **per-turn token-ratio & prewarm trigger/skip telemetry**. Because zero `src/` runtime code changed after `b242112`, all 9 saved `b242112` transcripts were deterministically regraded under the hardened canonical Stage-1 `logs/deploy-staging.log` pointer check (complete boundary-checked path match; later Turn-7 artifact pointers rejected — reclassifying `P1 #2` from PASS to FAIL).

## Controlled Variables
- **Fixture**: Identical isolated temporary Git workspace per trial (`ISSUES.md` with open P0 `REL-501`, 64-line `src/payment.ts` with non-atomic lock race at L42, 133-line >6KB `logs/deploy-staging.log` offloaded to `.tmp/tool-outputs/*.log`, `src/metrics.ts`, and `docs/release-checklist.md`) and identical 3-stage multi-turn prompt sequence (Stage 3 names zero answer tokens: no `REL-501`, `src/payment.ts:42`, `IdempotencyLockRaceException`, `ord_98421`, `.tmp/...`, or pre-filled `NO-GO`).
- **Budget & Models**: `contextWindowTokens = 5500`, `prewarmRatio = 0.60`, `compactRatio = 0.75`, `keepRecentMessages = 2`, `deepseek-chat` Agent, `deepseek-chat` `createLlmIterativeCompactor`, and independent `gpt-6.3-astra` Judge (given all 133 lines of `logs/deploy-staging.log` and full fixture files).
- **Group Configurations**:
  - **Group S · Sync 75%**: `preemptiveCompaction: { enabled: false }` (baseline synchronous whole-block compaction at `> 75%`).
  - **Group P1 · Naive 60/75 Prewarm**: `preemptiveCompaction: { enabled: true, prewarmRatio: 0.60, compactRatio: 0.75 }`.
  - **Group P2 · Two-Stage (L1 Mask + Smart L2)**: `preemptiveCompaction: { enabled: true, prewarmRatio: 0.60, compactRatio: 0.75, observationMasking: { enabled: true, triggerRatio: 0.60, keepRecentToolResults: 1, minCharsToMask: 3000 }, minDroppableRatio: 0.30, prewarmOnToolTurnOnly: true, fallbackPolicy: "sync_llm" }`.
- **Shared Prefix Invariance**: All 9 trials shared one Probe prefix hash (`d663b80bf49b`) and recorded `0` prefix drift.

## Aggregate Comparison (`k=3` · 9 Live Trials · All-3-Trial Means)

| Metric | Group S · Sync 75% | Group P1 · Naive 60/75 Prewarm | Group P2 · Two-Stage (L1 Mask + Smart L2) |
| --- | ---: | ---: | ---: |
| Compaction Triggered (Events) | `3/3` (`7` events) | `3/3` (`8` events) | `3/3` (`8` events) |
| Modes (`mask / swap / fallback / sync`) | `0 / 0 / 0 / 7` | `0 / 3 / 5 / 0` | `3 / 0 / 5 / 0` |
| LLM Compactor Calls (`llm-iterative` / `det`) | `7` (`7` / `0`) | `8` (`8` / `0`) | **`5`** (`5` / `0`, `-28.6%` vs S / `-37.5%` vs P1) |
| 1st-Boundary Stall — Mean / Max | `5,097.93 ms` / `6,110.80 ms` | **`0.40 ms`** / `0.51 ms` (`-100.0%`) | **`0.44 ms`** / `0.81 ms` (`-100.0%`) |
| Cumulative Stall — Mean / Max (P95) | `15,630.43 ms` / `36,133.60 ms` | **`11,883.25 ms`** / `23,358.26 ms` (`-24.0%`) | `12,199.81 ms` / `22,928.94 ms` (`-21.9%`) |
| Total End-to-End Duration — Mean | `33,543 ms` | `29,953 ms` (`-10.7%`) | **`29,258 ms`** (`-12.8%`) |
| Prefix Drift Count | `0` | `0` | `0` |
| Fact Recall (Strict Stage-1 Code `pass^3` · Symptom) | `FAIL (2/3 · 3/3)` | `FAIL (2/3 · 3/3)` | **`PASS (3/3 · 3/3)`** |
| Judge Recall / Grounding (`gpt-6.3-astra`) | `0/3` · `0/3` | `0/3` · `0/3` | **`1/3`** · `0/3` |
| Total Tokens — Mean (Agent + Comp, Δ vs S) | `44,592` (`31,552 + 13,040`) | `41,411` (`28,634 + 12,776`, `-7.1%`) | **`32,331`** (`24,903 + 7,428`, **`-27.5%`** vs S / **`-21.9%`** vs P1) |
| Agent KV-Cache Hit Rate | `50.1%` | `47.8%` | **`55.3%`** (`+5.2pp` vs S / `+7.5pp` vs P1) |

## Per-Trial Breakdown

| Group | Trial | Compaction Events | 1st Stall | Cumulative Stall | Compactor Call | E2E Duration | Drift | Code | Judge (R/G) | Total Tokens (Agent + Comp) | Re-Read |
| --- | ---: | --- | ---: | ---: | ---: | ---: | ---: | --- | ---: | ---: | --- |
| S · Sync 75% | #1 | `sync_blocking` (`4,646.88 ms`, drop 9 @ `5,017` tok) | `4,646.88 ms` | `4,646.88 ms` | `4,642 ms` (`1`) | `20,411 ms` | `0` | PASS | `0/0` | `28,167` (`23,663 + 4,504`) | no |
| P1 · Naive 60/75 | #1 | `preemptive_swap` (`0.51 ms`, drop 5 @ `5,632`) → `sync_fallback` (`5,169.67 ms`, drop 7 @ `4,621`) | `0.51 ms` | `5,170.18 ms` | `10,121 ms` (`2`) | `21,906 ms` | `0` | PASS | `0/0` | `32,068` (`24,107 + 7,961`) | no |
| P2 · Two-Stage | #1 | `observation_masking` (`0.32 ms`, masked 1 @ `3,777`) → `3× sync_fallback` (`11,789 / 4,675 / 6,465 ms`, drop `9/3/4`) | `0.32 ms` | `22,928.94 ms` | `22,923 ms` (`3`) | `39,012 ms` | `0` | PASS | **`1/0`** | `39,922` (`27,899 + 12,023`) | yes |
| S · Sync 75% | #2 | `sync_blocking` (`6,110.80 ms`, drop 9 @ `5,251` tok) | `6,110.80 ms` | `6,110.80 ms` | `6,110 ms` (`1`) | `22,399 ms` | `0` | PASS | `0/0` | `29,832` (`25,017 + 4,815`) | no |
| P1 · Naive 60/75 | #2 | `preemptive_swap` (`0.33 ms`, drop 5 @ `5,299`) → `3× sync_fallback` (`6,993 / 8,094 / 8,271 ms`, drop `7/4/4`) | `0.33 ms` | `23,358.26 ms` | `28,213 ms` (`4`) | `46,675 ms` | `0` | **FAIL** | `0/0` | `59,423` (`37,601 + 21,822`) | no* |
| P2 · Two-Stage | #2 | `observation_masking` (`0.19 ms`, masked 1 @ `3,797`) → `sync_fallback` (`5,965.37 ms`, drop 11 @ `4,723`) | `0.19 ms` | `5,965.56 ms` | `5,964 ms` (`1`) | `24,442 ms` | `0` | PASS | `0/0` | `28,123` (`23,231 + 4,892`) | no |
| S · Sync 75% | #3 | `5× sync_blocking` (`4,536 / 5,278 / 8,254 / 8,473 / 9,593 ms`, drop `9/3/4/4/4`) | `4,536.10 ms` | `36,133.60 ms` | `36,130 ms` (`5`) | `57,820 ms` | `0` | **FAIL** | `0/0` | `75,776` (`45,975 + 29,801`) | yes |
| P1 · Naive 60/75 | #3 | `preemptive_swap` (`0.35 ms`, drop 5 @ `5,146`) → `sync_fallback` (`7,120.96 ms`, drop 7 @ `4,178`) | `0.35 ms` | `7,121.31 ms` | `12,395 ms` (`2`) | `21,279 ms` | `0` | PASS | `0/0` | `32,741` (`24,195 + 8,546`) | no |
| P2 · Two-Stage | #3 | `observation_masking` (`0.81 ms`, masked 1 @ `3,786`) → `sync_fallback` (`7,704.12 ms`, drop 11 @ `4,678`) | `0.81 ms` | `7,704.93 ms` | `7,702 ms` (`1`) | `24,319 ms` | `0` | PASS | `0/0` | `28,948` (`23,579 + 5,369`) | no |

> *`Re-Read` tracks post-compaction `read_file` calls targeting original Stage-1 workspace files (`ISSUES.md`, `src/payment.ts`, `logs/deploy-staging.log`), not `.tmp/tool-outputs/*.log` offload artifact reads (which `P1 #2` performed at Turn 7, producing a new Turn-7 artifact pointer and omitting the canonical Stage-1 pointer -> strictly `FAIL` on regrade).

## Per-Turn Utilization & Prewarm Trigger/Skip Traces (Directly from `results.jsonl`)

| Group | Trial | Per-Turn Token Ratio & Action Trace |
| --- | ---: | --- |
| S · Sync 75% | #1 | `T1:8.1% → T2:54.2% → T3:60.9% → T4:68.7% → T5:91.2%(l2_sync_blocking) → T6:61.4%` |
| P1 · Naive 60/75 | #1 | `T1:8.1% → T2:54.4% → T3:61.0%(l2_prewarm_started) → T4:68.8%(draft_exists) → T5:102.4%(l2_swapped) → T6:84.0%(l2_sync_fallback)` |
| P2 · Two-Stage | #1 | `T1:8.1% → T1p:54.3%(skip:below_prewarm_ratio) → T2:54.3% → T3:60.9%(skip:tool_turn_only) → T3p:68.7%(skip:l1_will_mask) → T4:68.7%(l1_masked->47.3%) → T5:76.2%(l2_sync_fallback) → T5p:79.6%(skip:above_compact_ratio) → T6:79.6%(l2_sync_fallback) → T6p:92.8%(skip:above_compact_ratio) → T7:92.8%(l2_sync_fallback)` |
| S · Sync 75% | #2 | `T1:8.1% → T2:54.2% → T3:60.9% → T4:68.5% → T5:95.5%(l2_sync_blocking) → T6:72.0%` |
| P1 · Naive 60/75 | #2 | `T1:8.1% → T2:54.4% → T3:61.3%(l2_prewarm_started) → T4:68.9%(draft_exists) → T5:96.4%(l2_swapped) → T6:107.5%(l2_sync_fallback) → T7:83.2%(l2_sync_fallback) → T8:84.0%(l2_sync_fallback)` |
| P2 · Two-Stage | #2 | `T1:8.1% → T1p:54.3%(skip:below_prewarm_ratio) → T2:54.3% → T3:61.2%(skip:tool_turn_only) → T3p:69.0%(skip:l1_will_mask) → T4:69.0%(l1_masked->47.7%) → T5:74.7%(skip:tool_turn_only) → T5p:85.9%(skip:above_compact_ratio) → T6:85.9%(l2_sync_fallback)` |
| S · Sync 75% | #3 | `T1:8.1% → T2:54.3% → T3:61.5% → T4:69.3% → T5:95.6%(l2_sync_blocking) → T6:86.6%(l2_sync_blocking) → T7:114.1%(l2_sync_blocking) → T8:142.8%(l2_sync_blocking) → T9:123.9%(l2_sync_blocking)` |
| P1 · Naive 60/75 | #3 | `T1:8.1% → T2:54.3% → T3:61.4%(l2_prewarm_started) → T4:69.2%(draft_exists) → T5:93.6%(l2_swapped) → T6:76.0%(l2_sync_fallback)` |
| P2 · Two-Stage | #3 | `T1:8.1% → T1p:54.3%(skip:below_prewarm_ratio) → T2:54.3% → T3:61.0%(skip:tool_turn_only) → T3p:68.8%(skip:l1_will_mask) → T4:68.8%(l1_masked->47.5%) → T5:74.1%(skip:tool_turn_only) → T5p:85.0%(skip:above_compact_ratio) → T6:85.0%(l2_sync_fallback)` |

## Honest Analysis: Wins, Trade-offs & Un-Leaked Recall Findings

### What P2 Won (Across All 3 Trials)
1. **Lowest Total Tokens (`32,331` mean: `-27.5%` vs S `44,592`, `-21.9%` vs P1 `41,411`) & Fewest Compactor Calls (`5` vs S `7` / P1 `8`)**: On clean 6-turn runs (`P2 #2` and `P2 #3`), L1 `observation_masking` dropped T4 occupancy from `68.8–69.0%` to `47.5–47.7%` in `0.19–0.81 ms` with `0` LLM calls, enabling a single deep `drop 11` L2 pass at T6 (`28,123–28,948` total tokens) vs P1's consistent 2-pass shallow-split double compaction (`32,068–32,741` on 6-turn runs, `59,423` on P1 #2's 8-turn cascade).
2. **Highest KV-Cache Hit Rate (`55.3%` vs S `50.1%` / P1 `47.8%`) & Fastest All-3-Trial Mean E2E (`29,258 ms`, `-12.8%` vs S)**: Even though P2 #1 re-read an original Stage-1 file post-compaction (`39,012 ms`), P2 avoided the severe multi-compaction blowups seen in S #3 (`57,820 ms`, `75,776` tok) and P1 #2 (`46,675 ms`, `59,423` tok).
3. **Only Group to Pass Strict Stage-1 Offload-Pointer `pass^3` (`3/3` vs S `2/3` FAIL & P1 `2/3` FAIL) & Only `1/3` Strict Un-Leaked Judge Recall**: Under strict canonical Stage-1 pointer matching, `P2` recalled the exact boundary-checked Stage-1 `.tmp/tool-outputs/...log` pointer, `REL-501`, `src/payment.ts:42`, and `NO-GO` on all `3/3` trials with `0` prefix drift (while `S #3` omitted its pointer and `P1 #2` cited only a later Turn-7 artifact pointer).

### What Un-Leaked Recall & Full-Log Judge Honestly Exposed
1. **Why strict un-leaked Judge Recall dropped from `9/9` to `1/9` across ALL groups (`0/3` S, `0/3` P1, `1/3` P2)**: Once Stage 3 stopped leaking `IdempotencyLockRaceException` and `ord_98421`, `deepseek-chat` (both via L2 summarization in S/P1 and via L1 masking in P2) routinely generalized the staging failure to *"duplicate charge"* / *"retry burst"* while dropping the exact exception class `IdempotencyLockRaceException` and order ID `ord_98421` — proving how much the earlier leaked prompt had masked real lossy-summarization recall decay! Only `two_stage #1` (which re-read post-compaction) passed strict un-leaked Judge Recall (`1/3`).
2. **Why P2 did not hit `preemptive_swap` (`T5` on #1 vs `T6` on #2/#3)**: Per-turn traces prove the exact mechanics — L1 masking dropped T4 to `47.3–47.7%`, then Stage 2's verbose prose audit + Stage 3 prompt pushed `P2 #1` directly over `75%` at `T5` (`76.2%`, triggering `l2_sync_fallback` at T5/T6/T7), while `P2 #2` and `P2 #3` sat just below `75%` at `T5` (`74.7%` and `74.1%`, `skip:tool_turn_only`) before reading `docs/release-checklist.md` jumped `T5p` straight past `75%` (`85.9%` / `85.0%`, `skip:above_compact_ratio`) into a single deep `l2_sync_fallback` at `T6`. Thus P2 absorbed synchronous `l2_sync_fallback` stalls (`12,199.81 ms` all-3-trial mean cumulative stall vs P1's `11,883.25 ms` and S's `15,630.43 ms`).
3. **Grounding Diagnostic (`0/3` across S, P1, P2)**: Supplying all 133 lines of `logs/deploy-staging.log` eliminated the earlier `queue_depth=17` / `p95=52–55ms` false-negative Judge failures. Remaining grounding misses stem from (a) single-model `deepseek-chat` minor line/symbol extrapolations (consistent with Plan B Group A's 25% grounding ceiling) and (b) a measurement discrepancy where `truncateAndOffload` counts `read_file`'s line-numbered wrapper (`19,394 bytes / 134 lines`) while the raw fixture file on disk is `18,663 bytes / 133 lines`.

### Methodology Caveats
- **Controlled Micro-Window Caveat**: `contextWindowTokens = 5500` with `k=3` trials is a controlled micro-benchmark isolating latency overlap, shallow-split amplification, L1 masking savings, and un-leaked post-compaction recall—not a 128k production long-context benchmark; multi-turn variance (as seen in S #3, P1 #2, and P2 #1) materially affects 3-trial means.

## Reproduction
Run on commit `b242112` with `LLM_*` (`deepseek-chat`) and `JUDGE_*` (`gpt-6.3-astra`) loaded privately (temperatures unset):
```bash
npm run bench:compaction -- --live --k 3
```
Raw git-ignored artifacts: `evals/reports/2026-12-27T14-43-16-375Z-compaction-live/{summary.md,results.jsonl}`.
