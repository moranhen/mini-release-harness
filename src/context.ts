/**
 * 上下文工程与 KV-Cache 守护模块（src/context.ts）
 * - 架构位置：位于 agentLoop 调用 LLM 之前，统筹静态前缀确定性、动态元数据隔离、大输出落盘与高阈值整块压缩。
 * - 核心不变量 1：System Prompt + 规范化工具定义构成不可变前缀（Turn 2 起校验 sha256），任何动态信息只能挂在最新 user 消息末尾。
 * - 核心不变量 2：绝不采用每轮丢最老 1 条消息的滑动窗口（会逐轮击穿 KV-Cache），仅在超过 75% 窗口阈值时做一次整块结构化压缩。
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { AgentMessage, CompactionMode, CompactionTraceEvent, LLMProvider, ObservationMaskingConfig, PreemptiveCompactionConfig, ToolDef, WireToolDef } from "./types.js";

// 前缀漂移显式异常：一旦第 2 轮起前缀 sha256 变化即快速暴露，避免线上静默丢失 70%+ 的 KV-Cache 命中率
export class PrefixDriftError extends Error {
  constructor(readonly expectedHash: string, readonly actualHash: string, readonly turn: number) {
    super(`KV-cache prefix drift at turn ${turn}: expected ${expectedHash.slice(0, 12)}, got ${actualHash.slice(0, 12)}.`);
    this.name = "PrefixDriftError";
  }
}

// 递归字典序重排对象键：JSON.stringify 依赖属性插入顺序，若不递归 sort_keys，等价 Schema 也会因键序差异导致 KV-Cache 字节级失配
export function sortKeysDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortKeysDeep);
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[k];
      if (v !== undefined) out[k] = sortKeysDeep(v);
    }
    return out;
  }
  return value;
}

// 工具数组按 ASCII 字典序稳定排列并剥离 $schema 元字段（部分 OpenAI 兼容接口会拒收 JSON Schema draft URL），保证前缀字节级确定
export function canonicalizeTools(tools: ToolDef[]): WireToolDef[] {
  return [...tools].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).map((t) => {
    const parameters = t.inputSchema ?? (({ $schema: _, ...rest }) => rest)(z.toJSONSchema(t.parameters) as Record<string, unknown>);
    return sortKeysDeep({ type: "function", function: { name: t.name, description: t.description, parameters } }) as WireToolDef;
  });
}

// 计算静态前缀 sha256：只涵盖 staticSystemPrompt 与规范化 tools，用于第 2 轮起的 KV-Cache 前缀漂移守护
export function computePrefixHash(staticSystemPrompt: string, wireTools: WireToolDef[]): string {
  return createHash("sha256").update(JSON.stringify(sortKeysDeep({ system: staticSystemPrompt, tools: wireTools }))).digest("hex");
}

// 动静分离：时间、分支、cwd 等易变信息严禁插值进 staticSystemPrompt（会破坏前缀缓存），只允许追加到最新 user 消息尾部
export function buildUserMessageWithMetadata(text: string, metadata?: Record<string, string>): AgentMessage {
  const entries = metadata ? Object.entries(metadata).sort(([a], [b]) => (a < b ? -1 : 1)) : [];
  if (!entries.length) return { role: "user", content: text };
  return { role: "user", content: `${text}\n\n<runtime_metadata>\n${entries.map(([k, v]) => `${k}: ${v}`).join("\n")}\n</runtime_metadata>` };
}

// UTF-8 字节安全截断：多字节字符（中文 3B / Emoji 4B）的续字节高位恒为 10xxxxxx（0x80），切到续字节时向前回退至字符首字节边界，彻底避免尾部出现 \uFFFD 乱码
export function sliceUtf8Bytes(text: string, maxBytes: number): string {
  const limit = Math.floor(maxBytes);
  if (!Number.isFinite(limit) || limit <= 0) return "";
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= limit) return text;
  let end = limit;
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) end--;
  return buf.subarray(0, end).toString("utf8");
}

// 写时落盘留指针：超长工具输出在首次进 messages 前即落盘到 <cwd>/.tmp/tool-outputs/<id>.log，消息内只留前 60 行摘要与相对路径，防止单次大日志直接撑爆上下文窗口
export function truncateAndOffload(
  text: string,
  opts: { maxBytes?: number; maxLines?: number; offloadDir?: string; cwd?: string; id?: string } = {},
): { text: string; offloaded: boolean; filePath?: string; originalBytes: number } {
  const maxBytes = opts.maxBytes ?? 4096, maxLines = opts.maxLines ?? 60;
  const offloadDir = opts.offloadDir ?? (opts.cwd ? path.join(opts.cwd, ".tmp/tool-outputs") : ".tmp/tool-outputs");
  const originalBytes = Buffer.byteLength(text, "utf8");
  if (originalBytes <= maxBytes) return { text, offloaded: false, originalBytes };
  mkdirSync(offloadDir, { recursive: true });
  const filePath = path.join(offloadDir, `${(opts.id ?? randomUUID()).replace(/[^A-Za-z0-9_.-]/g, "_")}.log`);
  writeFileSync(filePath, text, "utf8");
  // 若落盘文件位于 cwd 内，提示相对路径，确保模型在自定义 --cwd 隔离目录下可直接传给 read_file 回读
  const absCwd = opts.cwd ? path.resolve(opts.cwd) : "", absFile = path.resolve(filePath);
  const displayPath = absCwd && absFile.startsWith(absCwd + path.sep) ? path.relative(absCwd, absFile) : filePath;
  const lines = text.split("\n"), preview = sliceUtf8Bytes(lines.slice(0, maxLines).join("\n"), maxBytes);
  return { text: `${preview}\n\n[Output truncated: ${originalBytes} bytes / ${lines.length} lines. Full output offloaded to ${displayPath}. Use read_file with line range to inspect.]`, offloaded: true, filePath, originalBytes };
}

// 零依赖启发式 Token 估算（UTF-8 字节 / 3.5 兼顾中英文密度），避免引入重型 tokenizer 依赖
export function estimateTokens(messages: AgentMessage[], systemPrompt = ""): number {
  let bytes = Buffer.byteLength(systemPrompt, "utf8");
  for (const m of messages) {
    if (m.content) bytes += Buffer.byteLength(m.content, "utf8");
    if (m.tool_calls) bytes += Buffer.byteLength(JSON.stringify(m.tool_calls), "utf8");
  }
  return Math.ceil(bytes / 3.5);
}

const PATH_RE = /(?:^|[\s(`"'])((?:\.tmp|src|evals|skills|tests|openspec)\/[A-Za-z0-9_./-]+|[A-Za-z0-9_./-]+\.(?:ts|js|md|json|log|txt|ya?ml))/g;
const FILE_POINTER_RE = /(?:^|[\s(`"':,=])((?:\.tmp|src|evals|skills|tests|openspec|examples)\/[A-Za-z0-9_./-]+|[A-Za-z0-9_./-]+\.(?:ts|js|md|json|log|txt|ya?ml))/g;
// 专用于捕获 write-time 落盘指针（含相对或绝对路径），以 .log 精确收尾避免吃掉句末标点
const OFFLOAD_LOG_RE = /(?:^|[\s(`"':,=])([^\s`"':,=()]*\.tmp\/tool-outputs\/[A-Za-z0-9_.-]+\.log)(?=$|[\s)`"',.;:!?])/g;
const COMPACTED_TAG_RE = /<compacted_context\b([^>]*)>([\s\S]*?)<\/compacted_context>/g;
const CONSTRAINT_RE = /(?:NEVER|MUST|DO NOT|HITL|FORBIDDEN|禁止|严禁|红线|必须|不允许|绝不|不可)/i;
const PITFALL_RE = /(?:Error:|blocked by PreToolHook|Timed out|HTTP \d{3}|failed|Skipped due to|拦截|报错|踩坑|避坑|pitfall|decision|决策|workaround|fallback)/i;
const NEXT_STEP_RE = /(?:next|TODO|verify|inspect|check|read_file|继续|下一步|待确认|待验证|剩余)/i;

const SIX_ELEMENT_HEADINGS = [
  "## Goal",
  "## Constraints",
  "## Progress",
  "## Decisions & Pitfalls",
  "## Next Steps",
  "## File & Artifact Pointers",
] as const;

export interface CompactionInput {
  droppedMessages: AgentMessage[];
  previousSummary?: string;
  iteration: number;
  signal?: AbortSignal;
}

export type CompactionSummarizer = (input: CompactionInput) => Promise<string> | string;

export interface TransformContextOptions {
  systemPrompt?: string;
  contextWindowTokens?: number;
  compactThreshold?: number;
  keepRecentMessages?: number;
}

export interface TransformContextAsyncOptions extends TransformContextOptions {
  compactor?: CompactionSummarizer;
  observationMasking?: ObservationMaskingConfig;
  onTrace?: (event: CompactionTraceEvent) => void;
  signal?: AbortSignal;
}

export interface TransformContextResult {
  messages: AgentMessage[];
  compacted: boolean;
  droppedCount: number;
  estimatedTokensBefore: number;
  summary: string;
  mode?: "preemptive-swap" | "standard" | "observation-masking";
  compactionMode?: CompactionMode;
  waitMs?: number;
  compactionStallMs?: number;
  prewarmTriggered?: boolean;
  maskedCount?: number;
  maskedToolCallIds?: string[];
}

export interface MaskStaleToolResultsOptions {
  systemPrompt?: string;
  contextWindowTokens?: number;
  triggerRatio?: number;
  keepRecentToolResults?: number;
  minCharsToMask?: number;
  force?: boolean;
}

export interface MaskStaleToolResultsResult {
  messages: AgentMessage[];
  masked: boolean;
  maskedCount: number;
  maskedToolCallIds: string[];
  estimatedTokensBefore: number;
  estimatedTokensAfter: number;
}

// 默认零成本结构化摘要（保留同步 transformContext 原有格式，确保 v1 单测与默认行为 100% 兼容）
function summarizeBlock(messages: AgentMessage[]): string {
  const goal = (messages.find((m) => m.role === "user" && !m.synthetic)?.content ?? "").replace(/<runtime_metadata>[\s\S]*?<\/runtime_metadata>/g, "").trim().slice(0, 300) || "(see recent messages)";
  const findings = messages.filter((m) => m.role === "assistant" && m.content).map((m) => `- ${m.content!.replace(/\s+/g, " ").trim().slice(0, 180)}`).slice(-6);
  const pointers = new Set<string>();
  for (const m of messages) if (m.content) for (const hit of m.content.matchAll(PATH_RE)) if (hit[1]) pointers.add(hit[1]);
  return `<compacted_context dropped_messages="${messages.length}">\n\n## Goal\n${goal}\n\n## Key Conclusions\n${findings.length ? findings.join("\n") : "- No assistant summary yet."}\n\n## File Pointers\n${pointers.size ? [...pointers].slice(0, 15).map((p) => `- ${p}`).join("\n") : "- None"}\n\n</compacted_context>`;
}

// 解析旧块中已有的 <compacted_context iteration="N"> 摘要，剥离外壳只留新增 deltaMessages，防止多轮连续压缩嵌套标签或丢失合并后的真实用户指令
function extractPreviousCompaction(droppedMessages: AgentMessage[]): { previousSummary?: string; iteration: number; deltaMessages: AgentMessage[] } {
  let previousSummary: string | undefined;
  let prevIteration = 0;
  const deltaMessages: AgentMessage[] = [];
  for (const msg of droppedMessages) {
    if (!msg.content || !msg.content.includes("<compacted_context")) { deltaMessages.push(msg); continue; }
    let matched = false;
    const remainder = msg.content.replace(COMPACTED_TAG_RE, (_full, attrs: string, inner: string) => {
      matched = true;
      const iterHit = /\biteration="(\d+)"/.exec(attrs);
      const parsedIter = iterHit?.[1] ? Number.parseInt(iterHit[1], 10) : 1;
      prevIteration = Math.max(prevIteration, Number.isFinite(parsedIter) && parsedIter > 0 ? parsedIter : 1);
      previousSummary = inner.trim();
      return "";
    }).trim();
    if (!matched) deltaMessages.push(msg);
    else if (remainder) deltaMessages.push({ ...msg, synthetic: undefined, content: remainder });
  }
  return { previousSummary, iteration: previousSummary !== undefined ? prevIteration + 1 : 1, deltaMessages };
}

function stripOuterCompactedTags(text: string): string {
  let out = text.trim();
  while (/^<compacted_context\b[^>]*>/i.test(out) && /<\/compacted_context>$/i.test(out)) {
    out = out.replace(/^<compacted_context\b[^>]*>/i, "").replace(/<\/compacted_context>$/i, "").trim();
  }
  return out;
}

function wrapCompactedContext(mode: "llm-iterative" | "deterministic-fallback" | "custom", iteration: number, droppedCount: number, body: string): string {
  return `<compacted_context mode="${mode}" iteration="${iteration}" dropped_messages="${droppedCount}">\n\n${body.trim()}\n\n</compacted_context>`;
}

function messageTexts(messages: AgentMessage[], previousSummary?: string): string[] {
  const texts: string[] = [];
  if (previousSummary) texts.push(previousSummary);
  for (const m of messages) {
    if (m.content) texts.push(m.content);
    if (m.tool_calls?.length) for (const tc of m.tool_calls) texts.push(tc.arguments);
  }
  return texts;
}

function extractOffloadLogPaths(texts: string[]): string[] {
  const paths = new Set<string>();
  for (const t of texts) for (const hit of t.matchAll(OFFLOAD_LOG_RE)) if (hit[1]) paths.add(hit[1]);
  return [...paths];
}

function extractFilePointers(texts: string[]): string[] {
  const paths = new Set<string>();
  for (const t of texts) {
    for (const hit of t.matchAll(FILE_POINTER_RE)) {
      const cleaned = hit[1]?.replace(/[.,;:!?)]+$/, "");
      if (cleaned && !cleaned.includes("://")) paths.add(cleaned);
    }
  }
  return [...paths];
}

function dedupePush(target: string[], item: string, limit: number): void {
  const norm = item.replace(/\s+/g, " ").trim();
  if (!norm || target.length >= limit) return;
  const lower = norm.toLowerCase();
  if (!target.some((x) => x.toLowerCase() === lower)) target.push(norm);
}

function splitCandidateSegments(text: string): string[] {
  const stripped = text.replace(/<runtime_metadata>[\s\S]*?<\/runtime_metadata>/g, "");
  const out: string[] = [];
  for (const rawLine of stripped.split("\n")) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.length <= 220) { out.push(line); continue; }
    for (const seg of line.split(/(?<=[。；;!?])\s*|(?<=\.)\s+/)) if (seg.trim()) out.push(seg.trim());
  }
  return out;
}

// 解析上一轮 6 要素 Markdown 区块，供增量压缩在确定性兜底路径下无损继承 Goal/Constraints/Pitfalls/Pointers
function parseSixElementSections(md?: string): Record<(typeof SIX_ELEMENT_HEADINGS)[number], string[]> {
  const sections: Record<(typeof SIX_ELEMENT_HEADINGS)[number], string[]> = {
    "## Goal": [], "## Constraints": [], "## Progress": [],
    "## Decisions & Pitfalls": [], "## Next Steps": [], "## File & Artifact Pointers": [],
  };
  if (!md) return sections;
  let current: (typeof SIX_ELEMENT_HEADINGS)[number] | undefined;
  for (const raw of md.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const matchedHeading = SIX_ELEMENT_HEADINGS.find((h) => new RegExp(`^${h.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:?$`, "i").test(line));
    if (matchedHeading) { current = matchedHeading; continue; }
    if (line.startsWith("## ")) { current = undefined; continue; }
    if (!current) continue;
    const item = line.replace(/^[-*]\s+/, "").trim();
    if (!item || /^(?:none\.?|none explicitly stated\.?|none recorded\.?|\(see recent messages\))$/i.test(item)) continue;
    sections[current].push(item);
  }
  return sections;
}

// 确定性 6 要素兜底摘要器：零网络、零外部依赖，既可单独作为低成本策略，也在压缩 LLM 故障/超时/格式缺失时无缝接管
export function deterministicSixElementSummarize(input: CompactionInput): string {
  const normalized = input.previousSummary === undefined && input.droppedMessages.some((m) => m.content?.includes("<compacted_context"))
    ? extractPreviousCompaction(input.droppedMessages)
    : { previousSummary: input.previousSummary, deltaMessages: input.droppedMessages };
  const prev = parseSixElementSections(normalized.previousSummary);
  const delta = normalized.deltaMessages;

  const firstUserGoal = (delta.find((m) => m.role === "user" && !m.synthetic)?.content ?? "")
    .replace(/<runtime_metadata>[\s\S]*?<\/runtime_metadata>/g, "").replace(/\s+/g, " ").trim().slice(0, 300);
  const goal = prev["## Goal"].join(" ").trim() || firstUserGoal || "(see recent messages)";

  const constraints: string[] = [];
  for (const c of prev["## Constraints"]) dedupePush(constraints, c, 12);
  for (const m of delta) {
    if (!m.content) continue;
    for (const seg of splitCandidateSegments(m.content)) {
      if (CONSTRAINT_RE.test(seg)) dedupePush(constraints, seg.replace(/^[-*•\d.)\s]+/, "").slice(0, 200), 12);
    }
  }

  const progress: string[] = [];
  for (const p of prev["## Progress"]) dedupePush(progress, p, 16);
  for (const m of delta) {
    if (m.role !== "assistant") continue;
    if (m.content?.trim()) dedupePush(progress, m.content.replace(/\s+/g, " ").trim().slice(0, 180), 16);
    if (m.tool_calls?.length) dedupePush(progress, `Invoked tools: ${m.tool_calls.map((c) => c.name).join(", ")}`, 16);
  }
  const boundedProgress = progress.slice(-8);

  const decisions: string[] = [];
  for (const d of prev["## Decisions & Pitfalls"]) dedupePush(decisions, d, 10);
  for (const m of delta) {
    if (!m.content) continue;
    if (m.role === "tool" && /^(?:Error:|Tool\s+"[^"]+"\s+blocked by PreToolHook:|Skipped due to )/i.test(m.content.trim())) {
      dedupePush(decisions, `${m.name ? `[${m.name}] ` : ""}${m.content.replace(/\s+/g, " ").trim().slice(0, 200)}`, 10);
      continue;
    }
    for (const seg of splitCandidateSegments(m.content)) {
      if (PITFALL_RE.test(seg)) dedupePush(decisions, seg.replace(/^[-*•\d.)\s]+/, "").slice(0, 200), 10);
    }
  }

  const nextSteps: string[] = [];
  for (const m of [...delta].reverse()) {
    if (m.role === "tool" || !m.content) continue;
    for (const seg of splitCandidateSegments(m.content)) {
      if (NEXT_STEP_RE.test(seg)) dedupePush(nextSteps, seg.replace(/^[-*•\d.)\s]+/, "").slice(0, 180), 4);
    }
    if (nextSteps.length >= 2) break;
  }
  if (!nextSteps.length) {
    const latestUser = [...delta].reverse().find((m) => m.role === "user" && !m.synthetic && m.content?.trim());
    if (latestUser?.content) {
      dedupePush(nextSteps, latestUser.content.replace(/<runtime_metadata>[\s\S]*?<\/runtime_metadata>/g, "").replace(/\s+/g, " ").trim().slice(0, 180), 2);
    } else {
      for (const ns of prev["## Next Steps"]) dedupePush(nextSteps, ns, 4);
    }
  }

  // 落盘日志指针（.tmp/tool-outputs/*.log）优先级最高，绝不因路径数上限被截掉
  const allTexts = messageTexts(delta, normalized.previousSummary);
  const pointers: string[] = [];
  for (const p of extractOffloadLogPaths(allTexts)) dedupePush(pointers, p, 30);
  for (const p of prev["## File & Artifact Pointers"]) dedupePush(pointers, p, 30);
  for (const p of extractFilePointers(allTexts)) dedupePush(pointers, p, 30);

  return [
    `## Goal\n${goal}`,
    `## Constraints\n${constraints.length ? constraints.map((c) => `- ${c}`).join("\n") : "- None"}`,
    `## Progress\n${boundedProgress.length ? boundedProgress.map((p) => `- ${p}`).join("\n") : "- No assistant summary yet."}`,
    `## Decisions & Pitfalls\n${decisions.length ? decisions.map((d) => `- ${d}`).join("\n") : "- None"}`,
    `## Next Steps\n${nextSteps.length ? nextSteps.map((n) => `- ${n}`).join("\n") : "- Continue from recent messages."}`,
    `## File & Artifact Pointers\n${pointers.length ? pointers.map((p) => `- ${p}`).join("\n") : "- None"}`,
  ].join("\n\n");
}

function hasSixElementSkeleton(body: string): boolean {
  return SIX_ELEMENT_HEADINGS.every((h) => new RegExp(`^${h.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}:?\\s*$`, "im").test(body));
}

// 指针防丢确定性护栏：即便压缩 LLM 漏写了 .tmp/tool-outputs/*.log 落盘路径，也自动补齐到 ## File & Artifact Pointers 区块下
function ensureOffloadPointers(body: string, requiredPaths: string[]): string {
  const missing = requiredPaths.filter((p) => !body.includes(p));
  if (!missing.length) return body;
  const headingRe = /^##\s+File & Artifact Pointers:?\s*$/im;
  const match = headingRe.exec(body);
  const appendedLines = missing.map((p) => `- ${p}`).join("\n");
  if (!match) return `${body.trimEnd()}\n\n## File & Artifact Pointers\n${appendedLines}`;
  const sectionStart = match.index + match[0].length;
  const nextHeading = /\n##\s+/.exec(body.slice(sectionStart));
  const sectionEnd = nextHeading ? sectionStart + nextHeading.index : body.length;
  const sectionBody = body.slice(sectionStart, sectionEnd).trim();
  const cleaned = /^-\s*None\.?$/i.test(sectionBody) ? "" : sectionBody;
  const merged = cleaned ? `${cleaned}\n${appendedLines}` : appendedLines;
  return `${body.slice(0, sectionStart)}\n${merged}${nextHeading ? `\n${body.slice(sectionEnd)}` : body.slice(sectionEnd)}`;
}

// 序列化单条增量消息给压缩 LLM：超长内容采用“留头留尾”截断，确保末尾的 [Output truncated ... offloaded to .tmp/tool-outputs/...] 提示不被切掉
function formatDeltaMessagesForCompactor(messages: AgentMessage[]): string {
  return messages.map((m, idx) => {
    const header = `[#${idx + 1} role=${m.role}${m.name ? ` name=${m.name}` : ""}${m.tool_call_id ? ` tool_call_id=${m.tool_call_id}` : ""}]`;
    const parts: string[] = [];
    if (m.content) {
      const c = m.content.length > 2400 ? `${m.content.slice(0, 1500)}\n...[middle omitted]...\n${m.content.slice(-800)}` : m.content;
      parts.push(c);
    }
    if (m.tool_calls?.length) {
      parts.push(`tool_calls: ${m.tool_calls.map((tc) => `${tc.name}(${tc.arguments.slice(0, 300)})`).join("; ")}`);
    }
    return `${header}\n${parts.join("\n") || "(empty)"}`;
  }).join("\n\n");
}

const DEFAULT_ITERATIVE_COMPACTION_PROMPT = [
  "You are a precision context compaction engine performing 6-Element Iterative Merge for an engineering agent.",
  "Output ONLY the following 6 Markdown H2 sections in exact order (do NOT wrap in <compacted_context> tags):",
  "## Goal",
  "## Constraints",
  "## Progress",
  "## Decisions & Pitfalls",
  "## Next Steps",
  "## File & Artifact Pointers",
  "",
  "Rules:",
  "- If <previous_summary> is provided, perform an INCREMENTAL MERGE rather than restarting from scratch.",
  "- NEVER drop active Constraints (redlines, NEVER/MUST rules, HITL boundaries), Decisions & Pitfalls (errors, blocked tools, bugs), or File & Artifact Pointers (especially .tmp/tool-outputs/*.log paths).",
  "- Fold <delta_messages> into Progress, update Next Steps concisely, and keep the summary factual and compact.",
].join("\n");

// 生产级可插拔 LLM 增量压缩策略工厂：可独立注入低成本模型，带 6 要素骨架校验、落盘指针防丢护栏与故障自动降级
export function createLlmIterativeCompactor(
  provider: LLMProvider,
  opts: { systemPrompt?: string; timeoutMs?: number } = {},
): CompactionSummarizer {
  const systemPrompt = opts.systemPrompt ?? DEFAULT_ITERATIVE_COMPACTION_PROMPT;
  return async (input: CompactionInput): Promise<string> => {
    const normalized = input.previousSummary === undefined && input.droppedMessages.some((m) => m.content?.includes("<compacted_context"))
      ? extractPreviousCompaction(input.droppedMessages)
      : { previousSummary: input.previousSummary, iteration: input.iteration, deltaMessages: input.droppedMessages };
    const iteration = normalized.iteration;
    const delta = normalized.deltaMessages;
    const requiredOffloadPaths = extractOffloadLogPaths(messageTexts(delta, normalized.previousSummary));

    const userPromptParts = [`Compaction Iteration: ${iteration}`];
    if (normalized.previousSummary) {
      userPromptParts.push(`<previous_summary>\n${normalized.previousSummary}\n</previous_summary>`);
    }
    userPromptParts.push(`<delta_messages>\n${formatDeltaMessagesForCompactor(delta)}\n</delta_messages>`);

    const timeout = opts.timeoutMs ? new AbortController() : undefined;
    const timer = timeout ? setTimeout(() => timeout.abort(), opts.timeoutMs) : undefined;
    const signal = timeout && input.signal ? AbortSignal.any([input.signal, timeout.signal]) : timeout?.signal ?? input.signal;

    try {
      const request = provider.complete({
        systemPrompt,
        messages: [{ role: "user", content: userPromptParts.join("\n\n") }],
        tools: [],
        signal,
      });
      const res = await (signal ? withAbort(request, signal) : request);
      const body = stripOuterCompactedTags(res.message.content ?? "");
      if (!body || !hasSixElementSkeleton(body)) {
        throw new Error("Compactor LLM output is empty or missing required 6-element headings");
      }
      const guarded = ensureOffloadPointers(body, requiredOffloadPaths);
      return wrapCompactedContext("llm-iterative", iteration, delta.length, guarded);
    } catch {
      // 故障优雅降级：压缩模型报错/超时/输出残缺时无缝降级为确定性 6 要素摘要，绝不崩溃主循环
      const fallbackBody = deterministicSixElementSummarize({
        droppedMessages: delta,
        previousSummary: normalized.previousSummary,
        iteration,
        signal: input.signal,
      });
      return wrapCompactedContext("deterministic-fallback", iteration, delta.length, fallbackBody);
    } finally {
      clearTimeout(timer);
    }
  };
}

// 共享的 75% 高阈值判定与原子切分点计算：保证同步/异步两个入口遵守完全一致的 KV-Cache 与 tool_call 边界保护不变量
function findCompactionSplit(messages: AgentMessage[], opts: TransformContextOptions): { estimatedTokensBefore: number; split: number } {
  const estimatedTokensBefore = estimateTokens(messages, opts.systemPrompt);
  if (estimatedTokensBefore <= (opts.contextWindowTokens ?? 32_000) * (opts.compactThreshold ?? 0.75) || messages.length <= 1) {
    return { estimatedTokensBefore, split: 0 };
  }
  return { estimatedTokensBefore, split: safeSplit(messages, opts.keepRecentMessages) };
}

function safeSplit(messages: AgentMessage[], keepRecentMessages = 4): number {
  // 边界保护 1：切分点不得落在 role === "tool" 上，否则会拆散 assistant(tool_calls) 与其 tool_result 引发上游 API 400 报错
  let split = Math.max(1, messages.length - keepRecentMessages);
  while (split > 1 && messages[split]?.role === "tool") split--;
  while (split < messages.length && messages[split]?.role === "tool") split++;
  return split < messages.length ? split : 0;
}

// 边界保护 2：若保留尾部首条本身是 user 消息，则与摘要合并为单条 user，避免产生连续两条 user 消息触发严格模型 API 校验报错
function mergeCompactedTail(summary: string, tail: AgentMessage[]): AgentMessage[] {
  return tail[0]?.role === "user"
    ? [{ ...tail[0], synthetic: undefined, content: `${summary}\n\n${tail[0].content ?? ""}` }, ...tail.slice(1)]
    : [{ role: "user", content: summary, synthetic: true }, ...tail];
}

// 75% 高阈值整块压缩（同步默认版）：低于阈值原封不动以最大化复用 KV-Cache（严禁每轮滑动窗口删最老 1 条，否则每轮前缀全部失效）
export function transformContext(messages: AgentMessage[], opts: TransformContextOptions = {}): TransformContextResult {
  const { estimatedTokensBefore, split } = findCompactionSplit(messages, opts);
  if (split === 0) return { messages, compacted: false, droppedCount: 0, estimatedTokensBefore, summary: "" };
  const summary = summarizeBlock(messages.slice(0, split));
  return { messages: mergeCompactedTail(summary, messages.slice(split)), compacted: true, droppedCount: split, estimatedTokensBefore, summary };
}

function buildSafeToolPreview(raw: string, maxChars = 120): string {
  const collapsed = raw.replace(/\s+/g, " ").trim().replace(/"/g, "'");
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(0, maxChars - 3)).trimEnd()}...`;
}

// L1 零成本观察遮蔽（Observation Masking / Tool Result Clearing）：
// 仅替换过期的大体积 tool_result 正文，永不删除消息、永不改写 tool_call_id/name、永不遮蔽 synthetic/HITL 拒绝/短输出，并保留 .tmp 落盘指针与 1 行安全预览
export function maskStaleToolResults(
  messages: AgentMessage[],
  opts: MaskStaleToolResultsOptions = {},
): MaskStaleToolResultsResult {
  const contextWindowTokens = opts.contextWindowTokens ?? 32_000;
  const triggerRatio = opts.triggerRatio ?? 0.60;
  if (!(triggerRatio > 0 && triggerRatio <= 1)) {
    throw new Error("Expected 0 < triggerRatio <= 1");
  }
  const keepRecentToolResults = Math.max(0, Math.floor(opts.keepRecentToolResults ?? 2));
  const minCharsToMask = Math.max(1, Math.floor(opts.minCharsToMask ?? 400));
  const estimatedTokensBefore = estimateTokens(messages, opts.systemPrompt);
  if (!opts.force && estimatedTokensBefore / contextWindowTokens < triggerRatio) {
    return {
      messages,
      masked: false,
      maskedCount: 0,
      maskedToolCallIds: [],
      estimatedTokensBefore,
      estimatedTokensAfter: estimatedTokensBefore,
    };
  }

  const toolIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]!.role === "tool") toolIndices.push(i);
  }
  const eligibleEnd = Math.max(0, toolIndices.length - keepRecentToolResults);
  if (eligibleEnd === 0) {
    return {
      messages,
      masked: false,
      maskedCount: 0,
      maskedToolCallIds: [],
      estimatedTokensBefore,
      estimatedTokensAfter: estimatedTokensBefore,
    };
  }
  const eligible = new Set<number>(toolIndices.slice(0, eligibleEnd));
  const maskedToolCallIds: string[] = [];

  const nextMessages: AgentMessage[] = messages.map((msg, idx) => {
    if (!eligible.has(idx) || msg.role !== "tool") return msg;
    if (msg.synthetic === true) return msg;
    const raw = msg.content;
    if (!raw || raw.length < minCharsToMask) return msg;
    if (raw.startsWith("[masked tool_result:")) return msg;
    if (raw.includes("blocked by PreToolHook")) return msg;

    const toolLabel = msg.name || "tool";
    const rawLen = raw.length;
    const offloadPaths = extractOffloadLogPaths([raw]);
    const replacement = offloadPaths.length > 0
      ? `[masked tool_result: ${toolLabel} (${rawLen} chars cleared; full output offloaded at ${offloadPaths.join(", ")}; use read_file if needed)]`
      : `[masked tool_result: ${toolLabel} (${rawLen} chars cleared to preserve context budget; preview: "${buildSafeToolPreview(raw, 120)}"; re-read if needed)]`;
    if (Buffer.byteLength(replacement, "utf8") >= Buffer.byteLength(raw, "utf8")) return msg;

    maskedToolCallIds.push(msg.tool_call_id ?? `tool_idx_${idx}`);
    return { ...msg, content: replacement };
  });

  if (!maskedToolCallIds.length) {
    return {
      messages,
      masked: false,
      maskedCount: 0,
      maskedToolCallIds: [],
      estimatedTokensBefore,
      estimatedTokensAfter: estimatedTokensBefore,
    };
  }

  const estimatedTokensAfter = estimateTokens(nextMessages, opts.systemPrompt);
  if (estimatedTokensAfter >= estimatedTokensBefore) {
    return {
      messages,
      masked: false,
      maskedCount: 0,
      maskedToolCallIds: [],
      estimatedTokensBefore,
      estimatedTokensAfter: estimatedTokensBefore,
    };
  }

  return {
    messages: nextMessages,
    masked: true,
    maskedCount: maskedToolCallIds.length,
    maskedToolCallIds,
    estimatedTokensBefore,
    estimatedTokensAfter,
  };
}

function formatObservationMaskingSummary(maskedCount: number, before: number, after: number): string {
  return `[observation_masking: masked ${maskedCount} stale tool result(s); tokens ${before} -> ${after}]`;
}

// 异步可插拔整块压缩：复用相同的 75% 门禁、tool 原子对边界保护与相邻 user 合并；支持可选 L1 Observation Masking；未注入 compactor 时零成本回退默认 summarizeBlock
export async function transformContextAsync(messages: AgentMessage[], opts: TransformContextAsyncOptions = {}): Promise<TransformContextResult> {
  const started = performance.now();
  const windowTokens = opts.contextWindowTokens ?? 32_000;
  const compactThreshold = opts.compactThreshold ?? 0.75;
  const initialTokens = estimateTokens(messages, opts.systemPrompt);
  let workingMessages = messages;
  let l1MaskedCount = 0;
  let l1MaskedToolCallIds: string[] = [];

  if (opts.observationMasking?.enabled) {
    const maskTrigger = opts.observationMasking.triggerRatio ?? 0.60;
    const maskRes = maskStaleToolResults(workingMessages, {
      systemPrompt: opts.systemPrompt,
      contextWindowTokens: windowTokens,
      triggerRatio: maskTrigger,
      keepRecentToolResults: opts.observationMasking.keepRecentToolResults,
      minCharsToMask: opts.observationMasking.minCharsToMask,
    });
    if (maskRes.masked) {
      workingMessages = maskRes.messages;
      l1MaskedCount = maskRes.maskedCount;
      l1MaskedToolCallIds = maskRes.maskedToolCallIds;
      if (maskRes.estimatedTokensAfter <= windowTokens * compactThreshold) {
        const compactionStallMs = Math.max(0, Number((performance.now() - started).toFixed(2)));
        opts.onTrace?.({
          phase: "before_call",
          estimatedTokens: initialTokens,
          ratio: Number((initialTokens / windowTokens).toFixed(4)),
          action: "l1_masked",
          postMaskTokens: maskRes.estimatedTokensAfter,
          postMaskRatio: Number((maskRes.estimatedTokensAfter / windowTokens).toFixed(4)),
        });
        return {
          messages: workingMessages,
          compacted: true,
          droppedCount: 0,
          estimatedTokensBefore: initialTokens,
          summary: formatObservationMaskingSummary(l1MaskedCount, initialTokens, maskRes.estimatedTokensAfter),
          mode: "observation-masking",
          compactionMode: "observation_masking",
          waitMs: Math.round(compactionStallMs),
          compactionStallMs,
          prewarmTriggered: false,
          maskedCount: l1MaskedCount,
          maskedToolCallIds: l1MaskedToolCallIds,
        };
      }
    }
  }

  const { estimatedTokensBefore, split } = findCompactionSplit(workingMessages, opts);
  const initialRatio = Number((initialTokens / windowTokens).toFixed(4));
  if (split === 0) {
    if (l1MaskedCount > 0) {
      opts.onTrace?.({
        phase: "before_call",
        estimatedTokens: initialTokens,
        ratio: initialRatio,
        action: "l1_masked",
        postMaskTokens: estimatedTokensBefore,
        postMaskRatio: Number((estimatedTokensBefore / windowTokens).toFixed(4)),
      });
      const compactionStallMs = Math.max(0, Number((performance.now() - started).toFixed(2)));
      return {
        messages: workingMessages,
        compacted: true,
        droppedCount: 0,
        estimatedTokensBefore: initialTokens,
        summary: formatObservationMaskingSummary(l1MaskedCount, initialTokens, estimatedTokensBefore),
        mode: "observation-masking",
        compactionMode: "observation_masking",
        waitMs: Math.round(compactionStallMs),
        compactionStallMs,
        prewarmTriggered: false,
        maskedCount: l1MaskedCount,
        maskedToolCallIds: l1MaskedToolCallIds,
      };
    }
    opts.onTrace?.({
      phase: "before_call",
      estimatedTokens: initialTokens,
      ratio: initialRatio,
      action: "noop",
      skipReason: estimatedTokensBefore <= windowTokens * compactThreshold ? "below_prewarm_ratio" : "no_safe_split",
    });
    return { messages, compacted: false, droppedCount: 0, estimatedTokensBefore: initialTokens, summary: "" };
  }
  const dropped = workingMessages.slice(0, split);
  const tail = workingMessages.slice(split);

  if (!opts.compactor) {
    const summary = summarizeBlock(dropped);
    const compactionStallMs = Math.max(0, Number((performance.now() - started).toFixed(2)));
    opts.onTrace?.({ phase: "before_call", estimatedTokens: initialTokens, ratio: initialRatio, action: "l2_sync_blocking" });
    return {
      messages: mergeCompactedTail(summary, tail),
      compacted: true,
      droppedCount: split,
      estimatedTokensBefore: initialTokens,
      summary,
      mode: "standard",
      compactionMode: "sync_blocking",
      waitMs: Math.round(compactionStallMs),
      compactionStallMs,
      prewarmTriggered: false,
      ...(l1MaskedCount > 0 ? { maskedCount: l1MaskedCount, maskedToolCallIds: l1MaskedToolCallIds } : {}),
    };
  }

  const summary = await summarizePrefix(dropped, opts.compactor, opts.signal);
  if (!summary) {
    if (l1MaskedCount > 0) {
      opts.onTrace?.({
        phase: "before_call",
        estimatedTokens: initialTokens,
        ratio: initialRatio,
        action: "l1_masked",
        postMaskTokens: estimatedTokensBefore,
        postMaskRatio: Number((estimatedTokensBefore / windowTokens).toFixed(4)),
      });
      const compactionStallMs = Math.max(0, Number((performance.now() - started).toFixed(2)));
      return {
        messages: workingMessages,
        compacted: true,
        droppedCount: 0,
        estimatedTokensBefore: initialTokens,
        summary: formatObservationMaskingSummary(l1MaskedCount, initialTokens, estimatedTokensBefore),
        mode: "observation-masking",
        compactionMode: "observation_masking",
        waitMs: Math.round(compactionStallMs),
        compactionStallMs,
        prewarmTriggered: false,
        maskedCount: l1MaskedCount,
        maskedToolCallIds: l1MaskedToolCallIds,
      };
    }
    opts.onTrace?.({ phase: "before_call", estimatedTokens: initialTokens, ratio: initialRatio, action: "noop", skipReason: "no_safe_split" });
    return { messages, compacted: false, droppedCount: 0, estimatedTokensBefore: initialTokens, summary: "" };
  }
  const compactionStallMs = Math.max(0, Number((performance.now() - started).toFixed(2)));
  opts.onTrace?.({ phase: "before_call", estimatedTokens: initialTokens, ratio: initialRatio, action: "l2_sync_blocking" });
  return {
    messages: mergeCompactedTail(summary, tail),
    compacted: true,
    droppedCount: split,
    estimatedTokensBefore: initialTokens,
    summary,
    mode: "standard",
    compactionMode: "sync_blocking",
    waitMs: Math.round(compactionStallMs),
    compactionStallMs,
    prewarmTriggered: false,
    ...(l1MaskedCount > 0 ? { maskedCount: l1MaskedCount, maskedToolCallIds: l1MaskedToolCallIds } : {}),
  };
}

async function summarizePrefix(dropped: AgentMessage[], compactor: CompactionSummarizer, signal?: AbortSignal, guard = false) {
  const { previousSummary, iteration, deltaMessages } = extractPreviousCompaction(dropped);
  // Avoid repeatedly compacting a previous summary with no new delta.
  if (!deltaMessages.length) return undefined;
  const paths = guard ? extractOffloadLogPaths(messageTexts(dropped)) : [];
  const raw = (await compactor({ droppedMessages: deltaMessages, previousSummary, iteration, signal })).trim();
  if (guard && !stripOuterCompactedTags(raw)) return undefined;
  const wrapped = /^(<compacted_context\b[^>]*>)([\s\S]*)(<\/compacted_context>)$/i.exec(raw);
  if (wrapped) return wrapped[1]! + ensureOffloadPointers(wrapped[2]!, paths) + wrapped[3]!;
  const mode = compactor === deterministicSixElementSummarize ? "deterministic-fallback" : "custom";
  return wrapCompactedContext(mode, iteration, deltaMessages.length, ensureOffloadPointers(stripOuterCompactedTags(raw), paths));
}

// A provider/compactor that ignores cancellation must not hold up loop teardown.
// The underlying Promise is observed even after abort, so late rejections are consumed.
export async function withAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) { void work.catch(() => {}); throw signal.reason ?? new Error("Aborted"); }
  let onAbort: () => void = () => {};
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason ?? new Error("Aborted"));
      signal.addEventListener("abort", onAbort, { once: true });
    })]);
  } finally { signal.removeEventListener("abort", onAbort); }
}

interface CompactionDraft {
  controller: AbortController;
  splitIndex: number;
  prefix: string;
  summary: Promise<string | undefined>;
}

function matchesDraft(messages: AgentMessage[], { splitIndex, prefix }: CompactionDraft): boolean {
  return splitIndex < messages.length && messages[splitIndex]?.role !== "tool"
    && JSON.stringify(messages.slice(0, splitIndex)) === prefix;
}

function installSummary(summary: string, tail: AgentMessage[]): AgentMessage[] {
  const merged: AgentMessage[] = [{ role: "user", content: summary, synthetic: true }];
  for (const message of tail) {
    const last = merged[merged.length - 1]!;
    if (last.role === "user" && message.role === "user") {
      merged[merged.length - 1] = { ...message, synthetic: undefined, content: `${last.content ?? ""}\n\n${message.content ?? ""}` };
    } else merged.push(message);
  }
  return merged;
}

type ScheduledResult = TransformContextResult & { mode?: "preemptive-swap" | "standard" | "observation-masking"; waitMs?: number };

/** One loop owns one draft. Appending new turns never invalidates its captured prefix. */
export class PreemptiveCompaction {
  private draft?: CompactionDraft;
  readonly prewarmRatio: number;
  readonly compactRatio: number;
  readonly observationMasking?: ObservationMaskingConfig;
  readonly minDroppableRatio: number;
  readonly prewarmOnToolTurnOnly: boolean;
  readonly fallbackPolicy: "deterministic" | "sync_llm";
  readonly onTrace?: (event: CompactionTraceEvent) => void;

