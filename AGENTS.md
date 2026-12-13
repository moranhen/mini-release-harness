# AGENTS.md — mini-release-harness

## Directory Map
- `src/`: Core runtime (`types.ts`, `provider.ts`, `context.ts`, `session.ts`, `loop.ts`, `tools.ts`, `cli.ts`) — keep core logic lean (~586 lines Chat Completions / ~664 lines with OpenAI Responses API adapter, excluding comments).
- `skills/`: Cold-layer SOPs (`pr-review.md`, `release-warroom.md`) loaded on demand via `read_file`.
- `openspec/specs/`: Living OpenSpec contracts (`agent-runtime`, `release-tools`, `eval-harness`); new sessions read only the relevant domain on demand.
- `openspec/changes/archive/`: Historical archived change deltas — do NOT read by default unless auditing past decisions.
- `tests/`: Deterministic `node:test` unit suite (`runtime.test.ts`, zero API key).
- `evals/`: 12-case automated eval fixtures and grader (`run-eval.ts`).

## Exact Verification Commands
- Typecheck: `npm run typecheck`
- Unit tests: `npm test`
- CLI offline demo: `npm run dev -- warroom --mock --deny-hitl`
- CLI live run: `npm run dev -- pr "Review latest changes"`
- Eval suite: `npm run eval -- --mock` (or `--live --k 3`)

## Never Redlines
- NEVER introduce LangChain, Vercel AI SDK, LlamaIndex, or heavy agent frameworks.
- NEVER hardcode, commit, or print real `LLM_API_KEY` values in code, tests, or logs.
- NEVER interpolate timestamps, branch names, or dynamic paths into `staticSystemPrompt` (breaks KV-cache prefix `sha256`); append dynamic `<runtime_metadata>` only to the latest `user` message.
- NEVER bypass `PreToolHook` HITL confirmation for high-risk `publish_release_draft`.
- NEVER use per-turn sliding-window deletion (drop oldest 1 message); only compact whole blocks above the 75% token threshold.
