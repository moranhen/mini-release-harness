# Delta Spec: http-sse-dashboard (2026-12-27-v3-runtime-server-dashboard)

## ADDED Requirements

### Requirement: Native `node:http` Multi-Session Server and Per-Session Steering Lock
`createHarnessServer(opts)` SHALL run concurrent isolated `agentLoop` instances across distinct sessions on native `node:http`, route mid-run `POST /api/sessions/:id/messages` into a per-session FIFO `steeringQueue` (`202 { queued: "steering" }`), reject messages with `409` during `waiting_hitl` or abort unwind, and unconditionally clear `steeringQueue` on run exit.

#### Scenario: Concurrent sessions and mid-run steering serialization
- **WHEN** two distinct sessions run concurrently and a second message arrives for one running session
- **THEN** distinct sessions SHALL execute in parallel while the same-session second message SHALL enqueue into live steering without spawning a second `agentLoop`.

### Requirement: Lossless `Last-Event-ID` SSE Streaming and Idempotent Fail-Closed Async HITL
`GET /api/sessions/:id/events` SHALL persist events with monotonic `seq` before broadcasting and support gap-free, duplicate-free `Last-Event-ID` replay; high-risk tools SHALL suspend into `waiting_hitl` with `hitl_required` SSE events, Fail-Closed timeout auto-denial, and idempotent `POST /api/sessions/:id/hitl/:approvalId` resolution (`200 alreadyResolved` for duplicate matching decisions, `409` for conflicting/late decisions).

#### Scenario: SSE reconnect after disconnect and async HITL timeout/idempotency
- **WHEN** an SSE client disconnects at `#k` and reconnects with `Last-Event-ID: k`, or an operator resolves/repeats/times out an async HITL gate
- **THEN** SSE SHALL replay `#(k+1)..N` with zero duplicates and zero gaps
- **AND** async HITL SHALL execute an approved tool at most once and MUST NOT execute a denied, aborted, or timed-out tool.

### Requirement: HTTP Security Boundaries (Path Traversal, Bounded Body, CSRF)
`HarnessServer` SHALL reject `..` traversal or invalid `sessionId`/`approvalId`/`workspaceRoot` with `400`, reject bodies exceeding `maxBodyBytes` (Content-Length or chunked) with `413` + `Connection: close`, reject cross-origin `Origin` POSTs with `403`, and reject JSON mutating POSTs missing `Content-Type: application/json` with `415`.

#### Scenario: Cross-origin CSRF and oversized chunked payload blocked
- **WHEN** a client sends a cross-origin `POST` or a chunked body exceeding `maxBodyBytes`
- **THEN** the server SHALL reject cross-origin requests with `403`, non-JSON requests with `415`, and oversized bodies with `413` + `Connection: close`.

### Requirement: Zero-Build Chinese Bilingual Observability & HITL Web Dashboard
`renderDashboardHtml()` in `src/dashboard.ts` SHALL serve a zero-build 3-column Chinese bilingual cockpit with collapsed legacy/stale sessions (`历史会话（旧前缀基线，仅供查看）`), a Chinese Welcome & Quick-Start Guide with 3 one-click demo buttons, an HTML-escape-first XSS-safe Markdown renderer (allowing only `http://`/`https://` links), collapsible tool-call/result pill cards, a high-contrast Chinese async HITL card, 4 Chinese engineering metric cards, and a dedicated SSE Stream Inspector with `Last-Event-ID` and `模拟断线续传`.

#### Scenario: Safe Markdown rendering and clean separation of business chat vs. SSE inspector
- **WHEN** the dashboard renders untrusted `<script>`, `<img onerror>`, and `javascript:` links alongside Markdown headings, bold, code blocks, lists, and tables
- **THEN** all raw HTML and non-HTTP(S) link schemes SHALL be neutralized while valid Markdown renders cleanly
- **AND** raw engineering telemetry/SSE frames SHALL appear in the dedicated right-hand SSE Stream Inspector rather than cluttering the center business conversation.
