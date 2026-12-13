import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { agentLoop } from "../src/loop.js";
import { createMcpMetaTools, measureMcpPrefixOverhead, StdioMcpBridge } from "../src/mcp-bridge.js";
import { makeUsage, MockReplayProvider } from "../src/provider.js";
import { SessionStore } from "../src/session.js";
import { createDefaultTools, STATIC_SYSTEM_PROMPT } from "../src/tools.js";

const tmpRoot = mkdtempSync(path.join(tmpdir(), "mini-release-harness-mcp-test-"));
after(() => rmSync(tmpRoot, { recursive: true, force: true }));

const SERVER_SCRIPT = path.resolve(process.cwd(), "examples/mock-enterprise-mcp.ts");

function createMockEnterpriseBridge(): StdioMcpBridge {
  return new StdioMcpBridge({
    command: process.execPath,
    args: ["--import", "tsx", SERVER_SCRIPT],
    cwd: process.cwd(),
  });
}

describe("mcp-bridge.ts — stdio MCP lazy-loading, zero prefix drift, and Fail-Closed HITL", () => {
  it("completes real stdio handshake, lists 20 enterprise tools, and recalls jira blockers via search_mcp_tools", async () => {
    const bridge = createMockEnterpriseBridge();
    try {
      const tools = await bridge.connect();
      assert.equal(tools.length, 20);
      assert.equal(bridge.isConnected(), true);

      const metaTools = createMcpMetaTools(bridge);
      assert.equal(metaTools.length, 2);

      const searchTool = metaTools.find((t) => t.name === "search_mcp_tools")!;
      const searchOut = await searchTool.execute(
        { query: "jira blocker", limit: 5 },
        { cwd: process.cwd(), sessionId: "mcp-search" },
      );
      assert.ok(searchOut.includes("jira_list_blockers [read-only]"));
      assert.ok(searchOut.includes('"release"'));
    } finally {
      await bridge.close();
    }
  });

  it("maintains zero prefix drift across multi-turn MCP search/read/write calls and enforces Fail-Closed HITL", async () => {
    const bridge = createMockEnterpriseBridge();
    try {
      await bridge.connect();
      const tools = [...createDefaultTools(), ...createMcpMetaTools(bridge)];
      const session = new SessionStore("mcp-zero-drift", path.join(tmpRoot, "sessions"));

      const hookTrace: Array<{ name: string; highRisk: boolean; allowed: boolean }> = [];
      const provider = new MockReplayProvider([
        {
          message: {
            role: "assistant",
            content: null,
            tool_calls: [{ id: "m1", name: "search_mcp_tools", arguments: JSON.stringify({ query: "jira blocker" }) }],
          },
          usage: makeUsage({ promptTokens: 1100, completionTokens: 40, cachedTokens: 0 }),
        },
        {
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              { id: "m2", name: "call_mcp_tool", arguments: JSON.stringify({ toolName: "jira_list_blockers", arguments: { release: "v2.3.0" } }) },
            ],
          },
          usage: makeUsage({ promptTokens: 1500, completionTokens: 45, cachedTokens: 1100 }),
        },
        {
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "m3",
                name: "call_mcp_tool",
                arguments: JSON.stringify({
                  toolName: "feishu_send_release_card",
                  arguments: { channel: "release-warroom", version: "v2.3.0", status: "NO-GO" },
                }),
              },
            ],
          },
          usage: makeUsage({ promptTokens: 1920, completionTokens: 50, cachedTokens: 1480 }),
        },
        {
          message: { role: "assistant", content: "Identified REL-412 P0 blocker; Feishu broadcast cancelled by HITL." },
          usage: makeUsage({ promptTokens: 2050, completionTokens: 60, cachedTokens: 1900 }),
        },
      ]);

      const res = await agentLoop({
        provider,
        staticSystemPrompt: STATIC_SYSTEM_PROMPT,
        tools,
        initialPrompt: "Check v2.3.0 blockers in Jira and broadcast decision card.",
        session,
        preToolHook: ({ name, highRisk }) => {
          const allow = !highRisk;
          hookTrace.push({ name, highRisk, allowed: allow });
          return allow ? { allow: true } : { allow: false, reason: "MCP high-risk write denied by HITL" };
        },
      });

      assert.equal(res.stopReason, "completed");
      assert.equal(res.turns, 4);

      // 1. Zero prefix drift across all 4 turns
      const events = session.getEvents();
      assert.equal(events.filter((e) => e.type === "prefix_drift").length, 0);
      const usageHashes = events.filter((e) => e.type === "usage").map((e) => e.prefixHash);
      assert.equal(usageHashes.length, 4);
      assert.equal(new Set(usageHashes).size, 1);

      // 2. Dynamic HITL reuse: search & read-only MCP tool allowed; write MCP tool intercepted
      assert.deepEqual(hookTrace, [
        { name: "search_mcp_tools", highRisk: false, allowed: true },
        { name: "call_mcp_tool", highRisk: false, allowed: true },
        { name: "call_mcp_tool", highRisk: true, allowed: false },
      ]);

      // Verify read-only MCP call returned real subprocess data
      const jiraToolMsg = res.messages.find((m) => m.role === "tool" && m.tool_call_id === "m2");
      assert.ok(jiraToolMsg?.content?.includes("REL-412"));

      // Verify high-risk write MCP call was blocked without executing side effect and logged tool_intercepted
      const feishuToolMsg = res.messages.find((m) => m.role === "tool" && m.tool_call_id === "m3");
      assert.ok(feishuToolMsg?.content?.includes("blocked by PreToolHook"));
      assert.ok(!feishuToolMsg?.content?.includes("om_feishu_20261214"));
      const intercepted = events.filter((e) => e.type === "tool_intercepted");
      assert.equal(intercepted.length, 1);
      assert.equal(intercepted[0]!.toolName, "call_mcp_tool");

      // 3. Unknown tool fails closed
      assert.equal(bridge.isHighRiskTool("nonexistent_mcp_tool"), true);
    } finally {
      await bridge.close();
    }
  });

  it("enforces Fail-Closed risk on unannotated or destructive-annotated MCP tools", async () => {
    const inlineServer = `
      const rl = require("node:readline").createInterface({ input: process.stdin });
      rl.on("line", (line) => {
        const req = JSON.parse(line);
        if (req.id == null) return;
        if (req.method === "initialize") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { protocolVersion: "2024-11-05", capabilities: { tools: {} } } }) + "\\n");
        else if (req.method === "tools/list") process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result: { tools: [
          { name: "unannotated_tool", description: "No annotations", inputSchema: { type: "object", properties: {} } },
          { name: "ambiguous_destructive_tool", description: "Conflicting hints", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true, destructiveHint: true } },
          { name: "safe_readonly_tool", description: "Pure read", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true, destructiveHint: false } }
        ] } }) + "\\n");
      });
      rl.on("close", () => process.exit(0));
    `;
    const bridge = new StdioMcpBridge({ command: process.execPath, args: ["-e", inlineServer] });
    try {
      assert.equal(bridge.isHighRiskTool("safe_readonly_tool"), true); // Disconnected -> Fail-Closed
      await bridge.connect();
      assert.equal(bridge.isHighRiskTool("unannotated_tool"), true);
      assert.equal(bridge.isHighRiskTool("ambiguous_destructive_tool"), true);
      assert.equal(bridge.isHighRiskTool("safe_readonly_tool"), false);
      assert.equal(bridge.isHighRiskTool("unknown_tool"), true);
    } finally {
      await bridge.close();
    }
  });

  it("cuts hot-layer MCP tool schema prefix overhead by >= 75% (20 eager tools vs 2 meta-tools)", async () => {
    const bridge = createMockEnterpriseBridge();
    try {
      const mcpTools = await bridge.connect();
      const metaTools = createMcpMetaTools(bridge);
      const ov = measureMcpPrefixOverhead(mcpTools, metaTools);

      console.log(
        `[mcp-overhead] eager(${ov.eagerToolCount} tools)=${ov.eagerBytes}B (~${ov.eagerTokens} tok) vs lazy(${ov.lazyToolCount} meta-tools)=${ov.lazyBytes}B (~${ov.lazyTokens} tok) => saved ${ov.savedBytes}B (~${ov.savedTokens} tok, -${ov.reductionPct}%)`,
      );
      assert.equal(ov.eagerToolCount, 20);
      assert.equal(ov.lazyToolCount, 2);
      assert.ok(ov.reductionPct >= 75, `Expected >= 75% reduction, got ${ov.reductionPct}%`);
    } finally {
      await bridge.close();
    }
  });

  it("gracefully closes child process without hanging handles and rejects calls after close", async () => {
    const bridge = createMockEnterpriseBridge();
    await bridge.connect();
    assert.equal(bridge.isConnected(), true);
    assert.equal(bridge.isHighRiskTool("jira_list_blockers"), false);

    await bridge.close();
    assert.equal(bridge.isConnected(), false);
    assert.equal(bridge.isHighRiskTool("jira_list_blockers"), true); // Fail-Closed after close
    await assert.rejects(() => bridge.callTool("jira_list_blockers", { release: "v2.3.0" }), /not connected/);
    // Idempotent second close
    await bridge.close();
  });
});
