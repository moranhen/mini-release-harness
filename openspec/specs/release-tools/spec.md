# Release Tools & CLI Specification

## Purpose
Define the hot-layer toolset, cold-layer skill loading model, security boundaries, parallel repository context collection, and interactive CLI behavior (`src/tools.ts`, `src/cli.ts`, `skills/*.md`).

## Requirements

### Requirement: Fixed Hot-Layer Toolset and Cold-Layer Skills
The harness SHALL expose exactly four fixed hot-layer tools (`read_file`, `grep_files`, `collect_release_context`, `publish_release_draft`) and SHALL keep domain review/warroom SOPs in cold-layer Markdown files (`skills/pr-review.md`, `skills/release-warroom.md`) loaded on demand via `read_file`.

#### Scenario: Loading cold-layer SOP without mutating static prefix
- **WHEN** the agent handles a PR review or release warroom task
- **THEN** the agent SHALL load `skills/pr-review.md` or `skills/release-warroom.md` via `read_file` into the conversation tail
- **AND** the static system prompt and registered tool schemas SHALL remain unchanged so the KV-cache prefix hash stays stable.

---

### Requirement: Workspace-Confined File Reading and Capped Grep
`read_file` SHALL support line-range reads confined strictly to `ctx.cwd`, and `grep_files` SHALL enforce a hard upper bound on matched lines to protect the context window.

#### Scenario: Path traversal attempt on workspace tools
- **WHEN** `read_file`, `grep_files`, or `publish_release_draft` receives a path escaping `ctx.cwd` (such as `../../etc/passwd`)
- **THEN** `safePath()` SHALL reject the path with an error before performing filesystem I/O.

#### Scenario: High-volume pattern match in grep_files
- **WHEN** `grep_files` matches more lines than `maxResults` (default `40`, maximum `100`)
- **THEN** it SHALL stop accumulating matches at the cap
- **AND** SHALL append `[Truncated at <limit> matches]` while skipping `.git`, `node_modules`, `.tmp`, `sessions`, and binary files.

---

### Requirement: Deterministic Parallel Release Context Collection and Git Flag Injection Defense
`collect_release_context` SHALL gather Git metadata and local issue/changelog files concurrently via `Promise.all` (0 LLM tokens) and SHALL prevent Git Flag Injection on `baseRef`.

#### Scenario: Parallel evidence collection in a local Git repository
- **WHEN** `collect_release_context` executes in a repository
- **THEN** it SHALL concurrently run `git rev-parse --abbrev-ref HEAD`, `git log`, `git diff --stat --`, `git status --short`, and local `CHANGELOG.md`/`ISSUES.md`/`RELEASE_NOTES.md`/`issues/` scanning via `Promise.all`
- **AND** SHALL gracefully return explicit fallback markers when Git commits or issue files are absent instead of throwing.

#### Scenario: Malicious baseRef option injection attempt
- **WHEN** `collect_release_context` is called with a `baseRef` starting with `-` (e.g., `--output=/tmp/pwn`, `-n1`) or containing `..` or shell metacharacters
- **THEN** Zod parameter validation SHALL reject the call before invoking `git`
- **AND** valid `git diff --stat` invocations SHALL terminate options with `--`.

---

### Requirement: HITL-Gated High-Risk Publishing and Live CLI Telemetry
`publish_release_draft` SHALL be marked `highRisk: true` and gated by `PreToolHook` confirmation; the CLI SHALL print real-time cache telemetry and final session stats without ever printing `LLM_API_KEY`.

#### Scenario: Interactive and non-interactive HITL enforcement in CLI
- **WHEN** the agent invokes `publish_release_draft` during a CLI run
- **THEN** the CLI `PreToolHook` SHALL display the tool name and JSON arguments and prompt `Approve high-risk tool execution? [y/N]:` in TTY mode
- **AND** SHALL deny execution (fail-closed) if the operator declines, `--deny-hitl` is set, or stdin is non-TTY without `--approve-hitl`
- **AND** SHALL NOT write any draft file to disk when denied.

#### Scenario: Per-turn and end-of-run telemetry output
- **WHEN** each turn completes and when the CLI exits
- **THEN** the CLI SHALL print per-turn `prompt`, `cached` (`%`), `miss`, `completion`, and `prefix` hash
- **AND** SHALL print a final summary containing `turns`, `tokens`, `cache_hit_rate`, `stop`, and `session_path` while never logging `LLM_API_KEY`.

---

### Requirement: Turn-0 Frozen Workspace `AGENTS.md` Loader
`loadWorkspaceAgentsGuide(workspaceRoot, maxBytes = 8192)` and `composeSystemPromptWithAgentsGuide(staticSystemPrompt, agentsGuide)` SHALL optionally load `<workspaceRoot>/AGENTS.md` once at Turn 0 with symlink protection, bounded I/O, UTF-8 boundary-safe truncation, closing-tag neutralization, lower-precedence framing, and zero mid-session KV-cache prefix drift.

#### Scenario: Turn-0 freezing prevents mid-session prefix drift
- **WHEN** a session starts in a workspace containing `AGENTS.md` and the file is modified on disk during Turn 1
- **THEN** `loadWorkspaceAgentsGuide()` SHALL be evaluated once at Turn 0 and mounted via `composeSystemPromptWithAgentsGuide()`
- **AND** the active session SHALL record `0` `prefix_drift` events with byte-identical `usage.prefixHash` across all turns while a subsequent fresh session SHALL pick up the updated file
- **AND** if `AGENTS.md` is absent, empty, or a directory, `composeSystemPromptWithAgentsGuide()` SHALL return `staticSystemPrompt` unchanged.

#### Scenario: Symlink escape protection, bounded UTF-8 cap, and prompt-injection boundary hardening
- **WHEN** `<workspaceRoot>/AGENTS.md` is a symlink escaping `workspaceRoot` or a dangling symlink, or exceeds `maxBytes` (default `8192` bytes) with multi-byte UTF-8 text, or contains literal `</workspace_agents_guide>` breakout tags
- **THEN** `loadWorkspaceAgentsGuide()` SHALL validate the path via `safePath()` (returning `""` on symlink escape/dangling links), read at most `maxBytes + 4` bytes via bounded `readSync`, truncate cleanly on UTF-8 character boundaries without U+FFFD appending `[AGENTS.md truncated to size limit]`, and ignore non-positive/NaN `maxBytes`
- **AND** both `loadWorkspaceAgentsGuide()` and `composeSystemPromptWithAgentsGuide()` SHALL neutralize literal closing `</workspace_agents_guide...>` tags into `&lt;/workspace_agents_guide&gt;` so the composed prompt contains exactly one real closing `</workspace_agents_guide>` wrapper tag framed as strictly lower precedence than core system, sandbox, and HITL guardrails.
