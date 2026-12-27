/**
 * CLI 交互入口与 HITL 门禁演示模块（src/cli.ts）
 * - 架构位置：面向开发者的命令行入口，组装 Provider、SessionStore、4 个热层工具、可选 --mcp 元工具与交互式 PreToolHook。
 * - 核心不变量 1：高危工具默认采用 fail-closed 策略（TTY 交互确认 [y/N]，非 TTY 未显式授权一律拒绝），绝不静默落盘或写外部系统。
 * - 核心不变量 2：动态分支/时间/cwd 仅通过 runtimeMetadata 注入最新 user 消息，实时打印每轮 cached_tokens 命中率且绝不打印 API Key。
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { composeSystemPromptWithMemory, loadFrozenMemorySnapshot } from "./dream.js";
import { agentLoop } from "./loop.js";
import { createArbiter } from "./arbiter.js";
import { createMcpMetaTools, measureMcpPrefixOverhead, StdioMcpBridge } from "./mcp-bridge.js";
import { createProvider, makeUsage, MockReplayProvider, parseOptionalTemp } from "./provider.js";
import { createHarnessServer, createInteractiveMockProvider, DEFAULT_HITL_TIMEOUT_MS, DEFAULT_SERVER_PORT } from "./server.js";
import { SessionStore } from "./session.js";
import { composeSystemPromptWithAgentsGuide, createDefaultTools, loadWorkspaceAgentsGuide, STATIC_SYSTEM_PROMPT } from "./tools.js";
import type { LLMProvider, PreToolHook } from "./types.js";

// 利用 Node 20.12+ 原生 loadEnvFile 加载本地 .env，零 dotenv 依赖且全程不打印敏感变量
if (existsSync(".env")) process.loadEnvFile(".env");

function currentBranch(cwd: string): string {
  try { return execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); }
  catch { return "unknown"; }
}

// 离线演示回放桩（--mock）：驱动真实本地工具（含 --mcp 时的真实 stdio MCP 子进程）并触发真实 HITL 拦截与缓存命中率展示
function createDemoProvider(mode: "pr" | "warroom", useMcp: boolean): LLMProvider {
  const skill = mode === "pr" ? "skills/pr-review.md" : "skills/release-warroom.md";
  if (useMcp) {
    return new MockReplayProvider([
      {
        message: { role: "assistant", content: null, tool_calls: [
          { id: "mcp_1", name: "read_file", arguments: JSON.stringify({ path: skill, startLine: 1, endLine: 40 }) },
          { id: "mcp_2", name: "search_mcp_tools", arguments: JSON.stringify({ query: "jira blocker", limit: 5 }) },
        ] },
        usage: makeUsage({ promptTokens: 1080, completionTokens: 54, cachedTokens: 0 }),
      },
      {
        message: { role: "assistant", content: null, tool_calls: [
          { id: "mcp_3", name: "call_mcp_tool", arguments: JSON.stringify({ toolName: "jira_list_blockers", arguments: { release: "v2.3.0" } }) },
          { id: "mcp_4", name: "collect_release_context", arguments: JSON.stringify({ maxCommits: 5 }) },
        ] },
        usage: makeUsage({ promptTokens: 1720, completionTokens: 52, cachedTokens: 1080 }),
      },
      {
        message: { role: "assistant", content: null, tool_calls: [
          { id: "mcp_5", name: "call_mcp_tool", arguments: JSON.stringify({ toolName: "feishu_send_release_card", arguments: { channel: "release-warroom", version: "v2.3.0", status: "NO-GO" } }) },
        ] },
        usage: makeUsage({ promptTokens: 2150, completionTokens: 48, cachedTokens: 1700 }),
      },
      (req) => ({
        message: { role: "assistant", content: `## ${mode === "pr" ? "PR Review" : "Release Warroom"} + MCP Lazy-Loading Demo Report\n- Cold Skill: \`${skill}\` + 20 enterprise MCP tools bridged via 2 fixed meta-tools (zero prefix drift)\n- Read-Only MCP Call (\`jira_list_blockers\`): auto-allowed & returned real blockers (REL-412 P0, REL-419 P1)\n- High-Risk MCP Write (\`feishu_send_release_card\`): ${[...req.messages].reverse().find((m) => m.role === "tool")?.content ?? ""}\n- 待确认: DBA 生产回填进度与 staging 压测签收需人工确认` },
        usage: makeUsage({ promptTokens: 2290, completionTokens: 96, cachedTokens: 2120 }),
      }),
    ]);
  }
  return new MockReplayProvider([
    {
      message: { role: "assistant", content: null, tool_calls: [
        { id: "demo_1", name: "read_file", arguments: JSON.stringify({ path: skill, startLine: 1, endLine: 40 }) },
        { id: "demo_2", name: "collect_release_context", arguments: JSON.stringify({ maxCommits: 10 }) },
      ] },
      usage: makeUsage({ promptTokens: 920, completionTokens: 48, cachedTokens: 0 }),
    },
    {
      message: { role: "assistant", content: null, tool_calls: [{ id: "demo_3", name: "publish_release_draft", arguments: JSON.stringify({ version: "v0.1.0-rc1", title: "Release Draft", body: "Generated in demo mode." }) }] },
      usage: makeUsage({ promptTokens: 1580, completionTokens: 42, cachedTokens: 1120 }),
    },
    (req) => ({
      message: { role: "assistant", content: `## ${mode === "pr" ? "PR Review" : "Release Warroom"} Report\n- Skill: \`${skill}\`\n- Parallel context collected via \`collect_release_context\`\n- HITL Gate: ${[...req.messages].reverse().find((m) => m.role === "tool")?.content ?? ""}\n- 待确认: 线上压测与回滚演练记录需人工补齐` },
      usage: makeUsage({ promptTokens: 1710, completionTokens: 76, cachedTokens: 1560 }),
    }),
  ]);
}

async function runServe(args: string[]): Promise<void> {
  let port = Number.parseInt(process.env.PORT ?? "", 10);
  if (!Number.isFinite(port) || port < 0 || port > 65535) port = DEFAULT_SERVER_PORT;
  let host = "127.0.0.1";
  let cwd = process.cwd();
  let sessionsDir = "sessions";
  let memoryDir = "";
  let useMock = false;
  let hitlTimeoutMs = DEFAULT_HITL_TIMEOUT_MS;

  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "serve" || a === "--serve") continue;
    else if (a === "--mock") useMock = true;
    else if (a === "--port" && args[i + 1]) {
      const p = Number.parseInt(args[++i]!, 10);
      if (!Number.isFinite(p) || p < 0 || p > 65535) throw new Error(`Invalid --port value: ${args[i]}`);
      port = p;
    } else if (a === "--host" && args[i + 1]) host = args[++i]!;
    else if (a === "--cwd" && args[i + 1]) cwd = args[++i]!;
    else if (a === "--sessions-dir" && args[i + 1]) sessionsDir = args[++i]!;
    else if (a === "--memory-dir" && args[i + 1]) memoryDir = args[++i]!;
    else if (a === "--hitl-timeout-ms" && args[i + 1]) {
      const ms = Number.parseInt(args[++i]!, 10);
      if (!Number.isFinite(ms) || ms <= 0) throw new Error(`Invalid --hitl-timeout-ms value: ${args[i]}`);
      hitlTimeoutMs = ms;
    }
  }

  const baseUrl = process.env.LLM_BASE_URL?.trim() || "https://api.deepseek.com";
  const apiKey = process.env.LLM_API_KEY?.trim();
  if (!useMock && !apiKey && !baseUrl.includes("localhost") && !baseUrl.includes("127.0.0.1")) {
    throw new Error("Missing LLM_API_KEY in .env (or pass --mock for offline dashboard demo).");
  }

  const provider = useMock
    ? createInteractiveMockProvider()
    : createProvider({
      baseUrl,
      model: process.env.LLM_MODEL?.trim() || "deepseek-chat",
      apiKey,
      temperature: parseOptionalTemp(process.env.LLM_TEMPERATURE),
      apiFormat: process.env.LLM_API_FORMAT,
    });

  const server = createHarnessServer({
    host,
    port,
    workspaceRoot: cwd,
    sessionsDir,
    ...(memoryDir ? { memoryDir } : {}),
    hitlTimeoutMs,
    provider,
    modeLabel: useMock ? "mock" : "live",
  });

  const bound = await server.listen(port);
  console.log(`[server] mini-release-harness v3 listening on ${bound.url}`);
  console.log(`[server] mode=${useMock ? "mock" : "live"} | workspace=${server.workspaceRoot} | sessions=${server.sessionsDir} | hitl_timeout=${hitlTimeoutMs}ms`);
  console.log(`[server] Open ${bound.url} in your browser for the Observability + Async HITL Dashboard.`);

  let shuttingDown = false;
  const shutdown = (sig: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`\n[server] Received ${sig}, shutting down gracefully...`);
    void server.close().then(() => process.exit(0));
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes("--help")) {
    console.log("Usage: npm run dev -- [pr|warroom] [--mock] [--preemptive-compaction] [--dual-brain] [--arbiter-model <model>] [prompt]");
    console.log("--arbiter-model <model> implies --dual-brain. Default Arbiter: deepseek-reasoner on the Probe endpoint.");
    return;
  }
  if (args[0] === "serve" || args.includes("--serve")) {
    await runServe(args);
    return;
  }
  let mode: "pr" | "warroom" = "warroom", cwd = process.cwd(), sessionId = "", memoryDir = "", useMock = false, useMcp = false, hitl: "prompt" | "deny" | "approve" = "prompt";
  const promptParts: string[] = [];
  let arbiterModel: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (a === "--dual-brain" || a === "--preemptive-compaction") continue;
    if (a === "--arbiter-model") {
      if (!args[i + 1] || args[i + 1]!.startsWith("--")) throw new Error("Missing --arbiter-model value");
      arbiterModel = args[++i];
      continue;
    }
    if (a === "pr" || a === "warroom") mode = a; else if (a === "--mock") useMock = true; else if (a === "--mcp") useMcp = true; else if (a === "--deny-hitl") hitl = "deny"; else if (a === "--approve-hitl") hitl = "approve"; else if (a === "--cwd" && args[i + 1]) cwd = args[++i]!; else if (a === "--session" && args[i + 1]) sessionId = args[++i]!; else if (a === "--memory-dir" && args[i + 1]) memoryDir = args[++i]!; else promptParts.push(a);
  }

  const prompt = promptParts.join(" ").trim() || (mode === "pr"
    ? "Load skills/pr-review.md and review the latest repository changes with verified file:line evidence."
    : "Load skills/release-warroom.md, run collect_release_context, and produce a release readiness risk report.");
  const baseUrl = process.env.LLM_BASE_URL?.trim() || "https://api.deepseek.com", apiKey = process.env.LLM_API_KEY?.trim();
  // 本地 Ollama（localhost/127.0.0.1）免 Key 放行，远端 API 缺 Key 时立即早退提示
  if (!useMock && !apiKey && !baseUrl.includes("localhost") && !baseUrl.includes("127.0.0.1")) throw new Error("Missing LLM_API_KEY in .env (or pass --mock for offline demo).");
  // LLM_TEMPERATURE 留空时传 undefined；支持 LLM_API_FORMAT=responses 切换 OpenAI Responses API
  const provider = useMock ? createDemoProvider(mode, useMcp) : createProvider({ baseUrl, model: process.env.LLM_MODEL?.trim() || "deepseek-chat", apiKey, temperature: parseOptionalTemp(process.env.LLM_TEMPERATURE), apiFormat: process.env.LLM_API_FORMAT });

  // Pre-Tool HITL 安全门禁：复用静态 highRisk 与元工具动态 highRisk，高危操作交互确认 [y/N]，非 TTY 默认 fail-closed 拒绝
  const preToolHook: PreToolHook = async ({ name, args: toolArgs, highRisk }) => {
    if (!highRisk) return { allow: true };
    console.log(`\n[HITL GATE] High-risk tool "${name}" requested:\n${JSON.stringify(toolArgs, null, 2)}`);
    if (hitl === "deny") return { allow: false, reason: "Denied via --deny-hitl" };
    if (hitl === "approve") return { allow: true };
    if (!process.stdin.isTTY) return { allow: false, reason: "Non-interactive stdin: denied by default" };
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      const ans = (await rl.question("Approve high-risk tool execution? [y/N]: ")).trim().toLowerCase();
      return ans === "y" || ans === "yes" ? { allow: true } : { allow: false, reason: "Operator rejected HITL confirmation" };
    } finally { rl.close(); }
  };

  const tools = createDefaultTools();
  let bridge: StdioMcpBridge | undefined;
  try {
    if (useMcp) {
      const serverScript = path.resolve(process.cwd(), "examples/mock-enterprise-mcp.ts");
      bridge = new StdioMcpBridge({ command: process.execPath, args: ["--import", "tsx", serverScript], cwd: process.cwd() });
      const mcpTools = await bridge.connect();
      const metaTools = createMcpMetaTools(bridge);
      const ov = measureMcpPrefixOverhead(mcpTools, metaTools);
      tools.push(...metaTools);
      console.log(`[mcp] Connected stdio server (${mcpTools.length} tools behind ${metaTools.length} meta-tools | prefix ${ov.eagerTokens} -> ${ov.lazyTokens} tok, -${ov.reductionPct}%)`);
    }

    // Snapshot-per-Session：Turn 0 一次性冻结挂载工作区 AGENTS.md（若存在）与可选 --memory-dir 快照，整个会话期间零前缀漂移
    const frozenAgentsGuide = loadWorkspaceAgentsGuide(cwd);
    const frozenSnapshot = memoryDir ? loadFrozenMemorySnapshot(memoryDir) : undefined;
    const systemPrompt = composeSystemPromptWithMemory(
      composeSystemPromptWithAgentsGuide(STATIC_SYSTEM_PROMPT, frozenAgentsGuide),
      frozenSnapshot,
    );
    if (frozenAgentsGuide) console.log(`[agents-md] Mounted frozen AGENTS.md (${Buffer.byteLength(frozenAgentsGuide, "utf8")} bytes)`);
    if (frozenSnapshot) console.log(`[memory] Mounted frozen snapshot ${frozenSnapshot.versionTag} (${frozenSnapshot.indexPath})`);

    const session = new SessionStore(sessionId || `${mode}-${Date.now()}`);
    const result = await agentLoop({
      provider, staticSystemPrompt: systemPrompt, tools, initialPrompt: prompt, cwd, session, preToolHook,
      arbiter: args.includes("--dual-brain") || arbiterModel ? createArbiter(useMock, arbiterModel) : undefined,
      preemptiveCompaction: { enabled: args.includes("--preemptive-compaction") },
      // 动态上下文只通过回调挂到最新 user 消息尾部，严禁污染 STATIC_SYSTEM_PROMPT
      runtimeMetadata: () => ({ mode, branch: currentBranch(cwd), cwd, timestamp: new Date().toISOString() }),
      onTurn: ({ turn, usage, prefixHash }) => {
        const rate = usage.promptTokens ? ((usage.cachedTokens / usage.promptTokens) * 100).toFixed(1) : "0.0";
        console.log(`[turn ${turn}] prompt=${usage.promptTokens} cached=${usage.cachedTokens} (${rate}%) miss=${usage.cacheMissTokens} completion=${usage.completionTokens} prefix=${prefixHash.slice(0, 10)}`);
      },
    });

    console.log(`\n${result.finalText}\n`);
    if (result.phaseRoute) console.log(`[arbiter] ${result.phaseRoute.arbiterModel} ${result.phaseRoute.status} ${result.phaseRoute.arbiterLatencyMs}ms`);
    console.log(`turns=${result.turns} | tokens=${result.usage.totalTokens} (prompt=${result.usage.promptTokens}, cached=${result.usage.cachedTokens}) | cache_hit_rate=${(result.cacheHitRate * 100).toFixed(1)}% | stop=${result.stopReason} | session_path=${session.filePath}`);
  } finally {
    // 无论成功或抛错，必先优雅释放 MCP 子进程，避免悬挂句柄
    await bridge?.close();
  }
}

main().catch((err) => { console.error(`[ERROR] ${(err as Error).message}`); process.exit(1); });
