/**
 * 双层核心 Agent 循环引擎（src/loop.ts）
 * - 架构位置：Runtime 调度中枢，串联前缀哈希守护、高阈值上下文压缩、LLM 推理、工具容错/超时/HITL 拦截与会话落盘。
 * - 核心不变量 1：内循环（LLM↔Tool）处理单次目标直至无 tool_calls，外循环（followUp）在单轮收口后承接追加任务，共享 maxTurns 熔断。
 * - 核心不变量 2：任何工具报错/超时/HITL 拒绝均封装为 tool_result 回灌给模型自纠而不崩进程；steering 跳过工具时必须补齐 synthetic tool_result。
 */
import { GroundingEvidence } from "./arbiter.js";
import { cacheRate, sumUsage } from "./provider.js";
import { buildUserMessageWithMetadata, canonicalizeTools, computePrefixHash, estimateTokens, PrefixDriftError, PreemptiveCompaction, sortKeysDeep, transformContextAsync, truncateAndOffload, type CompactionSummarizer } from "./context.js";
import type { SessionStore } from "./session.js";
import type { AgentMessage, ArbiterConfig, CompactionTraceEvent, LLMProvider, LoopResult, ObservationMaskingConfig, PhaseRoute, PreemptiveCompactionConfig, PreToolHook, ToolCall, ToolContext, ToolDef, UsageStats } from "./types.js";

export interface PrefixRebaseOptions {
  cacheTtlMs?: number;
  reasonIfChanged?: "memory_upgraded" | "toolset_changed";
  previousMemoryVersion?: number;
  newMemoryVersion?: number;
  newToolsetHash?: string;
}

export interface AgentLoopOptions {
  provider: LLMProvider;
  staticSystemPrompt: string | (() => string);
  tools: ToolDef[];
  initialPrompt?: string;
  messages?: AgentMessage[];
  runtimeMetadata?: Record<string, string> | (() => Record<string, string>);
  session?: SessionStore;
  maxTurns?: number;
  // 同一 (toolName, canonicalArgs) 连续失败达到阈值时立即触发熔断（默认 3；<= 0 关闭）
  maxConsecutiveToolFailures?: number;
  toolTimeoutMs?: number;
  contextWindowTokens?: number;
  compactThreshold?: number;
  keepRecentMessages?: number;
  // 可选异步增量压缩器（如 createLlmIterativeCompactor）；未注入时自动走零成本确定性压缩
  compactor?: CompactionSummarizer;
  observationMasking?: ObservationMaskingConfig;
  preemptiveCompaction?: PreemptiveCompactionConfig;
  onCompactionTrace?: (event: CompactionTraceEvent) => void;
  arbiter?: ArbiterConfig;
  offloadMaxBytes?: number;
  offloadDir?: string;
  cwd?: string;
  signal?: AbortSignal;
  preToolHook?: PreToolHook;
  dequeueSteering?: () => string | undefined | Promise<string | undefined>;
  dequeueFollowUp?: () => string | undefined | Promise<string | undefined>;
  prefixDriftMode?: "error" | "warn";
  prefixRebase?: PrefixRebaseOptions;
  onTurn?: (info: { turn: number; usage: UsageStats; prefixHash: string; latencyMs: number }) => void;
}

// 单工具超时与父级取消联动：用 Node 20+ 原生 AbortSignal.any 合并父 signal 与局部超时 signal，避免手动 add/removeEventListener 泄漏，并在 finally 清理定时器
async function runWithTimeout<T>(fn: (s: AbortSignal) => Promise<T> | T, ms: number, parent?: AbortSignal): Promise<T> {
  const ac = new AbortController();
  const signal = parent ? AbortSignal.any([parent, ac.signal]) : ac.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      Promise.resolve().then(() => fn(signal)),
      new Promise<never>((_, rej) => { timer = setTimeout(() => { ac.abort(); rej(new Error(`Timed out after ${ms}ms`)); }, ms); }),
    ]);
  } finally { clearTimeout(timer); }
}

interface ToolExecutionResult {
  ok: boolean;
  highRisk?: boolean;
  output: string;
  errorReason?: string;
}

