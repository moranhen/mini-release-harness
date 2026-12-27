# Delta Spec: agent-runtime (2026-12-27-v3-runtime-server-dashboard)

## ADDED Requirements

### Requirement: Tool `(toolName, canonicalArgs)` Circuit Breaker
`agentLoop()` SHALL track consecutive failures per `(toolName, canonicalArgs)` pair and halt execution when identical failures reach `maxConsecutiveToolFailures` (default `3`; disabled when `<= 0`).

#### Scenario: Canonical argument normalization and 3-consecutive-failure trip
- **WHEN** the same tool fails `3` consecutive times with semantically identical JSON arguments (even with reordered object keys or whitespace) via runtime error, timeout, JSON/Zod validation failure, unknown tool, or `PreToolHook` denial
- **THEN** `canonicalizeToolArgs()` SHALL normalize valid JSON with recursive key sorting (falling back to trimmed raw text for malformed JSON)
- **AND** `agentLoop()` SHALL skip remaining sibling `tool_calls` with synthetic `"Skipped due to circuit breaker"` `tool_result`s, append a `circuit_breaker` audit event and synthetic `[Circuit Breaker]` `assistant` stop message, and return `stopReason: "circuit_breaker"`.

#### Scenario: Failure streak reset on success, varied calls, steering, or followUp
- **WHEN** a tool succeeds, a different `(toolName, canonicalArgs)` fails, mid-run steering is injected, or the outer loop advances to a `followUp` task
- **THEN** `agentLoop()` SHALL reset the consecutive failure streak so prior failures MUST NOT falsely trip a subsequent task.

## MODIFIED Requirements

### Requirement: Append-Only Session Persistence, Real-Time Subscription, and Checkpoint Resume
`SessionStore` SHALL persist all runtime events append-only to `sessions/<id>.jsonl` with 0-based `index` and 1-based monotonic `seq` numbers, enforce strict ID validation (`^[a-zA-Z0-9_-]{1,64}$`) when `strictId: true`, support real-time `subscribe()` fanout and `getEventsAfter(afterSeq)` replay for SSE `Last-Event-ID`, aggregate observability metrics (`getMetrics()`, `getSummary()`, `listSessions()`), and support cross-restart state restoration.

#### Scenario: Incremental SSE replay and metrics recovery from disk
- **WHEN** a `SessionStore` opens an existing `sessions/<id>.jsonl`
- **THEN** `getEventsAfter(afterSeq)` SHALL return all events with `seq > afterSeq`
- **AND** `getMetrics()` and `getSummary()` SHALL accurately aggregate KV-cache hit rate, P95 latency, tokens, cost, compaction/breaker counts, and HITL records while preserving Turn 1's `baselinePrefixHash`.
