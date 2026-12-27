# Change Proposal: v3 Plan B Pre-emptive Compaction and Phase-Aware Dual-Brain Routing

- **Change ID**: `2026-12-27-v3-planb-preemptive-compaction-dual-routing`
- **Status**: Archived (implementation and verification recorded in tasks.md)
- **Date**: 2026-12-27

## Why
Move compaction latency off the critical path and verify evidence-grounded final verdicts with an independent strong model while preserving the Probe's cached tool loop and HITL controls.

## In Scope
- Optional 60% prewarm / 75% atomic swap with immutable snapshots, safe tool boundaries, in-flight reuse, deterministic fallback, and cancellation.
- Optional one-turn, tools-empty Grounding Arbiter with real observed evidence and fail-safe Probe draft fallback.
- Append-only audit and token accounting, CLI/eval flags, deterministic regression tests, and the real 12-case cross-vendor live evaluation.

## Design for Deletion
Both features SHALL be independently optional configuration on `AgentLoopOptions`. Removing either configuration SHALL restore the existing single-provider/high-threshold behavior without changes to tools, system prefix, or dependencies. Runtime dependencies remain `zod` only.

## Out of Scope
New frameworks, write-capable Arbiter tools, dynamic system prefix metadata, remote pushes, and PR creation.

## Verification impact
Exercise ready and pending swaps, aborted and invalid drafts, evidence gating, HITL isolation, replay, accounting and fail-safe routing offline. Compare a live 12-case dual run with the recorded single-provider baseline using the same graders. Report model cost proxies and quality together in [the evaluation results](evaluation.md).
