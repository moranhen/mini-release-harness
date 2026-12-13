/**
 * 本地 stdio MCP 懒加载桥接模块（src/mcp-bridge.ts）
 * - 架构位置：Agent Runtime 与外部 MCP Server 之间的薄适配层，用 2 个固定热层元工具代理任意数量的 MCP 远端工具。
 * - 核心不变量 1：绝不将 MCP tools/list 全量注入热层 tools[]（否则前缀 Token 暴涨且动态注册触发 PrefixDriftError）；检索结果仅作 tool_result 尾插。
 * - 核心不变量 2：Fail-Closed 风险判定——仅当已连接且工具显式标注 readOnlyHint===true 且 destructiveHint!==true 才视为只读，其余一律走 PreToolHook HITL 门禁。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface, type Interface } from "node:readline";
import { z } from "zod";
import { canonicalizeTools, estimateTokens } from "./context.js";
import type { ToolDef } from "./types.js";

export interface McpToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpToolInfo {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: McpToolAnnotations;
}

export interface StdioMcpBridgeOptions {
  command: string;
  args?: string[];
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  requestTimeoutMs?: number;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class StdioMcpBridge {
  private child: ChildProcess | null = null;
  private rl: Interface | null = null;
  private nextId = 1;
  private connected = false;
  private readonly pending = new Map<number, PendingRpc>();
  private tools: McpToolInfo[] = [];
  private readonly toolMap = new Map<string, McpToolInfo>();
  private readonly timeoutMs: number;

  constructor(private readonly opts: StdioMcpBridgeOptions) {
    this.timeoutMs = opts.requestTimeoutMs ?? 10_000;
  }

  // 启动子进程并完成标准 MCP stdio 握手：initialize -> notifications/initialized -> tools/list
  async connect(): Promise<McpToolInfo[]> {
    if (this.connected) return this.listTools();
    const child = spawn(this.opts.command, this.opts.args ?? [], {
      cwd: this.opts.cwd,
      env: this.opts.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    if (!child.stdin || !child.stdout) throw new Error("Failed to open stdio pipes for MCP server.");
    this.child = child;

    // 仅从 stdout 按行解析 newline-delimited JSON-RPC 2.0 响应帧；stderr 静默消费防子进程缓冲区阻塞
    child.stderr?.resume();
    const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
    this.rl = rl;
    rl.on("line", (line) => this.handleLine(line));

    const onDisconnect = (reason: string) => {
      this.connected = false;
      this.rejectAllPending(new Error(`MCP server disconnected: ${reason}`));
    };
    child.once("error", (err) => onDisconnect(err.message));
    child.once("exit", (code, sig) => onDisconnect(`exit code=${String(code)} signal=${String(sig)}`));

    await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "mini-release-harness", version: "0.2.0" },
    });
    this.notify("notifications/initialized", {});

    const listRes = (await this.request("tools/list", {})) as { tools?: McpToolInfo[] };
    const listed = Array.isArray(listRes?.tools) ? listRes.tools : [];
    // 按名称字典序缓存目录，确保 searchTools 并列打分时输出顺序 100% 确定
    this.tools = [...listed].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    this.toolMap.clear();
    for (const t of this.tools) this.toolMap.set(t.name, t);
    this.connected = true;
    return this.listTools();
  }

  listTools(): McpToolInfo[] { return [...this.tools]; }
  isConnected(): boolean { return this.connected; }

  // 轻量关键词/域名/参数名检索：仅将命中的少量工具签名作为 tool_result 喂给模型，避免 20+ 工具撑爆热层前缀
  searchTools(query: string, limit = 5): McpToolInfo[] {
    const cap = Math.min(Math.max(1, limit), 10);
    const norm = query.trim().toLowerCase();
    if (!norm || norm === "*") return this.tools.slice(0, cap);
    const tokens = norm.split(/[\s_\-/:,，、]+/).filter(Boolean);
    const scored = this.tools
      .map((tool) => {
        const name = tool.name.toLowerCase(), desc = tool.description.toLowerCase();
        const propKeys = Object.keys((tool.inputSchema?.properties as Record<string, unknown> | undefined) ?? {}).join(" ").toLowerCase();
        let score = name === norm ? 100 : name.includes(norm) ? 40 : 0;
        for (const tok of tokens) {
          if (name.includes(tok)) score += 12;
          if (desc.includes(tok)) score += 6;
          if (propKeys.includes(tok)) score += 3;
        }
        return { tool, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || (a.tool.name < b.tool.name ? -1 : 1));
    return scored.slice(0, cap).map((x) => x.tool);
  }

  // Fail-Closed 安全基线：未连接、未知工具、无注解、或非纯只读/具破坏性的工具一律视为高危（true），强制经由 PreToolHook 拦截审批
  isHighRiskTool(toolName: string): boolean {
    if (!this.connected) return true;
    const tool = this.toolMap.get(toolName);
    if (!tool) return true;
    return !(tool.annotations?.readOnlyHint === true && tool.annotations?.destructiveHint !== true);
  }

  // 通过 JSON-RPC tools/call 执行目标 MCP 工具并将 content 扁平化为字符串，交由 agentLoop 统一的 truncateAndOffload 兜底大输出
  async callTool(toolName: string, args: Record<string, unknown> = {}, signal?: AbortSignal): Promise<string> {
    if (!this.connected) throw new Error("MCP bridge is not connected.");
    if (!this.toolMap.has(toolName)) throw new Error(`Unknown MCP tool "${toolName}". Call search_mcp_tools first.`);
    const res = (await this.request("tools/call", { name: toolName, arguments: args }, signal)) as {
      content?: Array<{ type?: string; text?: string }>;
      isError?: boolean;
    };
    const text = Array.isArray(res?.content)
      ? res.content.map((c) => (c.type === "text" && typeof c.text === "string" ? c.text : JSON.stringify(c))).join("\n")
      : JSON.stringify(res ?? {});
    return res?.isError ? `[MCP error] ${text}` : text;
  }

  // 优雅关闭子进程：清理所有未决请求定时器、关闭 stdin 触发 EOF、超时后 SIGTERM/SIGKILL 兜底，杜绝悬挂句柄卡死进程或测试
  async close(): Promise<void> {
    this.connected = false;
    this.rejectAllPending(new Error("MCP bridge closed."));
    this.rl?.close();
    this.rl = null;
    const child = this.child;
    this.child = null;
    if (!child) return;
    if (child.exitCode !== null || child.signalCode !== null) return;

    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => { if (!done) { done = true; clearTimeout(t1); clearTimeout(t2); resolve(); } };
      child.once("exit", finish);
      try { child.stdin?.end(); } catch { /* ignore broken pipe */ }
      const t1 = setTimeout(() => { try { child.kill("SIGTERM"); } catch { /* ignore */ } }, 500);
      const t2 = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* ignore */ } finish(); }, 1200);
      t1.unref();
      t2.unref();
    });
  }

  private handleLine(line: string): void {
    if (!line.trim()) return;
    let msg: { id?: number; result?: unknown; error?: { code?: number; message?: string } };
    try { msg = JSON.parse(line) as typeof msg; } catch { return; }
    if (typeof msg.id !== "number") return;
    const entry = this.pending.get(msg.id);
    if (!entry) return;
    this.pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (msg.error) entry.reject(new Error(`MCP RPC error ${msg.error.code ?? ""}: ${msg.error.message ?? "unknown"}`));
    else entry.resolve(msg.result);
  }

  private notify(method: string, params: Record<string, unknown>): void {
    if (!this.child?.stdin || this.child.stdin.destroyed) throw new Error("MCP stdin unavailable.");
    this.child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
  }

  private request(method: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown> {
    if (!this.child?.stdin || this.child.stdin.destroyed) return Promise.reject(new Error("MCP stdin unavailable."));
    if (signal?.aborted) return Promise.reject(new Error("Aborted"));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const cleanup = () => signal?.removeEventListener("abort", onAbort);
      const onAbort = () => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        clearTimeout(entry.timer);
        reject(new Error("Aborted"));
      };
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        cleanup();
        reject(new Error(`MCP request "${method}" timed out after ${this.timeoutMs}ms`));
      }, this.timeoutMs);
      timer.unref();
      this.pending.set(id, {
        resolve: (v) => { cleanup(); resolve(v); },
        reject: (e) => { cleanup(); reject(e); },
        timer,
      });
      signal?.addEventListener("abort", onAbort, { once: true });
      this.child!.stdin!.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.reject(err);
    }
  }
}

