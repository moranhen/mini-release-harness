/**
 * Append-only 会话持久化与观测聚合模块（src/session.ts）
 * - 架构位置：Agent Runtime 的状态落盘、断点恢复、事件订阅与多会话指标聚合层，每个会话独占一个 sessions/<id>.jsonl。
 * - 核心不变量 1：只追加、不原地改写历史行（Append-only），每条事件携带单调递增 seq（1,2,3...）与 0-based index，适配 SSE Last-Event-ID 精确补发。
 * - 核心不变量 2：严格校验 sessionId 阻断路径穿越，支持跨进程重启恢复消息缓冲、Turn 1 基线 prefixHash 与全量观测指标。
 */
import { appendFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { cacheRate, sumUsage } from "./provider.js";
import type {
  AgentMessage,
  SessionEvent,
  SessionEventPayload,
  SessionHitlRecord,
  SessionMetrics,
  SessionStatus,
  SessionSummary,
} from "./types.js";

export const SESSION_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;
export const ORPHAN_TOOL_RESULT_CONTENT = "Interrupted: previous run ended before this tool completed (execution state unknown; do not assume success).";

// 只读孤儿 tool_call 自愈：在最终重建消息序列上为中断未闭合的 assistant.tool_calls 补齐 Fail-Closed 合成 tool_result（不改写磁盘 JSONL、100% 幂等）
export function healOrphanToolCalls(messages: AgentMessage[]): AgentMessage[] {
  const out: AgentMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    out.push(msg);
    if (msg.role === "assistant" && msg.tool_calls?.length) {
      const answered = new Set<string>();
      while (i + 1 < messages.length && messages[i + 1]!.role === "tool") {
        const t = messages[++i]!;
        if (t.tool_call_id) answered.add(t.tool_call_id);
        out.push(t);
      }
      for (const call of msg.tool_calls) {
        if (!answered.has(call.id)) {
          out.push({ role: "tool", tool_call_id: call.id, name: call.name, synthetic: true, content: ORPHAN_TOOL_RESULT_CONTENT });
        }
      }
    }
  }
  return out;
}

export function isValidSessionId(sessionId: string): boolean {
  return SESSION_ID_REGEX.test(sessionId);
}

export function assertValidSessionId(sessionId: string): string {
  if (!isValidSessionId(sessionId)) {
    throw new Error(`Invalid sessionId "${sessionId}": must match ${SESSION_ID_REGEX.source}`);
  }
  return sessionId;
}

export function computePercentile(values: number[], percentile: number): number {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.ceil((percentile / 100) * sorted.length) - 1;
  const idx = Math.min(sorted.length - 1, Math.max(0, rank));
  return sorted[idx]!;
}

// 按主流 KV-Cache 差异化定价估算成本（美元）：未命中输入 $0.27/1M、缓存命中输入 $0.07/1M、输出 $1.10/1M
export function estimateSessionCostUsd(promptTokens: number, cachedTokens: number, completionTokens: number): number {
  const uncachedPrompt = Math.max(0, promptTokens - cachedTokens);
  const usd = (uncachedPrompt * 0.27 + cachedTokens * 0.07 + completionTokens * 1.1) / 1_000_000;
  return Number(usd.toFixed(6));
}

