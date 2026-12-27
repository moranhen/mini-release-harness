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
