# Delta Spec: context-compaction (2026-12-27-v3-planb-preemptive-compaction-dual-routing)

## ADDED Requirements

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

## MODIFIED Requirements

### Requirement: Backward-Compatible High-Threshold Whole-Block Compaction
`transformContext` and `transformContextAsync` SHALL NOT compact messages while estimated tokens remain at or below `contextWindowTokens * compactThreshold` (default `75%`), and MUST NOT perform per-turn sliding-window deletion. When `agentLoop` receives no `compactor`, it SHALL preserve the default zero-cost deterministic compaction behavior.

#### Scenario: Zero interference below 75% threshold
- **WHEN** `agentLoop` runs with an injected `compactor`, prewarm disabled, and estimated conversation tokens stay at or below `75%` of `contextWindowTokens`
- **THEN** the `compactor` SHALL be invoked `0` times
- **AND** `SessionStore` SHALL record `0` `compaction` events and `0` `prefix_drift` events, keeping the KV-cache prefix untouched.