  constructor(config: PreemptiveCompactionConfig) {
    this.prewarmRatio = config.prewarmRatio ?? 0.60;
    this.compactRatio = config.compactRatio ?? 0.75;
    if (!(this.prewarmRatio > 0 && this.prewarmRatio < this.compactRatio && this.compactRatio <= 1)) {
      throw new Error("Expected 0 < prewarmRatio < compactRatio <= 1");
    }
    this.observationMasking = config.observationMasking;
    if (this.observationMasking?.triggerRatio !== undefined && !(this.observationMasking.triggerRatio > 0 && this.observationMasking.triggerRatio <= 1)) {
      throw new Error("Expected 0 < observationMasking.triggerRatio <= 1");
    }
    this.minDroppableRatio = config.minDroppableRatio ?? 0;
    if (!(this.minDroppableRatio >= 0 && this.minDroppableRatio < 1)) {
      throw new Error("Expected 0 <= minDroppableRatio < 1");
    }
    this.prewarmOnToolTurnOnly = config.prewarmOnToolTurnOnly ?? false;
    this.fallbackPolicy = config.fallbackPolicy ?? "deterministic";
    this.onTrace = config.onTrace;
  }

  dispose(): void {
    this.draft?.controller.abort();
    this.draft = undefined;
  }

  private evaluatePrewarmEligibility(messages: AgentMessage[], split: number, estimatedTokensBefore: number): { allowed: boolean; droppableRatio: number; skipReason?: "no_safe_split" | "min_droppable_ratio" } {
    if (!split || estimatedTokensBefore <= 0) return { allowed: false, droppableRatio: 0, skipReason: "no_safe_split" };
    const droppableRatio = Number((estimateTokens(messages.slice(0, split)) / estimatedTokensBefore).toFixed(4));
    if (this.minDroppableRatio > 0 && droppableRatio < this.minDroppableRatio) {
      return { allowed: false, droppableRatio, skipReason: "min_droppable_ratio" };
    }
    return { allowed: true, droppableRatio };
  }

