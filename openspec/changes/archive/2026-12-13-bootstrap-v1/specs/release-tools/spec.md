# Delta Spec: release-tools (2026-12-13-bootstrap-v1)

## ADDED Requirements

### Requirement: Fixed Hot-Layer Toolset and Cold-Layer Skills
The harness SHALL expose 4 fixed hot-layer tools (`read_file`, `grep_files`, `collect_release_context`, `publish_release_draft`) and load cold-layer SOPs (`skills/pr-review.md`, `skills/release-warroom.md`) on demand via `read_file`.

#### Scenario: On-demand skill loading
- **WHEN** the agent reviews a PR or runs release warroom analysis
- **THEN** it SHALL read `skills/*.md` via `read_file` without altering the static prefix.

### Requirement: Workspace-Confined File Reading and Capped Grep
`read_file` SHALL enforce workspace path confinement via `safePath()`, and `grep_files` SHALL cap matches at `maxResults <= 100` (default `40`).

#### Scenario: Path traversal rejection and grep truncation
- **WHEN** a tool path escapes `ctx.cwd` or `grep_files` exceeds `maxResults`
- **THEN** `safePath()` SHALL throw an escape error
- **AND** `grep_files` SHALL truncate output with `[Truncated at <limit> matches]`.

### Requirement: Deterministic Parallel Release Context Collection and Git Flag Injection Defense
`collect_release_context` SHALL execute Git queries and local issue/changelog scans in parallel via `Promise.all`, reject `baseRef` values starting with `-` or containing `..` in Zod validation, and append `--` to `git diff --stat`.

#### Scenario: Git Flag Injection blocked on baseRef
- **WHEN** `collect_release_context` receives `baseRef: "--output=/tmp/pwn"` or `"-n1"`
- **THEN** Zod validation SHALL fail before spawning `git`
- **AND** valid calls SHALL pass `--` after the ref range in `git diff --stat`.

### Requirement: HITL-Gated High-Risk Publishing and Live CLI Telemetry
`publish_release_draft` (`highRisk: true`) SHALL be gated by `PreToolHook` (interactive `[y/N]` in TTY, fail-closed in non-TTY), and `src/cli.ts` SHALL print per-turn `cached_tokens` hit rate and final `turns / tokens / cache_hit_rate / session_path`.

#### Scenario: Operator rejects publish_release_draft in CLI
- **WHEN** the operator answers `n` at the `[HITL GATE]` prompt
- **THEN** `PreToolHook` SHALL return `{ allow: false, reason }`
- **AND** no draft file SHALL be written to disk.
