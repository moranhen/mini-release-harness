# Change Proposal: v3 Two-Stage Context Slimming (L1 Observation Masking + Smart L2 Pre-emptive Compaction)

- **Change ID**: `2026-12-27-v3-two-stage-observation-masking`
- **Status**: Archived (implementation, adversarial tests, and 3-way `k=3` live benchmark recorded in `tasks.md` and `evaluation.md`)
- **Date**: 2026-12-27

## Why
Our prior `k=3` live compaction benchmark (`2189c5b`) proved that naive 60%/75% pre-emptive background compaction (P1) cuts the first 75% turn-boundary stall by `-99.98%` (`5,169 ms -> 0.97 ms`), but exposed three structural trade-offs:
1. **Shallow-split double compaction**: Triggering L2 LLM summarization at 60% froze an early 5-message split (`droppedCount = 5` vs Sync's `9`), leaving ~60% residual occupancy that crossed 75% a second time on the next file read (`+5.4s` cumulative stall, `+14.9%` total tokens, `-12.8pp` KV-cache hit rate).
2. **60%–74% terminal-turn speculative waste**: Blindly arming an LLM prewarm call at 60% inside `beforeCall()` wastes a summarization LLM call whenever a session finishes between 60% and 74% without calling another tool.
3. **Zero-cost slimming left on the table**: Verbose/offloaded stale `role: "tool"` outputs occupy huge context budget even though they can be cleared deterministically in `<1 ms` and `0` LLM tokens while preserving `tool_call_id` pairing and `.tmp/tool-outputs/*.log` pointers.

## In Scope
- Opt-in L1 zero-cost `Observation Masking` (`maskStaleToolResults` + `ObservationMaskingConfig`) in `src/types.ts`, `src/context.ts`, and `src/loop.ts`, defaulting to OFF.
- Smarter L2 guards on `PreemptiveCompactionConfig`: `minDroppableRatio`, `prewarmOnToolTurnOnly` (+ `scheduler.maybePrewarm`), and `fallbackPolicy: "deterministic" | "sync_llm"`, all defaulting to legacy behavior.
- Lossless `SessionStore.loadMessages()` replay for `compactionMode: "observation_masking"` checkpoints (storing full masked `messages` + `maskedCount` + `maskedToolCallIds`).
- 3-way controlled-variable compaction benchmark (`evals/bench-compaction.ts`: **S** vs **P1** vs **P2**) in both `--mock` and `--live --k 3`.
- Adversarial unit tests in `tests/planb.test.ts`, synced living OpenSpec contracts, and updated bilingual README benchmarks.

## Out of Scope
- Any new runtime dependency (remains strictly `zod`-only).
- Changes to `src/server.ts`, `src/arbiter.ts`, or `.env`.
- Remote pushes or PR creation.