  private emitTrace(opts: TransformContextAsyncOptions, event: CompactionTraceEvent): void {
    (opts.onTrace ?? this.onTrace)?.(event);
  }

  private start(messages: AgentMessage[], splitIndex: number, opts: TransformContextAsyncOptions): CompactionDraft {
    const controller = new AbortController();
    const signal = opts.signal ? AbortSignal.any([opts.signal, controller.signal]) : controller.signal;
    const dropped = messages.slice(0, splitIndex);
    const prefix = JSON.stringify(dropped);
    const snapshot = structuredClone(dropped);
    const work = summarizePrefix(snapshot, opts.compactor ?? deterministicSixElementSummarize, signal, true);
    // Observe failure immediately, even if the loop exits before the high threshold.
    const summary = withAbort(work, signal).catch(() => {
      controller.abort();
      return undefined;
    });
    return { controller, splitIndex, prefix, summary };
  }

  // Invoked by agentLoop right after tool results are pushed on a tool_calls turn (when another LLM turn is guaranteed).
  maybePrewarm(messages: AgentMessage[], opts: TransformContextAsyncOptions): boolean {
    const windowTokens = opts.contextWindowTokens ?? 32_000;
    const estimatedTokensBefore = estimateTokens(messages, opts.systemPrompt);
    const ratio = estimatedTokensBefore / windowTokens;
    const roundedRatio = Number(ratio.toFixed(4));
    if (opts.signal?.aborted) {
      this.dispose();
      this.emitTrace(opts, { phase: "post_tool", estimatedTokens: estimatedTokensBefore, ratio: roundedRatio, action: "l2_prewarm_skipped", skipReason: "aborted" });
      return false;
    }
    if (this.draft && !matchesDraft(messages, this.draft)) this.dispose();
    if (this.draft) {
      this.emitTrace(opts, { phase: "post_tool", estimatedTokens: estimatedTokensBefore, ratio: roundedRatio, action: "l2_prewarm_skipped", skipReason: "draft_exists" });
      return false;
    }
    if (ratio < this.prewarmRatio) {
      this.emitTrace(opts, { phase: "post_tool", estimatedTokens: estimatedTokensBefore, ratio: roundedRatio, action: "l2_prewarm_skipped", skipReason: "below_prewarm_ratio" });
      return false;
    }
    if (ratio >= this.compactRatio) {
      this.emitTrace(opts, { phase: "post_tool", estimatedTokens: estimatedTokensBefore, ratio: roundedRatio, action: "l2_prewarm_skipped", skipReason: "above_compact_ratio" });
      return false;
    }

    // If L1 masking is enabled and will mask stale tool outputs on the upcoming beforeCall(),
    // skip starting an L2 draft on the unmasked prefix (which would immediately be invalidated).
    const maskCfg = opts.observationMasking ?? this.observationMasking;
    if (maskCfg?.enabled) {
      const maskTrigger = maskCfg.triggerRatio ?? 0.60;
      if (ratio >= maskTrigger) {
        const preview = maskStaleToolResults(messages, {
          systemPrompt: opts.systemPrompt,
          contextWindowTokens: windowTokens,
          triggerRatio: maskTrigger,
          keepRecentToolResults: maskCfg.keepRecentToolResults,
          minCharsToMask: maskCfg.minCharsToMask,
        });
        if (preview.masked) {
          this.emitTrace(opts, {
            phase: "post_tool",
            estimatedTokens: estimatedTokensBefore,
            ratio: roundedRatio,
            action: "l2_prewarm_skipped",
            skipReason: "l1_will_mask",
            postMaskTokens: preview.estimatedTokensAfter,
            postMaskRatio: Number((preview.estimatedTokensAfter / windowTokens).toFixed(4)),
          });
          return false;
        }
      }
    }

    const split = safeSplit(messages, opts.keepRecentMessages);
    const check = this.evaluatePrewarmEligibility(messages, split, estimatedTokensBefore);
    if (!check.allowed) {
      this.emitTrace(opts, {
        phase: "post_tool",
        estimatedTokens: estimatedTokensBefore,
        ratio: roundedRatio,
        action: "l2_prewarm_skipped",
        skipReason: check.skipReason,
        droppableRatio: check.droppableRatio,
      });
      return false;
    }
    this.draft = this.start(messages, split, opts);
    this.emitTrace(opts, {
      phase: "post_tool",
      estimatedTokens: estimatedTokensBefore,
      ratio: roundedRatio,
      action: "l2_prewarm_started",
      droppableRatio: check.droppableRatio,
    });
    return true;
  }

