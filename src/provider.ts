/**
 * 模型适配与跨厂商消息清洗模块（src/provider.ts）
 * - 架构位置：agentLoop 与底层 LLM HTTP API 之间的薄适配层，提供 OpenAICompatibleProvider 与零成本 MockReplayProvider。
 * - 核心不变量 1：发包前必须经 transformMessages() 清洗，保证整段对话 tool_call_id 全局唯一合规且无孤儿调用。
 * - 核心不变量 2：兼容 DeepSeek/OpenAI 缓存字段解析、报错自动脱敏 API Key，并在未设温度时省略 temperature 以适配推理模型。
 */
import { createHash } from "node:crypto";
import type { AgentMessage, LLMProvider, ProviderRequest, ProviderResponse, UsageStats } from "./types.js";

// OpenAI/DeepSeek/Anthropic 共同接受的安全字符集与 40 字符上限
const VALID_ID = /^[A-Za-z0-9_-]{1,40}$/;

// 生成全局唯一且符合 [A-Za-z0-9_-]{1,40} 的 tool_call_id：非法/超长 ID 用 sha256 短哈希归一化，跨轮撞号（如多次返回 call_1）则追加 _2/_3 后缀
function allocateUniqueId(raw: string, used: Set<string>): string {
  const base = VALID_ID.test(raw)
    ? raw
    : `${raw.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 26) || "call"}_${createHash("sha256").update(raw).digest("hex").slice(0, 12)}`.slice(0, 40);
  let id = base;
  for (let n = 2; used.has(id); n++) id = `${base.slice(0, 40 - `_${n}`.length)}_${n}`;
  used.add(id);
  return id;
}

// 跨厂商消息清洗：按每个 assistant(tool_calls) 轮次建局部 turnIdMap + 对话级 used 集合，避免不同轮次撞号（如 Ollama/DeepSeek 反复返回 call_1）导致 tool_result 错绑，同时为中断缺失的孤儿 tool_call 补写 synthetic tool_result
export function transformMessages(messages: AgentMessage[]): AgentMessage[] {
  const used = new Set<string>();
  const out: AgentMessage[] = [];
  for (let i = 0; i < messages.length; ) {
    const msg = messages[i]!;
    if (msg.role === "assistant" && msg.tool_calls?.length) {
      const turnIdMap = new Map<string, string>();
      const calls = msg.tool_calls.map((c) => {
        const id = allocateUniqueId(c.id, used);
        if (!turnIdMap.has(c.id)) turnIdMap.set(c.id, id);
        return { ...c, id };
      });
      out.push({ ...msg, tool_calls: calls });
      const expected = new Map(calls.map((c) => [c.id, c]));
      const seen = new Set<string>();
      let j = i + 1;
      // 仅绑定紧随当前 assistant 轮次且属于本轮 turnIdMap 的 tool 消息，防止跨轮误匹配或重复结果
      for (; j < messages.length && messages[j]!.role === "tool"; j++) {
        const tm = messages[j]!;
        const id = tm.tool_call_id ? (turnIdMap.get(tm.tool_call_id) ?? "") : "";
        if (id && expected.has(id) && !seen.has(id)) {
          seen.add(id);
          out.push({ ...tm, tool_call_id: id, name: tm.name ?? expected.get(id)!.name });
        }
      }
      // 孤儿 tool_call 兜底修复：若进程崩溃/中断导致工具无返回，必须补齐 synthetic tool_result，否则下一轮请求会被严格 API 拒收（HTTP 400）
      for (const c of calls) if (!seen.has(c.id)) out.push({ role: "tool", tool_call_id: c.id, name: c.name, content: "Synthetic tool_result: missing output.", synthetic: true });
      i = j;
    } else if (msg.role === "tool") i++; // 丢弃无对应 assistant 前驱的游离孤儿 tool 消息
    else { out.push({ ...msg }); i++; }
  }
  return out;
}

