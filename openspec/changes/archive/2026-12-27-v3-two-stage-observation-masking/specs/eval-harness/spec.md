# Delta Spec: eval-harness (3-Way Compaction Benchmark)

## MODIFIED Requirements

### Requirement: Controlled-Variable 3-Way Compaction Benchmark (S vs P1 vs P2)
Extend `evals/bench-compaction.ts` to run 3 interleaved controlled-variable groups (`sync`, `preemptive`, `two_stage`) on the identical isolated Git fixture and `contextWindowTokens = 5500` budget, reporting per-mode compaction breakdowns (`observation_masking` / `preemptive_swap` / `sync_fallback` / `sync_blocking`), 1st-boundary & cumulative stall latency, E2E duration, prefix drift, Code `pass^k`, Judge Recall/Grounding, mean total tokens with delta vs S, and Agent KV-cache hit rate.
