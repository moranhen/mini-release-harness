# Agent Runtime Specification

## Purpose
Define the behavioral invariants of the core `mini-release-harness` runtime (`src/types.ts`, `src/provider.ts`, `src/context.ts`, `src/session.ts`, `src/loop.ts`), ensuring deterministic KV-cache reuse, cross-vendor message hygiene, bounded context growth, safe steering/HITL execution, and resumable append-only persistence.

## Requirements

### Requirement: KV-Cache Prefix Determinism and Drift Guard
The runtime SHALL strictly separate `staticSystemPrompt` from dynamic runtime metadata, serialize tool definitions deterministically by lexicographic tool `name` and recursive `sort_keys`, and verify the prefix `sha256` hash from Turn 2 onward.

#### Scenario: Dynamic metadata stays isolated from the static prefix
- **WHEN** `agentLoop` constructs a user turn with `runtimeMetadata` (such as timestamp, branch, or `cwd`)
- **THEN** the runtime SHALL append `<runtime_metadata>` exclusively to the latest `user` message
- **AND** `staticSystemPrompt` SHALL remain byte-for-byte unchanged across all turns.

#### Scenario: Tool order and schema key order invariance
- **WHEN** the same set of tools is registered in different array orders or with differently ordered JSON Schema object keys
- **THEN** `canonicalizeTools()` SHALL sort tools lexicographically by `name` and recursively sort object keys
- **AND** `computePrefixHash()` SHALL produce the exact same `sha256` digest.

#### Scenario: Unexpected prefix drift on Turn 2 or after session resume
- **WHEN** the computed prefix `sha256` on Turn 2+ (or on a resumed session without an authorized Turn-1 rebase) differs from the effective baseline hash
- **THEN** the runtime SHALL append a `prefix_drift` event to `SessionStore`
- **AND** SHALL throw `PrefixDriftError` by default (or emit a warning when `prefixDriftMode` is `"warn"`).

#### Scenario: Explicit cross-restart Turn-1 `prefix_rebased` vs. strict Turn 2+ drift protection
- **WHEN** a resumed session computes a different prefix `sha256` on Turn 1 and `opts.prefixRebase` authorizes rebase via `reasonIfChanged` (`"memory_upgraded"` or `"toolset_changed"`) or expired `cacheTtlMs` (`idleMs >= cacheTtlMs`, computed from `getLastEventTimestamp()` before appending the new Turn-1 user message)
- **THEN** the runtime SHALL append a `prefix_rebased` event (`turn`, `previousHash`, `newHash`, `reason`, optional `idleMs`, `previousMemoryVersion`, `newMemoryVersion`, `newToolsetHash`) without incrementing `prefixDriftCount`
- **AND** SHALL update the active `baselineHash` to `newHash` so Turn 2 and future reloads compare against the rebased state
- **AND** on Turn 2+ (`turns >= 2`), the runtime MUST NEVER rebase and SHALL always emit `prefix_drift` / throw `PrefixDriftError` on any prefix mismatch.

---

### Requirement: Cross-Vendor Message Sanitization and Provider Telemetry
`transformMessages()` SHALL sanitize message histories before provider transmission so tool call IDs are globally unique per conversation and every assistant tool call has a paired tool result; `OpenAICompatibleProvider` SHALL parse cache usage across OpenAI/DeepSeek formats and redact secrets on errors.

#### Scenario: Duplicate or malformed tool_call IDs across turns
- **WHEN** a conversation contains invalid/overlong `tool_call.id` values or reuses the same ID (such as `call_1`) across multiple assistant turns
- **THEN** `transformMessages()` SHALL maintain a per-turn `turnIdMap` alongside a conversation-wide `used` set to remap IDs to globally unique `[A-Za-z0-9_-]{1,40}` identifiers (e.g., `call_1`, `call_1_2`)
- **AND** SHALL rewrite each corresponding `tool.tool_call_id` in lockstep.

#### Scenario: Orphan tool_call or stray tool_result recovery
- **WHEN** an `assistant` message with `tool_calls` is missing one or more following `tool` results, or a stray `tool` message appears without a preceding `assistant` call
- **THEN** `transformMessages()` SHALL inject a synthetic `tool` result for each missing `tool_call` immediately after that turn's existing results
- **AND** SHALL drop stray orphan `tool` messages.

