# Design: Two-Stage Context Slimming (L1 Observation Masking + Smart L2 Pre-emptive Compaction)

## Key Architectural Decisions & Trade-offs

### 1. L1 Zero-Cost `Observation Masking` (`src/context.ts`, `src/types.ts`)
- **Decision**: Implement pure, non-mutating `maskStaleToolResults(messages, opts)` triggered only when `observationMasking.enabled` is `true` and `estimatedTokensBefore / contextWindowTokens >= triggerRatio` (default `0.60`). Keep the last `keepRecentToolResults` (default `2`) `role: "tool"` messages verbatim and mask older eligible tool outputs (`>= minCharsToMask`, default `400`).
- **Hard Safety Invariants**:
  1. Never delete any `role: "tool"` message or change `tool_call_id` / `name` (guarantees 100% valid `assistant.tool_calls` <-> `tool` pairing across OpenAI/DeepSeek/Anthropic APIs).
  2. Never mask `synthetic: true` messages, already-masked `[masked tool_result:` messages, HITL denials (`blocked by PreToolHook`), or short tool outputs (`< minCharsToMask`).
  3. Preserve provenance: outputs containing `.tmp/tool-outputs/*.log` paths (via `extractOffloadLogPaths`) keep exact offload pointers (`[masked tool_result: <name> (<rawLen> chars cleared; full output offloaded at <paths>; use read_file if needed)]`); non-offload outputs preserve a sanitized single-line `<=120`-char preview (`re-read if needed`).
  4. Never mutate input `messages[]` or message objects in place; only apply when `maskedCount >= 1` and `estimatedTokensAfter < estimatedTokensBefore`.
- **Two-Stage Orchestration & Replay**:
  - Inside `PreemptiveCompaction.beforeCall()` (and standalone `transformContextAsync()`), run L1 first. If L1 brings ratio `< compactRatio`, return immediately with `compactionMode: "observation_masking"`, `droppedCount: 0`, `maskedCount`, `maskedToolCallIds`, `prewarmTriggered: false`, and `this.dispose()` any invalidated prior L2 draft. If post-masking ratio is still `>= prewarmRatio` (and `< compactRatio`), arm L2 prewarm on the masked prefix when allowed. If post-masking ratio is still `>= compactRatio`, proceed straight to L2 compaction on the masked messages.
  - `SessionStore.loadMessages()` replays `compaction` events via `msgs = [...ev.messages]`; persisting the full masked `messages` snapshot plus `maskedCount` and `maskedToolCallIds` guarantees lossless cross-restart replay without breaking prefix-summary checkpoints.

### 2. Smarter L2 Pre-emptive Compaction Guards (`src/context.ts`, `src/loop.ts`)
- **`minDroppableRatio` (default `0`)**: Blocks premature shallow prewarm when `estimateTokens(messages.slice(0, split)) / estimatedTokensBefore < minDroppableRatio`.
- **`prewarmOnToolTurnOnly` (default `false`)**: Skips blind speculative prewarm in `beforeCall()` for `[prewarmRatio, compactRatio)`. Instead, `agentLoop` invokes `scheduler.maybePrewarm(messages, contextOptions)` right after tool results are pushed on a `tool_calls` turn (when `turns < maxTurns`), guaranteeing another LLM turn is imminent. `maybePrewarm()` also checks whether L1 masking will mutate the prefix on the upcoming `beforeCall()`, skipping L2 prewarm if so to avoid wasted invalidated drafts.
- **`fallbackPolicy` (`"deterministic"` default | `"sync_llm"`)**: On M2 overshoot or prewarm failure at `>= compactRatio`, `"deterministic"` preserves the legacy 0ms `deterministicSixElementSummarize` guarantee; `"sync_llm"` re-runs `opts.compactor` synchronously on the fresh `safeSplit` for higher fidelity while still falling back to `deterministicSixElementSummarize` if the compactor throws or returns empty.

### 3. Controlled-Variable 3-Way Benchmark (`evals/bench-compaction.ts`)
- **Decision**: Extend `evals/bench-compaction.ts` from 2 groups to 3 interleaved groups (`S`, `P1`, `P2`) on the identical isolated Git fixture, `contextWindowTokens = 5500`, `prewarmRatio = 0.60`, `compactRatio = 0.75`, `keepRecentMessages = 2`, and `createLlmIterativeCompactor`.
- **P2 Configuration**: Targets heavy/offloaded tool outputs (`observationMasking: { enabled: true, triggerRatio: 0.60, keepRecentToolResults: 1, minCharsToMask: 3000 }`) alongside smart L2 guards (`minDroppableRatio: 0.30`, `prewarmOnToolTurnOnly: true`, `fallbackPolicy: "sync_llm"`). Masking `>= 3000`-char outputs clears the 4.2KB offloaded staging log at 0ms / 0 LLM tokens while keeping concise issue/source files verbatim so Turn-1 facts survive even when Stage 3 forbids re-reading early files.