export interface OpenAIProviderConfig { baseUrl: string; model: string; apiKey?: string; temperature?: number; fetchImpl?: typeof fetch }
// 解析可选温度：留空返回 undefined，以便推理系列模型（如 OpenAI o/gpt-5+ 推理系）发包时彻底省略 temperature 字段防 HTTP 400
export function parseOptionalTemp(raw?: string): number | undefined {
  const s = raw?.trim();
  if (!s) return undefined;
  if (!Number.isFinite(Number(s))) throw new Error(`Invalid temperature: "${s}"`);
  return Number(s);
}

// 转为 OpenAI Chat Completions 线协议格式：显式剥离内部 synthetic 字段；带 tool_calls 的 assistant 消息按需透传 reasoning_content 以适配推理模型多轮工具调用
function toWire(m: AgentMessage): Record<string, unknown> {
  if (m.role === "assistant" && m.tool_calls?.length) {
    return {
      role: "assistant", content: m.content,
      ...(m.reasoning_content !== undefined ? { reasoning_content: m.reasoning_content } : {}),
      tool_calls: m.tool_calls.map((tc) => ({ id: tc.id, type: "function", function: { name: tc.name, arguments: tc.arguments } })),
    };
  }
  if (m.role === "tool") return { role: "tool", tool_call_id: m.tool_call_id, ...(m.name ? { name: m.name } : {}), content: m.content ?? "" };
  return { role: m.role, content: m.content ?? "" };
}

export class OpenAICompatibleProvider implements LLMProvider {
  get model(): string { return this.cfg.model; }
  private readonly url: string;
  private readonly fetchImpl: typeof fetch;
  constructor(private readonly cfg: OpenAIProviderConfig) {
    this.url = `${cfg.baseUrl.replace(/\/+$/, "")}/chat/completions`;
    this.fetchImpl = cfg.fetchImpl ?? fetch;
  }

  async complete(req: ProviderRequest): Promise<ProviderResponse> {
    // 本地 Ollama 等端点可能无需鉴权，仅在 apiKey 非空时附带 Authorization 头
    const headers: Record<string, string> = { "Content-Type": "application/json", ...(this.cfg.apiKey ? { Authorization: `Bearer ${this.cfg.apiKey}` } : {}) };
    const res = await this.fetchImpl(this.url, {
      method: "POST", headers, signal: req.signal,
      body: JSON.stringify({
        model: this.cfg.model,
        messages: [{ role: "system", content: req.systemPrompt }, ...transformMessages(req.messages).map(toWire)],
        ...(req.tools.length ? { tools: req.tools } : {}),
        // 仅当显式配置了 temperature 时才序列化该字段，避免 OpenAI 推理模型因 temperature=0 返回 HTTP 400
        ...(this.cfg.temperature !== undefined ? { temperature: this.cfg.temperature } : {}),
      }),
    });
    if (!res.ok) {
      // 安全红线：上游错误体若意外回显密钥，抛出异常前强制替换为 [REDACTED]，严防日志泄露真实 Key
      const raw = (await res.text()).slice(0, 400);
      throw new Error(`LLM HTTP ${res.status}: ${this.cfg.apiKey ? raw.replaceAll(this.cfg.apiKey, "[REDACTED]") : raw}`);
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const data = (await res.json()) as any;
    const choice = data.choices?.[0];
    if (!choice?.message) throw new Error("LLM response missing choices[0].message");
    const toolCalls = choice.message.tool_calls?.length
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      ? choice.message.tool_calls.map((tc: any) => ({ id: String(tc.id), name: String(tc.function.name), arguments: typeof tc.function.arguments === "string" ? tc.function.arguments : JSON.stringify(tc.function.arguments ?? {}) }))
      : undefined;
    const reasoningContent = typeof choice.message.reasoning_content === "string" ? choice.message.reasoning_content : undefined;
    // 兼容两套缓存用量规范：DeepSeek 返回 prompt_cache_hit_tokens/miss_tokens，OpenAI/Gemini 兼容接口返回 prompt_tokens_details.cached_tokens
    const u = data.usage ?? {};
    const promptTokens = u.prompt_tokens ?? 0, completionTokens = u.completion_tokens ?? 0;
    const cachedTokens = u.prompt_cache_hit_tokens ?? u.prompt_tokens_details?.cached_tokens ?? 0;
    const cacheMissTokens = u.prompt_cache_miss_tokens ?? Math.max(0, promptTokens - cachedTokens);
    return {
      message: {
        role: "assistant", content: choice.message.content ?? null,
        ...(reasoningContent !== undefined ? { reasoning_content: reasoningContent } : {}),
        ...(toolCalls ? { tool_calls: toolCalls } : {}),
      },
      usage: { promptTokens, completionTokens, totalTokens: u.total_tokens ?? promptTokens + completionTokens, cachedTokens, cacheMissTokens },
      finishReason: choice.finish_reason,
    };
  }
}

// Responses API 服务端用 RE2 校验 JSON Schema pattern，不支持零宽断言 (?!/<=/?=)；发包前剥离含断言的 pattern，运行时仍由 Zod 严格校验兜底
function stripLookaroundPattern(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stripLookaroundPattern);
  if (v !== null && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
      if (k === "pattern" && typeof val === "string" && /\(\?[<!=]/.test(val)) continue;
      out[k] = stripLookaroundPattern(val);
    }
    return out;
  }
  return v;
}

