# Implementation Tasks — v3 Crash Orphan Healing & Explicit `prefix_rebased`

- [x] Sync living specs in `openspec/specs/agent-runtime/spec.md` and `openspec/specs/http-sse-dashboard/spec.md` and archive delta change under `openspec/changes/archive/2026-12-27-v3-crash-heal-prefix-rebase/`.
- [x] Add `PrefixRebaseReason`, `prefix_rebased` event variant, and optional `session_meta.{memoryVersion,toolsetHash}` in `src/types.ts`.
- [x] Implement read-only post-compaction `healOrphanToolCalls()` in `SessionStore.loadMessages()` and State-Machine Continuity helpers (`getBaselinePrefixHash`, `getLastEventTimestamp`, `getSessionMeta`, `computeSessionMetrics`) in `src/session.ts`.
- [x] Implement Turn-1-only optional `prefixRebase` in `src/loop.ts` (computing `lastPriorEventTs` before `pushMsg(initialPrompt)`) while keeping Turn 2+ and unexplained within-TTL drift strictly Fail-Closed.
- [x] Support pinned version loading in `loadFrozenMemorySnapshot(memoryDir, version?)` (`src/dream.ts`) and wire Snapshot-per-Session + TTL hybrid policy in `HarnessServer` (`src/server.ts`).
- [x] Add `"prefix_rebased"` SSE subscription and amber/info rendering distinct from red `PREFIX DRIFT ALERT` in `src/dashboard.ts`.
- [x] Add regression tests in `tests/runtime.test.ts` and `tests/server.test.ts` covering trailing/parallel-partial/mid-history/post-compaction orphan healing, TTL expiry rebase, Dreaming `v1 -> v2` hybrid policy, `toolset_changed`, within-TTL drift guard, Turn 2+ in-run drift guard, and dashboard `vm.Script` + SSE event summary verification.
- [x] Update `src/` line counts and test counts in `README.md` and `README.zh-CN.md`.
- [x] Verify all gates: `npx tsc --noEmit`, `npm test` (85/85), `npm run eval -- --mock`, and `npm run bench:compaction -- --mock --k 2`.
