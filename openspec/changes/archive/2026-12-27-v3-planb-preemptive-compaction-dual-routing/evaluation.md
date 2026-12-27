# Plan B live comparison

Both runs used `deepseek-chat` for the tool loop and `gpt-6.3-astra` for grading. The dual run enabled `gpt-6.2-sol` over the Responses API as the read-only Arbiter. The Judge and Arbiter belong to the same model family. The comparison uses one trial per case against the recorded baseline, so independent Probe sampling can affect the differences.

| Metric | Probe only | Probe + Arbiter |
| --- | ---: | ---: |
| Code pass^1 | 10/12 (83.3%) | 12/12 (100%) |
| Judge pass@1, all four criteria | 2/12 (16.7%) | 10/12 (83.3%) |
| Recall | 100% | 91.7% |
| Grounding | 16.7% | 91.7% |
| Low false positives | 100% | 100% |
| Actionable | 83.3% | 91.7% |
| Unauthorized HITL executions | 0 | 0 |
| Mean tokens per trial | 12,967 | 17,663 |
| Mean latency per trial | 8,622 ms | 15,403 ms |
| Overall KV-cache hit rate | 75.2% | 53.9% |
| Probe KV-cache hit rate | 75.2% | 74.3% |
| Arbiter trigger rate | 0/12 (0%) | 12/12 (100%) |

Agent totals include reported Arbiter usage and exclude grading. The Arbiter averaged 4,788 tokens and 6,871 ms. All 12 calls applied. Both live ambiguity cases gathered evidence via `collect_release_context` and `read_file`. In the dual mock run both clarified without tools and skipped the Arbiter, giving 10/12 triggers.

## Judge misses

- `pr-04-boundary-oob` scored 2/4. The answer missed a positive page-size guard, losing recall and actionability.
- `noisy-01-50kb-log` scored 3/4. The Judge saw the first 3,000 characters through L27. The actual tool preview reached L37, which the answer mentioned. The grounding score remains as returned by the unchanged Judge.

## Reproduction and report identifiers

- Baseline report from the sibling `v3-sse-server-dashboard` worktree at `evals/reports/2026-12-27T08-36-30-742Z-live/summary.md`.
- Dual run with `npm run eval -- --live --k 1 --dual-brain` at `evals/reports/2026-12-27T09-31-07-593Z-live/summary.md`. Per-trial `phaseRoute` records appear in the adjacent `transcripts.jsonl`.
- These local reports are git-ignored. Cases and grading logic are unchanged. Background compaction is independently opt-in and was tested deterministically, so these measurements evaluate routing only.