// 将工具入参归一化为确定性字符串：合法 JSON 递归按键排序（确保 {a:1,b:2} 与 {b:2,a:1} 同键），非法 JSON 退回 trim 原始文本
export function canonicalizeToolArgs(rawArgs: string): string {
  const trimmed = rawArgs.trim();
  if (!trimmed) return "{}";
  try { return JSON.stringify(sortKeysDeep(JSON.parse(trimmed))); }
  catch { return trimmed; }
}

// 单次工具执行沙箱：所有预期内失败（未知工具、JSON/Zod 校验失败、HITL 拒绝、执行抛错、超时）一律转为字符串回灌为 tool_result，让模型自我修复而不崩溃整条会话
async function runTool(call: ToolCall, toolMap: Map<string, ToolDef>, ctx: ToolContext, timeoutMs: number, hook?: PreToolHook, session?: SessionStore, evidence?: GroundingEvidence): Promise<ToolExecutionResult> {
  const tool = toolMap.get(call.name);
  if (!tool) {
    const output = `Error: Unknown tool "${call.name}".`;
    return { ok: false, output, errorReason: output };
  }
  let raw: unknown;
  try { raw = call.arguments.trim() ? JSON.parse(call.arguments) : {}; }
  catch (err) {
    const output = `Error: Invalid JSON arguments for "${call.name}": ${(err as Error).message}`;
    return { ok: false, output, errorReason: output };
  }
  const parsed = tool.parameters.safeParse(raw);
  if (!parsed.success) {
    const output = `Error: Invalid arguments for "${call.name}": ${parsed.error.message}`;
    return { ok: false, output, errorReason: output };
  }
  // PreToolHook 安全门禁：在参数通过 Zod 校验后、真正执行副作用前计算静态+动态风险标记并拦截高危工具，被拒时写入 tool_intercepted 审计事件并回灌原因
  const highRisk = Boolean((hook || evidence) && (tool.highRisk || tool.isHighRisk?.(parsed.data)));
  if (hook) {
    const decision = await hook({ id: call.id, name: call.name, args: parsed.data, tool, highRisk }, ctx);
    if (!decision.allow) {
      evidence?.denials.push({ name: call.name, reason: decision.reason });
      session?.append({ type: "tool_intercepted", toolCallId: call.id, toolName: call.name, reason: decision.reason });
      const output = `Tool "${call.name}" blocked by PreToolHook: ${decision.reason}`;
      return { ok: false, output, errorReason: output };
    }
  }
  try {
    const output = await runWithTimeout((s) => tool.execute(parsed.data, { ...ctx, signal: s }), timeoutMs, ctx.signal);
    return { ok: true, output, highRisk };
  } catch (err) {
    const output = `Error: Tool "${call.name}" failed: ${(err as Error).message}`;
    return { ok: false, output, errorReason: output };
  }
}

// 双层 agentLoop：外层承接 followUp 队列实现多阶段续聊，内层驱动 LLM<->Tool 推理直至模型产出最终文本或触发熔断
export async function agentLoop(opts: AgentLoopOptions): Promise<LoopResult> {
  const scheduler = opts.preemptiveCompaction?.enabled ? new PreemptiveCompaction(opts.preemptiveCompaction) : undefined;
  try { return await runLoop(opts, scheduler); }
  finally { scheduler?.dispose(); }
}

