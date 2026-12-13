# MCP Lazy-Loading Bridge Specification

## Purpose
Define the zero-dependency local `stdio` MCP client bridge (`src/mcp-bridge.ts`) and 20-tool mock enterprise MCP server (`examples/mock-enterprise-mcp.ts`), enabling progressive on-demand MCP tool discovery with zero KV-cache prefix drift and Fail-Closed dynamic HITL reuse.

## Requirements

### Requirement: Zero-Dependency Stdio JSON-RPC 2.0 MCP Handshake
`StdioMcpBridge` SHALL connect to a local MCP server subprocess over newline-delimited JSON-RPC 2.0 (`stdin`/`stdout`) using only Node.js built-ins (`node:child_process`, `node:readline`) and SHALL complete `initialize` → `notifications/initialized` → `tools/list` with request ID correlation and timeout protection.

#### Scenario: Discovering enterprise tools over stdio
- **WHEN** `bridge.connect()` spawns `examples/mock-enterprise-mcp.ts`
- **THEN** the server SHALL write JSON-RPC frames exclusively to `stdout` and diagnostics only to `stderr`
- **AND** `bridge.listTools()` SHALL cache all 20 enterprise tools sorted lexicographically by `name` with their JSON Schemas and MCP `annotations`.

---

### Requirement: Two Fixed Hot-Layer Meta-Tools and Zero Prefix Drift
`createMcpMetaTools(bridge)` SHALL expose exactly two fixed hot-layer meta-tools (`search_mcp_tools` and `call_mcp_tool`) and MUST NOT dynamically mutate the registered `tools[]` array across turns.

#### Scenario: Multi-turn MCP search and invocation preserves prefix hash
- **WHEN** `agentLoop` executes `search_mcp_tools` followed by `call_mcp_tool` across multiple turns with `SessionStore` enabled
- **THEN** discovered tool descriptions and schemas SHALL be appended solely as `tool_result` messages at the conversation tail
- **AND** `SessionStore` SHALL record `0` `prefix_drift` events
- **AND** every turn's `usage.prefixHash` SHALL remain byte-for-byte identical.

#### Scenario: Schema prefix token reduction
- **WHEN** `measureMcpPrefixOverhead(mcpTools, metaTools)` compares 20 eager MCP tools against the 2 fixed meta-tools using `canonicalizeTools` and `estimateTokens`
- **THEN** the lazy meta-tool prefix SHALL reduce schema token overhead by at least `75%` (measured: `10,185 B / ~2,910 tok` → `793 B / ~227 tok`, `-92.2%`).

---

### Requirement: Fail-Closed Dynamic HITL Reuse
`call_mcp_tool` SHALL compute dynamic risk via `ToolDef.isHighRisk` backed by `bridge.isHighRiskTool(toolName)` using a strict Fail-Closed policy, passing `highRisk: boolean` into `PreToolHook`.

#### Scenario: Read-only vs. write, unknown, unannotated, or disconnected MCP tools
- **WHEN** `agentLoop` evaluates `call_mcp_tool({ toolName, arguments })`
- **THEN** `isHighRiskTool(toolName)` SHALL return `false` ONLY when connected and the tool explicitly declares `annotations.readOnlyHint === true && annotations.destructiveHint !== true`
- **AND** read-only tools (such as `jira_list_blockers`) SHALL pass `highRisk: false` and execute against the MCP server
- **AND** write tools (such as `feishu_send_release_card`), unknown tools, unannotated tools, tools with `destructiveHint: true`, or calls while disconnected SHALL evaluate `highRisk: true`, triggering `PreToolHook` interception and `tool_intercepted` audit logging when denied.

---

### Requirement: Graceful Subprocess Shutdown
`StdioMcpBridge.close()` SHALL reject pending requests, clear all timers, close `stdin` to signal EOF, fall back to `SIGTERM`/`SIGKILL` if needed, and leave zero hanging handles.

#### Scenario: Closing bridge after CLI or test execution
- **WHEN** `await bridge.close()` is called (including inside `finally` or called multiple times idempotently)
- **THEN** the child process SHALL exit cleanly without hanging the Node.js event loop
- **AND** subsequent `bridge.isHighRiskTool(...)` calls SHALL return `true` and `bridge.callTool(...)` SHALL reject with a not-connected error.