// 仅暴露 2 个固定热层元工具：检索结果按需作为 tool_result 进对话尾部（零前缀漂移），调用自动经由 isHighRisk 复用 PreToolHook HITL 门禁
export function createMcpMetaTools(bridge: StdioMcpBridge): ToolDef[] {
  return [
    {
      name: "search_mcp_tools",
      description: "Search available enterprise MCP tools by keyword/domain and return matching names, risk tags, and input schemas.",
      parameters: z.object({ query: z.string().min(1), limit: z.number().int().min(1).max(10).optional() }),
      execute: ({ query, limit }) => {
        const matches = bridge.searchTools(query, limit ?? 5);
        if (!matches.length) return `No MCP tools matched "${query}". Total available: ${bridge.listTools().length}.`;
        return matches
          .map((t) => {
            const risk = bridge.isHighRiskTool(t.name) ? "high-risk" : "read-only";
            return `- ${t.name} [${risk}]: ${t.description}\n  schema: ${JSON.stringify(t.inputSchema)}`;
          })
          .join("\n");
      },
    },
    {
      name: "call_mcp_tool",
      description: "Invoke an enterprise MCP tool by exact toolName and arguments JSON (write/unknown tools require HITL approval).",
      parameters: z.object({ toolName: z.string().min(1), arguments: z.record(z.string(), z.unknown()).optional() }),
      isHighRisk: (args) => bridge.isHighRiskTool(args.toolName),
      execute: ({ toolName, arguments: toolArgs }, ctx) => bridge.callTool(toolName, toolArgs ?? {}, ctx.signal),
    },
  ];
}