export function computeSessionMetrics(events: SessionEvent[]): SessionMetrics {
  let baselinePrefixHash: string | null = null;
  let prefixHash: string | null = null;
  let prefixDriftCount = 0;
  let probeUsage = sumUsage(), arbiterUsage = sumUsage();
  let turnCount = 0;
  let compactionCount = 0;
  let circuitBreakerCount = 0;
  const turnLatenciesMs: number[] = [];
  const hitlEvents: SessionHitlRecord[] = [];

  for (const ev of events) {
    switch (ev.type) {
      case "usage":
        turnCount++;
        if (!baselinePrefixHash) baselinePrefixHash = ev.prefixHash;
        prefixHash = ev.prefixHash;
        probeUsage = sumUsage(probeUsage, ev.usage);
        break;
      case "turn_metrics":
        if (!baselinePrefixHash) baselinePrefixHash = ev.prefixHash;
        prefixHash = ev.prefixHash;
        turnLatenciesMs.push(ev.latencyMs);
        break;
      case "phase_route":
        if (ev.arbiterUsage) arbiterUsage = sumUsage(arbiterUsage, ev.arbiterUsage);
        break;
      case "prefix_drift":
        prefixDriftCount++;
        prefixHash = ev.actualHash;
        break;
      case "prefix_rebased":
        baselinePrefixHash = ev.newHash;
        prefixHash = ev.newHash;
        break;
      case "compaction":
        compactionCount++;
        break;
      case "circuit_breaker":
        circuitBreakerCount++;
        break;
      case "hitl_required":
        hitlEvents.push({
          type: "hitl_required",
          seq: ev.seq,
          ts: ev.ts,
          approvalId: ev.approvalId,
          toolCallId: ev.toolCallId,
          toolName: ev.toolName,
          reason: ev.reason,
          args: ev.args,
        });
        break;
      case "hitl_resolved":
        hitlEvents.push({
          type: "hitl_resolved",
          seq: ev.seq,
          ts: ev.ts,
          approvalId: ev.approvalId,
          toolCallId: ev.toolCallId,
          toolName: ev.toolName,
          reason: ev.reason,
          approved: ev.approved,
          timedOut: ev.timedOut,
        });
        break;
      default:
        break;
    }
  }

  const usage = sumUsage(probeUsage, arbiterUsage);
  const p95LatencyMs = computePercentile(turnLatenciesMs, 95);
  return {
    prefixHash,
    baselinePrefixHash,
    prefixDriftCount,
    kvCacheHitRate: cacheRate(usage),
    probeUsage, arbiterUsage, probeCacheHitRate: cacheRate(probeUsage),
    turnLatenciesMs,
    p95LatencyMs,
    p95TurnLatencyMs: p95LatencyMs,
    turnCount,
    promptTokens: usage.promptTokens,
    cachedTokens: usage.cachedTokens,
    completionTokens: usage.completionTokens,
    totalTokens: usage.totalTokens,
    estimatedCostScope: "probe_only",
    estimatedCostUsd: estimateSessionCostUsd(probeUsage.promptTokens, probeUsage.cachedTokens, probeUsage.completionTokens),
    compactionCount,
    circuitBreakerCount,
    hitlEvents,
  };
}

function deriveSummaryFromEvents(
  sessionId: string,
  events: SessionEvent[],
  override?: { status?: SessionStatus; pendingHitlCount?: number; lastError?: string },
): SessionSummary {
  const metrics = computeSessionMetrics(events);
  const now = new Date().toISOString();
  const createdAt = events[0]?.ts ?? now;
  const updatedAt = events[events.length - 1]?.ts ?? createdAt;

  let title = "";
  let workspaceRoot: string | undefined;
  let derivedStatus: SessionStatus = "idle";
  let lastError: string | undefined;

  for (const ev of events) {
    if (ev.type === "session_meta") {
      if (ev.title) title = ev.title;
      if (ev.workspaceRoot) workspaceRoot = ev.workspaceRoot;
    } else if (ev.type === "message" && ev.message.role === "user" && !ev.message.synthetic && !title && ev.message.content) {
      title = ev.message.content.replace(/<runtime_metadata>[\s\S]*?<\/runtime_metadata>/g, "").replace(/\s+/g, " ").trim().slice(0, 64);
    } else if (ev.type === "run_error") {
      derivedStatus = "error";
      lastError = ev.message;
    } else if (ev.type === "run_completed") {
      derivedStatus = "idle";
      lastError = undefined;
    }
  }

  return {
    sessionId,
    title: title || sessionId,
    ...(workspaceRoot ? { workspaceRoot } : {}),
    status: override?.status ?? derivedStatus,
    createdAt,
    updatedAt,
    prefixHash: metrics.prefixHash,
    prefixDriftCount: metrics.prefixDriftCount,
    kvCacheHitRate: metrics.kvCacheHitRate,
    totalTokens: metrics.totalTokens,
    promptTokens: metrics.promptTokens,
    cachedTokens: metrics.cachedTokens,
    completionTokens: metrics.completionTokens,
    estimatedCostUsd: metrics.estimatedCostUsd,
    p95TurnLatencyMs: metrics.p95TurnLatencyMs,
    p95LatencyMs: metrics.p95LatencyMs,
    turnCount: metrics.turnCount,
    compactionCount: metrics.compactionCount,
    circuitBreakerCount: metrics.circuitBreakerCount,
    pendingHitlCount: override?.pendingHitlCount ?? 0,
    lastSeq: events[events.length - 1]?.seq ?? 0,
    ...(override?.lastError !== undefined ? { lastError: override.lastError } : lastError ? { lastError } : {}),
  };
}

