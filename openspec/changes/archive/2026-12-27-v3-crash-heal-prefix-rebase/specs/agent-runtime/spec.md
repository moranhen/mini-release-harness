# Delta Spec: Agent Runtime (`2026-12-27-v3-crash-heal-prefix-rebase`)

## MODIFIED Requirements

### Requirement: KV-Cache Prefix Determinism and Drift Guard
- Added Turn-1-only optional `prefixRebase` policy on `agentLoop`: when a resumed session's Turn-1 prefix hash differs from the prior baseline and `prefixRebase` authorizes rebase (`reasonIfChanged` or `idleMs >= cacheTtlMs` measured prior to appending the Turn-1 user message), emit `prefix_rebased` without incrementing `prefixDriftCount` and advance `baselineHash = newHash`.
- Turn 2+ (`turns >= 2`) MUST NEVER rebase and SHALL always emit `prefix_drift` / throw `PrefixDriftError` on any mismatch.

### Requirement: Append-Only Session Persistence, Real-Time Subscription, and Checkpoint Resume
- `SessionStore.loadMessages()` SHALL run `healOrphanToolCalls()` on the final reconstructed `messages[]` after `compaction` checkpoints and subsequent `message` events, inserting Fail-Closed synthetic `tool` results (`synthetic: true`) for unmatched `assistant.tool_calls` in original order without mutating the JSONL file on disk.
- `SessionStore.getBaselinePrefixHash()`, `getSessionMeta()`, `getLastEventTimestamp()`, and `computeSessionMetrics()` SHALL fold `prefix_rebased` (`newHash`, `newMemoryVersion`, `newToolsetHash`) so subsequent turns and reloads compare against the latest rebased state.