// 量化对比“全量直塞 N 个 MCP 工具” vs “2 个元工具懒加载”的热层 Schema 前缀字节与 Token 开销（复用 canonicalizeTools + estimateTokens 同口径）
export function measureMcpPrefixOverhead(mcpTools: McpToolInfo[], metaTools: ToolDef[]): {
  eagerToolCount: number;
  lazyToolCount: number;
  eagerBytes: number;
  lazyBytes: number;
  savedBytes: number;
  eagerTokens: number;
  lazyTokens: number;
  savedTokens: number;
  reductionPct: number;
} {
  const eagerDefs: ToolDef[] = mcpTools.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: z.record(z.string(), z.unknown()),
    inputSchema: t.inputSchema,
    execute: () => "",
  }));
  const eagerWire = JSON.stringify(canonicalizeTools(eagerDefs));
  const lazyWire = JSON.stringify(canonicalizeTools(metaTools));
  const eagerBytes = Buffer.byteLength(eagerWire, "utf8");
  const lazyBytes = Buffer.byteLength(lazyWire, "utf8");
  const eagerTokens = estimateTokens([], eagerWire);
  const lazyTokens = estimateTokens([], lazyWire);
  const savedBytes = Math.max(0, eagerBytes - lazyBytes);
  const savedTokens = Math.max(0, eagerTokens - lazyTokens);
  const reductionPct = eagerTokens > 0 ? Number(((savedTokens / eagerTokens) * 100).toFixed(1)) : 0;
  return {
    eagerToolCount: mcpTools.length,
    lazyToolCount: metaTools.length,
    eagerBytes,
    lazyBytes,
    savedBytes,
    eagerTokens,
    lazyTokens,
    savedTokens,
    reductionPct,
  };
}
