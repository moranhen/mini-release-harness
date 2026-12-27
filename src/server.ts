/**
 * 原生 HTTP + SSE 多会话服务端与异步 HITL 网关（src/server.ts）
 * - 架构位置：基于 Node.js 原生 node:http 构建的零框架服务端层，完整复用 agentLoop、SessionStore、4 个热层工具与静态前缀守护。
 * - 核心不变量 1：跨会话并发隔离（每 session 独立 agentLoop + AbortController）；同会话严格单活锁，运行中追加消息自动进入 steering 队列。
 * - 核心不变量 2：所有事件先落盘 JSONL 分配单调递增 seq 再推送 SSE（支持 Last-Event-ID 无重复补发）；异步 HITL 审批幂等且超时自动 Fail-Closed 拒绝。
 */
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { z } from "zod";
import { canonicalizeTools, computePrefixHash, type CompactionSummarizer } from "./context.js";
import { renderDashboardHtml } from "./dashboard.js";
import { composeSystemPromptWithMemory, loadFrozenMemorySnapshot, type FrozenMemorySnapshot } from "./dream.js";
import { agentLoop, type PrefixRebaseOptions } from "./loop.js";
import { makeUsage, MockReplayProvider } from "./provider.js";
import { isValidSessionId, listSessions, SessionStore } from "./session.js";
import { composeSystemPromptWithAgentsGuide, createDefaultTools, loadWorkspaceAgentsGuide, safePath, STATIC_SYSTEM_PROMPT } from "./tools.js";
import type {
  LLMProvider,
  PreToolDecision,
  PreToolHook,
  SessionEvent,
  SessionMetrics,
  SessionStatus,
  SessionSummary,
  ToolDef,
} from "./types.js";

export const DEFAULT_SERVER_PORT = 3789;
export const DEFAULT_MAX_BODY_BYTES = 256 * 1024;
export const DEFAULT_HITL_TIMEOUT_MS = 5 * 60 * 1000;
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 15_000;
export const DEFAULT_CACHE_TTL_MS = 10 * 60 * 1000;
const APPROVAL_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;

export interface ProviderFactoryContext {
  sessionId: string;
  prompt: string;
  runCount: number;
}

export type ProviderSource = LLMProvider | ((ctx: ProviderFactoryContext) => LLMProvider);

export interface HarnessServerOptions {
  host?: string;
  port?: number;
  sessionsDir?: string;
  workspaceRoot?: string;
  allowExternalWorkspaces?: boolean;
  provider: ProviderSource;
  tools?: ToolDef[] | (() => ToolDef[]);
  staticSystemPrompt?: string;
  includeAgentsGuide?: boolean;
  memoryDir?: string;
  maxBodyBytes?: number;
  hitlTimeoutMs?: number;
  heartbeatIntervalMs?: number;
  cacheTtlMs?: number;
  maxTurns?: number;
  maxConsecutiveToolFailures?: number;
  toolTimeoutMs?: number;
  contextWindowTokens?: number;
  compactThreshold?: number;
  keepRecentMessages?: number;
  compactor?: CompactionSummarizer;
  offloadMaxBytes?: number;
  prefixDriftMode?: "error" | "warn";
  modeLabel?: string;
}

export interface PendingHitlPublic {
  approvalId: string;
  toolCallId: string;
  toolName: string;
  args: unknown;
  reason: string;
  createdAt: string;
  timeoutMs: number;
  expiresAt: string;
}

export interface SessionDetailResponse {
  sessionId: string;
  title: string;
  workspaceRoot: string;
  status: SessionStatus;
  createdAt: string;
  updatedAt: string;
  lastSeq: number;
  lastError?: string;
  messages: ReturnType<SessionStore["loadMessages"]>;
  pendingHitl: PendingHitlPublic[];
  metrics: SessionMetrics;
  summary: SessionSummary;
}

interface PendingHitlEntry extends PendingHitlPublic {
  resolved: boolean;
  resolve: (decision: PreToolDecision) => void;
  timer: ReturnType<typeof setTimeout>;
  cleanupAbort?: () => void;
}

interface ResolvedHitlEntry {
  approved: boolean;
  reason: string;
  timedOut?: boolean;
  resolvedAt: string;
}

interface SessionRuntime {
  store: SessionStore;
  workspaceRoot: string;
  frozenSystemPrompt: string;
  pinnedMemoryVersion?: number;
  status: SessionStatus;
  abortController: AbortController | null;
  steeringQueue: string[];
  activeRun: Promise<void> | null;
  runCount: number;
  pendingHitl: Map<string, PendingHitlEntry>;
  resolvedHitl: Map<string, ResolvedHitlEntry>;
  lastError?: string;
}

const CreateSessionSchema = z.object({
  sessionId: z.string().min(1).max(64).optional(),
  title: z.string().max(120).optional(),
  workspaceRoot: z.string().min(1).max(512).optional(),
});

const PostMessageSchema = z.object({
  content: z.string().refine((s) => s.trim().length > 0, "Message content must be non-empty"),
});

const HitlDecisionSchema = z.object({
  approved: z.boolean(),
  reason: z.string().max(500).optional(),
});

class HttpError extends Error {
  constructor(readonly statusCode: number, message: string, readonly extra?: Record<string, unknown>) {
    super(message);
    this.name = "HttpError";
  }
}

function currentBranch(cwd: string): string {
  try { return execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); }
  catch { return "unknown"; }
}

