# Implementation Tasks — 2026-12-27-v3-runtime-server-dashboard

## Stage 1: Runtime Safety (Circuit Breaker & Turn-0 Frozen `AGENTS.md`)
- [x] Implement `canonicalizeToolArgs()` and 3-consecutive-failure `(toolName, canonicalArgs)` circuit breaker in `src/loop.ts` with `circuit_breaker` event, sibling synthetic `tool_result` backfill, and streak reset on success/steering/`followUp`.
- [x] Implement Turn-0 frozen `loadWorkspaceAgentsGuide()` and `composeSystemPromptWithAgentsGuide()` in `src/tools.ts` with `safePath()` symlink guard, bounded `readSync`, UTF-8 safe cap, closing-tag neutralization, and lower-precedence framing; wire into `src/cli.ts` and `src/server.ts`.
- [x] Verify deterministic runtime unit tests in `tests/runtime.test.ts` covering circuit breaker trips/resets and `AGENTS.md` security/prefix invariants.

## Stage 2: Native HTTP/SSE Multi-Session Server & Async HITL Gateway
- [x] Extend `src/types.ts` and `src/session.ts` with monotonic `seq`, `strictId`, real-time `subscribe()`, `getEventsAfter(afterSeq)`, observability aggregation (`getMetrics()`, `getSummary()`, `listSessions()`), and SSE/HITL event variants.
- [x] Implement `src/server.ts` and `cli.ts serve` with multi-session concurrency isolation, per-session steering lock, lossless `Last-Event-ID` SSE streaming, idempotent Fail-Closed async HITL, bounded JSON body reader (`413`), path-traversal rejection (`400`), CSRF `Origin`/`Content-Type` guards (`403`/`415`), and `/api/health` `currentPrefixHash` reporting.
- [x] Verify deterministic server integration tests in `tests/server.test.ts` covering concurrency, SSE reconnect replay, steering lock, async HITL approve/deny/idempotency/timeout, restart recovery, and HTTP/CSRF security with zero hanging handles.

## Stage 3: Chinese Bilingual Observability Cockpit & OpenSpec Sync
- [x] Upgrade `src/dashboard.ts` to a zero-build 3-column Chinese bilingual cockpit (collapsed legacy `<details>` sessions, Welcome & Quick-Start Guide with 3 one-click demos, XSS-safe zero-dep Markdown renderer, collapsible tool-call/result pill cards, high-contrast async HITL card, 4 Chinese engineering metric cards, and dedicated SSE Stream Inspector with `模拟断线续传`).
- [x] Add deterministic unit tests in `tests/server.test.ts` verifying dashboard JS parses with `vm.Script`, Safe Markdown blocks `<script>`, `<img onerror>`, and `javascript:` links while rendering headings/bold/code/lists/tables, and Chinese UI/demo controls are served cleanly.
- [x] Sync living OpenSpec contracts (`openspec/specs/agent-runtime/spec.md`, `openspec/specs/release-tools/spec.md`, `openspec/specs/http-sse-dashboard/spec.md`), archive this change under `openspec/changes/archive/2026-12-27-v3-runtime-server-dashboard/`, and pass `npm run typecheck`, `npm test`, and `npm run eval -- --mock`.
