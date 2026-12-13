# Delta Spec: agent-runtime (2026-12-13-bootstrap-v1)

## ADDED Requirements

### Requirement: KV-Cache Prefix Determinism and Drift Guard
The runtime SHALL strictly separate `staticSystemPrompt` from dynamic runtime metadata, serialize tool definitions deterministically by lexicographic tool `name` and recursive `sort_keys`, and verify the prefix `sha256` hash from Turn 2 onward.

#### Scenario: Dynamic metadata stays isolated from the static prefix
- **WHEN** `agentLoop` constructs a user turn with `runtimeMetadata`
- **THEN** `<runtime_metadata>` SHALL be appended exclusively to the latest `user` message
- **AND** `staticSystemPrompt` SHALL remain unchanged across all turns.

#### Scenario: Unexpected prefix drift on Turn 2 or after session resume
- **WHEN** the computed prefix `sha256` on Turn 2+ differs from Turn 1's baseline hash
- **THEN** the runtime SHALL log a `prefix_drift` session event
- **AND** SHALL throw `PrefixDriftError` (or warn in `"warn"` mode).

### Requirement: Cross-Vendor Message Sanitization and Provider Telemetry
`transformMessages()` SHALL disambiguate duplicate tool call IDs across turns using per-turn `turnIdMap` + conversation-wide uniqueness, normalize IDs to `[A-Za-z0-9_-]{1,40}`, and heal orphan `tool_calls`; `OpenAICompatibleProvider` SHALL parse DeepSeek/OpenAI cache metrics and redact `apiKey` on HTTP errors.

#### Scenario: Duplicate tool_call IDs across turns
- **WHEN** two assistant turns both emit `call_1`
- **THEN** `transformMessages()` SHALL remap them to `call_1` and `call_1_2`
- **AND** SHALL update each matching `tool.tool_call_id` consistently.

### Requirement: UTF-8 Safe Tool Output Offloading
`truncateAndOffload()` SHALL offload outputs exceeding `maxBytes` (default `4096`) to `<cwd>/.tmp/tool-outputs/<id>.log` before appending to messages, preserving <= 60 lines aligned to valid UTF-8 character boundaries and referencing the `cwd`-relative path.

#### Scenario: Multi-byte CJK/emoji truncation in custom workspace
- **WHEN** a tool returns >4096 bytes containing multi-byte UTF-8 text inside `cwd`
- **THEN** the inline preview SHALL NOT contain U+FFFD (`\uFFFD`)
- **AND** the notice SHALL reference `.tmp/tool-outputs/<id>.log` relative to `cwd`.

### Requirement: Threshold-Based Whole-Block Context Compaction
`transformContext()` SHALL leave messages untouched below 75% estimated context window and compact the older block into a single structured summary above 75%, keeping atomic `assistant(tool_calls)` + `tool` pairs intact and merging adjacent `user` turns.

#### Scenario: Compaction above 75% followed by a user message
- **WHEN** estimated tokens exceed 75% and `tail[0]` has `role: "user"`
- **THEN** `transformContext()` SHALL merge `<compacted_context>` with `tail[0]` into a single `user` message
- **AND** SHALL preserve `## Goal`, `## Key Conclusions`, and `## File Pointers`.

### Requirement: Dual-Layer Agent Loop with Steering, Fault Recovery, and PreToolHook
`agentLoop()` SHALL run an inner `LLM <-> Tool` loop and outer `followUp` loop with `maxTurns`, `AbortSignal`, single-tool timeouts, `.trim()` steering emitting synthetic `"Skipped due to user steering"` `tool_result`s for skipped calls, and `PreToolHook` interception.

#### Scenario: Mid-batch steering with multiple tool_calls
- **WHEN** non-empty steering arrives after the first of three tool calls
- **THEN** tools 2 and 3 SHALL be skipped with synthetic `"Skipped due to user steering"` tool results
- **AND** the trimmed steering instruction SHALL be appended afterward as a `user` message.

### Requirement: Append-Only Session Persistence and Checkpoint Resume
`SessionStore` SHALL append events to `sessions/<id>.jsonl` and support `getEvents(fromIndex, toIndex)` slicing, `loadMessages()` replay, and `getBaselinePrefixHash()` recovery.

#### Scenario: Resuming an existing session from disk
- **WHEN** a new `SessionStore` opens an existing JSONL file
- **THEN** `loadMessages()` and `getBaselinePrefixHash()` SHALL restore prior state and Turn 1's baseline hash.