function formatSseEvent(event: SessionEvent): string {
  return `id: ${event.seq}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown, extraHeaders?: Record<string, string>): void {
  if (res.writableEnded || res.destroyed) return;
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
    "Content-Length": Buffer.byteLength(payload),
    ...(extraHeaders ?? {}),
  });
  res.end(payload);
}

// 防跨站简单 POST CSRF：校验 Origin 与 Host 严格一致（不区分大小写），并对 JSON 变更路由强制要求 application/json
function assertMutatingRequestSafe(req: IncomingMessage, opts: { requireJsonContentType: boolean }): void {
  const rawOrigin = req.headers.origin;
  const origin = (Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin)?.trim();
  if (origin !== undefined && origin !== "") {
    const rawHost = req.headers.host;
    const host = (Array.isArray(rawHost) ? rawHost[0] : rawHost)?.trim();
    if (!host || origin.toLowerCase() !== `http://${host.toLowerCase()}`) {
      throw new HttpError(403, `Cross-origin request forbidden: origin "${origin}" does not match host`);
    }
  }

  const rawCt = req.headers["content-type"];
  const ct = (Array.isArray(rawCt) ? rawCt[0] : rawCt)?.trim() ?? "";
  const mediaType = ct.split(";")[0]?.trim().toLowerCase() ?? "";
  if (opts.requireJsonContentType) {
    if (mediaType !== "application/json") {
      throw new HttpError(415, "Unsupported Media Type: Content-Type must be application/json");
    }
  } else if (mediaType && mediaType !== "application/json") {
    throw new HttpError(415, "Unsupported Media Type: Content-Type must be application/json when provided");
  }
}

// 有界 JSON 请求体读取：同时校验 Content-Length 与流式累计字节数，超限立即抛出 413 并清理缓冲/监听器，且在客户端中途断连时保证 Promise 及时收口
async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const clHeader = req.headers["content-length"];
  if (clHeader !== undefined) {
    const parsedLen = Number.parseInt(Array.isArray(clHeader) ? clHeader[0] ?? "" : clHeader, 10);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      req.pause();
      throw new HttpError(413, `Request body exceeds limit of ${maxBytes} bytes`);
    }
  }
  if (req.destroyed || req.aborted) {
    throw new HttpError(400, "Client disconnected before request body completed");
  }
  return await new Promise<unknown>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const cleanup = () => {
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
      req.off("close", onClose);
      chunks.length = 0;
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += buf.length;
      if (total > maxBytes) {
        req.pause();
        fail(new HttpError(413, `Request body exceeds limit of ${maxBytes} bytes`));
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      cleanup();
      if (!raw) { resolve({}); return; }
      try { resolve(JSON.parse(raw)); }
      catch { reject(new HttpError(400, "Invalid JSON request body")); }
    };

    const onError = (err: Error) => fail(err);
    const onAborted = () => fail(new HttpError(400, "Client aborted request body"));
    const onClose = () => {
      if (!settled && !req.complete) {
        fail(new HttpError(400, "Client disconnected before request body completed"));
      }
    };

    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
    req.on("close", onClose);
  });
}

