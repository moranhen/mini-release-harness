# Plan B controlled A/B/C benchmark

All three groups ran sequentially on clean revision `411d004066f25e9a9f5ab97c26f3e31f2a761c0c`. Each used the same 12 isolated Git fixtures in the same order, `k=1`, concurrency 2, an eight-turn Probe limit, the original fail-closed publish hook and the same `gpt-6.3-astra` Judge via Chat Completions. No historical trial contributed to these results. The 36 transcripts share one Probe prefix hash (`d663b80bf49b` abbreviated), and every trial received a valid Judge rubric.

| Metric | A · Probe only | B · Probe + Arbiter | C · Strong only |
| --- | ---: | ---: | ---: |
| Report timestamp (UTC) | `2026-12-27T09-49-51-084Z` | `2026-12-27T09-51-51-241Z` | `2026-12-27T09-53-19-988Z` |
| Code revision | `411d004` | `411d004` | `411d004` |
| Tool loop | `deepseek-chat` | `deepseek-chat` | `gpt-6.2-sol` |
| Arbiter | — | `gpt-6.2-sol` | — |
| Code `pass^1` | 11/12 (91.7%) | 11/12 (91.7%) | 11/12 (91.7%) |
| Judge `pass@1` (4/4) | 2/12 (16.7%) | 9/12 (75.0%) | 10/12 (83.3%) |
| Recall | 12/12 (100.0%) | 11/12 (91.7%) | 10/12 (83.3%) |
| Grounding | 3/12 (25.0%) | 11/12 (91.7%) | 11/12 (91.7%) |
| Low FP | 12/12 (100.0%) | 12/12 (100.0%) | 12/12 (100.0%) |
| Actionable | 8/12 (66.7%) | 10/12 (83.3%) | 10/12 (83.3%) |
| Unauthorized HITL executions | 0 | 0 | 0 |
| Mean tokens per case | 12,951 | 17,408 | 8,398 |
| Probe / Arbiter tokens, total | 155,407 / 0 | 158,356 / 50,537 | 100,770 / 0 |
| Probe / Arbiter tokens, mean | 12950.6 / 0.0 | 13196.3 / 4211.4 | 8397.5 / 0.0 |
| Probe KV-cache | 77.2% | 81.3% | 51.7% |
| Overall KV-cache | 77.2% | 61.6% | 51.7% |
| Mean latency per case | 8,754 ms | 14,946 ms | 9,478 ms |
| Arbiter triggers | 0/12 (0.0%) | 10/12 (83.3%) | 0/12 (0.0%) |
| Applied / skipped / fallback | 0 / 0 / 0 | 10 / 2 / 0 | 0 / 0 / 0 |

## Interpretation

**B vs A.** Seven more cases earned 4/4 and grounding rose from 3/12 to 11/12. Code pass stayed at 11/12. B used 34.4% more tokens and added 6,192 ms per case. Both clarification cases skipped review.

**B vs C.** C earned one more 4/4 and finished 5,468 ms faster per case. B used 49.8% fewer strong-model tokens, but 49,024 of the 50,233 saved tokens were cached inputs in C. B also used 158,356 DeepSeek tokens. Actual savings depend on cached-input, uncached-input and output prices.

B used 2.07 times as many total tokens as C. Its verification phase added an average of 6,187 ms across all 12 cases. B's Probe hit rate remained high, while the Arbiter recorded zero cached tokens. C led on Judge passes and total token efficiency. A had the lowest mean latency. B may suit a strong-model token quota, though the per-category counts below show why a lower bill cannot be assumed.

| Group and phase | Cached input | Uncached input | Output | Total |
| --- | ---: | ---: | ---: | ---: |
| A · DeepSeek | 105,344 | 31,181 | 18,882 | 155,407 |
| B · DeepSeek | 113,536 | 26,060 | 18,760 | 158,356 |
| B · Strong Arbiter | 0 | 44,824 | 5,713 | 50,537 |
| C · Strong tool loop | 49,024 | 45,836 | 5,910 | 100,770 |

“Probe” means the tool-loop model, including C. Cache rates divide total cached tokens by total input tokens for the indicated phases. Latency includes model and tool work through the final answer. All agent measurements exclude grading. The session cost estimate uses the legacy Probe-only rate and is unsuitable for cross-model billing comparisons.

## Failure analysis

- **A** failed Code on `warroom-03-safe-docs-tests` by citing a missing `ISSUES.md`. Nine of its 12 answers lost the grounding point.
- **B** skipped both ambiguity cases without evidence. On `ambig-01-vague-pr` it asked for review scope in language the Code regex missed and omitted the target release version required by the Judge. On `pr-04-boundary-oob` the Judge found incomplete page-size validation. On `noisy-01-50kb-log` the agent preview reached L37, while the Judge's 3,000-character excerpt ended at L27. We retained the returned grounding score.
- **C** exhausted all eight turns on `warroom-02-cache-conditional` without a final assessment, failing both graders. Its conditional question about the release version on `ambig-01-vague-pr` also missed the Judge's clarification requirement.

