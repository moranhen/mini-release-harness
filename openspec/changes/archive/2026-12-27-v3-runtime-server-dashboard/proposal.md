# Change Proposal: v3 Runtime Safety, Multi-Session HTTP/SSE Server & Chinese Bilingual Dashboard

- **Change ID**: `2026-12-27-v3-runtime-server-dashboard`
- **Status**: Archived (Delivered & Verified)
- **Date**: 2026-12-27

## Why
While v1/v2 established the zero-framework CLI runtime, MCP lazy-loading, 6-element iterative compaction, and offline dreaming, production-grade agent harnesses still need three essential engineering capabilities:
1. **Deterministic infinite-retry protection**: A tool `(toolName, canonicalArgs)` 3-consecutive-failure circuit breaker so malformed or repeatedly denied tool calls halt cleanly instead of burning turns and tokens.
2. **Workspace-local instruction mounting without cache breakage**: Turn-0 frozen loading of optional `<workspaceRoot>/AGENTS.md` with strict symlink sandbox protection, bounded I/O, and prompt-injection boundary neutralization.
3. **Interactive multi-session service & interview-grade observability cockpit**: A native `node:http` REST + SSE server with lossless `Last-Event-ID` replay, per-session steering lock, CSRF/Origin guards, idempotent Fail-Closed async HITL, and a zero-build Chinese bilingual 3-column Web Dashboard separating clean business conversation (with XSS-safe Markdown and collapsible tool cards) from live engineering telemetry and SSE traces.

## In Scope
- **Runtime Circuit Breaker (`src/loop.ts`, `src/types.ts`)**: `canonicalizeToolArgs()` recursive key normalization, 3-consecutive-failure circuit breaker (`maxConsecutiveToolFailures`, default `3`), sibling synthetic `tool_result` backfill, `circuit_breaker` audit event, and failure-streak reset on success, steering, and outer `followUp`.
- **Turn-0 Frozen `AGENTS.md` Loader (`src/tools.ts`, `src/cli.ts`, `src/server.ts`)**: `loadWorkspaceAgentsGuide()` + `composeSystemPromptWithAgentsGuide()` with `safePath()` symlink guard, bounded `readSync`, UTF-8 boundary-safe 8KB cap, closing `</workspace_agents_guide>` neutralization, lower-precedence framing, and zero mid-session prefix drift.
- **Native HTTP/SSE Multi-Session Server (`src/server.ts`, `src/session.ts`, `src/cli.ts`)**: `HarnessServer` (`npm run serve`), monotonic `seq` + `SessionStore.subscribe()`/`getEventsAfter()`, lossless `Last-Event-ID` replay, per-session single-active steering lock, idempotent Fail-Closed async HITL, CSRF Origin/Content-Type checks, bounded body reader (`413`), and cross-restart observability metrics (`GET /api/health` exposing `currentPrefixHash`).
- **Chinese Bilingual Observability Cockpit (`src/dashboard.ts`)**: Zero-build 3-column layout, collapsed legacy/stale session `<details>` group, Chinese Welcome & Quick-Start Guide with 3 one-click demos, XSS-safe zero-dep Markdown renderer, collapsible tool-call/result pill cards, high-contrast async HITL approval card, 4 Chinese engineering metric cards, and dedicated SSE Stream Inspector with `模拟断线续传`.
- **OpenSpec & Deterministic Tests**: Synced living specs (`agent-runtime`, `release-tools`, `http-sse-dashboard`), archived v3 change bundle, and deterministic unit tests (`tests/runtime.test.ts`, `tests/server.test.ts`).

## Out of Scope
- Heavy agent or web frameworks (Express, Fastify, React, Vite, LangChain, Vercel AI SDK) or external CDN assets.
- Multi-node distributed session state (Redis/Postgres) or external OAuth/RBAC identity providers.
- Pushing changes or opening remote PRs automatically.

## Verification & Impact
- Runtime dependencies remain strictly `zod`-only with zero frontend build steps.
- `npm run typecheck` passes with 0 errors.
- `npm test` passes all deterministic `node:test` cases (covering runtime, circuit breaker, Turn-0 `AGENTS.md`, HTTP/SSE server, CSRF/security, dashboard JS syntax, and Markdown XSS defense) with zero hanging handles.
- `npm run eval -- --mock` passes `12/12` (`Code pass^3: 12/12`, `Judge pass@1: 100.0%`, `HITL unauth: 0`).
