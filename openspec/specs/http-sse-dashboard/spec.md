# HTTP/SSE Multi-Session Server & Observability Dashboard Specification

## Purpose
Define the zero-framework native `node:http` multi-session REST + SSE server (`src/server.ts`, `cli.ts serve`) and the built-in zero-build Chinese bilingual Observability & Async HITL Web Dashboard (`src/dashboard.ts`), ensuring cross-session concurrency isolation, per-session steering serialization, lossless `Last-Event-ID` SSE replay, idempotent Fail-Closed async HITL, HTTP/CSRF security hardening, and XSS-safe Markdown rendering.

## Requirements

### Requirement: Native `node:http` Multi-Session Server and Per-Session Steering Lock
`createHarnessServer(opts)` SHALL serve REST and SSE endpoints using only Node.js built-in `node:http` (reusing `agentLoop`, `SessionStore`, and Turn-0 frozen prompts), isolate concurrent runs across distinct sessions, and enforce a strict per-session single-active execution lock.

#### Scenario: Concurrent multi-session isolation and per-session steering queue
- **WHEN** two distinct sessions receive `POST /api/sessions/:id/messages` concurrently
- **THEN** the server SHALL return `202 Accepted` for each and execute their `agentLoop` instances concurrently with independent `AbortController`s and Turn-0 frozen system prompts
- **AND** when a second `POST /api/sessions/:id/messages` arrives for a session already in `running` state, the server MUST NOT start a second overlapping `agentLoop` and SHALL enqueue the message into that session's FIFO `steeringQueue` (`202 { queued: "steering" }`)
- **AND** when the session is in `waiting_hitl` state or unwinding an `abort`, `POST /api/sessions/:id/messages` SHALL return `409 Conflict`
- **AND** upon run completion, error, or abort, `steeringQueue` SHALL be unconditionally cleared so stranded steering messages MUST NOT leak into subsequent runs.

---

### Requirement: Lossless `Last-Event-ID` SSE Streaming and Graceful Shutdown
`GET /api/sessions/:id/events` SHALL persist every `SessionEvent` to append-only JSONL with monotonic 1-based `seq` before broadcasting, replay missed events after `Last-Event-ID` without race/gaps/duplicates, emit periodic keepalive heartbeats, and release all sockets/timers cleanly on disconnect or `server.close()`.

#### Scenario: Mid-run SSE disconnect and exact `Last-Event-ID` resume
- **WHEN** an SSE client disconnects mid-run after receiving event `#k` and later reconnects with `Last-Event-ID: k` header (or `?lastEventId=k` query parameter)
- **THEN** disconnecting SSE MUST NOT abort the running `agentLoop`
- **AND** reconnecting SHALL synchronously replay all persisted events with `seq > k` from disk and immediately subscribe in-memory within the same event-loop turn, deduplicating by `lastSentSeq` so every event from `#(k+1)` onward is delivered in strict monotonic order with zero gaps and zero duplicates
- **AND** `await server.close()` SHALL abort active runs, finalize pending HITL gates Fail-Closed, clear all heartbeat/HITL timers, and close SSE streams without leaving hanging handles.

---

### Requirement: Idempotent Fail-Closed Async HITL Gateway
High-risk tool calls inside `HarnessServer` SHALL suspend via an async `PreToolHook` into `waiting_hitl`, publish `hitl_required` over SSE, resolve exclusively via `POST /api/sessions/:id/hitl/:approvalId` (or fail-closed timeout/abort), and enforce strict idempotency.

#### Scenario: Approve, deny, duplicate idempotency, and Fail-Closed timeout
- **WHEN** a high-risk tool triggers `hitl_required` with `approvalId` and `timeoutMs`
- **THEN** approving via `POST /api/sessions/:id/hitl/:approvalId` with `{ approved: true }` SHALL append `hitl_resolved`, resume execution once, and return `200`; repeating the same decision SHALL return `200 { alreadyResolved: true, idempotent: true }` without re-executing the tool, while sending a conflicting decision SHALL return `409`
- **AND** denying with `{ approved: false }`, aborting the session, or exceeding `timeoutMs` SHALL append `hitl_resolved` (`approved: false`, with `timedOut: true` on timeout), MUST NOT execute the tool, and late approvals after timeout SHALL return `409`.

---

### Requirement: HTTP Input Validation, Bounded Body, and CSRF Protection
`HarnessServer` SHALL validate all session/approval identifiers and workspace paths before filesystem I/O, enforce bounded request body reading, and block cross-origin CSRF POSTs.

#### Scenario: Path traversal, oversized payload, and cross-origin CSRF rejection
- **WHEN** a request contains `..` in the raw URL path, an invalid `sessionId` (not matching `^[a-zA-Z0-9_-]{1,64}$`), an invalid `approvalId` (not matching `^[a-zA-Z0-9_-]{1,128}$`), or a `workspaceRoot` escaping the server workspace
- **THEN** the server SHALL reject it with `400 Bad Request` before accessing disk
- **AND** payloads exceeding `maxBodyBytes` (via `Content-Length` or `Transfer-Encoding: chunked`) SHALL be rejected with `413 Payload Too Large` and `Connection: close`
- **AND** mutating `POST` requests with an `Origin` header not matching `http://<host>` (case-insensitive) SHALL be rejected with `403 Forbidden`, and JSON mutating routes (`/api/sessions`, `/messages`, `/hitl/:id`) without `Content-Type: application/json` SHALL be rejected with `415 Unsupported Media Type`.

