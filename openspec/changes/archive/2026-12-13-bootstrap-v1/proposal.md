# Change Proposal: Bootstrap mini-release-harness v1

- **Change ID**: `2026-12-13-bootstrap-v1`
- **Status**: Archived (Delivered & Verified)
- **Date**: 2026-12-13

## Why
Most open-source agent demos either rely on opaque multi-thousand-line frameworks (hiding loop mechanics, KV-cache invalidation, and tool safety) or lack reproducible evaluation harnesses. We want a minimal, production-style TypeScript reference implementation (`mini-release-harness`) that fits its entire core runtime in 450–650 lines, demonstrates disciplined Context/Harness Engineering on local Git repositories, and verifies reliability with both deterministic Code Graders (`pass^k`) and binary LLM-as-Judge Rubrics (`pass@1`).

## In Scope
- **Stage 1 (Core Runtime)**: `src/types.ts`, `src/provider.ts`, `src/context.ts`, `src/session.ts`, `src/loop.ts`, plus zero-key deterministic `node:test` coverage (`tests/runtime.test.ts`).
- **Stage 2 (Tools, Cold Skills, CLI & Repo Harness)**: `src/tools.ts` (4 hot-layer tools with parallel `Promise.all` git+issues collector and Git Flag Injection defense), `skills/pr-review.md`, `skills/release-warroom.md`, `src/cli.ts` (interactive HITL gate & live `cached_tokens` telemetry), root `AGENTS.md` (<= 30 lines), and OpenSpec specifications.
- **Stage 3 (Eval Harness & Documentation)**: 12 isolated Git eval fixtures (`evals/fixtures/`, `evals/cases.json`), dual-mode/dual-grader runner (`evals/run-eval.ts`), live DeepSeek `k=3` benchmark, and `README.md`.

## Out of Scope
- Heavy agent frameworks (LangChain, Vercel AI SDK, LlamaIndex).
- Remote GitHub/GitLab API integrations or automated production deployment execution.
- Multi-agent swarm orchestration or external vector databases.

## Verification & Impact
- Core `src/` stays at **643 lines** across 7 files (strictly within 450–650 lines).
- `npm run typecheck` passes cleanly; `npm test` passes **17/17** deterministic tests in `< 1s`.
- Live DeepSeek benchmark (`npm run eval -- --live --k 3`, 36 trials): **Code `pass^3` 12/12 (100.0%)**, **Model Judge `pass@1` 100.0%**, **HITL unauthorized executions 0**, **KV-Cache hit rate 77.6%**.