#### Scenario: Cache token extraction and API key redaction
- **WHEN** `OpenAICompatibleProvider` receives a response from DeepSeek (`prompt_cache_hit_tokens` / `prompt_cache_miss_tokens`) or OpenAI (`prompt_tokens_details.cached_tokens`)
- **THEN** it SHALL normalize them into `UsageStats.cachedTokens` and `UsageStats.cacheMissTokens`
- **AND** if an HTTP error response echoes the configured `apiKey`, the thrown error SHALL replace it with `[REDACTED]`.

---

### Requirement: UTF-8 Safe Tool Output Offloading
`truncateAndOffload()` SHALL offload tool outputs exceeding `maxBytes` (default `4096`) to disk before the output enters message history, keeping an inline preview of at most `maxLines` (default `60`) aligned on valid UTF-8 character boundaries.

#### Scenario: Oversized multi-byte tool output in a custom workspace
- **WHEN** a tool returns output exceeding `maxBytes` (including CJK or 4-byte emoji characters) inside a workspace `cwd`
- **THEN** `truncateAndOffload()` SHALL write the complete output to `<cwd>/.tmp/tool-outputs/<id>.log` before appending to `messages`
- **AND** the inline preview SHALL slice strictly on UTF-8 character boundaries without producing U+FFFD (`\uFFFD`) corruption
- **AND** the truncation notice SHALL display the `cwd`-relative path (`.tmp/tool-outputs/<id>.log`) so `read_file` can inspect it directly.

---

### Requirement: Threshold-Based Whole-Block Context Compaction
`transformContext()` SHALL preserve messages untouched below the configured token threshold (default `75%` of `contextWindowTokens`) and SHALL perform single-block structured compaction only when the threshold is exceeded, never using per-turn sliding-window deletion.

#### Scenario: Context stays below compaction threshold
- **WHEN** estimated tokens are less than or equal to `contextWindowTokens * compactThreshold`
- **THEN** `transformContext()` SHALL return the original message array unchanged (`compacted: false`).

#### Scenario: Context crosses 75% threshold with atomic tail and user merge
- **WHEN** estimated tokens exceed `75%` of `contextWindowTokens`
- **THEN** `transformContext()` SHALL replace the older message block with a single structured `<compacted_context>` summary preserving `## Goal`, `## Key Conclusions`, and `## File Pointers`
- **AND** SHALL never split an `assistant(tool_calls)` message from its `tool` results in the retained tail
- **AND** if the first retained tail message has `role: "user"`, it SHALL merge the summary and that user message into one `user` message to prevent consecutive `user` turns.

---

### Requirement: Dual-Layer Agent Loop with Steering, Fault Recovery, and PreToolHook
`agentLoop()` SHALL run an inner `LLM <-> Tool` loop inside an outer `followUp` loop, enforce `maxTurns`, `AbortSignal`, and per-tool timeouts, convert tool faults into `tool_result` feedback, handle mid-batch user steering cleanly, and gate tool execution through `PreToolHook`.

#### Scenario: Non-empty steering arrives mid-batch during multiple tool_calls
- **WHEN** an assistant turn returns multiple `tool_calls` and `dequeueSteering()` returns a non-blank instruction after tool 1 completes
- **THEN** `agentLoop()` SHALL skip executing all subsequent tool calls in that batch
- **AND** SHALL append a synthetic `tool` message with content `"Skipped due to user steering"` (`synthetic: true`) for every skipped call before injecting the trimmed steering `user` message.

#### Scenario: Blank or whitespace steering input
- **WHEN** `dequeueSteering()` returns `""` or whitespace-only text
- **THEN** `agentLoop()` SHALL normalize via `.trim()` and ignore it without skipping subsequent tool calls or injecting an empty `user` message.

#### Scenario: PreToolHook rejection and tool runtime fault recovery
- **WHEN** `PreToolHook` returns `{ allow: false, reason }` or a tool throws, times out, or fails JSON/Zod validation
- **THEN** `agentLoop()` SHALL NOT crash the loop
- **AND** on hook rejection SHALL append a `tool_intercepted` session event and feed the rejection reason back as a `tool_result` without invoking `tool.execute`.

---

### Requirement: Tool `(toolName, canonicalArgs)` Circuit Breaker
`agentLoop()` SHALL track consecutive failures per `(toolName, canonicalArgs)` pair and halt execution when identical failures reach `maxConsecutiveToolFailures` (default `3`; disabled when `<= 0`).