  async beforeCall(messages: AgentMessage[], opts: TransformContextAsyncOptions): Promise<ScheduledResult> {
    const windowTokens = opts.contextWindowTokens ?? 32_000;
    const estimatedTokensBefore = estimateTokens(messages, opts.systemPrompt);
    const initialRatio = Number((estimatedTokensBefore / windowTokens).toFixed(4));
    const unchanged: ScheduledResult = { messages, compacted: false, droppedCount: 0, estimatedTokensBefore, summary: "" };
    if (opts.signal?.aborted) {
      this.dispose();
      this.emitTrace(opts, { phase: "before_call", estimatedTokens: estimatedTokensBefore, ratio: initialRatio, action: "noop", skipReason: "aborted" });
      return unchanged;
    }
    if (this.draft && !matchesDraft(messages, this.draft)) this.dispose();

    const started = performance.now();
    let workingMessages = messages;
    let workingTokens = estimatedTokensBefore;
    let ratio = workingTokens / windowTokens;
    let l1MaskedCount = 0;
    let l1MaskedToolCallIds: string[] = [];

    const makeMaskResult = (): ScheduledResult => {
      const compactionStallMs = Math.max(0, Number((performance.now() - started).toFixed(2)));
      return {
        messages: workingMessages,
        compacted: true,
        droppedCount: 0,
        estimatedTokensBefore,
        summary: formatObservationMaskingSummary(l1MaskedCount, estimatedTokensBefore, workingTokens),
        mode: "observation-masking",
        compactionMode: "observation_masking",
        waitMs: Math.round(compactionStallMs),
        compactionStallMs,
        prewarmTriggered: false,
        maskedCount: l1MaskedCount,
        maskedToolCallIds: l1MaskedToolCallIds,
      };
    };

    // Stage L1: Zero-cost deterministic Observation Masking (Tool Result Clearing)
    const maskCfg = opts.observationMasking ?? this.observationMasking;
    if (maskCfg?.enabled) {
      const maskTrigger = maskCfg.triggerRatio ?? 0.60;
      if (ratio >= maskTrigger) {
        const maskRes = maskStaleToolResults(workingMessages, {
          systemPrompt: opts.systemPrompt,
          contextWindowTokens: windowTokens,
          triggerRatio: maskTrigger,
          keepRecentToolResults: maskCfg.keepRecentToolResults,
          minCharsToMask: maskCfg.minCharsToMask,
        });
        if (maskRes.masked) {
          workingMessages = maskRes.messages;
          workingTokens = maskRes.estimatedTokensAfter;
          ratio = workingTokens / windowTokens;
          l1MaskedCount = maskRes.maskedCount;
          l1MaskedToolCallIds = maskRes.maskedToolCallIds;
          if (this.draft && !matchesDraft(workingMessages, this.draft)) this.dispose();
          if (ratio < this.compactRatio) {
            let prewarmStarted = false;
            let droppableRatio: number | undefined;
            if (ratio >= this.prewarmRatio && !this.draft && (!this.prewarmOnToolTurnOnly || workingMessages.at(-1)?.role === "tool")) {
              const split = safeSplit(workingMessages, opts.keepRecentMessages);
              const check = this.evaluatePrewarmEligibility(workingMessages, split, workingTokens);
              droppableRatio = check.droppableRatio;
              if (check.allowed) {
                this.draft = this.start(workingMessages, split, opts);
                prewarmStarted = true;
              }
            }
            this.emitTrace(opts, {
              phase: "before_call",
              estimatedTokens: estimatedTokensBefore,
              ratio: initialRatio,
              action: prewarmStarted ? "l1_masked_and_prewarmed" : "l1_masked",
              postMaskTokens: workingTokens,
              postMaskRatio: Number(ratio.toFixed(4)),
              ...(droppableRatio !== undefined ? { droppableRatio } : {}),
            });
            return makeMaskResult();
          }
        }
      }
    }

    // Stage L2: Pre-emptive Background Compaction & Atomic Swap
    if (ratio < this.prewarmRatio) {
      this.emitTrace(opts, { phase: "before_call", estimatedTokens: estimatedTokensBefore, ratio: initialRatio, action: "noop", skipReason: "below_prewarm_ratio" });
      return unchanged;
    }

    const prewarmed = !!this.draft;
    if (ratio < this.compactRatio) {
      if (this.draft) {
        this.emitTrace(opts, { phase: "before_call", estimatedTokens: estimatedTokensBefore, ratio: initialRatio, action: "noop", skipReason: "draft_exists" });
      } else if (this.prewarmOnToolTurnOnly) {
        this.emitTrace(opts, { phase: "before_call", estimatedTokens: estimatedTokensBefore, ratio: initialRatio, action: "l2_prewarm_skipped", skipReason: "tool_turn_only" });
      } else {
        const split = safeSplit(workingMessages, opts.keepRecentMessages);
        const check = this.evaluatePrewarmEligibility(workingMessages, split, workingTokens);
        if (check.allowed) {
          this.draft = this.start(workingMessages, split, opts);
          this.emitTrace(opts, { phase: "before_call", estimatedTokens: estimatedTokensBefore, ratio: initialRatio, action: "l2_prewarm_started", droppableRatio: check.droppableRatio });
        } else {
          this.emitTrace(opts, { phase: "before_call", estimatedTokens: estimatedTokensBefore, ratio: initialRatio, action: "l2_prewarm_skipped", skipReason: check.skipReason, droppableRatio: check.droppableRatio });
        }
      }
      return unchanged;
    }

    if (!this.draft) {
      const split = safeSplit(workingMessages, opts.keepRecentMessages);
      if (!split) {
        this.emitTrace(opts, {
          phase: "before_call",
          estimatedTokens: estimatedTokensBefore,
          ratio: initialRatio,
          action: l1MaskedCount > 0 ? "l1_masked" : "noop",
          skipReason: "no_safe_split",
          ...(l1MaskedCount > 0 ? { postMaskTokens: workingTokens, postMaskRatio: Number(ratio.toFixed(4)) } : {}),
        });
        return l1MaskedCount > 0 ? makeMaskResult() : unchanged;
      }
      this.draft = this.start(workingMessages, split, opts);
    }

    const draft = this.draft;
    let summary = await draft.summary;
    this.dispose();
    if (opts.signal?.aborted) return unchanged;
    let split = draft.splitIndex;
    let mode: ScheduledResult["mode"] = prewarmed ? "preemptive-swap" : "standard";
    let candidate = summary && matchesDraft(workingMessages, draft) ? installSummary(summary, workingMessages.slice(split)) : undefined;
    // A valid early prefix may leave too much newer history to fit (M2 overshoot), or prewarm may have failed.
    if (!summary || !candidate || (prewarmed && estimateTokens(candidate, opts.systemPrompt) / windowTokens >= this.compactRatio)) {
      mode = "standard";
      split = safeSplit(workingMessages, opts.keepRecentMessages);
      if (!split) return l1MaskedCount > 0 ? makeMaskResult() : unchanged;
      summary = undefined;
      if (prewarmed && this.fallbackPolicy === "sync_llm" && opts.compactor) {
        try {
          const syncWork = summarizePrefix(workingMessages.slice(0, split), opts.compactor, opts.signal, true);
          summary = await (opts.signal ? withAbort(syncWork, opts.signal) : syncWork);
        } catch {
          summary = undefined;
        }
        if (opts.signal?.aborted) return unchanged;
      }
      if (!summary) {
        summary = await summarizePrefix(workingMessages.slice(0, split), deterministicSixElementSummarize, opts.signal, true);
        if (!summary || opts.signal?.aborted) return unchanged;
      }
      candidate = installSummary(summary, workingMessages.slice(split));
    }
    const compactionStallMs = Math.max(0, Number((performance.now() - started).toFixed(2)));
    const waitMs = Math.round(compactionStallMs);
    const compactionMode: CompactionMode = mode === "preemptive-swap" ? "preemptive_swap" : "sync_fallback";
    this.emitTrace(opts, {
      phase: "before_call",
      estimatedTokens: estimatedTokensBefore,
      ratio: initialRatio,
      action: compactionMode === "preemptive_swap" ? "l2_swapped" : "l2_sync_fallback",
      ...(l1MaskedCount > 0 ? { postMaskTokens: workingTokens, postMaskRatio: Number(ratio.toFixed(4)) } : {}),
    });
    return {
      messages: candidate, compacted: true,
      droppedCount: split, estimatedTokensBefore, summary, mode, compactionMode, waitMs, compactionStallMs, prewarmTriggered: prewarmed,
      ...(l1MaskedCount > 0 ? { maskedCount: l1MaskedCount, maskedToolCallIds: l1MaskedToolCallIds } : {}),
    };
  }
}