// 交互式零 API Key 演示 Provider（供 `npm run serve -- --mock` 使用）：根据提示自动演示 Read-only PR Review 或触发真实异步 HITL 审批的 Release Warroom
export function createInteractiveMockProvider(opts: { delayMs?: number } = {}): (ctx: ProviderFactoryContext) => LLMProvider {
  const delayMs = opts.delayMs ?? 120;
  const pause = async (signal?: AbortSignal) => {
    if (delayMs <= 0) return;
    await new Promise<void>((resolve, reject) => {
      if (signal?.aborted) { reject(new Error("Aborted")); return; }
      const onAbort = () => { clearTimeout(t); reject(new Error("Aborted")); };
      const t = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, delayMs);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  };

  return ({ prompt }) => {
    const lower = prompt.toLowerCase();
    const isPrOnly = (/\b(pr|pull request|review)\b/.test(lower) || /评审/.test(prompt))
      && !/\b(release|warroom|publish|draft)\b/.test(lower)
      && !/发版|草稿/.test(prompt);
    // 仅检测本轮 Run 期间（Turn 1 之后）新增的 steering/user 增量消息，避免同一会话多轮复用或历史 steering 误伤后续演示的 HITL 流程
    let turn1MsgLen: number | null = null;
    const hasSteeringInReq = (messages: Array<{ role: string; content: string | null }>) => {
      if (turn1MsgLen === null) return false;
      const delta = messages.slice(turn1MsgLen);
      return delta.some((m) => (m.role === "tool" && (m.content ?? "").includes("Skipped due to user steering")) || m.role === "user");
    };

    if (isPrOnly) {
      return new MockReplayProvider([
        async (req) => {
          turn1MsgLen = req.messages.length;
          await pause(req.signal);
          return {
            message: {
              role: "assistant",
              content: null,
              tool_calls: [
                { id: "mock_pr_1", name: "read_file", arguments: JSON.stringify({ path: "skills/pr-review.md", startLine: 1, endLine: 40 }) },
                { id: "mock_pr_2", name: "collect_release_context", arguments: JSON.stringify({ maxCommits: 8 }) },
              ],
            },
            usage: makeUsage({ promptTokens: 960, completionTokens: 44, cachedTokens: 0 }),
          };
        },
        async (req) => {
          await pause(req.signal);
          if (hasSteeringInReq(req.messages)) {
            const latestUser = [...req.messages].reverse().find((m) => m.role === "user")?.content ?? "";
            const cleanSteer = latestUser.replace(/<runtime_metadata>[\s\S]*?<\/runtime_metadata>/g, "").trim();
            return {
              message: {
                role: "assistant",
                content: [
                  "## ⚡ 已响应运行中插话 (Steering) — 精简风险结论",
                  `> 收到中途插话指令：**${cleanSteer.slice(0, 120)}**，已跳过剩余工具并补齐合成 \`tool_result\`，保持消息时序合法。`,
                  "",
                  "| 风险项 | 等级 | 说明 |",
                  "| --- | --- | --- |",
                  "| 未完成工具跳过 | 低 | `collect_release_context` 已标记 `Skipped due to user steering`，无孤儿调用 |",
                  "| 前缀缓存复用 | 优 | 动态元数据仅追加至 `user` 尾部，`Prefix SHA-256` 零漂移 |",
                  "",
                  "- **待确认**：如需完整代码审计，请发起新的只读 PR 评审任务。",
                ].join("\n"),
              },
              usage: makeUsage({ promptTokens: 1480, completionTokens: 96, cachedTokens: 1120 }),
            };
          }
          return {
            message: {
              role: "assistant",
              content: [
                "## 🔍 只读 PR 风险评审报告 (Demo Mock)",
                "",
                "已按需加载冷层规范 `skills/pr-review.md` 并并行执行 `collect_release_context`（全程零写操作）：",
                "",
                "| 检查维度 | 状态 | 工程说明 |",
                "| --- | --- | --- |",
                "| KV-Cache 前缀稳定性 | ✅ 通过 | `Prefix SHA-256` 零漂移，动态上下文仅置于 `user` 尾部 |",
                "| 工具安全与只读边界 | ✅ 通过 | 未触发高危写操作 `publish_release_draft` |",
                "| 证据与回归校验 | ⚠️ 待确认 | 请在合并前确认完整单测与负责人签收 |",
                "",
                "- **建议**：可点击右侧「模拟断线续传」按钮验证 SSE `Last-Event-ID` 无损补发。",
              ].join("\n"),
            },
            usage: makeUsage({ promptTokens: 1620, completionTokens: 110, cachedTokens: 1180 }),
          };
        },
      ]);
    }

    return new MockReplayProvider([
      async (req) => {
        turn1MsgLen = req.messages.length;
        await pause(req.signal);
        return {
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              { id: "mock_wr_1", name: "read_file", arguments: JSON.stringify({ path: "skills/release-warroom.md", startLine: 1, endLine: 40 }) },
              { id: "mock_wr_2", name: "collect_release_context", arguments: JSON.stringify({ maxCommits: 10 }) },
            ],
          },
          usage: makeUsage({ promptTokens: 920, completionTokens: 48, cachedTokens: 0 }),
        };
      },
      async (req) => {
        await pause(req.signal);
        if (hasSteeringInReq(req.messages)) {
          return {
            message: {
              role: "assistant",
              content: [
                "## ⚡ 已响应运行中插话 (Steering) — 提前收敛发版风险",
                "- 已跳过未执行的工具并安全写入 `Skipped due to user steering` 合成回执。",
                "- **核心风险 Top 2**：1) 需核对高危写操作审批记录；2) 需补齐线上压测与回滚演练签收（**待确认**）。",
              ].join("\n"),
            },
            usage: makeUsage({ promptTokens: 1420, completionTokens: 78, cachedTokens: 1060 }),
          };
        }
        return {
          message: {
            role: "assistant",
            content: null,
            tool_calls: [
              {
                id: "mock_wr_3",
                name: "publish_release_draft",
                arguments: JSON.stringify({
                  version: "v0.1.0-rc1",
                  title: "Release Warroom Draft",
                  body: "Automated release readiness draft generated via mini-release-harness v3.",
                }),
              },
            ],
          },
          usage: makeUsage({ promptTokens: 1580, completionTokens: 46, cachedTokens: 1120 }),
        };
      },
      async (req) => {
        await pause(req.signal);
        const toolOut = [...req.messages].reverse().find((m) => m.role === "tool")?.content ?? "";
        const approved = !toolOut.includes("blocked by PreToolHook");
        return {
          message: {
            role: "assistant",
            content: [
              "## 🚀 发版评估与 HITL 审批报告 (Demo Mock)",
              "",
              "- **冷层规范**：已按需读取 `skills/release-warroom.md`",
              "- **并行上下文采集**：已通过 `collect_release_context` 拉取 Git 提交与变更记录",
              `- **异步 HITL 审批结果**：${approved ? "✅ 已批准执行" : "⛔ 已拒绝 / 拦截"} — \`${toolOut}\``,
              "",
              "| 治理检查项 | 结论 | 备注 |",
              "| --- | --- | --- |",
              `| 高危草稿写入门禁 | ${approved ? "✅ 人工批准" : "🛡️ 拦截生效"} | \`publish_release_draft\` 受 Async HITL Fail-Closed 保护 |`,
              "| 前缀缓存命中 | ✅ 零漂移 | 固定 4 热层工具 + Turn-0 冻结 `AGENTS.md` |",
              "| 线上压测与回滚演练 | ⚠️ 待确认 | 需发布负责人最终签收 |",
            ].join("\n"),
          },
          usage: makeUsage({ promptTokens: 1710, completionTokens: 118, cachedTokens: 1560 }),
        };
      },
    ]);
  };
}

export class HarnessServer {
  readonly host: string;
  readonly sessionsDir: string;
  readonly workspaceRoot: string;
  private readonly opts: HarnessServerOptions;
  private readonly maxBodyBytes: number;
  private readonly hitlTimeoutMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly cacheTtlMs: number;
  private readonly server: Server;
  private readonly runtimes = new Map<string, SessionRuntime>();
  private readonly sseCleanups = new Set<() => void>();
  private closed = false;

  constructor(opts: HarnessServerOptions) {
    this.opts = opts;
    this.host = opts.host ?? "127.0.0.1";
    this.sessionsDir = opts.sessionsDir ?? "sessions";
    this.workspaceRoot = realpathSync(path.resolve(opts.workspaceRoot ?? process.cwd()));
    this.maxBodyBytes = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    this.hitlTimeoutMs = opts.hitlTimeoutMs ?? DEFAULT_HITL_TIMEOUT_MS;
    this.heartbeatIntervalMs = opts.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.cacheTtlMs = opts.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
    this.server = createServer((req, res) => {
      void this.handleRequest(req, res).catch((err) => {
        if (err instanceof HttpError) {
          if (err.statusCode === 413) {
            res.once("finish", () => { if (!req.destroyed) req.destroy(); });
            sendJson(res, 413, { error: err.message, ...(err.extra ?? {}) }, { Connection: "close" });
            return;
          }
          sendJson(res, err.statusCode, { error: err.message, ...(err.extra ?? {}) });
        } else {
          sendJson(res, 500, { error: (err as Error).message || "Internal server error" });
        }
      });
    });
  }