// OpenAI Responses API 适配器（/v1/responses）：兼容 GPT-6 / 推理系列满血工具调用，仅做薄协议映射，不入侵 loop/context/tools
export class OpenAIResponsesProvider implements LLMProvider {
  get model(): string { return this.cfg.model; }
  private readonly url: string;
  private readonly fetchImpl: typeof fetch;
  constructor(private readonly cfg: OpenAIProviderConfig) {
    this.url = `${cfg.baseUrl.replace(/\/+$/, "")}/responses`;
    this.fetchImpl = cfg.fetchImpl ?? fetch;
  }

  async complete(req: ProviderRequest): Promise<ProviderResponse> {
    const headers: Record<string, string> = { "Content-Type": "application/json", ...(this.cfg.apiKey ? { Authorization: `Bearer ${this.cfg.apiKey}` } : {}) };
    // 将统一消息转为 Responses API input items：按序透传 reasoning items、function_call 与 function_call_output
    const input: Record<string, unknown>[] = [];
    for (const m of transformMessages(req.messages)) {
      if (m.role === "user") input.push({ type: "message", role: "user", content: m.content ?? "" });
      else if (m.role === "tool") input.push({ type: "function_call_output", call_id: m.tool_call_id, output: m.content ?? "" });
      else if (m.role === "assistant") {
        if (m.reasoning_items?.length) input.push(...m.reasoning_items);
        if (m.content) input.push({ type: "message", role: "assistant", content: m.content });
        if (m.tool_calls?.length) {
          for (const tc of m.tool_calls) input.push({ type: "function_call", call_id: tc.id, name: tc.name, arguments: tc.arguments });
        }
      }
    }
    // Responses API 工具采用扁平结构，直接复用已按字典序 + sort_keys 规范化的 req.tools 保证前缀稳定
    const tools = req.tools.map((t) => ({ type: "function", name: t.function.name, description: t.function.description, parameters: stripLookaroundPattern(t.function.parameters) }));
    // 基于静态前缀计算稳定 prompt_cache_key，提升 OpenAI 服务端并发请求时的 KV-Cache 路由亲和性
    const promptCacheKey = `mrh-${createHash("sha256").update(JSON.stringify({ model: this.cfg.model, instructions: req.systemPrompt, tools })).digest("hex").slice(0, 24)}`;
    const res = await this.fetchImpl(this.url, {
      method: "POST", headers, signal: req.signal,
      body: JSON.stringify({
        model: this.cfg.model, instructions: req.systemPrompt, input, prompt_cache_key: promptCacheKey,
        ...(tools.length ? { tools } : {}),
        ...(this.cfg.temperature !== undefined ? { temperature: this.cfg.temperature } : {}),
      }),
    });
    if (!res.ok) {
      const raw = (await res.text()).slice(0, 400);
      throw new Error(`LLM HTTP ${res.status}: ${this.cfg.apiKey ? raw.replaceAll(this.cfg.apiKey, "[REDACTED]") : raw}`);
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const data = (await res.json()) as any;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const output: any[] = Array.isArray(data.output) ? data.output : [];
    const reasoningItems = output.filter((it) => it?.type === "reasoning") as Record<string, unknown>[];
    const fcItems = output.filter((it) => it?.type === "function_call");
    const toolCalls = fcItems.length
      ? fcItems.map((fc) => ({ id: String(fc.call_id ?? fc.id), name: String(fc.name), arguments: typeof fc.arguments === "string" ? fc.arguments : JSON.stringify(fc.arguments ?? {}) }))
      : undefined;
    const textParts: string[] = [];
    for (const it of output) {
      if (it?.type === "message" && Array.isArray(it.content)) {
        for (const p of it.content) if (typeof p?.text === "string") textParts.push(p.text);
      }
    }
    const content = textParts.length ? textParts.join("") : typeof data.output_text === "string" ? data.output_text : null;
    const u = data.usage ?? {};
    const promptTokens = u.input_tokens ?? 0, completionTokens = u.output_tokens ?? 0;
    const cachedTokens = u.input_tokens_details?.cached_tokens ?? 0;
    return {
      message: {
        role: "assistant", content,
        ...(reasoningItems.length ? { reasoning_items: reasoningItems } : {}),
        ...(toolCalls ? { tool_calls: toolCalls } : {}),
      },
      usage: { promptTokens, completionTokens, totalTokens: u.total_tokens ?? promptTokens + completionTokens, cachedTokens, cacheMissTokens: Math.max(0, promptTokens - cachedTokens) },
      finishReason: data.status,
    };
  }
}

// 按 LLM_API_FORMAT 选择线协议（默认 chat_completions，设为 responses 时走 OpenAIResponsesProvider）
export function createProvider(cfg: OpenAIProviderConfig & { apiFormat?: string }): LLMProvider {
  return cfg.apiFormat?.trim().toLowerCase() === "responses" ? new OpenAIResponsesProvider(cfg) : new OpenAICompatibleProvider(cfg);
}

export type MockTurn = ProviderResponse | Error | ((req: ProviderRequest, idx: number) => ProviderResponse | Promise<ProviderResponse>);

export function makeUsage(o: Partial<UsageStats> = {}): UsageStats {
  const promptTokens = o.promptTokens ?? 100, completionTokens = o.completionTokens ?? 20, cachedTokens = o.cachedTokens ?? 0;
  return { promptTokens, completionTokens, totalTokens: o.totalTokens ?? promptTokens + completionTokens, cachedTokens, cacheMissTokens: o.cacheMissTokens ?? Math.max(0, promptTokens - cachedTokens) };
}

export function sumUsage(...items: UsageStats[]): UsageStats {
  const total = makeUsage({ promptTokens: 0, completionTokens: 0 });
  for (const usage of items) {
    for (const key of Object.keys(total) as (keyof UsageStats)[]) total[key] += usage[key];
  }
  return total;
}

export function cacheRate(usage: UsageStats): number {
  return usage.promptTokens > 0 ? usage.cachedTokens / usage.promptTokens : 0;
}

// 确定性脚本回放桩：供单测与 --mock Eval 零费用运行，并用 structuredClone 冻结每轮入参快照，防止后续 push 污染历史断言
export class MockReplayProvider implements LLMProvider {
  readonly calls: ProviderRequest[] = [];
  private cursor = 0;
  constructor(private readonly script: MockTurn[]) {}

  async complete(req: ProviderRequest): Promise<ProviderResponse> {
    if (req.signal?.aborted) throw new Error("Aborted");
    const idx = this.cursor++;
    this.calls.push(structuredClone({ systemPrompt: req.systemPrompt, tools: req.tools, messages: req.messages }));
    const turn = this.script[idx];
    if (!turn) throw new Error(`MockReplayProvider exhausted at call #${idx}`);
    if (turn instanceof Error) throw turn;
    return typeof turn === "function" ? await turn(req, idx) : turn;
  }
}