async function runLoop(opts: AgentLoopOptions, scheduler?: PreemptiveCompaction): Promise<LoopResult> {
  const maxTurns = opts.maxTurns ?? 12, maxConsecutiveToolFailures = opts.maxConsecutiveToolFailures ?? 3, toolTimeoutMs = opts.toolTimeoutMs ?? 30_000, cwd = opts.cwd ?? process.cwd(), sessionId = opts.session?.id ?? "ephemeral";
  const getMeta = () => (typeof opts.runtimeMetadata === "function" ? opts.runtimeMetadata() : opts.runtimeMetadata);
  const getSys = () => (typeof opts.staticSystemPrompt === "function" ? opts.staticSystemPrompt() : opts.staticSystemPrompt);
  // 必须在 pushMsg(initialPrompt) 追加新消息前读取历史基线与最后事件时间，避免新消息把 idleMs 重置为 0ms
  let baselineHash = opts.session?.getBaselinePrefixHash(), lastHash = baselineHash ?? "", turns = 0;
  const lastPriorEventTs = baselineHash ? opts.session?.getLastEventTimestamp() : undefined;
  let messages: AgentMessage[] = opts.session ? opts.session.loadMessages() : [...(opts.messages ?? [])];
  const pushMsg = (message: AgentMessage) => { messages.push(message); opts.session?.append({ type: "message", message }); };
  if (opts.initialPrompt !== undefined) pushMsg(buildUserMessageWithMetadata(opts.initialPrompt, getMeta()));
  const historyPrompt = () => [...messages].reverse().find(m => m.role === "user" && !m.synthetic)?.content
    ?.replace(/<(runtime_metadata|compacted_context)\b[^>]*>[\s\S]*?<\/\1>/gi, "").trim() ?? "";
  let evidence = opts.arbiter ? new GroundingEvidence(opts.initialPrompt ?? historyPrompt()) : undefined;
  const phaseRoutes: PhaseRoute[] = [];

  let lastFailureKey: string | null = null, consecutiveFailures = 0;
  let stopReason: LoopResult["stopReason"] = "completed";
  let probeUsage = sumUsage(), arbiterUsage = sumUsage();

  outer: while (true) {
    // 内循环：单次用户指令的 LLM <-> Tool 闭环，受 maxTurns 与 AbortSignal 双重熔断保护
    while (turns < maxTurns) {
      if (opts.signal?.aborted) { stopReason = "aborted"; break outer; }
      turns++;
      const sysPrompt = getSys(), wireTools = canonicalizeTools(opts.tools), toolMap = new Map(opts.tools.map((t) => [t.name, t]));
      // 每轮重算静态前缀 sha256：Turn 1 仅在合法跨重启策略下允许显式 prefix_rebased，Turn 2+ 及未授权变更一律触发 prefix_drift
      lastHash = computePrefixHash(sysPrompt, wireTools);
      if (!baselineHash) baselineHash = lastHash;
      else if (lastHash !== baselineHash) {
        const rebase = turns === 1 ? opts.prefixRebase : undefined;
        const idleMs = lastPriorEventTs !== undefined ? Math.max(0, Date.now() - lastPriorEventTs) : undefined;
        const ttlExpired = rebase?.cacheTtlMs !== undefined && idleMs !== undefined && idleMs >= rebase.cacheTtlMs;
        const rebaseReason = rebase?.reasonIfChanged ?? (ttlExpired ? "cache_ttl_expired" : undefined);
        if (rebaseReason) {
          opts.session?.append({
            type: "prefix_rebased",
            turn: turns,
            previousHash: baselineHash,
            newHash: lastHash,
            reason: rebaseReason,
            ...(idleMs !== undefined ? { idleMs } : {}),
            ...(rebase?.previousMemoryVersion !== undefined ? { previousMemoryVersion: rebase.previousMemoryVersion } : {}),
            ...(rebase?.newMemoryVersion !== undefined ? { newMemoryVersion: rebase.newMemoryVersion } : {}),
            ...(rebase?.newToolsetHash !== undefined ? { newToolsetHash: rebase.newToolsetHash } : {}),
          });
          baselineHash = lastHash;
        } else {
          opts.session?.append({ type: "prefix_drift", turn: turns, expectedHash: baselineHash, actualHash: lastHash });
          const err = new PrefixDriftError(baselineHash, lastHash, turns);
          if (opts.prefixDriftMode === "warn") console.warn(`[WARN] ${err.message}`); else throw err;
        }
      }

      const turnStartedAt = performance.now();
      // 仅在估算 Token 突破 75% 阈值时触发整块 Compaction（支持可插拔 6 要素 LLM 增量合并），并持久化 compaction 检查点供断点重放
      const contextOptions = {
        systemPrompt: sysPrompt,
        contextWindowTokens: opts.contextWindowTokens,
        compactThreshold: opts.compactThreshold,
        keepRecentMessages: opts.keepRecentMessages,
        compactor: opts.compactor,
        observationMasking: opts.observationMasking ?? opts.preemptiveCompaction?.observationMasking,
        onTrace: opts.onCompactionTrace ?? opts.preemptiveCompaction?.onTrace,
        signal: opts.signal,
      };
      const comp = scheduler ? await scheduler.beforeCall(messages, contextOptions) : await transformContextAsync(messages, contextOptions);
      if (opts.signal?.aborted) { stopReason = "aborted"; break outer; }
      if (comp.compacted) {
        messages = comp.messages;
        const { compacted, ...checkpoint } = comp;
        opts.session?.append({ type: "compaction", ...checkpoint });
      }

      let res;
      try { res = await opts.provider.complete({ systemPrompt: sysPrompt, messages, tools: wireTools, signal: opts.signal }); }
      catch (err) { if (opts.signal?.aborted) { stopReason = "aborted"; break outer; } throw err; }
      if (opts.signal?.aborted) { stopReason = "aborted"; break outer; }
      const latencyMs = Math.max(0, Math.round(performance.now() - turnStartedAt));
      probeUsage = sumUsage(probeUsage, res.usage);
      opts.session?.append({ type: "usage", turn: turns, usage: res.usage, prefixHash: lastHash });
      opts.onTurn?.({ turn: turns, usage: res.usage, prefixHash: lastHash, latencyMs });
      if (opts.signal?.aborted) { stopReason = "aborted"; break outer; }
      const toolCalls = res.message.tool_calls;
      if (!toolCalls?.length) {
        if (opts.arbiter && evidence) {
          const verified = await evidence.verify(opts.arbiter, opts.provider.model ?? "probe", res.message, opts.signal);
          const { route } = verified;
          if (opts.signal?.aborted) route.status = "aborted";
          phaseRoutes.push(route);
          if (route.arbiterUsage) arbiterUsage = sumUsage(arbiterUsage, route.arbiterUsage);
          opts.session?.append(route);
          if (opts.signal?.aborted) { stopReason = "aborted"; break outer; }
          pushMsg(verified.message);
        } else pushMsg(res.message);
        break;
      }
      pushMsg(res.message);

      // 顺序执行多 tool_calls，并在每个工具完成后检查熔断器与 steering 插话队列
      let steering = "";
      let circuitTripped: { toolCallId: string; toolName: string; canonicalArgs: string; count: number; reason: string } | undefined;
      for (const call of toolCalls) {
        if (circuitTripped) { pushMsg({ role: "tool", tool_call_id: call.id, name: call.name, content: "Skipped due to circuit breaker", synthetic: true }); continue; }
        // 关键防坑：一旦用户插话（steering），必须跳过后续工具但仍为每个被跳过的 tool_call 补写 synthetic tool_result；否则下轮请求因存在孤儿 tool_call 直接触发 OpenAI/DeepSeek/Anthropic HTTP 400
        if (steering) { pushMsg({ role: "tool", tool_call_id: call.id, name: call.name, content: "Skipped due to user steering", synthetic: true }); continue; }
        if (opts.signal?.aborted) { pushMsg({ role: "tool", tool_call_id: call.id, name: call.name, content: "Skipped due to abort", synthetic: true }); stopReason = "aborted"; continue; }
        const toolRes = await runTool(call, toolMap, { cwd, sessionId, signal: opts.signal }, toolTimeoutMs, opts.preToolHook, opts.session, evidence);
        const offloaded = truncateAndOffload(toolRes.output, { maxBytes: opts.offloadMaxBytes, offloadDir: opts.offloadDir, cwd, id: `${sessionId}-t${turns}-${call.id}` });
        pushMsg({ role: "tool", tool_call_id: call.id, name: call.name, content: offloaded.text });
        if (opts.signal?.aborted) { stopReason = "aborted"; continue; }
        if (toolRes.ok) {
          if (!toolRes.highRisk) evidence?.record(call, offloaded.text, toolMap.get(call.name)?.readOnly, offloaded.offloaded);
          lastFailureKey = null;
          consecutiveFailures = 0;
        } else if (maxConsecutiveToolFailures > 0) {
          const canonicalArgs = canonicalizeToolArgs(call.arguments);
          const failureKey = `${call.name}\0${canonicalArgs}`;
          if (failureKey === lastFailureKey) consecutiveFailures++;
          else { lastFailureKey = failureKey; consecutiveFailures = 1; }
          if (consecutiveFailures >= maxConsecutiveToolFailures) {
            circuitTripped = { toolCallId: call.id, toolName: call.name, canonicalArgs, count: consecutiveFailures, reason: toolRes.errorReason ?? toolRes.output };
            continue;
          }
        }
        // 统一 .trim() 判空，避免空白字符串误触发跳过后续工具却未注入新指令的不一致状态
        const nextSteering = (await opts.dequeueSteering?.())?.trim();
        if (nextSteering) steering = nextSteering;
      }
      if (circuitTripped) {
        const argsPreview = circuitTripped.canonicalArgs.length > 500 ? `${circuitTripped.canonicalArgs.slice(0, 500)}...` : circuitTripped.canonicalArgs;
        const reasonPreview = circuitTripped.reason.length > 400 ? `${circuitTripped.reason.slice(0, 400)}...` : circuitTripped.reason;
        opts.session?.append({
          type: "circuit_breaker",
          turn: turns,
          toolCallId: circuitTripped.toolCallId,
          toolName: circuitTripped.toolName,
          canonicalArgs: argsPreview,
          consecutiveFailures: circuitTripped.count,
          reason: reasonPreview,
        });
        pushMsg({
          role: "assistant",
          content: [
            `[Circuit Breaker] Stopped after ${circuitTripped.count} consecutive identical failures of tool "${circuitTripped.toolName}".`,
            `- Arguments: ${argsPreview}`,
            `- Last error: ${reasonPreview}`,
            `- Next action: Execution halted to prevent an infinite retry loop; inspect the tool inputs or underlying error before resuming.`,
          ].join("\n"),
          synthetic: true,
        });
        stopReason = "circuit_breaker";
        break outer;
      }
      if (stopReason === "aborted") break outer;
      // 必须在补齐所有 tool_result 之后再注入新的 user steering 指令，保证严格消息角色时序，并重置旧任务的失败连续计数
      if (steering) {
        if (evidence) evidence.prompt += "\n" + steering;
        lastFailureKey = null;
        consecutiveFailures = 0;
        pushMsg(buildUserMessageWithMetadata(steering, getMeta()));
      }
      // tool_calls 回合完成后必然存在下一轮 LLM 调用：当启用 prewarmOnToolTurnOnly 且未被 steering 打断时在此精准触发后台预热，消除 60%-74% 终结回合投机浪费
      if (scheduler?.prewarmOnToolTurnOnly && turns < maxTurns && !opts.signal?.aborted) {
        if (steering) {
          const traceHook = opts.onCompactionTrace ?? opts.preemptiveCompaction?.onTrace;
          if (traceHook) {
            const est = estimateTokens(messages, sysPrompt);
            const win = opts.contextWindowTokens ?? 32_000;
            traceHook({
              phase: "post_tool",
              estimatedTokens: est,
              ratio: Number((est / win).toFixed(4)),
              action: "l2_prewarm_skipped",
              skipReason: "steering_active",
            });
          }
        } else {
          scheduler.maybePrewarm(messages, contextOptions);
        }
      }
    }

    // 区分“正好在 maxTurns 轮给出最终答案（completed）”与“耗尽轮数仍卡在工具调用中（max_turns）”
    const last = messages[messages.length - 1];
    if (turns >= maxTurns && (!last || last.role !== "assistant" || last.tool_calls?.length)) { stopReason = "max_turns"; break; }
    // 外循环收口：内循环产出最终回答后检查 followUp 队列，若无追加指令则正常退出
    const followUp = (await opts.dequeueFollowUp?.())?.trim();
    if (!followUp) break;
    if (turns >= maxTurns) { stopReason = "max_turns"; break; }
    lastFailureKey = null;
    consecutiveFailures = 0;
    pushMsg(buildUserMessageWithMetadata(followUp, getMeta()));
    if (opts.arbiter) evidence = new GroundingEvidence(followUp);
  }

  const finalText = stopReason === "aborted" ? "" : [...messages].reverse().find(m => m.role === "assistant" && m.content)?.content ?? "";
  const usage = sumUsage(probeUsage, arbiterUsage);
  return {
    finalText, messages, turns, usage, cacheHitRate: cacheRate(usage), stopReason, prefixHash: lastHash,
    probeUsage, probeCacheHitRate: cacheRate(probeUsage), arbiterUsage, phaseRoutes, phaseRoute: phaseRoutes.at(-1),
  };
}