  async listen(port = this.opts.port ?? DEFAULT_SERVER_PORT): Promise<{ host: string; port: number; url: string }> {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => { this.server.off("listening", onListening); reject(err); };
      const onListening = () => { this.server.off("error", onError); resolve(); };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      this.server.listen(port, this.host);
    });
    const addr = this.server.address() as AddressInfo;
    return { host: this.host, port: addr.port, url: `http://${this.host}:${addr.port}` };
  }

  get address(): { host: string; port: number; url: string } | null {
    const addr = this.server.address();
    if (!addr || typeof addr === "string") return null;
    return { host: this.host, port: addr.port, url: `http://${this.host}:${addr.port}` };
  }

  // 优雅关闭：中止所有活跃会话与 HITL 定时器、释放所有 SSE 长连接与心跳定时器，避免进程或单测残留悬挂句柄
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;

    for (const cleanup of [...this.sseCleanups]) cleanup();
    this.sseCleanups.clear();

    const activePromises: Promise<void>[] = [];
    for (const rt of this.runtimes.values()) {
      rt.steeringQueue.length = 0;
      for (const entry of [...rt.pendingHitl.values()]) {
        this.finalizePendingHitl(rt, entry, false, "Server shutting down", false);
      }
      rt.abortController?.abort();
      if (rt.activeRun) activePromises.push(rt.activeRun.catch(() => {}));
    }

    await Promise.allSettled(activePromises);
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
      this.server.closeIdleConnections?.();
      this.server.closeAllConnections?.();
    });
  }

  private resolveWorkspace(requested?: string): string {
    if (!requested) return this.workspaceRoot;
    let candidate: string;
    if (this.opts.allowExternalWorkspaces) {
      candidate = path.resolve(this.workspaceRoot, requested);
    } else {
      try { candidate = safePath(this.workspaceRoot, requested); }
      catch { throw new HttpError(400, `workspaceRoot escapes configured server workspace: ${requested}`); }
    }
    if (!existsSync(candidate) || !statSync(candidate).isDirectory()) {
      throw new HttpError(400, `workspaceRoot does not exist or is not a directory: ${requested}`);
    }
    return realpathSync(candidate);
  }

  private buildFrozenSystemPrompt(workspaceRoot: string, snapshot?: FrozenMemorySnapshot | null): string {
    const base = this.opts.staticSystemPrompt ?? STATIC_SYSTEM_PROMPT;
    const withAgents = this.opts.includeAgentsGuide === false
      ? base
      : composeSystemPromptWithAgentsGuide(base, loadWorkspaceAgentsGuide(workspaceRoot));
    const resolvedSnapshot = snapshot === undefined
      ? (this.opts.memoryDir ? loadFrozenMemorySnapshot(this.opts.memoryDir) : undefined)
      : (snapshot ?? undefined);
    return composeSystemPromptWithMemory(withAgents, resolvedSnapshot);
  }

  private computeToolsetHash(tools: ToolDef[]): string {
    return createHash("sha256").update(JSON.stringify(canonicalizeTools(tools))).digest("hex");
  }

  private getCurrentPrefixHash(): string | null {
    try {
      const sysPrompt = this.buildFrozenSystemPrompt(this.workspaceRoot);
      const wireTools = canonicalizeTools(this.resolveTools());
      return computePrefixHash(sysPrompt, wireTools);
    } catch {
      return null;
    }
  }

  private getRuntimeOverride = (sessionId: string): { status?: SessionStatus; pendingHitlCount?: number; lastError?: string } | undefined => {
    const rt = this.runtimes.get(sessionId);
    if (!rt) return undefined;
    return { status: rt.status, pendingHitlCount: rt.pendingHitl.size, lastError: rt.lastError };
  };

  private loadOrInitRuntime(sessionId: string): SessionRuntime {
    const existing = this.runtimes.get(sessionId);
    if (existing) return existing;

    const store = new SessionStore(sessionId, this.sessionsDir, { strictId: true });
    if (!store.exists()) throw new HttpError(404, `Session not found: ${sessionId}`);

    const summary = store.getSummary();
    const meta = store.getSessionMeta();
    let workspaceRoot = this.workspaceRoot;
    if (summary.workspaceRoot && existsSync(summary.workspaceRoot)) {
      try { workspaceRoot = this.resolveWorkspace(summary.workspaceRoot); }
      catch { workspaceRoot = this.workspaceRoot; }
    }
    const pinnedVer = meta.memoryVersion !== undefined && meta.memoryVersion >= 1 ? meta.memoryVersion : undefined;
    const snapshot = this.opts.memoryDir
      ? (pinnedVer !== undefined
        ? loadFrozenMemorySnapshot(this.opts.memoryDir, pinnedVer)
        : (store.getBaselinePrefixHash() ? undefined : loadFrozenMemorySnapshot(this.opts.memoryDir)))
      : undefined;

    const rt: SessionRuntime = {
      store,
      workspaceRoot,
      frozenSystemPrompt: this.buildFrozenSystemPrompt(workspaceRoot, snapshot ?? null),
      pinnedMemoryVersion: snapshot?.version,
      status: summary.status === "error" ? "error" : "idle",
      abortController: null,
      steeringQueue: [],
      activeRun: null,
      runCount: 0,
      pendingHitl: new Map(),
      resolvedHitl: new Map(),
      lastError: summary.lastError,
    };
    this.runtimes.set(sessionId, rt);
    return rt;
  }

  private toPublicPendingHitl(rt: SessionRuntime): PendingHitlPublic[] {
    return [...rt.pendingHitl.values()].map(({ approvalId, toolCallId, toolName, args, reason, createdAt, timeoutMs, expiresAt }) => ({
      approvalId, toolCallId, toolName, args, reason, createdAt, timeoutMs, expiresAt,
    }));
  }

  private buildSessionDetail(rt: SessionRuntime): SessionDetailResponse {
    const summary = rt.store.getSummary(this.getRuntimeOverride(rt.store.id));
    const metrics = rt.store.getMetrics();
    return {
      sessionId: rt.store.id,
      title: summary.title,
      workspaceRoot: rt.workspaceRoot,
      status: summary.status,
      createdAt: summary.createdAt,
      updatedAt: summary.updatedAt,
      lastSeq: summary.lastSeq,
      ...(summary.lastError ? { lastError: summary.lastError } : {}),
      messages: rt.store.loadMessages(),
      pendingHitl: this.toPublicPendingHitl(rt),
      metrics,
      summary,
    };
  }

  // 解析并校验 URL 路径：用 indexOf("?") 分离查询串避免破坏参数内的 "?"，先对原始未归一化路径做穿越检查，再严格校验 sessionId/approvalId
  private parseSessionRoute(rawUrl: string): { kind: "root" | "health" | "sessions" | "detail" | "messages" | "events" | "abort" | "hitl"; sessionId?: string; approvalId?: string; query: URLSearchParams } | null {
    const qIdx = rawUrl.indexOf("?");
    const rawPath = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
    const rawQuery = qIdx === -1 ? "" : rawUrl.slice(qIdx + 1);
    const query = new URLSearchParams(rawQuery);
    if (rawPath === "/" || rawPath === "/index.html") return { kind: "root", query };
    if (rawPath === "/api/health") return { kind: "health", query };
    if (rawPath === "/api/sessions" || rawPath === "/api/sessions/") return { kind: "sessions", query };

    if (!rawPath.startsWith("/api/sessions/")) return null;
    // 在任何 URL 归一化之前拦截原始路径中的 ".." 或编码斜杠，确保路径穿越请求固定返回 400
    if (rawPath.includes("..")) throw new HttpError(400, "Invalid sessionId: path traversal is forbidden");

    const segments = rawPath.slice("/api/sessions/".length).split("/").filter((s, idx, arr) => !(idx === arr.length - 1 && s === ""));
    if (!segments.length) return { kind: "sessions", query };

    const rawId = segments[0]!;
    let sessionId: string;
    try { sessionId = decodeURIComponent(rawId); }
    catch { throw new HttpError(400, "Invalid sessionId encoding"); }
    if (!isValidSessionId(sessionId)) {
      throw new HttpError(400, `Invalid sessionId "${sessionId}": must match ^[a-zA-Z0-9_-]{1,64}$`);
    }

    if (segments.length === 1) return { kind: "detail", sessionId, query };
    if (segments.length === 2 && segments[1] === "messages") return { kind: "messages", sessionId, query };
    if (segments.length === 2 && segments[1] === "events") return { kind: "events", sessionId, query };
    if (segments.length === 2 && segments[1] === "abort") return { kind: "abort", sessionId, query };
    if (segments.length === 3 && segments[1] === "hitl") {
      let approvalId: string;
      try { approvalId = decodeURIComponent(segments[2]!); }
      catch { throw new HttpError(400, "Invalid approvalId encoding"); }
      if (!APPROVAL_ID_REGEX.test(approvalId)) {
        throw new HttpError(400, `Invalid approvalId "${approvalId}": must match ${APPROVAL_ID_REGEX.source}`);
      }
      return { kind: "hitl", sessionId, approvalId, query };
    }
    return null;
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? "GET").toUpperCase();
    const route = this.parseSessionRoute(req.url ?? "/");
    if (!route) { sendJson(res, 404, { error: "Not found" }); return; }

    switch (route.kind) {
      case "root": {
        if (method !== "GET") { sendJson(res, 405, { error: "Method not allowed" }); return; }
        const html = renderDashboardHtml({ modeLabel: this.opts.modeLabel ?? "live" });
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" });
        res.end(html);
        return;
      }

      case "health": {
        if (method !== "GET") { sendJson(res, 405, { error: "Method not allowed" }); return; }
        sendJson(res, 200, {
          ok: true,
          mode: this.opts.modeLabel ?? "live",
          sessionsDir: this.sessionsDir,
          workspaceRoot: this.workspaceRoot,
          currentPrefixHash: this.getCurrentPrefixHash(),
        });
        return;
      }

      case "sessions": {
        if (method === "GET") {
          const sessions = listSessions(this.sessionsDir, this.getRuntimeOverride);
          sendJson(res, 200, { sessions });
          return;
        }
        if (method === "POST") {
          assertMutatingRequestSafe(req, { requireJsonContentType: true });
          const body = await readJsonBody(req, this.maxBodyBytes);
          const parsed = CreateSessionSchema.safeParse(body);
          if (!parsed.success) throw new HttpError(400, `Invalid request body: ${parsed.error.message}`);
          const sessionId = parsed.data.sessionId ?? `sess_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
          if (!isValidSessionId(sessionId)) {
            throw new HttpError(400, `Invalid sessionId "${sessionId}": must match ^[a-zA-Z0-9_-]{1,64}$`);
          }
          const store = new SessionStore(sessionId, this.sessionsDir, { strictId: true });
          if (this.runtimes.has(sessionId) || store.exists()) {
            throw new HttpError(409, `Session already exists: ${sessionId}`);
          }
          const workspaceRoot = this.resolveWorkspace(parsed.data.workspaceRoot);
          const snapshot = this.opts.memoryDir ? loadFrozenMemorySnapshot(this.opts.memoryDir) : undefined;
          const toolsetHash = this.computeToolsetHash(this.resolveTools());
          store.ensureInitialized();
          store.append({
            type: "session_meta",
            ...(parsed.data.title?.trim() ? { title: parsed.data.title.trim() } : {}),
            workspaceRoot,
            ...(this.opts.modeLabel ? { mode: this.opts.modeLabel } : {}),
            ...(snapshot ? { memoryVersion: snapshot.version } : {}),
            toolsetHash,
          });
          const rt: SessionRuntime = {
            store,
            workspaceRoot,
            frozenSystemPrompt: this.buildFrozenSystemPrompt(workspaceRoot, snapshot ?? null),
            pinnedMemoryVersion: snapshot?.version,
            status: "idle",
            abortController: null,
            steeringQueue: [],
            activeRun: null,
            runCount: 0,
            pendingHitl: new Map(),
            resolvedHitl: new Map(),
          };
          this.runtimes.set(sessionId, rt);
          sendJson(res, 201, store.getSummary(this.getRuntimeOverride(sessionId)));
          return;
        }
        sendJson(res, 405, { error: "Method not allowed" });
        return;
      }

      case "detail": {
        if (method !== "GET") { sendJson(res, 405, { error: "Method not allowed" }); return; }
        const rt = this.loadOrInitRuntime(route.sessionId!);
        sendJson(res, 200, this.buildSessionDetail(rt));
        return;
      }

      case "messages": {
        if (method !== "POST") { sendJson(res, 405, { error: "Method not allowed" }); return; }
        assertMutatingRequestSafe(req, { requireJsonContentType: true });
        const rt = this.loadOrInitRuntime(route.sessionId!);
        const body = await readJsonBody(req, this.maxBodyBytes);
        const parsed = PostMessageSchema.safeParse(body);
        if (!parsed.success) throw new HttpError(400, `Invalid message payload: ${parsed.error.message}`);
        const content = parsed.data.content.trim();

        // 若当前 run 正处于 abort 收尾阶段，拒绝入队 steering，防止残留消息污染后续无关运行
        if (rt.abortController?.signal.aborted) {
          sendJson(res, 409, {
            error: "Session is aborting; wait for abort to complete before sending a new message.",
            sessionId: rt.store.id,
            status: rt.status,
          });
          return;
        }

        // 等待 HITL 审批期间显式返回 409，避免新消息绕过人工审批门禁或制造状态歧义
        if (rt.status === "waiting_hitl") {
          sendJson(res, 409, {
            error: "Session is waiting for HITL approval; resolve pending HITL request before sending a new message.",
            sessionId: rt.store.id,
            status: rt.status,
            pendingHitl: this.toPublicPendingHitl(rt),
          });
          return;
        }

        // 同会话单活并发保护：已有运行中 agentLoop 时不启动第二个循环，直接入队 live steering
        if (rt.status === "running" && rt.activeRun) {
          rt.steeringQueue.push(content);
          sendJson(res, 202, { sessionId: rt.store.id, status: "running", queued: "steering" });
          return;
        }

        this.startSessionRun(rt, content);
        sendJson(res, 202, { sessionId: rt.store.id, status: "running", queued: false });
        return;
      }

      case "events": {
        if (method !== "GET") { sendJson(res, 405, { error: "Method not allowed" }); return; }
        const rt = this.loadOrInitRuntime(route.sessionId!);
        this.handleSse(req, res, rt, route.query);
        return;
      }

      case "hitl": {
        if (method !== "POST") { sendJson(res, 405, { error: "Method not allowed" }); return; }
        assertMutatingRequestSafe(req, { requireJsonContentType: true });
        const rt = this.loadOrInitRuntime(route.sessionId!);
        const body = await readJsonBody(req, this.maxBodyBytes);
        const parsed = HitlDecisionSchema.safeParse(body);
        if (!parsed.success) throw new HttpError(400, `Invalid HITL payload: ${parsed.error.message}`);

        const approvalId = route.approvalId!;
        const approved = parsed.data.approved;
        const reason = parsed.data.reason?.trim() || (approved ? "Approved by operator" : "Denied by operator");

        const pending = rt.pendingHitl.get(approvalId);
        if (pending && !pending.resolved) {
          this.finalizePendingHitl(rt, pending, approved, reason, false);
          sendJson(res, 200, {
            ok: true,
            alreadyResolved: false,
            idempotent: false,
            approvalId,
            approved,
            reason,
            status: rt.status,
          });
          return;
        }

        // 幂等检查：从内存缓存或持久化 JSONL 历史中查找是否已审批/超时，绝不重复触发执行
        const prior = this.findResolvedHitl(rt, approvalId);
        if (prior) {
          if (prior.approved === approved) {
            sendJson(res, 200, {
              ok: true,
              alreadyResolved: true,
              idempotent: true,
              approvalId,
              approved: prior.approved,
              reason: prior.reason,
              timedOut: Boolean(prior.timedOut),
              status: rt.status,
            });
          } else {
            sendJson(res, 409, {
              ok: false,
              error: "HITL approval already resolved with a different decision",
              alreadyResolved: true,
              idempotent: true,
              approvalId,
              approved: prior.approved,
              reason: prior.reason,
              timedOut: Boolean(prior.timedOut),
              status: rt.status,
            });
          }
          return;
        }

        sendJson(res, 404, { error: `HITL approval not found: ${approvalId}`, approvalId });
        return;
      }

      case "abort": {
        if (method !== "POST") { sendJson(res, 405, { error: "Method not allowed" }); return; }
        assertMutatingRequestSafe(req, { requireJsonContentType: false });
        const rt = this.loadOrInitRuntime(route.sessionId!);
        if (rt.abortController && (rt.status === "running" || rt.status === "waiting_hitl")) {
          rt.steeringQueue.length = 0;
          rt.abortController.abort();
          sendJson(res, 200, { sessionId: rt.store.id, aborted: true, status: rt.status });
          return;
        }
        sendJson(res, 200, { sessionId: rt.store.id, aborted: false, status: rt.status });
        return;
      }
    }
  }

  private handleSse(req: IncomingMessage, res: ServerResponse, rt: SessionRuntime, query: URLSearchParams): void {
    if (req.destroyed || res.destroyed || res.writableEnded) return;

    const rawHeader = req.headers["last-event-id"];
    const headerVal = Array.isArray(rawHeader) ? rawHeader[0] : rawHeader;
    const rawId = headerVal ?? query.get("lastEventId") ?? "0";
    const parsedId = Number.parseInt(rawId, 10);
    const lastEventId = Number.isFinite(parsedId) && parsedId > 0 ? parsedId : 0;

    res.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders?.();

    let cleaned = false;
    let unsubscribe: (() => void) | undefined;
    let heartbeat: ReturnType<typeof setInterval> | undefined;

    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      if (heartbeat) clearInterval(heartbeat);
      unsubscribe?.();
      this.sseCleanups.delete(cleanup);
      req.off("close", cleanup);
      res.off("close", cleanup);
      res.off("error", cleanup);
      if (!res.writableEnded && !res.destroyed) res.end();
    };

    const safeWrite = (chunk: string): boolean => {
      if (cleaned || req.destroyed || res.destroyed || res.writableEnded) {
        cleanup();
        return false;
      }
      try {
        res.write(chunk);
        return true;
      } catch {
        cleanup();
        return false;
      }
    };

    this.sseCleanups.add(cleanup);
    req.once("close", cleanup);
    res.once("close", cleanup);
    res.once("error", cleanup);

    if (req.destroyed || res.destroyed || res.writableEnded) {
      cleanup();
      return;
    }

    if (!safeWrite("retry: 2000\n\n")) return;

    let lastSentSeq = lastEventId;
    // 同步回放磁盘上 seq > lastEventId 的事件并紧接着注册内存订阅，单线程事件循环内零竞态、零重复、零漏推
    for (const ev of rt.store.getEventsAfter(lastEventId)) {
      if (!safeWrite(formatSseEvent(ev))) return;
      lastSentSeq = Math.max(lastSentSeq, ev.seq);
    }

    unsubscribe = rt.store.subscribe((ev) => {
      if (ev.seq <= lastSentSeq) return;
      lastSentSeq = ev.seq;
      safeWrite(formatSseEvent(ev));
    });

    heartbeat = setInterval(() => {
      safeWrite(": heartbeat\n\n");
    }, this.heartbeatIntervalMs);

    if (req.destroyed || res.destroyed || res.writableEnded) {
      cleanup();
    }
  }

  private findResolvedHitl(rt: SessionRuntime, approvalId: string): ResolvedHitlEntry | undefined {
    const cached = rt.resolvedHitl.get(approvalId);
    if (cached) return cached;
    for (const ev of rt.store.getEvents()) {
      if (ev.type === "hitl_resolved" && ev.approvalId === approvalId) {
        const entry: ResolvedHitlEntry = {
          approved: ev.approved,
          reason: ev.reason,
          timedOut: ev.timedOut,
          resolvedAt: ev.ts,
        };
        rt.resolvedHitl.set(approvalId, entry);
        return entry;
      }
    }
    return undefined;
  }

  private finalizePendingHitl(
    rt: SessionRuntime,
    entry: PendingHitlEntry,
    approved: boolean,
    reason: string,
    timedOut: boolean,
  ): void {
    if (entry.resolved) return;
    entry.resolved = true;
    clearTimeout(entry.timer);
    entry.cleanupAbort?.();
    rt.pendingHitl.delete(entry.approvalId);
    rt.resolvedHitl.set(entry.approvalId, {
      approved,
      reason,
      timedOut,
      resolvedAt: new Date().toISOString(),
    });
    if (rt.status === "waiting_hitl") {
      rt.status = rt.pendingHitl.size > 0 ? "waiting_hitl" : "running";
    }
    rt.store.append({
      type: "hitl_resolved",
      approvalId: entry.approvalId,
      toolCallId: entry.toolCallId,
      toolName: entry.toolName,
      approved,
      reason,
      ...(timedOut ? { timedOut: true } : {}),
    });
    entry.resolve(approved ? { allow: true } : { allow: false, reason });
  }

  private createAsyncHitlHook(rt: SessionRuntime): PreToolHook {
    return async ({ id, name, args, highRisk }, ctx): Promise<PreToolDecision> => {
      if (!highRisk) return { allow: true };
      if (ctx.signal?.aborted) return { allow: false, reason: "Session aborted before HITL confirmation" };

      const approvalId = `hitl_${randomBytes(6).toString("hex")}`;
      const timeoutMs = this.hitlTimeoutMs;
      const createdAt = new Date().toISOString();
      const expiresAt = new Date(Date.now() + timeoutMs).toISOString();
      const reason = `High-risk tool "${name}" requires explicit operator approval (Fail-Closed after ${timeoutMs}ms).`;

      return await new Promise<PreToolDecision>((resolve) => {
        const entry: PendingHitlEntry = {
          approvalId,
          toolCallId: id,
          toolName: name,
          args,
          reason,
          createdAt,
          timeoutMs,
          expiresAt,
          resolved: false,
          resolve,
          timer: setTimeout(() => {
            this.finalizePendingHitl(rt, entry, false, `HITL confirmation timed out after ${timeoutMs}ms (fail-closed)`, true);
          }, timeoutMs),
        };

        if (ctx.signal) {
          const onAbort = () => {
            this.finalizePendingHitl(rt, entry, false, "Session aborted while waiting for HITL approval", false);
          };
          ctx.signal.addEventListener("abort", onAbort, { once: true });
          entry.cleanupAbort = () => ctx.signal?.removeEventListener("abort", onAbort);
        }

        rt.pendingHitl.set(approvalId, entry);
        rt.status = "waiting_hitl";
        rt.store.append({
          type: "hitl_required",
          approvalId,
          toolCallId: id,
          toolName: name,
          args,
          reason,
          timeoutMs,
          expiresAt,
        });
      });
    };
  }

  private resolveProvider(rt: SessionRuntime, prompt: string): LLMProvider {
    if (typeof this.opts.provider === "function") {
      return this.opts.provider({ sessionId: rt.store.id, prompt, runCount: rt.runCount });
    }
    return this.opts.provider;
  }

  private resolveTools(): ToolDef[] {
    if (!this.opts.tools) return createDefaultTools();
    return typeof this.opts.tools === "function" ? this.opts.tools() : this.opts.tools;
  }

  private startSessionRun(rt: SessionRuntime, initialPrompt: string): void {
    const ac = new AbortController();
    rt.status = "running";
    rt.lastError = undefined;
    rt.abortController = ac;
    rt.runCount++;

    let runPromise: Promise<void> | null = null;
    runPromise = (async () => {
      // 让出微任务确保 rt.activeRun 在首次 resolveProvider/resolveTools 之前已完成赋值，避免同步抛错导致 activeRun 泄漏
      await Promise.resolve();
      let currentPrompt: string | undefined = initialPrompt;
      try {
        while (currentPrompt !== undefined) {
          const provider = this.resolveProvider(rt, currentPrompt);
          const tools = this.resolveTools();
          let prefixRebase: PrefixRebaseOptions | undefined;
          if (rt.store.getBaselinePrefixHash()) {
            const meta = rt.store.getSessionMeta();
            const currentToolsetHash = this.computeToolsetHash(tools);
            const lastPriorTs = rt.store.getLastEventTimestamp();
            const ttlExpired = lastPriorTs !== undefined && Math.max(0, Date.now() - lastPriorTs) >= this.cacheTtlMs;
            let reasonIfChanged: PrefixRebaseOptions["reasonIfChanged"];
            let previousMemoryVersion: number | undefined;
            let newMemoryVersion: number | undefined;

            if (this.opts.memoryDir) {
              const pinnedVer = meta.memoryVersion !== undefined && meta.memoryVersion >= 1 ? meta.memoryVersion : undefined;
              const pinnedSnap = pinnedVer !== undefined ? loadFrozenMemorySnapshot(this.opts.memoryDir, pinnedVer) : undefined;
              const pinnedMissing = pinnedVer !== undefined && !pinnedSnap;
              if (ttlExpired || pinnedMissing) {
                const latestSnap = loadFrozenMemorySnapshot(this.opts.memoryDir);
                rt.frozenSystemPrompt = this.buildFrozenSystemPrompt(rt.workspaceRoot, latestSnap ?? null);
                rt.pinnedMemoryVersion = latestSnap?.version;
                if (latestSnap?.version !== pinnedVer) {
                  reasonIfChanged = "memory_upgraded";
                  previousMemoryVersion = pinnedVer;
                  newMemoryVersion = latestSnap?.version ?? 0;
                }
              }
            } else if (ttlExpired) {
              rt.frozenSystemPrompt = this.buildFrozenSystemPrompt(rt.workspaceRoot, null);
            }

            if (!reasonIfChanged && meta.toolsetHash !== undefined && meta.toolsetHash !== currentToolsetHash) {
              reasonIfChanged = "toolset_changed";
            }

            prefixRebase = {
              cacheTtlMs: this.cacheTtlMs,
              ...(reasonIfChanged ? { reasonIfChanged } : {}),
              ...(previousMemoryVersion !== undefined ? { previousMemoryVersion } : {}),
              ...(newMemoryVersion !== undefined ? { newMemoryVersion } : {}),
              ...(currentToolsetHash !== meta.toolsetHash ? { newToolsetHash: currentToolsetHash } : {}),
            };
          }
          const result = await agentLoop({
            provider,
            staticSystemPrompt: rt.frozenSystemPrompt,
            tools,
            initialPrompt: currentPrompt,
            cwd: rt.workspaceRoot,
            session: rt.store,
            signal: ac.signal,
            preToolHook: this.createAsyncHitlHook(rt),
            // steering 与 followUp 共享同一 FIFO 队列：多工具调用中途立即由 steering 接管，无工具尾轮由 followUp 无缝续接，彻底杜绝消息丢失
            dequeueSteering: () => rt.steeringQueue.shift(),
            dequeueFollowUp: () => rt.steeringQueue.shift(),
            maxTurns: this.opts.maxTurns,
            maxConsecutiveToolFailures: this.opts.maxConsecutiveToolFailures,
            toolTimeoutMs: this.opts.toolTimeoutMs,
            contextWindowTokens: this.opts.contextWindowTokens,
            compactThreshold: this.opts.compactThreshold,
            keepRecentMessages: this.opts.keepRecentMessages,
            compactor: this.opts.compactor,
            offloadMaxBytes: this.opts.offloadMaxBytes,
            prefixDriftMode: this.opts.prefixDriftMode,
            prefixRebase,
            runtimeMetadata: () => ({
              sessionId: rt.store.id,
              branch: currentBranch(rt.workspaceRoot),
              cwd: rt.workspaceRoot,
              timestamp: new Date().toISOString(),
            }),
            onTurn: ({ turn, usage, prefixHash, latencyMs }) => {
              rt.store.append({ type: "turn_metrics", turn, latencyMs, usage, prefixHash });
            },
          });

          // 若收尾瞬间队列又有新消息且未中止，在同一单活锁内继续顺序处理
          if (!ac.signal.aborted && rt.steeringQueue.length > 0) {
            currentPrompt = rt.steeringQueue.shift();
            continue;
          }

          rt.store.append({
            type: "run_completed",
            stopReason: result.stopReason,
            turns: result.turns,
            usage: result.usage,
            cacheHitRate: result.cacheHitRate,
            prefixHash: result.prefixHash,
          });
          rt.status = "idle";
          currentPrompt = undefined;
        }
      } catch (err) {
        const message = (err as Error).message || "Unknown agentLoop error";
        rt.lastError = message;
        rt.status = "error";
        rt.store.append({ type: "run_error", message });
      } finally {
        // 无条件清空 steeringQueue，确保报错或中止后绝无残留 steering 劫持下一次无关运行
        rt.steeringQueue.length = 0;
        for (const entry of [...rt.pendingHitl.values()]) {
          this.finalizePendingHitl(rt, entry, false, "Run ended while HITL approval was pending", false);
        }
        if (rt.abortController === ac) rt.abortController = null;
        if (rt.activeRun === runPromise) rt.activeRun = null;
        if (rt.status === "running" || rt.status === "waiting_hitl") {
          rt.status = "idle";
        }
      }
    })();

    rt.activeRun = runPromise;
  }
}

export function createHarnessServer(opts: HarnessServerOptions): HarnessServer {
  return new HarnessServer(opts);
}
