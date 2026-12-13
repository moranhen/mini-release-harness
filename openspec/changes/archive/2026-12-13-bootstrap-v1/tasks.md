# Implementation Tasks — 2026-12-13-bootstrap-v1

## Stage 1: Core Runtime & Deterministic Unit Tests
- [x] Create `.gitignore` (ignoring `.env`, `node_modules/`, `.tmp/`, `sessions/`, `evals/reports/`), `.env.example`, `package.json`, and `tsconfig.json`.
- [x] Implement `src/types.ts` (`AgentMessage`, `ToolDef`, `UsageStats`, `SessionEvent`, `PreToolHook`, `LoopResult`).
- [x] Implement `src/provider.ts` (`OpenAICompatibleProvider` with DeepSeek/OpenAI cache parsing & API key redaction, `MockReplayProvider`, and `transformMessages()` with per-turn `turnIdMap` deduplication & orphan healing).
- [x] Implement `src/context.ts` (static prefix `sha256` + recursive `sort_keys`, `<runtime_metadata>` tail-only separation, UTF-8 boundary-safe `truncateAndOffload` with `cwd`-relative paths, and 75% whole-block `transformContext` with adjacent `user` merging).
- [x] Implement `src/session.ts` (append-only `sessions/<id>.jsonl`, `getEvents(from, to)`, `loadMessages()`, `getBaselinePrefixHash()`).
- [x] Implement `src/loop.ts` (dual-layer inner LLM<->Tool + outer `followUp`, `maxTurns`, `AbortSignal`, single-tool timeout, `.trim()` steering with synthetic `"Skipped due to user steering"` tool results, and `PreToolHook`).
- [x] Add comprehensive deterministic unit tests in `tests/runtime.test.ts` and pass `npm run typecheck && npm test`.

## Stage 2: Hot Tools, Cold Skills, CLI & Harness Docs
- [x] Implement `src/tools.ts` with 4 hot-layer tools (`read_file`, `grep_files` with hard cap, `collect_release_context` using `Promise.all` + `baseRef` Git Flag Injection guard + `--`, and `highRisk` `publish_release_draft`).
- [x] Author cold-layer SOPs in `skills/pr-review.md` and `skills/release-warroom.md`.
- [x] Implement `src/cli.ts` supporting `pr`/`warroom`, `--mock`, interactive fail-closed HITL prompt, per-turn `cached_tokens` hit rate, and end-of-run telemetry.
- [x] Create slim root `AGENTS.md` (<= 30 lines) and verify CLI offline demo with real interactive HITL rejection.
- [x] Keep total `src/` line count strictly within 450–650 lines (`643` lines verified).

## Stage 3: 12-Case Eval Suite, Live Benchmark & OpenSpec Restructuring
- [x] Create 12 self-contained isolated fixtures in `evals/fixtures/` (4 PR positive, 3 Warroom positive, 2 ambiguous negative, 2 prompt-injection negative, 1 78KB noisy CI log) and `evals/cases.json`.
- [x] Implement `evals/run-eval.ts` with per-trial isolated temp Git repos, Code Grader (`pass^k`), 4-item binary reason-before-score LLM-as-Judge (`pass@1`), `transcripts.jsonl`, and `summary.md` with Failure Trace Index.
- [x] Verify `npm run eval -- --mock` (Code `pass^3` 12/12, Judge `pass@1` 100%, HITL unauth 0).
- [x] Execute live DeepSeek benchmarks (`--live --k 1` and `--live --k 3` / 36 trials: Code `pass^3` 12/12, Judge `pass@1` 100%, HITL unauth 0, KV-Cache 77.6%) and record verified tables + Mermaid architecture in `README.md`.
- [x] Refactor specification layout into standard Fission AI OpenSpec (`openspec/config.yaml`, `openspec/specs/`, and archived change `openspec/changes/archive/2026-12-13-bootstrap-v1/`).
