# Delta Spec: agent-runtime (2026-12-27-v3-planb-preemptive-compaction-dual-routing)

## ADDED Requirements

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
- **AND** SHALL require verification of each cited file/line against supplied evidence, removal of unsupported claims, preservation of required structure and `## 待确认` gaps
- **AND** SHALL append a `phase_route` event with model labels, `status: "applied"`, latency, and normalized Arbiter usage.

#### Scenario: Clarification without evidence
- **WHEN** no real evidence-gathering tool succeeded in this run
- **THEN** the runtime SHALL skip the Arbiter and spend zero additional model tokens
- **AND** SHALL append a `phase_route` event with `status: "skipped_no_evidence"`.

#### Scenario: Fail-safe error, timeout, or empty output
- **WHEN** the Arbiter throws, exceeds its bounded timeout, returns tool calls, or returns empty text
- **THEN** the runtime SHALL return the unchanged Probe draft and append `status: "fallback"` without crashing
- **AND** SHALL cancel the Arbiter request and clean up timers and listeners.

### Requirement: Design for Deletion and Phase Audit Accounting
Both features SHALL be independently removable optional configuration with no new runtime dependencies. Session replay SHALL reproduce the final applied verdict and metrics SHALL include consumed Arbiter usage exactly once without changing Probe prefix hashes or Probe turn counts.

#### Scenario: Independent configuration and replay
- **WHEN** either option is removed or both are omitted
- **THEN** the runtime SHALL continue to run the remaining configured phases without adding dependencies or changing the Probe tool schema
- **AND** replay SHALL restore only the selected final answer, account for any reported Arbiter tokens once, and count only Probe turns.
