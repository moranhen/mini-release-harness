# Change Proposal: v3 Crash Orphan `tool_call` Self-Healing & Explicit Cross-Restart `prefix_rebased`

- **Change ID**: `2026-12-27-v3-crash-heal-prefix-rebase`
- **Status**: Archived (implementation and verification recorded in `tasks.md`)
- **Date**: 2026-12-27

## Why
1. **Crash Recovery**: If `HarnessServer` or the CLI crashes after appending an `assistant` message with `tool_calls` to `sessions/<id>.jsonl` but before persisting all matching `role: "tool"` results, reopening that session leaves orphan `tool_call_id`s that cause strict providers (OpenAI / DeepSeek / Anthropic) to reject the next turn with HTTP 400.
2. **Legitimate Cross-Restart Prefix Rebasing**: Offline `Dreaming` legitimately upgrades memory snapshots (`vN -> vN+1`), long-idle sessions exceed cloud KV-Cache TTL (`>= cacheTtlMs`), and restarted servers may run with a different toolset (e.g., non-MCP server resuming an MCP session). Throwing `PrefixDriftError` at Turn 1 for legitimate cross-restart transitions causes false alerts, while accidental in-run drift (`turns >= 2`) and unexplained within-TTL drift must remain strictly Fail-Closed.

## In Scope
- Read-only, idempotent crash-orphan `tool_call` self-healing in `SessionStore.loadMessages()` (`healOrphanToolCalls`) applied after `compaction` checkpoint replay without mutating append-only JSONL files.
- `prefix_rebased` `SessionEvent`, optional `memoryVersion` / `toolsetHash` on `session_meta`, and State-Machine Continuity helpers (`getBaselinePrefixHash`, `getLastEventTimestamp`, `getSessionMeta`) in `src/types.ts` and `src/session.ts`.
- Turn-1-only optional `prefixRebase` policy in `agentLoop` (`src/loop.ts`) preserving strict Turn 2+ and unexplained within-TTL `PrefixDriftError` guards.
- Snapshot-per-Session + TTL hybrid policy in `HarnessServer` (`src/server.ts`, `src/dream.ts`) and distinct amber `prefix_rebased` vs. red `PREFIX DRIFT ALERT` rendering in `src/dashboard.ts`.
- Living OpenSpec updates, archived delta specs, and deterministic regression tests.

## Out of Scope
- Any new runtime dependency (remains strictly `zod`-only).
- Changes to `src/arbiter.ts`, `PreemptiveCompaction` logic, or `evals/` benchmark logic.
- Remote pushes or PR creation.
