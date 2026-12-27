# Delta Spec: release-tools (2026-12-27-v3-runtime-server-dashboard)

## ADDED Requirements

### Requirement: Turn-0 Frozen Workspace `AGENTS.md` Loader
`loadWorkspaceAgentsGuide(workspaceRoot, maxBytes = 8192)` and `composeSystemPromptWithAgentsGuide(staticSystemPrompt, agentsGuide)` SHALL optionally load `<workspaceRoot>/AGENTS.md` once at Turn 0 with symlink protection, bounded I/O, UTF-8 boundary-safe truncation, closing-tag neutralization, lower-precedence framing, and zero mid-session KV-cache prefix drift.

#### Scenario: Turn-0 freezing prevents mid-session prefix drift
- **WHEN** a session mounts `<workspaceRoot>/AGENTS.md` at Turn 0 and the file is edited on disk during Turn 1
- **THEN** the active session SHALL record `0` `prefix_drift` events with byte-identical `usage.prefixHash` across all turns
- **AND** a subsequent fresh session SHALL load the updated `AGENTS.md`.

#### Scenario: Symlink escape protection, bounded UTF-8 cap, and prompt-injection boundary hardening
- **WHEN** `<workspaceRoot>/AGENTS.md` is a symlink escaping `workspaceRoot`, exceeds `maxBytes` with multi-byte UTF-8 text, or contains literal `</workspace_agents_guide>` breakout tags
- **THEN** `loadWorkspaceAgentsGuide()` SHALL reject escaping/dangling symlinks via `safePath()`, read at most `maxBytes + 4` bytes via bounded `readSync`, truncate on valid UTF-8 boundaries without U+FFFD, and neutralize closing `</workspace_agents_guide...>` tags into `&lt;/workspace_agents_guide&gt;` framed with `precedence="lower"` below core system and HITL rules.