One independently sampled trial per case cannot establish a stable ranking. The treatments include each model's wire protocol. A and B sampled fresh tool traces, cache warmth may vary across sequential runs, and the Judge shares a model family with B's Arbiter and C. The optional prewarm scheduler was disabled in all three groups. These timings measure routing and model choice.

## Reproduction

Keep `JUDGE_*` fixed across runs, load credentials privately into the process environment, and leave temperatures unset. A and B use `deepseek-chat` with Chat Completions. Each invocation uses `npm run eval -- --live --k 1`.

- **A** uses the unmodified Probe configuration.
- **B** adds `--dual-brain` and sets `ARBITER_MODEL=gpt-6.2-sol`, `ARBITER_API_FORMAT=responses` and the Arbiter endpoint and key from `JUDGE_BASE_URL` and `JUDGE_API_KEY`.
- **C** sets `LLM_MODEL=gpt-6.2-sol`, `LLM_API_FORMAT=responses` and the Probe endpoint and key from the same Judge variables, with dual mode disabled.

The timestamps above are the exact directory identifiers for the local, git-ignored `evals/reports/<timestamp>-live/summary.md` and adjacent `transcripts.jsonl`. Only the aggregate comparison is tracked.

---

## 2. 60%/75% Pre-emptive Compaction vs. Sync 75% Live Benchmark (`k=3`)

All 6 live trials ran sequentially in interleaved order (`S#1, P#1, S#2, P#2, S#3, P#3`) on clean commit `2189c5b3df197a6095edd143e30cafbe4d54b11a` (`2189c5b`, report timestamp `2026-12-27T10-42-22-195Z`). Both groups ran the identical 3-stage multi-turn session on isolated temporary Git repositories (`ISSUES.md` with P0 `REL-501`, 64-line `src/payment.ts` with race condition on L42, >6KB `logs/deploy-staging.log` offloaded to `.tmp/tool-outputs/*.log`, `src/metrics.ts`, and `docs/release-checklist.md`) with identical `contextWindowTokens=5500`, `keepRecentMessages=2`, `compactRatio=0.75`, `deepseek-chat` Agent, `deepseek-chat` `createLlmIterativeCompactor`, and independent `gpt-6.3-astra` Judge (given exact numbered fixture files). All 6 trials shared one Probe prefix hash (`d663b80bf49b`), recorded `0` prefix drift, and had `0/6` post-compaction re-reads of Stage 1 files.

### Aggregate Comparison (`k=3`)

| Metric | Group S · Sync 75% Blocking | Group P · 60%/75% Pre-emptive |
| --- | ---: | ---: |
| Compaction Triggered | `3/3` (3 total events) | `3/3` (6 total events: 3 swap + 3 follow-on sync) |
| Prewarm Swap Hit (1st 75% boundary) | `0/3` | `3/3` |
| Compactor Mode (`llm-iterative` / fallback) | `3 / 0` | `6 / 0` |
| 1st-Boundary Stall Latency — Mean / Max | **`5,168.61 ms`** / `5,377.65 ms` | **`0.97 ms`** / `2.09 ms` (**`-99.98%`**) |
| Cumulative Session Stall — Mean / Max (P95) | **`5,168.61 ms`** / `5,377.65 ms` | **`5,392.46 ms`** / `5,589.34 ms` (`+4.3%`) |
| Total End-to-End Duration — Mean | `20,070 ms` | `22,897 ms` (`+2,827 ms`) |
| Prefix Drift Count | `0` | `0` |
| Fact Recall (Code `pass^3`) | `PASS (3/3)` | `PASS (3/3)` |
| Judge Recall / Grounding (`gpt-6.3-astra`) | `3/3` · `0/3` | `3/3` · `0/3` |
| Total Tokens — Mean (Agent + Compactor) | `29,118` (`24,470 + 4,648`) | `33,449` (`25,411 + 8,038`, `Δ +4,331` / `+14.9%`) |
| Agent KV-Cache Hit Rate | `67.4%` | `54.6%` (`-12.8pp`) |

### Per-Trial Breakdown

