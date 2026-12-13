/**
 * Append-only 会话持久化模块（src/session.ts）
 * - 架构位置：Agent Runtime 的状态落盘与断点恢复层，每个会话独占一个 sessions/<id>.jsonl。
 * - 核心不变量 1：只追加、不原地改写历史行（Append-only），崩溃时最多损失当次未完成事件，天然保留完整审计轨迹。
 * - 核心不变量 2：支持按位置切片读取与跨进程恢复消息缓冲及 Turn 1 基线 prefixHash，确保续跑后 KV-Cache 前缀守护不失效。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { AgentMessage, SessionEvent, SessionEventPayload } from "./types.js";

export class SessionStore {
  readonly id: string;
  readonly filePath: string;
  private nextIndex: number;

  constructor(sessionId: string, baseDir = "sessions") {
    // 清洗 sessionId 防止路径穿越（如 "../"），并从已有行数衔接 nextIndex 以支持断点续写而不覆盖旧索引
    this.id = sessionId.replace(/[^A-Za-z0-9_.-]/g, "_") || "default";
    this.filePath = path.join(baseDir, `${this.id}.jsonl`);
    this.nextIndex = this.readAll().length;
  }

  // Append-only 单行 JSONL 落盘：每次写入自带递增 index 与 UTC 时间戳，便于失败定位与离线回放
  append(payload: SessionEventPayload): SessionEvent {
    mkdirSync(path.dirname(this.filePath), { recursive: true });
    const event = { index: this.nextIndex++, ts: new Date().toISOString(), ...payload } as SessionEvent;
    appendFileSync(this.filePath, `${JSON.stringify(event)}\n`, "utf8");
    return event;
  }

  // 按事件位置切片（Slice）：支持前端分页、增量拉取或 Eval 定点抽样，避免反复全量处理历史
  getEvents(fromIndex = 0, toIndex?: number): SessionEvent[] { return this.readAll().slice(fromIndex, toIndex); }

  // 状态重放：遇 message 追加，遇 compaction 检查点则直接用压缩后的整块消息覆盖，保证恢复结果与内存态 100% 一致
  loadMessages(): AgentMessage[] {
    let msgs: AgentMessage[] = [];
    for (const ev of this.readAll()) {
      if (ev.type === "message") msgs.push(ev.message);
      else if (ev.type === "compaction") msgs = [...ev.messages];
    }
    return msgs;
  }

  // 恢复 Turn 1 记录的首条 usage.prefixHash 作为基线，防止进程重启后误改 System Prompt/工具列表却逃过前缀漂移检测
  getBaselinePrefixHash(): string | undefined { return this.readAll().find((e) => e.type === "usage")?.prefixHash; }

  private readAll(): SessionEvent[] {
    if (!existsSync(this.filePath)) return [];
    return readFileSync(this.filePath, "utf8").split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l) as SessionEvent);
  }
}
