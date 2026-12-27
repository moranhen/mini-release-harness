# Pluggable 6-Element Iterative Compaction Specification

## Purpose
Define the pluggable, KV-cache-friendly 6-element iterative context compaction subsystem (`src/context.ts` and `src/loop.ts`), enabling long-horizon agent runs to compact older conversation blocks incrementally via an independent low-cost LLM while preserving hard constraints, pitfalls, offload pointers, tool-call atomicity, and graceful deterministic fallback.

## Requirements

### Requirement: Backward-Compatible High-Threshold Whole-Block Compaction
`transformContext` and `transformContextAsync` SHALL NOT compact messages while estimated tokens remain at or below `contextWindowTokens * compactThreshold` (default `75%`), and MUST NOT perform per-turn sliding-window deletion. When `agentLoop` receives no `compactor`, it SHALL preserve the default zero-cost deterministic compaction behavior.

#### Scenario: Zero interference below 75% threshold
- **WHEN** `agentLoop` runs with an injected `compactor`, prewarm disabled, and estimated conversation tokens stay at or below `75%` of `contextWindowTokens`
- **THEN** the `compactor` SHALL be invoked `0` times
- **AND** `SessionStore` SHALL record `0` `compaction` events and `0` `prefix_drift` events, keeping the KV-cache prefix untouched.

---

### Requirement: 6-Element Iterative Merge Without Nested Tags
`createLlmIterativeCompactor(provider, opts?)` and `deterministicSixElementSummarize(input)` SHALL structure compacted context into six exact Markdown H2 sections: `## Goal`, `## Constraints`, `## Progress`, `## Decisions & Pitfalls`, `## Next Steps`, and `## File & Artifact Pointers`, wrapped once in `<compacted_context mode="llm-iterative|deterministic-fallback" iteration="N" dropped_messages="M">...</compacted_context>`.

#### Scenario: Multi-round iterative compaction (Iteration 1 to Iteration 2)
- **WHEN** a conversation exceeds the `75%` threshold a second time and the dropped block contains a prior `<compacted_context ... iteration="1">...</compacted_context>` summary (whether standalone or merged with a trailing `user` message)
- **THEN** `transformContextAsync` SHALL extract `previousSummary`, increment `iteration` to `2`, strip the outer wrapper tag, and pass only the new `deltaMessages` (preserving any real `user` remainder text) to the compactor
- **AND** the compaction LLM prompt SHALL explicitly include `<previous_summary>` and `<delta_messages>` with zero nested `<compacted_context>` tags
- **AND** the resulting summary SHALL have `iteration="2"`, contain exactly one `<compacted_context ...>` / `</compacted_context>` pair, and retain active `Constraints` and file pointers from Iteration 1.

---

### Requirement: Deterministic Offload-Pointer Guardrail
`createLlmIterativeCompactor` SHALL scan `previousSummary` and `deltaMessages` for `.tmp/tool-outputs/*.log` offload pointers and SHALL deterministically inject any omitted offload log paths under `## File & Artifact Pointers`.

#### Scenario: Compaction LLM omits an offload pointer
- **WHEN** the dropped history references `.tmp/tool-outputs/run-1.log` and the compaction LLM returns a valid 6-element summary that omits that path
- **THEN** the guardrail SHALL restore `- .tmp/tool-outputs/run-1.log` under `## File & Artifact Pointers` before wrapping the summary.

---

### Requirement: Graceful Deterministic Fallback
If the compaction `LLMProvider` throws an error, times out, returns an empty response, or omits any of the six required H2 headings, `createLlmIterativeCompactor` SHALL NOT crash `agentLoop` and SHALL gracefully degrade to `deterministicSixElementSummarize(input)` wrapped with `mode="deterministic-fallback"`.

#### Scenario: Compaction provider fails with HTTP 500 or malformed output
- **WHEN** the compaction `LLMProvider` throws an HTTP 500 error (or returns text missing the 6-element headings) during an `agentLoop` turn
- **THEN** `agentLoop` SHALL catch the failure via the compactor, emit a `mode="deterministic-fallback"` 6-element summary preserving redline constraints, tool error pitfalls, and `.tmp/tool-outputs/*.log` pointers
- **AND** `agentLoop` SHALL persist the `compaction` checkpoint to `SessionStore` and complete remaining turns normally.

---

### Requirement: Message Atomicity, User-Turn Merging, and Prefix Invariance
Compaction split selection MUST NOT separate an `assistant(tool_calls)` message from its `role: "tool"` results, MUST merge the compacted summary into `tail[0]` when `tail[0].role === "user"` to avoid consecutive `user` messages, and MUST NOT alter the static system/tool prefix hash.

#### Scenario: Compacting history ending with an atomic tool pair or user message
- **WHEN** compaction runs in `agentLoop` with `SessionStore` enabled
- **THEN** every retained `role: "tool"` message SHALL remain paired with its preceding `assistant(tool_calls)` message
- **AND** the post-compaction message list SHALL contain zero consecutive `role: "user"` messages
- **AND** `SessionStore` SHALL persist a `compaction` event while recording `0` `prefix_drift` events.

---

### Requirement: Explicit opt-in threshold semantics
The legacy transform functions and unconfigured loop SHALL retain their strict greater-than threshold. An enabled preemptive scheduler SHALL use inclusive thresholds for prewarm and swap, defaulting to 60% and 75% respectively.

#### Scenario: Jump over the prewarm interval
- **WHEN** usage reaches the configured compact ratio without a reusable draft
- **THEN** the scheduler SHALL compact one safe whole block with the configured summarizer or deterministic fallback
- **AND** SHALL leave the history alone when no safe split is available.

#### Scenario: A prewarmed prefix no longer frees enough space
- **WHEN** the merged candidate still meets or exceeds the configured compact ratio, or the draft body is empty
- **THEN** the scheduler SHALL discard the candidate and deterministically summarize at the current safe whole-block split without another network request
- **AND** SHALL preserve atomic tool results, including skipped siblings and subsequent steering, even when the protected tail itself exceeds the budget.

---

### Requirement: Critical-Path Compaction Stall Telemetry
`transformContextAsync` and `PreemptiveCompaction.beforeCall` SHALL record exact critical-path turn-boundary stall telemetry on compacted results and persisted `compaction` `SessionEvent` records while keeping legacy `mode` (`"preemptive-swap" | "standard"`) and `waitMs` fields backwards-compatible.

#### Scenario: Distinguishing preemptive swap, sync fallback, and sync blocking stalls
- **WHEN** compaction completes at the 75% turn boundary
- **THEN** the compacted result and `SessionStore` `compaction` event SHALL include `compactionStallMs` (exact non-negative wall-clock ms spent blocking on the turn boundary before calling the LLM), `waitMs` (rounded integer ms), `prewarmTriggered` (`boolean`), and `compactionMode` (`"preemptive_swap"` when a prewarmed draft is atomically swapped, `"sync_fallback"` when the preemptive scheduler falls back to synchronous compaction or jumps over the prewarm band, or `"sync_blocking"` when running legacy `transformContextAsync`).
