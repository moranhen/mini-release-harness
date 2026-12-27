# Delta Spec: context-compaction (v3 Two-Stage Context Slimming)

## ADDED Requirements

### Requirement: L1 Zero-Cost Observation Masking (Tool Result Clearing)
`maskStaleToolResults(messages, opts)` and opt-in `ObservationMaskingConfig` SHALL clear stale `role: "tool"` outputs (`>= minCharsToMask`, default `400`, outside the most recent `keepRecentToolResults`, default `2`) at `>= triggerRatio` (default `0.60`) with zero LLM calls, preserving `tool_call_id`/`name` pairing, `.tmp/tool-outputs/*.log` pointers, single-line <=120-char previews, immutability of input arrays, protection of `synthetic: true` / already-masked / `blocked by PreToolHook` outputs, and lossless `SessionStore.loadMessages()` replay.

### Requirement: Smarter L2 Pre-emptive Compaction Guards
`PreemptiveCompactionConfig` SHALL add backwards-compatible optional `minDroppableRatio` (default `0`), `prewarmOnToolTurnOnly` (default `false`, paired with `scheduler.maybePrewarm()` after tool turns in `agentLoop`), and `fallbackPolicy` (`"deterministic"` default | `"sync_llm"` with deterministic degradation on error/empty output).

## MODIFIED Requirements

### Requirement: Critical-Path Compaction Stall Telemetry
Extend `CompactionMode` with `"observation_masking"` and record optional `maskedCount` and `maskedToolCallIds` on compacted results and persisted `compaction` `SessionEvent` entries.