---

### Requirement: Session Observability Aggregation and Cross-Restart Recovery
`GET /api/sessions`, `GET /api/sessions/:id`, and `GET /api/health` SHALL expose live and persisted observability metrics (`prefixHash`, `prefixDriftCount`, `kvCacheHitRate`, `p95LatencyMs`, `turnCount`, `totalTokens`, `estimatedCostUsd`, `compactionCount`, `circuitBreakerCount`, `hitlEvents`, and `currentPrefixHash`) and seamlessly restore prior sessions after server restart.

#### Scenario: Recovering session history and baseline prefix across server restart
- **WHEN** a new `HarnessServer` starts pointing to an existing `sessionsDir`
- **THEN** previously persisted sessions SHALL appear in `GET /api/sessions` with restored token/cache/P95 metrics
- **AND** sending a follow-up message to a persisted session SHALL load prior messages (healing any crash-orphan `tool_calls` read-only) and the latest effective baseline `prefixHash` with `0` unexpected prefix drifts.

#### Scenario: Snapshot-per-Session + TTL hybrid rebase policy across restarts
- **WHEN** `HarnessServer` creates a session via `POST /api/sessions`
- **THEN** it SHALL record the current `memoryVersion` (if a snapshot exists) and canonical `toolsetHash` in `session_meta`
- **AND** when resuming an existing session within `cacheTtlMs` (default `600_000` ms) whose pinned `memoryVersion` snapshot still exists on disk and whose `toolsetHash` matches, it SHALL keep loading that pinned snapshot with `0` drift and `0` rebase
- **AND** when `idleMs >= cacheTtlMs` OR the pinned snapshot file is missing, it SHALL upgrade to the latest snapshot and authorize Turn-1 `prefix_rebased` (`"memory_upgraded"` if version changed, else `"cache_ttl_expired"`)
- **AND** when the server's `toolsetHash` differs from the latest recorded `toolsetHash`, it SHALL authorize Turn-1 `prefix_rebased` (`"toolset_changed"`, recording `newToolsetHash`)
- **AND** within `cacheTtlMs` with identical `memoryVersion` and `toolsetHash` (such as an unexpected external `AGENTS.md` edit while cache is hot), it SHALL strictly fire `prefix_drift` / `PrefixDriftError`.

---

### Requirement: Zero-Build Chinese Bilingual Observability & HITL Web Dashboard
`GET /` SHALL serve a self-contained zero-build HTML/CSS/Vanilla JS cockpit (`renderDashboardHtml()` in `src/dashboard.ts`) with Chinese UI labels (preserving key English technical terms in parentheses), clean separation of business conversation vs. engineering SSE observability, XSS-safe Markdown rendering, legacy session isolation, and race-safe session switching.

#### Scenario: 3-column cockpit layout, legacy session collapse, and one-click demos
- **WHEN** a user opens `GET /` in a browser
- **THEN** the page SHALL render a 3-column layout: Left session list (`+ 新建演示会话`, separating current sessions from legacy/stale sessions collapsed by default inside `<details>` labeled `历史会话（旧前缀基线，仅供查看）`), Center clean business conversation (showing a Chinese Welcome & Quick-Start Guide with 3 one-click demo buttons on first load, collapsible tool-call/result pill cards, high-contrast Chinese Async HITL approval card, and 3 demo triggers above the composer), and Right engineering observability panel (4 Chinese metric cards for `前缀守卫 (Prefix SHA-256)`, `KV-Cache 命中率`, `性能与成本 (Turn P95)`, and `风控与上下文`, plus a dedicated SSE Stream Inspector with `Last-Event-ID` indicator and `模拟断线续传` button)
- **AND** rapid session switching SHALL close prior `EventSource` handles, guard async fetches with `targetId` staleness checks, and debounce metric refreshes during SSE replay.

#### Scenario: XSS-safe zero-dependency Markdown rendering
- **WHEN** assistant messages contain Markdown (`#`/`##`/`###`, `**bold**`, `*italic*`, inline code, fenced code blocks, lists, tables, blockquotes, `https://` links) mixed with untrusted HTML or dangerous URL schemes (`<script>alert(1)</script>`, `<img src=x onerror=alert(1)>`, `[click](javascript:alert(1))`)
- **THEN** the dashboard's Markdown renderer SHALL HTML-escape all raw HTML characters (`&`, `<`, `>`, `"`, `'`) FIRST before applying Markdown formatting
- **AND** SHALL allow links ONLY for `http://` and `https://` schemes, neutralizing all `<script>`, `<img onerror>`, and `javascript:` payloads while cleanly rendering valid Markdown structures.

### Requirement: Phase routing and prefix rebase in the SSE inspector
The dashboard SHALL display `phase_route` and `prefix_rebased` telemetry on live delivery and replay.

#### Scenario: Receive a routing or prefix rebase audit event
- **WHEN** an SSE event describes a phase decision (`phase_route`) or an authorized cross-restart prefix rebase (`prefix_rebased`)
- **THEN** the inspector SHALL subscribe to both event types, show escaped model labels/status/latency/Arbiter tokens for `phase_route`, and render `prefix_rebased` as an amber/info notice (`PREFIX REBASED · reason=... · old -> new`) distinct from the red `PREFIX DRIFT ALERT`
- **AND** SHALL refresh session metrics and distinguish the Probe-only cost estimate.