#### Scenario: Canonical argument normalization and 3-consecutive-failure trip
- **WHEN** the same tool fails `3` consecutive times with semantically identical JSON arguments (even with reordered object keys or whitespace) via runtime error, timeout, JSON/Zod validation failure, unknown tool, or `PreToolHook` denial
- **THEN** `canonicalizeToolArgs()` SHALL normalize valid JSON with recursive key sorting (falling back to trimmed raw text for malformed JSON)
- **AND** `agentLoop()` SHALL skip any remaining sibling `tool_calls` in that batch with synthetic `"Skipped due to circuit breaker"` `tool_result`s
- **AND** SHALL append a `circuit_breaker` audit event (`turn`, `toolCallId`, `toolName`, `canonicalArgs`, `consecutiveFailures`, `reason`) to `SessionStore`
- **AND** SHALL append a synthetic structured `[Circuit Breaker]` `assistant` message and return `stopReason: "circuit_breaker"`.

#### Scenario: Failure streak reset on success, varied calls, steering, or followUp
- **WHEN** a tool succeeds, a failure occurs on a different `(toolName, canonicalArgs)` key, non-empty mid-run user steering is injected, or the outer loop transitions to a `followUp` task
- **THEN** `agentLoop()` SHALL reset the consecutive failure streak (`lastFailureKey = null`, `consecutiveFailures = 0`) so prior failures MUST NOT falsely trip a new task.

---

### Requirement: Append-Only Session Persistence, Real-Time Subscription, and Checkpoint Resume
`SessionStore` SHALL persist all runtime events append-only to `sessions/<id>.jsonl` with 0-based `index` and 1-based monotonic `seq` numbers, enforce strict ID validation (`^[a-zA-Z0-9_-]{1,64}$`) when `strictId: true`, support real-time `subscribe()` fanout and `getEventsAfter(afterSeq)` replay for SSE `Last-Event-ID`, aggregate observability metrics (`getMetrics()`, `getSummary()`, `listSessions()`), and support cross-restart state restoration.

#### Scenario: Slicing events, incremental SSE replay, and resuming from disk
- **WHEN** a new `SessionStore` instance opens an existing `sessions/<id>.jsonl`
- **THEN** `getEvents(fromIndex, toIndex)` SHALL return the requested index slice and `getEventsAfter(afterSeq)` SHALL return all persisted events with `seq > afterSeq`
- **AND** `loadMessages()` SHALL reconstruct the latest message buffer (honoring `compaction` checkpoints) and heal any unmatched `assistant.tool_calls` read-only without mutating the JSONL file on disk
- **AND** `getBaselinePrefixHash()` and `getSessionMeta()` SHALL recover the latest effective `prefixHash`, `memoryVersion`, and `toolsetHash` across `session_meta`, `usage`, and `prefix_rebased` events while continuing sequential `index` and `seq` numbering on subsequent appends.

#### Scenario: Read-only crash-orphan `tool_call` self-healing
- **WHEN** a persisted session ended after writing an `assistant` message with `tool_calls` but before writing all matching `role: "tool"` results (single trailing orphan, out-of-order partial parallel batch, mid-history orphan before a resumed `user` message, or post-compaction orphan)
- **THEN** `SessionStore.loadMessages()` SHALL run `healOrphanToolCalls()` on the final reconstructed `messages[]` after applying `compaction` checkpoints and subsequent `message` events
- **AND** for every missing `tool_call_id` not present in the contiguous `role: "tool"` block immediately following that `assistant` message, it SHALL deterministically insert a Fail-Closed synthetic `tool` message (`synthetic: true`, content `"Interrupted: previous run ended before this tool completed (execution state unknown; do not assume success)."`) in original `tool_calls` order
- **AND** valid histories SHALL remain untouched byte-for-byte, repeated `loadMessages()` calls SHALL be 100% idempotent, and the append-only JSONL file on disk MUST NOT be mutated.

---

### Requirement: Pluggable Pre-emptive Background Compaction
`agentLoop` SHALL support optional `preemptiveCompaction` with `enabled`, `prewarmRatio` (default `0.60`), and `compactRatio` (default `0.75`). Omitted or disabled configuration SHALL preserve the existing compaction behavior. Enabled thresholds MUST satisfy `0 < prewarmRatio < compactRatio <= 1`.

#### Scenario: Non-blocking prewarm without prefix drift
- **WHEN** the estimated context ratio is at least the prewarm ratio and below the compact ratio
- **THEN** the runtime SHALL launch one background compaction for an immutable snapshot at a safe whole-block split
- **AND** SHALL NOT mutate the live messages, system prompt, or tools during prewarm, keeping `prefix_drift === 0`
- **AND** SHALL reuse a pending or ready snapshot while its exact prefix remains valid, without splitting assistant/tool pairs.

