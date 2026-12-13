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
import type { AgentMessage, ToolDef, WireToolDef } from "./types.js";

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
function sliceUtf8Bytes(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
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

// 结构化摘要提取：压缩旧块时显式保留目标、关键结论与文件路径指针，确保模型后续仍可通过 read_file 找回细节
function summarizeBlock(messages: AgentMessage[]): string {
  const goal = (messages.find((m) => m.role === "user" && !m.synthetic)?.content ?? "").replace(/<runtime_metadata>[\s\S]*?<\/runtime_metadata>/g, "").trim().slice(0, 300) || "(see recent messages)";
  const findings = messages.filter((m) => m.role === "assistant" && m.content).map((m) => `- ${m.content!.replace(/\s+/g, " ").trim().slice(0, 180)}`).slice(-6);
  const pointers = new Set<string>();
  for (const m of messages) if (m.content) for (const hit of m.content.matchAll(PATH_RE)) if (hit[1]) pointers.add(hit[1]);
  return `<compacted_context dropped_messages="${messages.length}">\n\n## Goal\n${goal}\n\n## Key Conclusions\n${findings.length ? findings.join("\n") : "- No assistant summary yet."}\n\n## File Pointers\n${pointers.size ? [...pointers].slice(0, 15).map((p) => `- ${p}`).join("\n") : "- None"}\n\n</compacted_context>`;
}

// 75% 高阈值整块压缩：低于阈值原封不动以最大化复用 KV-Cache（严禁每轮滑动窗口删最老 1 条，否则每轮前缀全部失效）；超阈值才一次压缩整块历史
export function transformContext(
  messages: AgentMessage[],
  opts: { systemPrompt?: string; contextWindowTokens?: number; compactThreshold?: number; keepRecentMessages?: number } = {},
): { messages: AgentMessage[]; compacted: boolean; droppedCount: number; estimatedTokensBefore: number; summary: string } {
  const estimatedTokensBefore = estimateTokens(messages, opts.systemPrompt);
  if (estimatedTokensBefore <= (opts.contextWindowTokens ?? 32_000) * (opts.compactThreshold ?? 0.75) || messages.length <= 1) {
    return { messages, compacted: false, droppedCount: 0, estimatedTokensBefore, summary: "" };
  }
  // 边界保护 1：切分点不得落在 role === "tool" 上，否则会拆散 assistant(tool_calls) 与其 tool_result 引发上游 API 400 报错
  let split = Math.max(1, messages.length - (opts.keepRecentMessages ?? 4));
  while (split > 1 && messages[split]?.role === "tool") split--;
  while (split < messages.length && messages[split]?.role === "tool") split++;
  if (split <= 0 || split >= messages.length) return { messages, compacted: false, droppedCount: 0, estimatedTokensBefore, summary: "" };

  const summary = summarizeBlock(messages.slice(0, split)), tail = messages.slice(split);
  // 边界保护 2：若保留尾部首条本身是 user 消息，则与摘要合并为单条 user，避免产生连续两条 user 消息触发严格模型 API 校验报错
  const nextMessages: AgentMessage[] = tail[0]?.role === "user"
    ? [{ ...tail[0], synthetic: undefined, content: `${summary}\n\n${tail[0].content ?? ""}` }, ...tail.slice(1)]
    : [{ role: "user", content: summary, synthetic: true }, ...tail];
  return { messages: nextMessages, compacted: true, droppedCount: split, estimatedTokensBefore, summary };
}
