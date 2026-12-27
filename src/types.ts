/**
 * 核心类型契约模块（src/types.ts）
 * - 架构位置：整个 Agent Runtime、工具层、会话持久化与 Eval 套件共享的零运行时依赖契约层。
 * - 核心不变量 1：所有跨厂商消息、工具定义与用量指标均统一归一化到此处的扁平结构，上层不感知具体模型 SDK。
 * - 核心不变量 2：SessionEvent 采用可判别联合类型，确保 Append-only JSONL 既能回放状态也能审计安全拦截与前缀漂移。
 */
import type { z } from "zod";

export type Role = "system" | "user" | "assistant" | "tool";
export interface ToolCall { id: string; name: string; arguments: string }

export interface AgentMessage {
  role: Role;
  content: string | null;
  // 推理模型（如 deepseek-reasoner）在多轮工具调用期间要求原样透传上一轮的 reasoning_content，否则接口会拒收（HTTP 400）
  reasoning_content?: string;
  // OpenAI Responses API 推理模型返回的原生 reasoning items，供同厂商多轮工具调用原样回传（Chat Completions 会忽略）
  reasoning_items?: Record<string, unknown>[];
  tool_calls?: ToolCall[];
  tool_call_id?: string;
  name?: string;
  // 标记系统合成消息（如 steering 跳过补齐的 tool_result、压缩摘要），避免被当作真实用户输入，且发给上游 API 前会被剥离
  synthetic?: boolean;
}

export interface WireToolDef { type: "function"; function: { name: string; description: string; parameters: Record<string, unknown> } }
export interface ToolContext { cwd: string; sessionId: string; signal?: AbortSignal }

// 默认泛型取 any 而非 unknown：因 execute 的参数 T 处于逆变位，只有 T = any 才能让具体参数类型的工具无强转地放进 ToolDef[]
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export interface ToolDef<T = any> {
  name: string;
  description: string;
  parameters: z.ZodType<T>;
  inputSchema?: Record<string, unknown>;
  /** Allows custom evidence sources to participate in grounding. High-risk calls are always excluded. */
  readOnly?: boolean;
  // 高危写操作标记：触发 PreToolHook 的 HITL 门禁审批（如 publish_release_draft）
  highRisk?: boolean;
  // 动态风险判定：供元工具（如 call_mcp_tool）按入参实时判断目标操作是否高危，与静态 highRisk 取并集
  isHighRisk?: (args: T) => boolean;
  execute: (args: T, ctx: ToolContext) => Promise<string> | string;
}

export interface UsageStats { promptTokens: number; completionTokens: number; totalTokens: number; cachedTokens: number; cacheMissTokens: number }
export interface ProviderRequest { systemPrompt: string; messages: AgentMessage[]; tools: WireToolDef[]; signal?: AbortSignal }
export interface ProviderResponse { message: AgentMessage; usage: UsageStats; finishReason?: string }
export interface LLMProvider { readonly model?: string; complete(req: ProviderRequest): Promise<ProviderResponse> }

export interface ObservationMaskingConfig {
  enabled: boolean;
  /** Token utilization ratio to trigger one-shot batch masking (default: 0.60) */
  triggerRatio?: number;
  /** Number of most recent `role: "tool"` messages to keep verbatim (default: 2) */
  keepRecentToolResults?: number;
  /** Only mask tool outputs >= this character length (default: 400) */
  minCharsToMask?: number;
}

export interface CompactionTraceEvent {
  phase: "before_call" | "post_tool";
  estimatedTokens: number;
  ratio: number;
  action:
    | "noop"
    | "l1_masked"
    | "l1_masked_and_prewarmed"
    | "l2_prewarm_started"
    | "l2_prewarm_skipped"
    | "l2_swapped"
    | "l2_sync_fallback"
    | "l2_sync_blocking";
  skipReason?:
    | "below_prewarm_ratio"
    | "above_compact_ratio"
    | "draft_exists"
    | "tool_turn_only"
    | "l1_will_mask"
    | "min_droppable_ratio"
    | "no_safe_split"
    | "steering_active"
    | "aborted";
  droppableRatio?: number;
  postMaskTokens?: number;
  postMaskRatio?: number;
}

export interface PreemptiveCompactionConfig {
  enabled?: boolean;
  prewarmRatio?: number;
  compactRatio?: number;
  /** Optional L1 zero-cost Observation Masking stage before L2 summarization */
  observationMasking?: ObservationMaskingConfig;
  /** Minimum droppable prefix token ratio (0..1) required before starting background prewarm (default: 0) */
  minDroppableRatio?: number;
  /** When true, only arm background prewarm after tool-call turns to avoid 60%-74% terminal-turn waste (default: false) */
  prewarmOnToolTurnOnly?: boolean;
  /** Strategy on M2 overshoot or prewarm failure at >= compactRatio (default: "deterministic") */
  fallbackPolicy?: "deterministic" | "sync_llm";
  /** Optional observability hook invoked on each before_call / post_tool compaction evaluation */
  onTrace?: (event: CompactionTraceEvent) => void;
}
export interface ArbiterConfig { provider: LLMProvider; model?: string; timeoutMs?: number }
export interface PhaseRoute {
  type: "phase_route";
  probeModel: string;
  arbiterModel: string;
  status: "applied" | "skipped_no_evidence" | "fallback" | "aborted";
  arbiterLatencyMs: number;
  arbiterUsage?: UsageStats;
}

