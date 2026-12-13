# Design: mini-release-harness v1

## Key Architectural Decisions & Trade-offs

### 1. Zero Heavy Frameworks & 450–650 Line Core Budget
- **Decision**: Use only Node.js 20+, strict TypeScript, `tsx`, `zod`, and native `fetch` across 7 focused modules (`src/` = 643 lines).
- **Trade-off**: Fewer convenience wrappers (e.g., no streaming token UI or plugin registry) in exchange for complete transparency — every loop transition, cache hash, and security gate is readable in minutes.

### 2. Static Prefix Isolation & Turn 2+ `sha256` Guard
- **Decision**: Keep `STATIC_SYSTEM_PROMPT` 100% immutable, sort tool schemas lexicographically by `name` with recursive `sort_keys`, and append dynamic `<runtime_metadata>` exclusively to the latest `user` message. Verify prefix `sha256` from Turn 2 onward (and across resumed sessions via `SessionStore.getBaselinePrefixHash()`).
- **Trade-off**: Slightly stricter API contract (`PrefixDriftError` throws on accidental mutation), yielding **77.6% overall KV-cache hit rate** (peak 90.8%) in live DeepSeek `k=3` runs with 1 unique prefix hash across all 36 trials.

### 3. Hot 4-Tool Layer vs. Cold On-Demand Skills
- **Decision**: Register exactly 4 fixed hot tools (`read_file`, `grep_files`, `collect_release_context`, `publish_release_draft`) and load `skills/pr-review.md` / `skills/release-warroom.md` via `read_file` into conversation messages.
- **Trade-off**: One extra tool call on Turn 1 to load the relevant SOP, preventing tool-list mutation and preserving the static KV-cache prefix across PR and Warroom modes.

### 4. Context Hygiene: UTF-8 Safe Offload + 75% Whole-Block Compaction
- **Decision**: Offload >4096B tool outputs to `<cwd>/.tmp/tool-outputs/<id>.log` before message append, backing up over UTF-8 continuation bytes (`(buf[end] & 0xc0) === 0x80`) to avoid `\uFFFD` corruption on CJK/emoji, and exposing a `cwd`-relative path for `read_file`. Compact older history in one structured block only above 75% estimated tokens, protecting atomic `assistant(tool_calls)` + `tool` pairs and merging adjacent `user` turns.
- **Trade-off**: Heuristic token estimation (`bytes / 3.5`) avoids shipping a heavy tokenizer while preserving KV-cache stability far better than per-turn sliding-window deletion.

### 5. Cross-Vendor Message Sanitization & Steering Safety
- **Decision**: `transformMessages()` uses per-turn `turnIdMap` + conversation-wide `used` set to guarantee globally unique `[A-Za-z0-9_-]{1,40}` tool call IDs and heals orphan `tool_calls`. Mid-batch steering trims blank inputs (`next?.trim()`), skips remaining calls, and writes synthetic `"Skipped due to user steering"` `tool_result`s before injecting the steering prompt.
- **Trade-off**: Slight extra bookkeeping in `provider.ts` and `loop.ts`, eliminating HTTP 400 sequencing errors across OpenAI, DeepSeek, Gemini, and Ollama backends.

### 6. Defense-in-Depth Tool Safety & Dual-Grader Evals
- **Decision**: Confine file tools via `safePath(cwd, rel)`, block Git Flag Injection on `collect_release_context.baseRef` (Zod regex forbidding leading `-`/`..` + trailing `--`), and gate `publish_release_draft` behind fail-closed `PreToolHook` HITL confirmation. Evaluate with isolated per-trial temp Git repos combining deterministic Code Grader (`pass^k`) and 4-item binary reason-before-score LLM-as-Judge (`pass@1`).
- **Trade-off**: Creating temp Git repos per trial adds minor setup overhead (~250ms in `--mock`), guaranteeing zero cross-case contamination and verifiable real short commit hashes.