export type SessionEventListener = (event: SessionEvent) => void;

export class SessionStore {
  readonly id: string;
  readonly baseDir: string;
  readonly filePath: string;
  private nextIndex: number;
  private nextSeq: number;
  private readonly listeners = new Set<SessionEventListener>();

  constructor(sessionId: string, baseDir = "sessions", opts: { strictId?: boolean } = {}) {
    if (opts.strictId) {
      this.id = assertValidSessionId(sessionId);
    } else {
      // 清洗 sessionId 防止路径穿越（如 "../"），并从已有行数衔接 nextIndex/nextSeq 以支持断点续写而不覆盖旧索引
      this.id = sessionId.replace(/[^A-Za-z0-9_.-]/g, "_") || "default";
    }
    this.baseDir = baseDir;
    const resolvedBase = path.resolve(baseDir);
    const resolvedFile = path.resolve(resolvedBase, `${this.id}.jsonl`);
    if (!resolvedFile.startsWith(resolvedBase + path.sep)) {
      throw new Error(`Session path escapes base directory: ${sessionId}`);
    }
    this.filePath = path.join(baseDir, `${this.id}.jsonl`);
    const existing = this.readAll();
    const maxIndex = existing.reduce((acc, ev) => Math.max(acc, ev.index), -1);
    const maxSeq = existing.reduce((acc, ev) => Math.max(acc, ev.seq), 0);
    this.nextIndex = Math.max(existing.length, maxIndex + 1);
    this.nextSeq = Math.max(existing.length, maxSeq) + 1;
  }

  // 确保空会话文件在磁盘上已存在（支持刚创建但尚未发消息的会话跨重启列出）
  ensureInitialized(): void {
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    if (!existsSync(this.filePath)) appendFileSync(this.filePath, "", "utf8");
  }

  exists(): boolean {
    return existsSync(this.filePath);
  }