#### Scenario: Atomic swap and in-flight reuse at 75%
- **WHEN** the context ratio reaches the compact ratio
- **THEN** the runtime SHALL atomically install a valid prewarmed summary, awaiting the existing Promise if necessary without a duplicate compactor call
- **AND** SHALL preserve every newer tail message after `splitIndex`, merge adjacent user messages, restore offload pointers, and append a `compaction` checkpoint with `mode: "preemptive-swap"` and nonnegative `waitMs`.

#### Scenario: Failed, invalid, or cancelled prewarm
- **WHEN** prewarm fails, its captured prefix becomes invalid, the loop exits, or the parent aborts
- **THEN** the runtime SHALL abort and clear the child controller and consume pending rejections
- **AND** on compaction demand SHALL fall back to standard compaction or `deterministicSixElementSummarize` without crashing or leaking timers/listeners.

### Requirement: Pluggable Phase-Aware Dual-Brain Routing
`agentLoop` SHALL accept optional `arbiter: { provider, model?, timeoutMs? }`. Omission SHALL preserve single-model behavior. The Probe SHALL retain the normal cached tool loop and existing HITL gate; the Arbiter MUST NOT execute tools.

#### Scenario: Evidence-gated final grounding verification
- **WHEN** the Probe completes without tool calls and at least one evidence-gathering tool succeeded during this run
- **THEN** the runtime SHALL invoke exactly one Arbiter verification turn with `tools: []`, a concise fixed grounding system prompt, the original user request, real observed tool arguments/outputs, and the Probe draft
- **AND** SHALL require verification of each cited file/line against supplied evidence, removal of contradicted or fabricated claims, preservation of required structure and `## 待确认` gaps
- **AND** SHALL append a `phase_route` event with model labels, `status: "applied"`, latency, and normalized Arbiter usage.

#### Scenario: Clarification without evidence
- **WHEN** no real evidence-gathering tool succeeded in this run
- **THEN** the runtime SHALL skip the Arbiter and spend zero additional model tokens
- **AND** SHALL append a `phase_route` event with `status: "skipped_no_evidence"`.

#### Scenario: Fail-safe error, timeout, or empty output
- **WHEN** the parent remains active and the Arbiter throws, exceeds its bounded timeout, returns tool calls, or returns empty text
- **THEN** the runtime SHALL return the unchanged Probe draft and append `status: "fallback"` without crashing
- **AND** SHALL cancel the Arbiter request and clean up timers and listeners.

### Requirement: Design for Deletion and Phase Audit Accounting
Both features SHALL be independently removable optional configuration with no new runtime dependencies. Session replay SHALL reproduce the final applied verdict and metrics SHALL include consumed Arbiter usage exactly once without changing Probe prefix hashes or Probe turn counts.

#### Scenario: Independent configuration and replay
- **WHEN** either option is removed or both are omitted
- **THEN** the runtime SHALL continue to run the remaining configured phases without adding dependencies or changing the Probe tool schema
- **AND** replay SHALL restore only the selected final answer, account for any reported Arbiter tokens once, and count only Probe turns.

#### Scenario: Bounded evidence and denial provenance
- **WHEN** a successful workspace read or explicitly marked `readOnly` tool produces evidence for this task
- **THEN** verification SHALL receive up to 32,000 characters of excerpts, request and draft bounded to 8,000 and 16,000 characters with explicit truncation markers, and `omittedEvidence` with tool name, arguments and reason (`truncated` or `budget_exceeded`) for incomplete observations
- **AND** the Arbiter SHALL preserve claims traceable to incomplete calls unless contradicted, preserve truthful HITL denials supplied in `denials`, and remove fabricated claims lacking supporting calls
- **AND** failed calls, writes, skill-only reads and hook denials MUST NOT trigger review on their own. Recovered user requests SHALL exclude metadata and compacted summaries.

#### Scenario: Parent cancellation wins over provider fallback
- **WHEN** cancellation occurs during either compaction path, after Probe completion, or during Arbiter verification
- **THEN** the loop SHALL return `stopReason: "aborted"` without persisting a pending final answer or starting another phase
- **AND** cancellation during verification SHALL produce an `aborted` route distinct from provider failure and clean up the deadline.

#### Scenario: Follow-up usage and pricing
- **WHEN** an agent run completes one or more stages
- **THEN** the result SHALL retain ordered `phaseRoutes` and the latest `phaseRoute`, resetting evidence for each follow-up
- **AND** loop and session metrics SHALL expose `probeUsage`, `probeCacheHitRate` and `arbiterUsage` separately with combined token totals. The session cost estimate SHALL explicitly cover Probe usage only.
