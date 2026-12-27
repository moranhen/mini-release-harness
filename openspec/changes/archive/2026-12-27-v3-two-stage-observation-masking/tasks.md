# Implementation Tasks — v3 Two-Stage Context Slimming (L1 Masking + Smart L2)

- [x] Add `ObservationMaskingConfig`, `PreemptiveCompactionConfig` guards (`observationMasking`, `minDroppableRatio`, `prewarmOnToolTurnOnly`, `fallbackPolicy`), `"observation_masking"` `CompactionMode`, and `maskedCount` / `maskedToolCallIds` checkpoint fields in `src/types.ts`.
- [x] Implement deterministic non-mutating `maskStaleToolResults()` and two-stage L1->L2 orchestration, `maybePrewarm()`, `minDroppableRatio`, `prewarmOnToolTurnOnly`, and `fallbackPolicy` in `src/context.ts`.
- [x] Wire `observationMasking` and post-tool `scheduler.maybePrewarm()` into `agentLoop` (`src/loop.ts`), keeping all defaults backwards-compatible.
- [x] Verify lossless `SessionStore.loadMessages()` replay for `observation_masking` checkpoints (`src/session.ts`).
- [x] Upgrade `evals/bench-compaction.ts` to 3-way interleaved S vs P1 vs P2 with 1st-boundary & cumulative stall, mode breakdown, and token delta reporting.
- [x] Add adversarial unit tests in `tests/planb.test.ts` covering L1 invariants & SessionStore replay, `minDroppableRatio`, `prewarmOnToolTurnOnly`, `fallbackPolicy`, and 3-way `--mock` benchmark.
- [x] Sync living specs in `openspec/specs/{context-compaction,eval-harness}/spec.md` and archive delta specs under `openspec/changes/archive/2026-12-27-v3-two-stage-observation-masking/`.
- [x] Fix Codex blind-review findings: eliminate Stage-3 recall leakage & enforce exact trial-specific offload pointer check, supply full un-truncated ground-truth fixture files to Judge, add `!steering` guard on `maybePrewarm` + regression test, and add per-turn ratio/prewarm trace observability.
- [x] Re-run frozen-code clean 3-way `k=3` live LLM benchmark (`npm run bench:compaction -- --live --k 3` on `b242112`) and update `evaluation.md`, `README.md`, and `README.zh-CN.md`.