  // 订阅实时追加事件（供 SSE 长连接无竞态转发），返回取消订阅函数
  subscribe(listener: SessionEventListener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  // Append-only 单行 JSONL 落盘：每次写入自带递增 index (0-based)、seq (1-based) 与 UTC 时间戳，并同步广播给实时订阅者
  append(payload: SessionEventPayload): SessionEvent {
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    const index = this.nextIndex++;
    const seq = this.nextSeq++;
    const event = { index, seq, ts: new Date().toISOString(), ...payload } as SessionEvent;
    appendFileSync(this.filePath, `${JSON.stringify(event)}\n`, "utf8");
    for (const listener of [...this.listeners]) {
      try { listener(event); } catch { /* 单个订阅者异常不得影响持久化与其他订阅者 */ }
    }
    return event;
  }

  // 按事件位置切片（Slice）：支持前端分页、增量拉取或 Eval 定点抽样，避免反复全量处理历史
  getEvents(fromIndex = 0, toIndex?: number): SessionEvent[] { return this.readAll().slice(fromIndex, toIndex); }

  // 按 SSE Last-Event-ID 语义增量拉取所有 seq > afterSeq 的持久化事件
  getEventsAfter(afterSeq = 0): SessionEvent[] {
    const floor = Number.isFinite(afterSeq) && afterSeq > 0 ? Math.floor(afterSeq) : 0;
    return this.readAll().filter((ev) => ev.seq > floor);
  }

  // 状态重放：遇 message 追加，遇 compaction 检查点则直接用压缩后的整块消息覆盖，并在最终重建序列上只读自愈崩溃孤儿 tool_calls
  loadMessages(): AgentMessage[] {
    let msgs: AgentMessage[] = [];
    for (const ev of this.readAll()) {
      if (ev.type === "message") msgs.push(ev.message);
      else if (ev.type === "compaction") msgs = [...ev.messages];
    }
    return healOrphanToolCalls(msgs);
  }

  // 恢复最新生效的前缀基线：优先取最近一次合法 prefix_rebased.newHash，否则沿用首条 usage.prefixHash
  getBaselinePrefixHash(): string | undefined {
    let baseline: string | undefined;
    for (const ev of this.readAll()) {
      if (ev.type === "usage" && !baseline) baseline = ev.prefixHash;
      else if (ev.type === "prefix_rebased") baseline = ev.newHash;
    }
    return baseline;
  }

  // 读取最近一条持久化事件的 UTC 时间戳（ms），供跨重启 KV-Cache TTL 过期判断使用
  getLastEventTimestamp(): number | undefined {
    const events = this.readAll();
    for (let i = events.length - 1; i >= 0; i--) {
      const ms = Date.parse(events[i]!.ts);
      if (Number.isFinite(ms)) return ms;
    }
    return undefined;
  }

  // 聚合最新生效的会话元信息（融合 session_meta 与后续 prefix_rebased 更新的 memoryVersion / toolsetHash）
  getSessionMeta(): { title?: string; workspaceRoot?: string; mode?: string; memoryVersion?: number; toolsetHash?: string } {
    const meta: { title?: string; workspaceRoot?: string; mode?: string; memoryVersion?: number; toolsetHash?: string } = {};
    for (const ev of this.readAll()) {
      if (ev.type === "session_meta") {
        if (ev.title !== undefined) meta.title = ev.title;
        if (ev.workspaceRoot !== undefined) meta.workspaceRoot = ev.workspaceRoot;
        if (ev.mode !== undefined) meta.mode = ev.mode;
        if (ev.memoryVersion !== undefined) meta.memoryVersion = ev.memoryVersion;
        if (ev.toolsetHash !== undefined) meta.toolsetHash = ev.toolsetHash;
      } else if (ev.type === "prefix_rebased") {
        if (ev.newMemoryVersion !== undefined) meta.memoryVersion = ev.newMemoryVersion;
        if (ev.newToolsetHash !== undefined) meta.toolsetHash = ev.newToolsetHash;
      }
    }
    return meta;
  }

  getMetrics(): SessionMetrics { return computeSessionMetrics(this.readAll()); }

  getSummary(override?: { status?: SessionStatus; pendingHitlCount?: number; lastError?: string }): SessionSummary {
    return deriveSummaryFromEvents(this.id, this.readAll(), override);
  }

  private readAll(): SessionEvent[] {
    if (!existsSync(this.filePath)) return [];
    const lines = readFileSync(this.filePath, "utf8").split("\n").filter((l) => l.trim());
    const events: SessionEvent[] = [];
    for (let i = 0; i < lines.length; i++) {
      let raw: unknown;
      try { raw = JSON.parse(lines[i]!); } catch { continue; }
      if (raw === null || typeof raw !== "object" || Array.isArray(raw)) continue;
      const parsed = raw as Record<string, unknown>;
      const index = typeof parsed.index === "number" && Number.isFinite(parsed.index) ? parsed.index : i;
      const seq = typeof parsed.seq === "number" && Number.isFinite(parsed.seq) ? parsed.seq : index + 1;
      events.push({ ...parsed, index, seq } as SessionEvent);
    }
    return events;
  }
}

export function listSessions(
  baseDir = "sessions",
  getRuntimeOverride?: (sessionId: string) => { status?: SessionStatus; pendingHitlCount?: number; lastError?: string } | undefined,
): SessionSummary[] {
  if (!existsSync(baseDir)) return [];
  const entries = readdirSync(baseDir, { withFileTypes: true });
  const summaries: SessionSummary[] = [];
  for (const ent of entries) {
    if (ent.isSymbolicLink() || !ent.isFile() || !ent.name.endsWith(".jsonl")) continue;
    const sessionId = ent.name.slice(0, -".jsonl".length);
    if (!isValidSessionId(sessionId)) continue;
    const full = path.join(baseDir, ent.name);
    try {
      if (lstatSync(full).isSymbolicLink()) continue;
      const store = new SessionStore(sessionId, baseDir, { strictId: true });
      summaries.push(store.getSummary(getRuntimeOverride?.(sessionId)));
    } catch {
      continue;
    }
  }
  return summaries.sort((a, b) => (a.updatedAt > b.updatedAt ? -1 : a.updatedAt < b.updatedAt ? 1 : a.sessionId.localeCompare(b.sessionId)));
}