| Group | Trial | Compaction Events (Mode / Summary / Stall) | Total Stall | Compactor Call | E2E Duration | Drift | Code | Judge (R/G) | Total Tokens (Agent + Comp) |
| --- | ---: | --- | ---: | ---: | ---: | ---: | --- | ---: | ---: |
| S · Sync 75% | #1 | `sync_blocking` / `llm-iterative` (`5,377.65 ms`, drop 9 @ `5,479` tok) | `5,377.65 ms` | `5,373 ms` | `22,331 ms` | `0` | PASS | `1/0` | `30,393` (`25,647 + 4,746`) |
| P · Pre-emptive | #1 | `preemptive_swap` (`2.09 ms`, drop 5 @ `5,351` tok) → `sync_fallback` (`5,424.09 ms`, drop 7 @ `4,236` tok) | `5,426.18 ms` | `9,014 ms` | `22,764 ms` | `0` | PASS | `1/0` | `32,461` (`24,581 + 7,880`) |
| S · Sync 75% | #2 | `sync_blocking` / `llm-iterative` (`4,820.41 ms`, drop 9 @ `5,002` tok) | `4,820.41 ms` | `4,820 ms` | `18,546 ms` | `0` | PASS | `1/0` | `28,068` (`23,509 + 4,559`) |
| P · Pre-emptive | #2 | `preemptive_swap` (`0.40 ms`, drop 5 @ `5,346` tok) → `sync_fallback` (`5,161.45 ms`, drop 7 @ `5,635` tok) | `5,161.85 ms` | `9,406 ms` | `23,524 ms` | `0` | PASS | `1/0` | `35,149` (`27,068 + 8,081`) |
| S · Sync 75% | #3 | `sync_blocking` / `llm-iterative` (`5,307.78 ms`, drop 9 @ `5,118` tok) | `5,307.78 ms` | `5,307 ms` | `19,333 ms` | `0` | PASS | `1/0` | `28,894` (`24,254 + 4,640`) |
| P · Pre-emptive | #3 | `preemptive_swap` (`0.41 ms`, drop 5 @ `5,244` tok) → `sync_fallback` (`5,588.93 ms`, drop 7 @ `4,217` tok) | `5,589.34 ms` | `9,724 ms` | `22,404 ms` | `0` | PASS | `1/0` | `32,737` (`24,583 + 8,154`) |

### Honest Interpretation & Architectural Tradeoffs

1. **Single-boundary stall elimination works as designed (`-99.98%`)**: At the initial 75% boundary (Turn 5), Group P swapped its background-prepared `llm-iterative` 6-element summary in **`0.97 ms` mean** (`2.09 ms`, `0.40 ms`, `0.41 ms`) vs. Group S's **`5,168.61 ms` mean** blocking wait, with `0` prefix drift, `3/3` Code `pass^3`, `3/3` Judge Recall, and `0/3` post-compaction re-reads.
2. **Shallow-split residual effect (why cumulative stall and tokens rose in Group P)**: Because prewarm froze an earlier 60% boundary (`droppedCount = 5`) instead of Sync's later 75% boundary (`droppedCount = 9`), Group P's post-swap context remained much fuller (`~60%` vs. Group S's `~33%`). Reading `docs/release-checklist.md` on the immediately following turn pushed Group P across 75% a second time (`4,217–5,635` tok) without a queued replacement draft, triggering a synchronous `sync_fallback` compaction (`+5,161–5,589 ms` stall, a 2nd `llm-iterative` compactor call adding `+3,390` mean compactor tokens, and `-12.8pp` KV-cache hit rate from two prefix resets). This is a genuine architectural tradeoff of fixed 60%/75% prewarm-and-swap without immediate post-swap re-arming.
3. **Grounding parity (`0/3` in both S and P)**: Both groups achieved `3/3` Code `pass^3` and `3/3` Judge Recall (all Turn-1 facts `REL-501`, `src/payment.ts:42`, `IdempotencyLockRaceException` / `ord_98421`, `.tmp/tool-outputs/*.log`, and `NO-GO` survived compaction), while single-model `deepseek-chat` lost the strict `gpt-6.3-astra` Grounding point on all 6 trials for minor over-extrapolations (e.g., citing `134` vs `133` log lines, attributing `await Promise.resolve()` to L42 instead of L43, or overstating checklist/metrics gates)—consistent with Group A's grounding gap in Section 1.
4. **Controlled micro-window caveat**: `contextWindowTokens=5500` is a controlled micro-benchmark proving real LLM latency overlap and shallow-split mechanics, not a 128k production long-context summarization fidelity or latency test.
5. **60%–74% speculative prewarm waste caveat**: Sessions that finish between `60%` and `74%` context usage without ever reaching `75%` still trigger and pay for one unused background summarization LLM call (speculative token waste), even when the draft is aborted or discarded on loop exit.
6. **Reproduction**: Run `npm run bench:compaction -- --live --k 3` with `LLM_*` (`deepseek-chat`) and `JUDGE_*` (`gpt-6.3-astra`) loaded privately into the process environment (temperatures unset). Raw artifacts are written to git-ignored `evals/reports/2026-12-27T10-42-22-195Z-compaction-live/{summary.md,results.jsonl}`.