// 审计与回放并重的事件模型：message/compaction 负责状态重放，usage/prefix_drift/tool_intercepted/circuit_breaker/hitl_*/turn_metrics/run_* 负责可观测、SSE 流式回放与安全审计
export type SessionStatus = "idle" | "running" | "waiting_hitl" | "error";

export type CompactionMode = "observation_masking" | "preemptive_swap" | "sync_fallback" | "sync_blocking";

export type PrefixRebaseReason = "cache_ttl_expired" | "memory_upgraded" | "toolset_changed";

export type SessionEventPayload =
  | { type: "session_meta"; title?: string; workspaceRoot?: string; mode?: string; memoryVersion?: number; toolsetHash?: string }
  | { type: "message"; message: AgentMessage }
  | { type: "usage"; turn: number; usage: UsageStats; prefixHash: string }
  | { type: "compaction"; droppedCount: number; estimatedTokensBefore: number; summary: string; messages: AgentMessage[]; mode?: "preemptive-swap" | "standard" | "observation-masking"; compactionMode?: CompactionMode; waitMs?: number; compactionStallMs?: number; prewarmTriggered?: boolean; maskedCount?: number; maskedToolCallIds?: string[] }
  | PhaseRoute
  | { type: "prefix_drift"; turn: number; expectedHash: string; actualHash: string }
  | { type: "prefix_rebased"; turn: number; previousHash: string; newHash: string; reason: PrefixRebaseReason; idleMs?: number; previousMemoryVersion?: number; newMemoryVersion?: number; newToolsetHash?: string }
  | { type: "tool_intercepted"; toolCallId: string; toolName: string; reason: string }
  | { type: "circuit_breaker"; turn: number; toolCallId: string; toolName: string; canonicalArgs: string; consecutiveFailures: number; reason: string }
  | { type: "hitl_required"; approvalId: string; toolCallId: string; toolName: string; args: unknown; reason: string; timeoutMs: number; expiresAt: string }
  | { type: "hitl_resolved"; approvalId: string; toolCallId: string; toolName: string; approved: boolean; reason: string; timedOut?: boolean }
  | { type: "turn_metrics"; turn: number; latencyMs: number; usage: UsageStats; prefixHash: string }
  | { type: "run_completed"; stopReason: LoopResult["stopReason"]; turns: number; usage: UsageStats; cacheHitRate: number; prefixHash: string }
  | { type: "run_error"; message: string };

export type SessionEvent = SessionEventPayload & { index: number; seq: number; ts: string };

export interface SessionHitlRecord {
  type: "hitl_required" | "hitl_resolved";
  seq: number;
  ts: string;
  approvalId: string;
  toolCallId: string;
  toolName: string;
  reason: string;
  approved?: boolean;
  timedOut?: boolean;
  args?: unknown;
}

export interface PhaseUsage {
  probeUsage: UsageStats;
  probeCacheHitRate: number;
  arbiterUsage: UsageStats;
}

export interface SessionMetrics extends PhaseUsage {
  estimatedCostScope: "probe_only";
  prefixHash: string | null;
  baselinePrefixHash: string | null;
  prefixDriftCount: number;
  kvCacheHitRate: number;
  turnLatenciesMs: number[];
  p95LatencyMs: number;
  p95TurnLatencyMs: number;
  turnCount: number;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  compactionCount: number;
  circuitBreakerCount: number;
  hitlEvents: SessionHitlRecord[];
}

export interface SessionSummary {
  sessionId: string;
  title: string;
  workspaceRoot?: string;
  status: SessionStatus;
  createdAt: string;
  updatedAt: string;
  prefixHash: string | null;
  prefixDriftCount: number;
  kvCacheHitRate: number;
  totalTokens: number;
  promptTokens: number;
  cachedTokens: number;
  completionTokens: number;
  estimatedCostUsd: number;
  p95TurnLatencyMs: number;
  p95LatencyMs: number;
  turnCount: number;
  compactionCount: number;
  circuitBreakerCount: number;
  pendingHitlCount: number;
  lastSeq: number;
  lastError?: string;
}

export type PreToolDecision = { allow: true } | { allow: false; reason: string };
export type PreToolHook = (call: { id: string; name: string; args: unknown; tool: ToolDef; highRisk: boolean }, ctx: ToolContext) => Promise<PreToolDecision> | PreToolDecision;

export interface LoopResult extends PhaseUsage {
  phaseRoutes: PhaseRoute[];
  phaseRoute?: PhaseRoute;
  finalText: string;
  messages: AgentMessage[];
  turns: number;
  usage: UsageStats;
  cacheHitRate: number;
  stopReason: "completed" | "max_turns" | "aborted" | "circuit_breaker";
  prefixHash: string;
}
