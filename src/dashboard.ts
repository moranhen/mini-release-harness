/**
 * 内置零构建中文双语 Observability + Async HITL 驾驶舱（src/dashboard.ts）
 * - 架构位置：由 src/server.ts 在 GET / 直接下发的自包含单页应用（纯 HTML/CSS/Vanilla JS，零外部 CDN 与前端构建步骤）。
 * - 核心特性：三栏驾驶舱（左侧新/旧会话分层列表 + 中栏业务对话/安全 Markdown/折叠工具卡片/异步 HITL 审批 + 右栏 4 项中文工程指标与独立 SSE 实时流检视器）。
 * - 安全与并发不变量：Markdown 渲染先全量转义原始 HTML 再解析并仅白名单放行 http(s) 链接防 XSS；切换会话立即 closeSse() + targetId 防陈旧响应污染；SSE 回放防抖刷新。
 */

export interface DashboardRenderOptions {
  modeLabel?: string;
}

export function renderDashboardHtml(opts: DashboardRenderOptions = {}): string {
  const modeLabel = (opts.modeLabel ?? "live").replace(/[<>&"']/g, "");
  const modeZh = modeLabel.toLowerCase() === "mock" ? "离线演示 MOCK" : "实时模型 LIVE";
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>mini-release-harness v3 — 发版治理与工程可观测驾驶舱</title>
<style>
  :root {
    --bg: #080d18;
    --surface: #0f172a;
    --surface-2: #151f36;
    --surface-3: #1e293b;
    --surface-hover: #24324a;
    --border: #233148;
    --border-strong: #344766;
    --text: #e2e8f0;
    --text-dim: #94a3b8;
    --text-muted: #64748b;
    --emerald: #10b981;
    --emerald-bg: rgba(16, 185, 129, 0.14);
    --emerald-border: rgba(16, 185, 129, 0.38);
    --amber: #f59e0b;
    --amber-bg: rgba(245, 158, 11, 0.15);
    --amber-border: rgba(245, 158, 11, 0.45);
    --rose: #f43f5e;
    --rose-bg: rgba(244, 63, 94, 0.14);
    --rose-border: rgba(244, 63, 94, 0.42);
    --sky: #38bdf8;
    --sky-bg: rgba(56, 189, 248, 0.13);
    --sky-border: rgba(56, 189, 248, 0.36);
    --violet: #a78bfa;
    --violet-bg: rgba(167, 139, 250, 0.14);
    --violet-border: rgba(167, 139, 250, 0.36);
    --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", monospace;
    --sans: "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    height: 100%;
    background: var(--bg);
    color: var(--text);
    font-family: var(--sans);
    font-size: 13.5px;
    line-height: 1.55;
    -webkit-font-smoothing: antialiased;
  }

  /* 3-Column Cockpit Grid */
  .cockpit {
    display: grid;
    grid-template-columns: 272px minmax(0, 1fr) 364px;
    height: 100vh;
    overflow: hidden;
  }

  /* Buttons & Inputs */
  .input-sm {
    width: 100%;
    min-width: 0;
    background: var(--bg);
    color: var(--text);
    border: 1px solid var(--border-strong);
    border-radius: 8px;
    padding: 7px 10px;
    font-size: 12.5px;
    font-family: var(--sans);
    outline: none;
    transition: border-color 0.14s;
  }
  .input-sm:focus { border-color: var(--sky); }
  .btn {
    cursor: pointer;
    border: 1px solid var(--border-strong);
    background: var(--surface-3);
    color: var(--text);
    border-radius: 8px;
    padding: 7px 12px;
    font-size: 12.5px;
    font-weight: 600;
    font-family: var(--sans);
    transition: background 0.14s, border-color 0.14s, opacity 0.14s, transform 0.08s;
    white-space: nowrap;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 6px;
  }
  .btn:hover:not(:disabled) { background: var(--surface-hover); border-color: #4b6488; }
  .btn:active:not(:disabled) { transform: translateY(0.5px); }
  .btn:disabled { opacity: 0.45; cursor: not-allowed; }
  .btn-primary { background: linear-gradient(135deg, #0284c7, #0369a1); border-color: #38bdf8; color: #fff; }
  .btn-primary:hover:not(:disabled) { background: linear-gradient(135deg, #0369a1, #075985); }
  .btn-steer { background: linear-gradient(135deg, #d97706, #b45309); border-color: var(--amber); color: #fff; }
  .btn-steer:hover:not(:disabled) { background: linear-gradient(135deg, #b45309, #92400e); }
  .btn-approve { background: #059669; border-color: var(--emerald); color: #fff; }
  .btn-approve:hover:not(:disabled) { background: #047857; }
  .btn-deny { background: #be123c; border-color: var(--rose); color: #fff; }
  .btn-deny:hover:not(:disabled) { background: #9f1239; }
  .btn-ghost { background: transparent; border-color: var(--border); color: var(--text-dim); padding: 4px 10px; font-size: 12px; }
  .btn-ghost:hover:not(:disabled) { color: var(--text); border-color: var(--border-strong); background: rgba(148, 163, 184, 0.08); }
  .mono { font-family: var(--mono); }

  /* Pills & Badges */
  .pill {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    font-family: var(--mono);
    font-size: 10.5px;
    font-weight: 700;
    padding: 2px 8px;
    border-radius: 999px;
    white-space: nowrap;
  }
  .pill-ok { background: var(--emerald-bg); color: var(--emerald); border: 1px solid var(--emerald-border); }
  .pill-bad { background: var(--rose-bg); color: var(--rose); border: 1px solid var(--rose-border); }
  .pill-warn { background: var(--amber-bg); color: var(--amber); border: 1px solid var(--amber-border); }
  .pill-sky { background: var(--sky-bg); color: var(--sky); border: 1px solid var(--sky-border); }
  .pill-violet { background: var(--violet-bg); color: var(--violet); border: 1px solid var(--violet-border); }
  .pill-muted { background: rgba(148, 163, 184, 0.12); color: var(--text-dim); border: 1px solid var(--border); }

  /* Left Column — Session Sidebar */
  .sidebar {
    background: var(--surface);
    border-right: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    min-height: 0;
  }
  .brand {
    padding: 14px 14px 12px;
    border-bottom: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .brand-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .brand-title {
    font-weight: 700;
    font-size: 14px;
    letter-spacing: -0.01em;
    display: flex;
    align-items: center;
    gap: 8px;
    cursor: pointer;
    color: #f8fafc;
  }
  .brand-title:hover { color: var(--sky); }
  .brand-dot {
    width: 9px;
    height: 9px;
    border-radius: 50%;
    background: var(--emerald);
    box-shadow: 0 0 8px var(--emerald);
    flex-shrink: 0;
  }
  .brand-sub {
    font-size: 11.5px;
    color: var(--text-muted);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
  }
  .new-session-panel {
    padding: 12px 14px;
    border-bottom: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .btn-new-hero {
    width: 100%;
    padding: 9px 12px;
    font-size: 13px;
  }
  .session-scroll {
    flex: 1;
    overflow-y: auto;
    padding: 10px 10px 14px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .section-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 2px 4px;
    font-size: 11.5px;
    font-weight: 700;
    color: var(--text-dim);
  }
  .count-chip {
    font-family: var(--mono);
    font-size: 10.5px;
    padding: 1px 6px;
    border-radius: 999px;
    background: var(--surface-3);
    color: var(--text-dim);
  }
  .session-group-list {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .session-item {
    padding: 9px 10px;
    border-radius: 9px;
    border: 1px solid var(--border);
    background: var(--surface-2);
    cursor: pointer;
    transition: border-color 0.14s, background 0.14s;
  }
  .session-item:hover { border-color: var(--border-strong); background: #1a2640; }
  .session-item.active {
    border-color: var(--sky);
    background: rgba(56, 189, 248, 0.1);
    box-shadow: inset 3px 0 0 var(--sky);
  }
  .session-item.legacy {
    opacity: 0.84;
    border-style: dashed;
  }
  .session-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
  }
  .session-title {
    font-weight: 600;
    font-size: 12.5px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    color: #f1f5f9;
  }
  .session-meta {
    margin-top: 4px;
    font-family: var(--mono);
    font-size: 10.5px;
    color: var(--text-muted);
    display: flex;
    justify-content: space-between;
    gap: 6px;
  }
  .status-badge {
    font-size: 10.5px;
    font-weight: 700;
    padding: 1px 7px;
    border-radius: 999px;
    flex-shrink: 0;
  }
  .status-idle { background: rgba(148, 163, 184, 0.14); color: var(--text-dim); }
  .status-running { background: var(--sky-bg); color: var(--sky); }
  .status-waiting_hitl { background: var(--amber-bg); color: var(--amber); animation: pulse 1.5s infinite; }
  .status-error { background: var(--rose-bg); color: var(--rose); }
  @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.5; } }

  .legacy-details {
    margin-top: 6px;
    border: 1px solid var(--border);
    border-radius: 9px;
    background: rgba(15, 23, 42, 0.6);
    padding: 6px 8px;
  }
  .legacy-details summary {
    cursor: pointer;
    font-size: 11.5px;
    font-weight: 600;
    color: var(--text-muted);
    list-style: none;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    padding: 3px 2px;
    user-select: none;
  }
  .legacy-details summary::-webkit-details-marker { display: none; }
  .legacy-details summary::before {
    content: "▸";
    font-size: 11px;
    color: var(--text-muted);
    transition: transform 0.14s;
    margin-right: 4px;
  }
  .legacy-details[open] summary::before { content: "▾"; }
  .legacy-details .session-group-list { margin-top: 8px; }
  .empty-sidebar-hint {
    padding: 12px 10px;
    border-radius: 8px;
    border: 1px dashed var(--border);
    color: var(--text-muted);
    font-size: 12px;
    text-align: center;
  }

  /* Center Column — Business / User Conversation View */
  .center-pane {
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
    background: var(--bg);
  }
  .center-header {
    padding: 11px 18px;
    background: var(--surface);
    border-bottom: 1px solid var(--border);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
  }
  .center-title-group {
    display: flex;
    align-items: center;
    gap: 10px;
    min-width: 0;
  }
  .center-title {
    font-weight: 700;
    font-size: 14px;
    color: #f8fafc;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .center-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-shrink: 0;
  }

  /* Toast & Info Banners */
  .toast-bar {
    display: none;
    margin: 10px 18px 0;
    padding: 9px 13px;
    border-radius: 9px;
    font-size: 12.5px;
    font-weight: 500;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .toast-bar.visible { display: flex; }
  .toast-info { background: var(--sky-bg); border: 1px solid var(--sky-border); color: #bae6fd; }
  .toast-ok { background: var(--emerald-bg); border: 1px solid var(--emerald-border); color: #a7f3d0; }
  .toast-warn { background: var(--amber-bg); border: 1px solid var(--amber-border); color: #fde68a; }
  .toast-err { background: var(--rose-bg); border: 1px solid var(--rose-border); color: #fecdd3; }

  .legacy-notice {
    display: none;
    margin: 10px 18px 0;
    padding: 9px 13px;
    border-radius: 9px;
    background: rgba(56, 189, 248, 0.08);
    border: 1px solid rgba(56, 189, 248, 0.3);
    color: #cbd5e1;
    font-size: 12px;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .legacy-notice.visible { display: flex; }

  /* High-Contrast Async HITL Approval Card */
  .hitl-banner {
    margin: 12px 18px 0;
    padding: 14px 16px;
    border-radius: 12px;
    border: 2px solid var(--amber);
    background: linear-gradient(135deg, rgba(245, 158, 11, 0.18), rgba(180, 83, 9, 0.1));
    box-shadow: 0 8px 24px rgba(245, 158, 11, 0.12);
    display: none;
    flex-direction: column;
    gap: 10px;
  }
  .hitl-banner.visible { display: flex; }
  .hitl-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    flex-wrap: wrap;
  }
  .hitl-title {
    font-weight: 800;
    font-size: 14px;
    color: #fde68a;
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .hitl-meta {
    display: flex;
    flex-wrap: wrap;
    gap: 10px;
    font-size: 12.5px;
    color: #fef3c7;
  }
  .hitl-args {
    margin: 0;
    padding: 10px 12px;
    border-radius: 8px;
    background: rgba(8, 13, 24, 0.9);
    border: 1px solid rgba(245, 158, 11, 0.4);
    font-family: var(--mono);
    font-size: 12px;
    color: #f8fafc;
    max-height: 170px;
    overflow: auto;
    white-space: pre-wrap;
    word-break: break-word;
  }
  .hitl-actions {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  .hitl-actions input { flex: 1; min-width: 180px; }

  /* Chat Feed */
  .chat-feed {
    flex: 1;
    overflow-y: auto;
    padding: 18px 20px;
    display: flex;
    flex-direction: column;
    gap: 12px;
  }

  /* Welcome & Quick-Start Guide */
  .welcome-card {
    margin: auto;
    max-width: 720px;
    width: 100%;
    background: var(--surface);
    border: 1px solid var(--border-strong);
    border-radius: 14px;
    padding: 24px 26px;
    box-shadow: 0 12px 32px rgba(0, 0, 0, 0.28);
  }
  .welcome-kicker {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    font-size: 11.5px;
    font-weight: 700;
    color: var(--sky);
    background: var(--sky-bg);
    border: 1px solid var(--sky-border);
    padding: 3px 10px;
    border-radius: 999px;
    margin-bottom: 10px;
  }
  .welcome-card h1 {
    margin: 0 0 8px;
    font-size: 20px;
    color: #f8fafc;
    letter-spacing: -0.01em;
  }
  .welcome-lead {
    margin: 0 0 16px;
    color: var(--text-dim);
    font-size: 13.5px;
  }
  .welcome-points {
    margin: 0 0 20px;
    padding: 0;
    list-style: none;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .welcome-points li {
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 10px 13px;
    font-size: 13px;
    color: var(--text);
  }
  .welcome-points strong { color: #f8fafc; }
  .welcome-demo-grid {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 10px;
  }
  .demo-hero-btn {
    text-align: left;
    cursor: pointer;
    background: var(--surface-2);
    border: 1px solid var(--border-strong);
    border-radius: 10px;
    padding: 12px 13px;
    color: var(--text);
    font-family: var(--sans);
    display: flex;
    flex-direction: column;
    gap: 5px;
    transition: border-color 0.14s, background 0.14s, transform 0.1s;
  }
  .demo-hero-btn:hover {
    border-color: var(--sky);
    background: rgba(56, 189, 248, 0.09);
    transform: translateY(-1px);
  }
  .demo-hero-title { font-weight: 700; font-size: 13px; color: #f8fafc; }
  .demo-hero-desc { font-size: 11.5px; color: var(--text-dim); line-height: 1.45; }

  /* Conversation Messages */
  .msg-bubble {
    border-radius: 12px;
    border: 1px solid var(--border);
    padding: 12px 15px;
    max-width: 100%;
  }
  .msg-user {
    background: rgba(56, 189, 248, 0.08);
    border-color: rgba(56, 189, 248, 0.3);
  }
  .msg-assistant {
    background: var(--surface);
    border-color: var(--border-strong);
  }
  .msg-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    margin-bottom: 6px;
    font-size: 11.5px;
    color: var(--text-muted);
  }
  .msg-author {
    font-weight: 700;
    color: #cbd5e1;
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .msg-user .msg-author { color: var(--sky); }
  .msg-text-plain {
    white-space: pre-wrap;
    word-break: break-word;
    font-size: 13.5px;
    color: #f1f5f9;
  }
  .meta-note {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    margin-top: 8px;
    font-family: var(--mono);
    font-size: 11px;
    padding: 2px 8px;
    border-radius: 6px;
    background: var(--surface-3);
    color: var(--text-dim);
  }

  /* Rendered Markdown Styles */
  .md-body {
    font-size: 13.5px;
    line-height: 1.65;
    color: var(--text);
    word-break: break-word;
  }
  .md-body > *:first-child { margin-top: 0; }
  .md-body > *:last-child { margin-bottom: 0; }
  .md-h1 { font-size: 17px; font-weight: 800; color: #f8fafc; margin: 12px 0 8px; padding-bottom: 5px; border-bottom: 1px solid var(--border); }
  .md-h2 { font-size: 15.5px; font-weight: 700; color: #f8fafc; margin: 12px 0 7px; }
  .md-h3 { font-size: 14px; font-weight: 700; color: #e2e8f0; margin: 10px 0 6px; }
  .md-h4 { font-size: 13.5px; font-weight: 700; color: #cbd5e1; margin: 8px 0 4px; }
  .md-p { margin: 6px 0; }
  .md-list { margin: 6px 0; padding-left: 20px; }
  .md-list li { margin: 3px 0; }
  .md-inline-code {
    font-family: var(--mono);
    font-size: 12px;
    background: rgba(15, 23, 42, 0.9);
    border: 1px solid var(--border-strong);
    color: #7dd3fc;
    padding: 1px 5px;
    border-radius: 5px;
  }
  .md-code-block {
    margin: 8px 0;
    padding: 10px 12px;
    border-radius: 8px;
    background: #060a13;
    border: 1px solid var(--border);
    font-family: var(--mono);
    font-size: 12px;
    color: #cbd5e1;
    overflow-x: auto;
    line-height: 1.5;
  }
  .md-quote {
    margin: 8px 0;
    padding: 7px 12px;
    border-left: 3px solid var(--sky);
    background: rgba(56, 189, 248, 0.06);
    border-radius: 0 8px 8px 0;
    color: #cbd5e1;
  }
  .md-hr { border: none; border-top: 1px solid var(--border); margin: 10px 0; }
  .md-table-wrap { margin: 8px 0; overflow-x: auto; border-radius: 8px; border: 1px solid var(--border); }
  .md-table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
  .md-table th, .md-table td { padding: 7px 10px; border-bottom: 1px solid var(--border); text-align: left; vertical-align: top; }
  .md-table th { background: var(--surface-2); color: #f8fafc; font-weight: 700; }
  .md-table tr:last-child td { border-bottom: none; }
  .md-body a { color: var(--sky); text-decoration: underline; text-underline-offset: 2px; }
  .md-body a:hover { color: #7dd3fc; }
  .md-blocked-link { color: var(--text-dim); text-decoration: line-through; }

  /* Collapsible Tool-Call Pill Cards */
  .tool-stack {
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .tool-pill-card {
    border: 1px solid var(--border);
    background: var(--surface);
    border-radius: 9px;
    overflow: hidden;
  }
  .tool-pill-card[open] { border-color: var(--border-strong); }
  .tool-pill-summary {
    cursor: pointer;
    list-style: none;
    padding: 7px 11px;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    font-size: 12px;
    user-select: none;
  }
  .tool-pill-summary::-webkit-details-marker { display: none; }
  .tool-pill-summary:hover { background: rgba(148, 163, 184, 0.05); }
  .tool-pill-left {
    display: flex;
    align-items: center;
    gap: 8px;
    min-width: 0;
    flex-wrap: wrap;
  }
  .tool-caret { color: var(--text-muted); font-size: 11px; }
  .tool-pill-card[open] .tool-caret { transform: rotate(90deg); display: inline-block; }
  .tool-name { font-family: var(--mono); font-weight: 700; color: #e2e8f0; }
  .tool-arg-preview {
    font-family: var(--mono);
    font-size: 11px;
    color: var(--text-muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    max-width: 280px;
  }
  .tool-pill-right {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-shrink: 0;
  }
  .tool-pill-body {
    border-top: 1px solid var(--border);
    padding: 10px 12px;
    background: #070c17;
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .tool-io-label {
    font-size: 11px;
    font-weight: 700;
    color: var(--text-muted);
    margin-bottom: 3px;
  }
  .tool-pre {
    margin: 0;
    padding: 8px 10px;
    border-radius: 7px;
    background: var(--bg);
    border: 1px solid var(--border);
    font-family: var(--mono);
    font-size: 11.5px;
    color: #cbd5e1;
    max-height: 240px;
    overflow: auto;
    white-space: pre-wrap;
    word-break: break-word;
  }

  /* Milestone / Safety Callouts in Chat */
  .callout-card {
    border-radius: 9px;
    padding: 9px 12px;
    font-size: 12.5px;
    border: 1px solid var(--border);
    background: var(--surface);
  }
  .callout-warn { background: rgba(245, 158, 11, 0.08); border-color: var(--amber-border); color: #fde68a; }
  .callout-ok { background: rgba(16, 185, 129, 0.08); border-color: var(--emerald-border); color: #a7f3d0; }
  .callout-err { background: rgba(244, 63, 94, 0.09); border-color: var(--rose-border); color: #fecdd3; }
  .callout-compact summary { cursor: pointer; font-weight: 600; color: #fde68a; }

  /* Bottom Composer */
  .composer-wrap {
    padding: 11px 18px 13px;
    background: var(--surface);
    border-top: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .demo-bar {
    display: flex;
    gap: 7px;
    flex-wrap: wrap;
    align-items: center;
  }
  .demo-chip {
    cursor: pointer;
    font-size: 12px;
    font-weight: 600;
    font-family: var(--sans);
    color: #e2e8f0;
    background: var(--surface-2);
    border: 1px solid var(--border-strong);
    border-radius: 999px;
    padding: 4px 11px;
    transition: border-color 0.14s, background 0.14s, color 0.14s;
  }
  .demo-chip:hover { border-color: var(--sky); background: rgba(56, 189, 248, 0.12); color: #fff; }
  .composer-row {
    display: flex;
    gap: 10px;
    align-items: flex-end;
  }
  .composer-input {
    flex: 1;
    min-height: 44px;
    max-height: 130px;
    resize: vertical;
    background: var(--bg);
    color: var(--text);
    border: 1px solid var(--border-strong);
    border-radius: 9px;
    padding: 10px 12px;
    font-family: var(--sans);
    font-size: 13.5px;
    outline: none;
  }
  .composer-input:focus { border-color: var(--sky); }
  .composer-hint {
    font-size: 11.5px;
    color: var(--text-muted);
    display: flex;
    justify-content: space-between;
    gap: 8px;
  }

  /* Right Column — Engineering Observability & SSE Stream Inspector */
  .obs-pane {
    background: var(--surface);
    border-left: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    min-width: 0;
    min-height: 0;
  }
  .obs-header {
    padding: 12px 14px 10px;
    border-bottom: 1px solid var(--border);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .obs-title { font-weight: 700; font-size: 13.5px; color: #f8fafc; }
  .obs-sub { font-size: 11px; color: var(--text-muted); font-family: var(--mono); }

  .metrics-col {
    padding: 10px 12px;
    display: flex;
    flex-direction: column;
    gap: 8px;
    border-bottom: 1px solid var(--border);
  }
  .m-card {
    background: var(--surface-2);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 9px 11px;
  }
  .m-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
  }
  .m-label { font-size: 12px; font-weight: 700; color: #cbd5e1; }
  .m-main {
    margin-top: 4px;
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: 8px;
  }
  .m-val { font-family: var(--mono); font-size: 16px; font-weight: 800; color: #f8fafc; }
  .m-extra { font-family: var(--mono); font-size: 11px; color: var(--text-dim); text-align: right; }
  .m-desc { margin-top: 3px; font-size: 11px; color: var(--text-muted); }
  .bar-track { height: 4px; background: var(--bg); border-radius: 999px; overflow: hidden; margin-top: 5px; }
  .bar-fill { height: 100%; background: linear-gradient(90deg, #0ea5e9, #10b981); width: 0%; transition: width 0.25s; }
  .safety-grid {
    margin-top: 5px;
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 6px;
  }
  .safety-cell {
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 7px;
    padding: 5px 6px;
    text-align: center;
  }
  .safety-num { font-family: var(--mono); font-size: 14px; font-weight: 800; color: #f8fafc; }
  .safety-lbl { font-size: 10.5px; color: var(--text-muted); }

  /* Dedicated SSE Stream Inspector */
  .sse-inspector {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }
  .sse-head {
    padding: 9px 12px;
    background: #0c1322;
    border-bottom: 1px solid var(--border);
    display: flex;
    flex-direction: column;
    gap: 7px;
  }
  .sse-status-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .sse-conn {
    display: flex;
    align-items: center;
    gap: 7px;
    font-size: 12px;
    font-weight: 600;
    color: var(--text);
    min-width: 0;
  }
  .sse-dot { width: 8px; height: 8px; border-radius: 50%; background: var(--text-muted); flex-shrink: 0; }
  .sse-dot.connected { background: var(--emerald); box-shadow: 0 0 6px var(--emerald); }
  .sse-dot.reconnecting { background: var(--amber); box-shadow: 0 0 6px var(--amber); }
  .sse-ctrl-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .sse-log {
    flex: 1;
    overflow-y: auto;
    padding: 8px 10px;
    display: flex;
    flex-direction: column;
    gap: 5px;
    background: #090f1d;
  }
  .sse-empty {
    margin: auto;
    text-align: center;
    font-size: 12px;
    color: var(--text-muted);
    padding: 16px;
  }
  .sse-row {
    display: flex;
    flex-direction: column;
    gap: 2px;
    padding: 6px 8px;
    border-radius: 7px;
    border: 1px solid var(--border);
    background: var(--surface);
    font-size: 11.5px;
  }
  .sse-row.kind-sys { border-color: var(--sky-border); background: rgba(56, 189, 248, 0.08); }
  .sse-row.kind-ok { border-color: var(--emerald-border); background: rgba(16, 185, 129, 0.08); }
  .sse-row.kind-warn { border-color: var(--amber-border); background: rgba(245, 158, 11, 0.08); }
  .sse-row.kind-err { border-color: var(--rose-border); background: rgba(244, 63, 94, 0.09); }
  .sse-row-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
  }
  .sse-seq { font-family: var(--mono); font-weight: 700; color: var(--sky); }
  .sse-type-badge {
    font-family: var(--mono);
    font-size: 10.5px;
    padding: 1px 6px;
    border-radius: 5px;
    background: var(--surface-3);
    color: #cbd5e1;
  }
  .sse-time { font-family: var(--mono); font-size: 10.5px; color: var(--text-muted); }
  .sse-summary {
    font-family: var(--mono);
    font-size: 11px;
    color: var(--text-dim);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  @media (max-width: 1220px) {
    .cockpit { grid-template-columns: 236px minmax(0, 1fr) 316px; }
    .welcome-demo-grid { grid-template-columns: 1fr; }
  }
  @media (max-width: 920px) {
    .cockpit { grid-template-columns: 1fr; height: auto; overflow: visible; }
    .sidebar, .obs-pane { border: none; border-bottom: 1px solid var(--border); }
    .center-pane { min-height: 70vh; }
  }
</style>
</head>
<body>
<div class="cockpit">
  <!-- 左栏：会话列表 -->
  <aside class="sidebar">
    <div class="brand">
      <div class="brand-top">
        <div class="brand-title" id="brandHome" title="返回欢迎引导页"><span class="brand-dot"></span>mini-release-harness</div>
        <span class="pill pill-sky" id="modeBadge">${modeLabel}</span>
      </div>
      <div class="brand-sub">
        <span>v3 治理驾驶舱 · ${modeZh}</span>
      </div>
    </div>

    <div class="new-session-panel">
      <input class="input-sm" id="newSessionTitle" placeholder="输入会话名称（可选）" maxlength="64">
      <button class="btn btn-primary btn-new-hero" id="btnNewSession">+ 新建演示会话</button>
    </div>

    <div class="session-scroll">
      <div class="section-head">
        <span>当前新会话</span>
        <span class="count-chip" id="currentCount">0</span>
      </div>
      <div class="session-group-list" id="currentSessionList"></div>

      <details class="legacy-details" id="legacySessionsDetails" style="display:none;">
        <summary>
          <span>历史会话（旧前缀基线，仅供查看）</span>
          <span class="count-chip" id="legacyCount">0</span>
        </summary>
        <div class="session-group-list" id="legacySessionList"></div>
      </details>
    </div>
  </aside>

  <!-- 中栏：清爽对话主视图（业务 / 用户视角） -->
  <main class="center-pane">
    <header class="center-header">
      <div class="center-title-group">
        <span class="center-title" id="centerTitle">欢迎使用 · 交互式发版治理驾驶舱</span>
        <span class="status-badge status-idle" id="headerStatusBadge" style="display:none;">空闲</span>
        <span class="pill pill-muted" id="activeSessionLabel" style="display:none;"></span>
      </div>
      <div class="center-actions">
        <button class="btn btn-ghost" id="btnShowWelcome" style="display:none;">返回引导页</button>
        <button class="btn btn-deny" id="btnAbort" style="padding:5px 11px;font-size:12px;" disabled>中止运行 (Abort)</button>
      </div>
    </header>

    <div class="toast-bar" id="toastBar" role="status" aria-live="polite">
      <span id="toastText"></span>
      <button class="btn btn-ghost" id="btnCloseToast" style="padding:2px 7px;font-size:11px;">关闭</button>
    </div>

    <div class="legacy-notice" id="legacyNotice">
      <span>当前正在查看<strong>历史旧基线会话</strong>（前缀哈希与当前服务配置不同，仅供审计回看；如需运行最新演示，请点击左侧「+ 新建演示会话」）。</span>
    </div>

    <!-- 高对比度异步 HITL 审批卡片 -->
    <section class="hitl-banner" id="hitlBanner" aria-live="assertive">
      <div class="hitl-head">
        <div class="hitl-title">
          <span>⚠️ 高危写操作拦截 — 已挂起等待人工审批</span>
          <span class="pill pill-warn">ASYNC HITL APPROVAL REQUIRED</span>
        </div>
        <span class="pill pill-warn" id="hitlCountdown">超时自动拒绝 (Fail-Closed)</span>
      </div>
      <div class="hitl-meta">
        <span>工具名称：<strong class="mono" id="hitlToolName"></strong></span>
        <span>审批编号：<span class="mono" id="hitlApprovalId"></span></span>
      </div>
      <div style="font-size:12.5px;color:#fde68a;" id="hitlReason"></div>
      <pre class="hitl-args" id="hitlArgs"></pre>
      <div class="hitl-actions">
        <input class="input-sm" id="hitlComment" placeholder="可选：输入审批意见或拒绝理由...">
        <button class="btn btn-approve" id="btnHitlApprove">批准执行 (Approve)</button>
        <button class="btn btn-deny" id="btnHitlDeny">拒绝 (Deny)</button>
      </div>
    </section>

    <!-- 对话主区域 / 首次欢迎引导页 -->
    <section class="chat-feed" id="chatFeed"></section>

    <!-- 底部输入区 + 3 个中文一键演示按钮 -->
    <section class="composer-wrap">
      <div class="demo-bar">
        <span style="font-size:11.5px;color:var(--text-muted);font-weight:600;">一键演示：</span>
        <button class="demo-chip" id="btnDemoWarroom" data-demo="warroom">🚀 演示：发版评估 + 异步 HITL 审批</button>
        <button class="demo-chip" id="btnDemoPr" data-demo="pr">🔍 演示：只读 PR 风险评审</button>
        <button class="demo-chip" id="btnDemoSteer" data-demo="steer">⚡ 演示：运行中插话 (Steering)</button>
      </div>
      <div class="composer-row">
        <textarea class="composer-input" id="composerInput" rows="2" placeholder="点击上方一键演示按钮，或输入发版/PR 评审指令（将自动新建干净会话）..."></textarea>
        <button class="btn btn-primary" id="btnSend" style="height:44px;min-width:128px;">发送</button>
      </div>
      <div class="composer-hint">
        <span id="composerHint">Cmd/Ctrl + Enter 发送 · 运行中发送将自动入队 Steering 插话</span>
        <span class="mono" id="composerModeHint">零构建原生 SSE · Safe Markdown</span>
      </div>
    </section>
  </main>

  <!-- 右栏：专属「工程可观测 & SSE 实时流」面板（工程 / 面试官视角） -->
  <aside class="obs-pane">
    <div class="obs-header">
      <div>
        <div class="obs-title">工程可观测 &amp; SSE 实时流</div>
        <div class="obs-sub">Engineering Observability</div>
      </div>
      <span class="pill pill-muted" id="obsStatusPill">空闲 idle</span>
    </div>

    <!-- 4 张中文工程指标卡 -->
    <section class="metrics-col">
      <div class="m-card">
        <div class="m-top">
          <span class="m-label">前缀守卫 (Prefix SHA-256)</span>
          <span id="driftBadge" class="pill pill-ok">零漂移</span>
        </div>
        <div class="m-main">
          <span class="m-val" id="metricPrefix">—</span>
          <span class="m-extra" id="metricDriftSub">0 次漂移</span>
        </div>
        <div class="m-desc">固定前缀防缓存失效 · Turn 2+ 自动校验静态前缀哈希</div>
      </div>

      <div class="m-card">
        <div class="m-top">
          <span class="m-label">KV-Cache 命中率</span>
          <span class="m-extra" id="metricCacheSub">0 / 0 prompt tok</span>
        </div>
        <div class="m-main">
          <span class="m-val" id="metricCacheRate">0.0%</span>
          <span class="m-extra" id="metricTurnsSub">0 轮对话</span>
        </div>
        <div class="bar-track"><div class="bar-fill" id="cacheBar"></div></div>
        <div class="m-desc">静态工具与 Turn-0 AGENTS.md 复用率越高，延迟与费用越低</div>
      </div>

      <div class="m-card">
        <div class="m-top">
          <span class="m-label">性能与成本 (Turn P95)</span>
          <span class="m-extra" id="metricCost">$0.000000</span>
        </div>
        <div class="m-main">
          <span class="m-val" id="metricP95">0 ms</span>
          <span class="m-extra" id="metricTokens">总计 0 tok</span>
        </div>
        <div class="m-desc">单轮响应 P95 耗时与命中/未命中差异化 Token 费用估算</div>
      </div>

      <div class="m-card">
        <div class="m-top">
          <span class="m-label">风控与上下文</span>
          <span class="m-extra">安全门禁实时计数</span>
        </div>
        <div class="safety-grid">
          <div class="safety-cell">
            <div class="safety-num" id="metricHitlCount">0</div>
            <div class="safety-lbl">HITL 拦截</div>
          </div>
          <div class="safety-cell">
            <div class="safety-num" id="metricBreakerCount">0</div>
            <div class="safety-lbl">3 次熔断</div>
          </div>
          <div class="safety-cell">
            <div class="safety-num" id="metricCompactCount">0</div>
            <div class="safety-lbl">75% 压缩</div>
          </div>
        </div>
        <div class="m-desc">高危写操作审批拦截、死循环熔断器与高阈值整块压缩</div>
      </div>
    </section>

    <!-- 独立 SSE 实时流检视器 -->
    <section class="sse-inspector">
      <div class="sse-head">
        <div class="sse-status-row">
          <div class="sse-conn">
            <span class="sse-dot" id="sseDot"></span>
            <span id="sseStatus">未连接会话</span>
          </div>
          <span class="pill pill-sky" id="sseLastId">Last-Event-ID: #0</span>
        </div>
        <div class="sse-ctrl-row">
          <span style="font-size:11px;color:var(--text-muted);">事件先落盘 JSONL 分配 #seq 再推送</span>
          <button class="btn btn-ghost" id="btnReconnect" disabled>模拟断线续传</button>
        </div>
      </div>
      <div class="sse-log" id="sseStreamLog">
        <div class="sse-empty">选择或新建会话后，这里将实时展示底层 SSE 帧（#seq、事件类型与单行工程摘要），与中间业务对话完全分离。</div>
      </div>
    </section>
  </aside>
</div>

<script>
(() => {
  const DEMO_PROMPTS = {
    warroom: {
      title: "演示：发版评估 + 异步 HITL 审批",
      prompt: "请加载 skills/release-warroom.md，运行 collect_release_context 评估本次发版风险，并为 v0.1.0-rc1 准备发版草稿（release draft）。",
    },
    pr: {
      title: "演示：只读 PR 风险评审",
      prompt: "请加载 skills/pr-review.md，以只读模式评审最新代码变更并给出带文件行号证据的风险报告（PR review）。",
    },
    steer: {
      title: "演示：运行中插话 (Steering)",
      initialPrompt: "请加载 skills/pr-review.md，全面扫描仓库并汇总 PR review 风险清单。",
      steerPrompt: "⚡ 运行中插话 (Steering)：请立即跳过剩余检查，改用 3 条中文要点直接总结最核心的发版风险！",
    },
  };

  const STATUS_LABELS = {
    idle: "空闲 idle",
    running: "运行中 running",
    waiting_hitl: "等待审批 waiting_hitl",
    error: "异常 error",
  };

  const EVENT_LABELS = {
    session_meta: "会话初始化 · session_meta",
    message: "消息事件 · message",
    usage: "Token 用量 · usage",
    turn_metrics: "单轮指标 · turn_metrics",
    phase_route: "证据复核 · phase_route",
    compaction: "整块压缩 · compaction",
    prefix_drift: "前缀漂移 · prefix_drift",
    prefix_rebased: "前缀重建 · prefix_rebased",
    tool_intercepted: "工具拦截 · tool_intercepted",
    circuit_breaker: "3 次熔断 · circuit_breaker",
    hitl_required: "等待审批 · hitl_required",
    hitl_resolved: "审批完成 · hitl_resolved",
    run_completed: "运行结束 · run_completed",
    run_error: "运行异常 · run_error",
  };

  const state = {
    sessions: [],
    currentPrefixHash: null,
    serverWorkspaceRoot: null,
    activeId: null,
    activeDetail: null,
    selectToken: 0,
    sse: null,
    lastSeq: 0,
    seenSeqs: new Set(),
    pendingHitl: [],
    hitlTimer: null,
    refreshTimer: null,
    toastTimer: null,
    reconnectingNotice: false,
    toolCards: new Map(),
    userMsgCount: 0,
  };

  const $ = (id) => document.getElementById(id);

  function esc(s) {
    return String(s ?? "").replace(/[&<>"']/g, (c) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    }[c]));
  }

  // 零依赖 XSS-Safe Markdown 渲染器：
  // 1) 所有原始输入先剥离 NUL 并全量 esc() 转义 & < > " '，彻底阻断 <script>、<img onerror> 等 HTML 注入；
  // 2) 行内代码先占位，链接 URL 排除占位符并严格白名单放行 http:// 与 https://，再将链接整体占位后仅对可见文本跑强调语法，杜绝属性逃逸与 href/target="_blank" 损坏；
  // 3) 支持标题、嵌套粗斜体、行内代码、代码块、无序/有序列表、支持反引号管道符的表格、引用块。
  function formatEmphasis(text) {
    let s = text;
    s = s.replace(/\\*\\*\\*((?:(?!\\*\\*\\*).)+?)\\*\\*\\*/g, "<strong><em>$1</em></strong>");
    s = s.replace(/\\*\\*((?:(?!\\*\\*).)+?)\\*\\*/g, "<strong>$1</strong>");
    s = s.replace(/~~([^~\\n]+?)~~/g, "<del>$1</del>");
    s = s.replace(/(^|[^*])\\*([^\\s*][^*\\n]*?[^\\s*]|[^\\s*])\\*(?!\\*)/g, "$1<em>$2</em>");
    s = s.replace(/(^|[^A-Za-z0-9_])_([^\\s_][^_\\n]*?[^\\s_]|[^\\s_])_(?![A-Za-z0-9_])/g, "$1<em>$2</em>");
    return s;
  }

  function formatInlineMarkdown(escapedText) {
    const codeSlots = [];
    let s = escapedText.replace(/\`([^\`\\n]+)\`/g, (_, code) => {
      const idx = codeSlots.length;
      codeSlots.push('<code class="md-inline-code">' + code + "</code>");
      return "\\u0000CODE" + idx + "\\u0000";
    });

    // 安全链接 [label](url)：排除占位符 \\u0000，仅白名单放行 http:// 与 https://，并将整个标签存入 linkSlots 避免后续强调正则污染 href / target="_blank"
    const linkSlots = [];
    s = s.replace(/\\[([^\\]]+)\\]\\(([^)\\s\\u0000]+)\\)/g, (_, label, rawUrl) => {
      const trimmed = rawUrl.trim();
      const renderedLabel = formatEmphasis(label);
      const idx = linkSlots.length;
      if (/^https?:\\/\\//i.test(trimmed)) {
        linkSlots.push('<a href="' + trimmed + '" target="_blank" rel="noopener noreferrer">' + renderedLabel + "</a>");
      } else {
        linkSlots.push('<span class="md-blocked-link" title="已拦截非 HTTP(S) 链接">' + renderedLabel + "</span>");
      }
      return "\\u0000LINK" + idx + "\\u0000";
    });

    s = formatEmphasis(s);
    s = s.replace(/\\u0000LINK(\\d+)\\u0000/g, (_, idx) => linkSlots[Number(idx)] || "");
    return s.replace(/\\u0000CODE(\\d+)\\u0000/g, (_, idx) => codeSlots[Number(idx)] || "");
  }

  function splitTableCells(line) {
    const trimmed = line.trim().replace(/^\\|/, "").replace(/\\|$/, "");
    const cells = [];
    let cur = "";
    let inCode = false;
    for (let k = 0; k < trimmed.length; k++) {
      const ch = trimmed[k];
      if (ch === "\`") {
        inCode = !inCode;
        cur += ch;
      } else if (ch === "|" && !inCode) {
        cells.push(cur.trim());
        cur = "";
      } else {
        cur += ch;
      }
    }
    cells.push(cur.trim());
    return cells;
  }

  function isTableSeparator(line) {
    const t = line.trim();
    if (!t.includes("-")) return false;
    return /^\\|?(\\s*:?-{3,}:?\\s*\\|)+(\\s*:?-{3,}:?\\s*)\\|?$/.test(t);
  }

  function renderSafeMarkdown(raw) {
    const normalized = String(raw ?? "").replace(/\\u0000/g, "").replace(/\\r\\n?/g, "\\n");
    if (!normalized.trim()) return "";

    // 先全量 HTML 转义，确保任意原始 HTML 标签都无法复活为可执行 DOM
    const escaped = esc(normalized);
    const lines = escaped.split("\\n");
    const out = [];
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];

      if (!line.trim()) {
        i++;
        continue;
      }

      // Fenced code block (triple backtick)
      const fenceMatch = line.match(/^\\s*\`\`\`([a-zA-Z0-9_+-]*)\\s*$/);
      if (fenceMatch) {
        const lang = fenceMatch[1] || "";
        const codeLines = [];
        i++;
        while (i < lines.length && !/^\\s*\`\`\`\\s*$/.test(lines[i])) {
          codeLines.push(lines[i]);
          i++;
        }
        if (i < lines.length) i++;
        const langAttr = lang ? ' data-lang="' + lang + '"' : "";
        out.push('<pre class="md-code-block"><code' + langAttr + ">" + codeLines.join("\\n") + "</code></pre>");
        continue;
      }

      // Headings: # / ## / ### / ####
      const hMatch = line.match(/^(#{1,4})\\s+(.+)$/);
      if (hMatch) {
        const lvl = hMatch[1].length;
        out.push('<h' + lvl + ' class="md-h' + lvl + '">' + formatInlineMarkdown(hMatch[2].trim()) + "</h" + lvl + ">");
        i++;
        continue;
      }

      // Horizontal rule
      if (/^\\s*(---|\\*\\*\\*|___)\\s*$/.test(line)) {
        out.push('<hr class="md-hr">');
        i++;
        continue;
      }

      // Markdown table: header + separator + body rows
      if (line.includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
        const headers = splitTableCells(line);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
          rows.push(splitTableCells(lines[i]));
          i++;
        }
        const thead = "<thead><tr>" + headers.map((h) => "<th>" + formatInlineMarkdown(h) + "</th>").join("") + "</tr></thead>";
        const tbody = "<tbody>" + rows.map((r) => "<tr>" + headers.map((_, idx) => "<td>" + formatInlineMarkdown(r[idx] ?? "") + "</td>").join("") + "</tr>").join("") + "</tbody>";
        out.push('<div class="md-table-wrap"><table class="md-table">' + thead + tbody + "</table></div>");
        continue;
      }

      // Blockquote (escaped ">" is "&gt;")
      if (/^&gt;\\s?/.test(line)) {
        const qLines = [];
        while (i < lines.length && /^&gt;\\s?/.test(lines[i])) {
          qLines.push(formatInlineMarkdown(lines[i].replace(/^&gt;\\s?/, "")));
          i++;
        }
        out.push('<blockquote class="md-quote">' + qLines.join("<br>") + "</blockquote>");
        continue;
      }

      // Unordered list
      if (/^\\s*[-*+]\\s+/.test(line)) {
        const items = [];
        while (i < lines.length && /^\\s*[-*+]\\s+/.test(lines[i])) {
          items.push("<li>" + formatInlineMarkdown(lines[i].replace(/^\\s*[-*+]\\s+/, "")) + "</li>");
          i++;
        }
        out.push('<ul class="md-list">' + items.join("") + "</ul>");
        continue;
      }

      // Ordered list
      if (/^\\s*\\d+\\.\\s+/.test(line)) {
        const items = [];
        while (i < lines.length && /^\\s*\\d+\\.\\s+/.test(lines[i])) {
          items.push("<li>" + formatInlineMarkdown(lines[i].replace(/^\\s*\\d+\\.\\s+/, "")) + "</li>");
          i++;
        }
        out.push('<ol class="md-list">' + items.join("") + "</ol>");
        continue;
      }

      // Paragraph
      const pLines = [];
      while (
        i < lines.length
        && lines[i].trim()
        && !/^\\s*\`\`\`/.test(lines[i])
        && !/^#{1,4}\\s+/.test(lines[i])
        && !/^&gt;\\s?/.test(lines[i])
        && !/^\\s*[-*+]\\s+/.test(lines[i])
        && !/^\\s*\\d+\\.\\s+/.test(lines[i])
        && !/^\\s*(---|\\*\\*\\*|___)\\s*$/.test(lines[i])
        && !(lines[i].includes("|") && i + 1 < lines.length && isTableSeparator(lines[i + 1]))
      ) {
        pLines.push(formatInlineMarkdown(lines[i]));
        i++;
      }
      if (pLines.length) out.push('<p class="md-p">' + pLines.join("<br>") + "</p>");
    }

    return out.join("");
  }

  function isLegacySession(s) {
    if (!s) return false;
    if (s.status === "running" || s.status === "waiting_hitl") return false;
    if ((s.prefixDriftCount || 0) > 0) return true;
    const sameWorkspace = !s.workspaceRoot || !state.serverWorkspaceRoot || s.workspaceRoot === state.serverWorkspaceRoot;
    if (sameWorkspace && state.currentPrefixHash && s.prefixHash && s.prefixHash !== state.currentPrefixHash) return true;
    if (!s.workspaceRoot && !String(s.sessionId || "").startsWith("sess_")) return true;
    return false;
  }

  // 暴露纯函数钩子供自动化单元测试（vm.Script）验证，零运行时副作用
  if (typeof window !== "undefined") {
    window.__harnessDashboard = {
      esc,
      summarizeSseEvent,
      renderSafeMarkdown,
      isLegacySession,
      setCurrentPrefixHash: (h) => { state.currentPrefixHash = h; },
      setServerWorkspaceRoot: (w) => { state.serverWorkspaceRoot = w; },
    };
  }
  if (typeof window !== "undefined" && window.__DASHBOARD_NO_AUTO_INIT__) {
    return;
  }

  async function api(url, opts) {
    const headers = { "Content-Type": "application/json", ...((opts && opts.headers) || {}) };
    const res = await fetch(url, { ...opts, headers });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
    return data;
  }

  function formatPct(ratio) {
    return ((Number(ratio) || 0) * 100).toFixed(1) + "%";
  }

  function statusText(status) {
    return STATUS_LABELS[status] || status || "空闲 idle";
  }

  function showToast(text, kind) {
    const bar = $("toastBar");
    const label = $("toastText");
    if (!bar || !label) return;
    clearTimeout(state.toastTimer);
    bar.className = "toast-bar visible toast-" + (kind || "info");
    label.textContent = text;
    state.toastTimer = setTimeout(() => {
      bar.className = "toast-bar";
    }, 6500);
  }

  function hideToast() {
    clearTimeout(state.toastTimer);
    const bar = $("toastBar");
    if (bar) bar.className = "toast-bar";
  }

  function renderWelcomeView() {
    const feed = $("chatFeed");
    feed.innerHTML = ''
      + '<div class="welcome-card">'
      + '<div class="welcome-kicker">✨ 零重框架（仅 zod） · 原生 HTTP/SSE 多会话运行时</div>'
      + '<h1>mini-release-harness v3 · 发版治理与可观测驾驶舱</h1>'
      + '<p class="welcome-lead">左栏管理会话，中栏聚焦干净的业务对话与人工审批，右栏实时透视 KV-Cache 前缀哈希、P95 延迟与底层 SSE 事件流。</p>'
      + '<ul class="welcome-points">'
      + '<li><strong>1. KV-Cache 前缀零漂移与成本治理：</strong>固定 4 个热层工具 + Turn-0 冻结工作区 <code class="md-inline-code">AGENTS.md</code>，动态元数据仅追加至 <code class="md-inline-code">user</code> 尾部，右侧实时追踪 <code class="md-inline-code">Prefix SHA-256</code> 与缓存命中率。</li>'
      + '<li><strong>2. 异步人工审批 (Async HITL) 与运行时风控：</strong>高危写操作 <code class="md-inline-code">publish_release_draft</code> 自动挂起等待人工批准或拒绝（超时 Fail-Closed）；内置 3 次同类失败熔断器与 &gt;75% 整块摘要压缩。</li>'
      + '<li><strong>3. 原生 SSE 无损断线续传与运行中插话 (Steering)：</strong>所有事件先落盘 JSONL 分配单调 <code class="md-inline-code">#seq</code> 再推送，支持 <code class="md-inline-code">Last-Event-ID</code> 零重复补发，以及运行中实时插话跳过剩余工具。</li>'
      + '</ul>'
      + '<div class="welcome-demo-grid">'
      + '<button class="demo-hero-btn" data-welcome-demo="warroom">'
      + '<span class="demo-hero-title">🚀 演示：发版评估 + 异步 HITL 审批</span>'
      + '<span class="demo-hero-desc">自动新建会话，运行发版风险评估并挂起高危写入，体验批准 / 拒绝门禁。</span>'
      + '</button>'
      + '<button class="demo-hero-btn" data-welcome-demo="pr">'
      + '<span class="demo-hero-title">🔍 演示：只读 PR 风险评审</span>'
      + '<span class="demo-hero-desc">自动新建会话，按需加载冷层 SOP 与并行 Git 上下文，输出带表格的评审报告。</span>'
      + '</button>'
      + '<button class="demo-hero-btn" data-welcome-demo="steer">'
      + '<span class="demo-hero-title">⚡ 演示：运行中插话 (Steering)</span>'
      + '<span class="demo-hero-desc">自动启动任务并在运行中注入插话，直观查看跳过剩余工具与即时转向效果。</span>'
      + '</button>'
      + '</div>'
      + '</div>';

    feed.querySelectorAll("[data-welcome-demo]").forEach((btn) => {
      btn.addEventListener("click", () => {
        runQuickDemo(btn.dataset.welcomeDemo, true);
      });
    });
  }

  function renderSessionCardHtml(s, legacy) {
    const active = s.sessionId === state.activeId ? " active" : "";
    const legacyCls = legacy ? " legacy" : "";
    const rightBadge = legacy
      ? '<span class="pill pill-muted">旧基线</span>'
      : '<span class="status-badge status-' + esc(s.status) + '">' + esc(statusText(s.status)) + "</span>";
    return '<div class="session-item' + active + legacyCls + '" data-id="' + esc(s.sessionId) + '">'
      + '<div class="session-row">'
      + '<span class="session-title" title="' + esc(s.title) + '">' + esc(s.title) + "</span>"
      + rightBadge
      + "</div>"
      + '<div class="session-meta">'
      + "<span>" + esc(s.sessionId.slice(0, 18)) + "</span>"
      + "<span>" + (s.turnCount || 0) + " 轮 · 缓存 " + formatPct(s.kvCacheHitRate) + "</span>"
      + "</div>"
      + "</div>";
  }

  function renderSessions() {
    const currentList = $("currentSessionList");
    const legacyDetails = $("legacySessionsDetails");
    const legacyList = $("legacySessionList");

    const currentSessions = [];
    const legacySessions = [];
    for (const s of state.sessions) {
      if (isLegacySession(s)) legacySessions.push(s);
      else currentSessions.push(s);
    }

    $("currentCount").textContent = String(currentSessions.length);
    $("legacyCount").textContent = String(legacySessions.length);

    if (!currentSessions.length) {
      currentList.innerHTML = '<div class="empty-sidebar-hint">暂无当前新会话。<br>点击上方 <strong>+ 新建演示会话</strong> 或中间一键演示按钮即可开始。</div>';
    } else {
      currentList.innerHTML = currentSessions.map((s) => renderSessionCardHtml(s, false)).join("");
    }

    if (legacySessions.length > 0) {
      legacyDetails.style.display = "";
      legacyList.innerHTML = legacySessions.map((s) => renderSessionCardHtml(s, true)).join("");
    } else {
      legacyDetails.style.display = "none";
      legacyList.innerHTML = "";
    }

    document.querySelectorAll(".session-item").forEach((el) => {
      el.addEventListener("click", () => selectSession(el.dataset.id));
    });
  }

  function renderMetrics(detail) {
    const m = detail && detail.metrics;
    const status = (detail && detail.status) || "idle";

    const shortHash = m && m.prefixHash ? m.prefixHash.slice(0, 14) + "…" : "待首次调用";
    $("metricPrefix").textContent = shortHash;
    $("metricPrefix").title = (m && m.prefixHash) || "";
    const driftCount = (m && m.prefixDriftCount) || 0;
    const driftBadge = $("driftBadge");
    driftBadge.className = driftCount === 0 ? "pill pill-ok" : "pill pill-bad";
    driftBadge.textContent = driftCount === 0 ? "零漂移" : "发生漂移 (" + driftCount + ")";
    $("metricDriftSub").textContent = driftCount === 0 ? "前缀已锁定 · 0 次漂移" : driftCount + " 次前缀漂移";

    const rate = Number((m && m.kvCacheHitRate) || 0);
    $("metricCacheRate").textContent = formatPct(rate);
    $("cacheBar").style.width = Math.min(100, Math.round(rate * 100)) + "%";
    $("metricCacheSub").textContent = ((m && m.cachedTokens) || 0) + " / " + ((m && m.promptTokens) || 0) + " prompt tok";
    $("metricTurnsSub").textContent = ((m && m.turnCount) || 0) + " 轮对话";

    $("metricP95").textContent = ((m && m.p95LatencyMs) || 0) + " ms";
    $("metricTokens").textContent = "总计 " + String((m && m.totalTokens) || 0) + " tok";
    $("metricCost").textContent = (m && m.arbiterUsage && m.arbiterUsage.totalTokens ? "仅 Probe " : "") + "$" + Number((m && m.estimatedCostUsd) || 0).toFixed(6);

    const hitlCount = ((m && m.hitlEvents) || []).filter((e) => e.type === "hitl_required").length;
    $("metricHitlCount").textContent = String(hitlCount);
    $("metricBreakerCount").textContent = String((m && m.circuitBreakerCount) || 0);
    $("metricCompactCount").textContent = String((m && m.compactionCount) || 0);

    const obsPill = $("obsStatusPill");
    obsPill.className = "status-badge status-" + status;
    obsPill.textContent = statusText(status);

    const headerBadge = $("headerStatusBadge");
    const activeLabel = $("activeSessionLabel");
    const btnWelcome = $("btnShowWelcome");
    const btnSend = $("btnSend");
    const btnAbort = $("btnAbort");
    const input = $("composerInput");

    btnAbort.disabled = !(status === "running" || status === "waiting_hitl");

    if (!state.activeId) {
      $("centerTitle").textContent = "欢迎使用 · 交互式发版治理驾驶舱";
      headerBadge.style.display = "none";
      activeLabel.style.display = "none";
      btnWelcome.style.display = "none";
      $("legacyNotice").classList.remove("visible");
      btnSend.disabled = false;
      btnSend.className = "btn btn-primary";
      btnSend.textContent = "发送（新建会话）";
      input.disabled = false;
      input.placeholder = "点击上方一键演示按钮，或输入发版/PR 评审指令（将自动新建干净会话）...";
    } else {
      const summary = state.sessions.find((x) => x.sessionId === state.activeId) || (detail && detail.summary);
      $("centerTitle").textContent = (detail && detail.title) || (summary && summary.title) || state.activeId;
      headerBadge.style.display = "";
      headerBadge.className = "status-badge status-" + status;
      headerBadge.textContent = statusText(status);
      activeLabel.style.display = "";
      activeLabel.textContent = state.activeId;
      btnWelcome.style.display = "";

      if (summary && isLegacySession(summary)) {
        $("legacyNotice").classList.add("visible");
      } else {
        $("legacyNotice").classList.remove("visible");
      }

      if (status === "waiting_hitl") {
        btnSend.disabled = true;
        btnSend.className = "btn btn-primary";
        btnSend.textContent = "等待 HITL 审批";
        input.disabled = true;
        input.placeholder = "请先处理上方的高危操作审批卡片（批准执行或拒绝），再继续发送消息...";
      } else if (status === "running") {
        btnSend.disabled = false;
        btnSend.className = "btn btn-steer";
        btnSend.textContent = "插入 Steering";
        input.disabled = false;
        input.placeholder = "会话运行中 — 输入指令将直接入队 Steering 插话，跳过剩余工具并即时转向...";
      } else {
        btnSend.disabled = false;
        btnSend.className = "btn btn-primary";
        btnSend.textContent = "发送";
        input.disabled = false;
        input.placeholder = "输入代码评审、发版风险评估或生成发版草稿指令...";
      }
    }
  }

  function renderHitlBanner() {
    const banner = $("hitlBanner");
    clearInterval(state.hitlTimer);
    const current = state.pendingHitl[0];
    if (!current) {
      banner.classList.remove("visible");
      return;
    }
    banner.classList.add("visible");
    $("hitlToolName").textContent = current.toolName;
    $("hitlApprovalId").textContent = current.approvalId;
    $("hitlReason").textContent = current.reason || "检测到高危写操作，已按 Fail-Closed 策略挂起等待人工审批。";
    $("hitlArgs").textContent = JSON.stringify(current.args ?? {}, null, 2);
    const updateCountdown = () => {
      if (!current.expiresAt) return;
      const remainMs = Math.max(0, new Date(current.expiresAt).getTime() - Date.now());
      $("hitlCountdown").textContent = "超时自动拒绝 (Fail-Closed) · " + Math.ceil(remainMs / 1000) + "s";
    };
    updateCountdown();
    state.hitlTimer = setInterval(updateCountdown, 1000);
  }

  function appendSseSystemRow(tag, summary, kind) {
    const log = $("sseStreamLog");
    const empty = log.querySelector(".sse-empty");
    if (empty) empty.remove();
    const row = document.createElement("div");
    row.className = "sse-row kind-" + (kind || "sys");
    const now = new Date().toISOString().slice(11, 19);
    row.innerHTML = '<div class="sse-row-top">'
      + '<span class="sse-type-badge">' + esc(tag) + "</span>"
      + '<span class="sse-time">' + esc(now) + "</span>"
      + "</div>"
      + '<div class="sse-summary" title="' + esc(summary) + '">' + esc(summary) + "</div>";
    log.appendChild(row);
    log.scrollTop = log.scrollHeight;
  }

  function summarizeSseEvent(ev) {
    if (ev.type === "session_meta") return "workspace=" + (ev.workspaceRoot || "-") + (ev.title ? " · " + ev.title : "");
    if (ev.type === "message") {
      const m = ev.message || {};
      if (m.role === "user") return "role=user · " + String(m.content || "").replace(/<runtime_metadata>[\\s\\S]*?<\\/runtime_metadata>/g, "").trim().slice(0, 60);
      if (m.role === "assistant") {
        if (m.tool_calls && m.tool_calls.length) return "role=assistant · 调用工具: " + m.tool_calls.map((t) => t.name).join(", ");
        return "role=assistant · 文本回复 (" + String(m.content || "").length + " chars)";
      }
      if (m.role === "tool") return "role=tool · " + (m.name || "") + " (" + String(m.content || "").length + " chars)";
      return "role=" + (m.role || "unknown");
    }
    if (ev.type === "usage") {
      const u = ev.usage || {};
      const rate = u.promptTokens > 0 ? ((u.cachedTokens / u.promptTokens) * 100).toFixed(1) : "0.0";
      return "Turn " + ev.turn + " · prompt=" + (u.promptTokens || 0) + " cached=" + (u.cachedTokens || 0) + " (" + rate + "%)";
    }
    if (ev.type === "turn_metrics") return "Turn " + ev.turn + " · " + ev.latencyMs + "ms · prefix=" + String(ev.prefixHash || "").slice(0, 10);
    if (ev.type === "phase_route") {
      const status = { applied: "已采用", skipped_no_evidence: "无证据，跳过", fallback: "已回退", aborted: "已中止" };
      return ev.probeModel + " → " + ev.arbiterModel + " · " + (status[ev.status] || ev.status)
        + " · " + ev.arbiterLatencyMs + "ms" + (ev.arbiterUsage ? " · " + ev.arbiterUsage.totalTokens + " tok" : "");
    }
    if (ev.type === "compaction") return "折叠 " + ev.droppedCount + " 条消息 · 压缩前≈" + ev.estimatedTokensBefore + " tok";
    if (ev.type === "prefix_drift") return "PREFIX DRIFT ALERT · Turn " + ev.turn + " · " + String(ev.expectedHash || "").slice(0, 8) + " -> " + String(ev.actualHash || "").slice(0, 8);
    if (ev.type === "prefix_rebased") {
      const ver = ev.newMemoryVersion !== undefined ? " · memory v" + (ev.previousMemoryVersion ?? 0) + "->v" + ev.newMemoryVersion : "";
      return "PREFIX REBASED · reason=" + (ev.reason || "unknown") + ver + " · " + String(ev.previousHash || "").slice(0, 8) + " -> " + String(ev.newHash || "").slice(0, 8);
    }
    if (ev.type === "tool_intercepted") return ev.toolName + " 被拦截: " + ev.reason;
    if (ev.type === "circuit_breaker") return ev.toolName + " 连续失败 " + ev.consecutiveFailures + " 次触发熔断";
    if (ev.type === "hitl_required") return ev.toolName + " 挂起等待审批 (" + ev.approvalId + ")";
    if (ev.type === "hitl_resolved") return ev.toolName + " -> " + (ev.approved ? "已批准" : (ev.timedOut ? "超时拒绝" : "已拒绝"));
    if (ev.type === "run_completed") return "stop=" + ev.stopReason + " · turns=" + ev.turns + " · cache=" + formatPct(ev.cacheHitRate);
    if (ev.type === "run_error") return ev.message || "未知运行错误";
    return ev.type;
  }

  function appendSseEventRow(ev) {
    const log = $("sseStreamLog");
    const empty = log.querySelector(".sse-empty");
    if (empty) empty.remove();

    const tsShort = ev.ts ? ev.ts.slice(11, 19) : "";
    let kind = "";
    if (ev.type === "run_completed" || (ev.type === "hitl_resolved" && ev.approved)) kind = " kind-ok";
    else if (ev.type === "hitl_required" || ev.type === "compaction" || ev.type === "prefix_rebased") kind = " kind-warn";
    else if (["prefix_drift", "tool_intercepted", "circuit_breaker", "run_error"].includes(ev.type) || (ev.type === "hitl_resolved" && !ev.approved)) kind = " kind-err";

    const summary = summarizeSseEvent(ev);
    const row = document.createElement("div");
    row.className = "sse-row" + kind;
    row.innerHTML = '<div class="sse-row-top">'
      + '<span><span class="sse-seq">#' + esc(Number(ev.seq) || 0) + '</span> <span class="sse-type-badge">' + esc(EVENT_LABELS[ev.type] || ev.type) + "</span></span>"
      + '<span class="sse-time">' + esc(tsShort) + "</span>"
      + "</div>"
      + '<div class="sse-summary" title="' + esc(summary) + '">' + esc(summary) + "</div>";
    log.appendChild(row);
    log.scrollTop = log.scrollHeight;
  }

  function compactArgPreview(rawArgs) {
    const str = String(rawArgs || "{}").replace(/\\s+/g, " ").trim();
    return str.length > 56 ? str.slice(0, 56) + "…" : str;
  }

  function createToolCallCard(tc, callTsMs) {
    let prettyArgs = tc.arguments || "{}";
    try { prettyArgs = JSON.stringify(JSON.parse(prettyArgs), null, 2); } catch {}

    const details = document.createElement("details");
    details.className = "tool-pill-card";
    details.dataset.tcId = tc.id || "";
    details.innerHTML = ''
      + '<summary class="tool-pill-summary">'
      + '<span class="tool-pill-left">'
      + '<span class="tool-caret">▸</span>'
      + '<span class="tool-name">🔧 ' + esc(tc.name) + "</span>"
      + '<span class="tool-arg-preview">' + esc(compactArgPreview(tc.arguments)) + "</span>"
      + "</span>"
      + '<span class="tool-pill-right">'
      + '<span class="pill pill-violet" data-role="offload-badge" style="display:none;"></span>'
      + '<span class="pill pill-sky" data-role="status-badge">执行中...</span>'
      + "</span>"
      + "</summary>"
      + '<div class="tool-pill-body">'
      + '<div><div class="tool-io-label">调用参数 (Args JSON · ' + esc(tc.id || "") + ')</div><pre class="tool-pre">' + esc(prettyArgs) + "</pre></div>"
      + '<div data-role="result-section" style="display:none;"><div class="tool-io-label">工具返回 (Tool Result)</div><pre class="tool-pre" data-role="result-pre"></pre></div>'
      + "</div>";

    if (tc.id) {
      state.toolCards.set(tc.id, { el: details, callTsMs });
    }
    return details;
  }

  function attachToolResult(msg, resultTsMs) {
    const txt = msg.content || "";
    const offloadMatch = txt.match(/Full output offloaded to ([^\\s\\]]+)/);
    const isSkipped = txt.includes("Skipped due to");
    const isBlocked = txt.includes("blocked by PreToolHook");
    const isError = txt.startsWith("Error:");

    const applyStatus = (cardEl, callTsMs) => {
      const badge = cardEl.querySelector('[data-role="status-badge"]');
      const offloadBadge = cardEl.querySelector('[data-role="offload-badge"]');
      const resSec = cardEl.querySelector('[data-role="result-section"]');
      const resPre = cardEl.querySelector('[data-role="result-pre"]');

      let durSuffix = "";
      if (Number.isFinite(callTsMs) && Number.isFinite(resultTsMs) && resultTsMs >= callTsMs) {
        durSuffix = " · " + (resultTsMs - callTsMs) + "ms";
      }

      if (isSkipped) {
        badge.className = "pill pill-warn";
        badge.textContent = txt.includes("steering") ? "已跳过 (Steering)" : "已跳过";
      } else if (isBlocked) {
        badge.className = "pill pill-bad";
        badge.textContent = "已拦截 (HITL)";
      } else if (isError) {
        badge.className = "pill pill-bad";
        badge.textContent = "执行出错" + durSuffix;
      } else {
        badge.className = "pill pill-ok";
        badge.textContent = "已完成 ✓" + durSuffix;
      }

      if (offloadMatch && offloadBadge) {
        offloadBadge.style.display = "";
        offloadBadge.textContent = "已卸载 Offload: " + offloadMatch[1];
        offloadBadge.title = offloadMatch[1];
      }

      if (resSec && resPre) {
        resSec.style.display = "";
        resPre.textContent = txt;
      }
    };

    const existing = msg.tool_call_id ? state.toolCards.get(msg.tool_call_id) : null;
    if (existing) {
      applyStatus(existing.el, existing.callTsMs);
      return null;
    }

    // 孤立工具结果（如压缩边界后）：仍渲染为默认折叠的紧凑工具卡片
    const standalone = document.createElement("details");
    standalone.className = "tool-pill-card";
    standalone.innerHTML = ''
      + '<summary class="tool-pill-summary">'
      + '<span class="tool-pill-left">'
      + '<span class="tool-caret">▸</span>'
      + '<span class="tool-name">🔧 ' + esc(msg.name || "tool") + "</span>"
      + "</span>"
      + '<span class="tool-pill-right">'
      + '<span class="pill pill-violet" data-role="offload-badge" style="display:none;"></span>'
      + '<span class="pill pill-ok" data-role="status-badge">已完成 ✓</span>'
      + "</span>"
      + "</summary>"
      + '<div class="tool-pill-body">'
      + '<div data-role="result-section"><div class="tool-io-label">工具返回 (Tool Result)</div><pre class="tool-pre" data-role="result-pre"></pre></div>'
      + "</div>";
    applyStatus(standalone, NaN);
    return standalone;
  }

  function appendChatItem(ev) {
    const rendersInChat = ["message", "hitl_required", "hitl_resolved", "compaction", "circuit_breaker", "prefix_drift", "prefix_rebased", "run_error"].includes(ev.type);
    if (!rendersInChat) return;

    const feed = $("chatFeed");
    const welcome = feed.querySelector(".welcome-card");
    if (welcome) welcome.remove();
    const emptyHint = feed.querySelector(".chat-empty-hint");
    if (emptyHint) emptyHint.remove();

    const tsShort = ev.ts ? ev.ts.slice(11, 19) : "";
    const tsMs = ev.ts ? Date.parse(ev.ts) : NaN;

    if (ev.type === "message") {
      const m = ev.message || {};
      if (m.role === "user") {
        state.userMsgCount++;
        const raw = m.content || "";
        const stripped = raw.replace(/<runtime_metadata>[\\s\\S]*?<\\/runtime_metadata>/g, "").trim();
        const hasMeta = raw.includes("<runtime_metadata>");
        const isCompacted = stripped.includes("<compacted_context");
        const isSteer = state.userMsgCount > 1 && !m.synthetic && /steering|插话/i.test(stripped);
        const label = isCompacted ? "📦 压缩摘要上下文 (Compacted)" : (isSteer ? "⚡ 运行中插话 (Steering)" : "👤 用户指令");

        const el = document.createElement("div");
        el.className = "msg-bubble msg-user";
        el.innerHTML = '<div class="msg-head"><span class="msg-author">' + esc(label) + '</span><span class="mono">' + esc(tsShort) + "</span></div>"
          + '<div class="msg-text-plain">' + esc(stripped || raw) + "</div>"
          + (hasMeta ? '<div class="meta-note">已附带动态尾部 &lt;runtime_metadata&gt; · 静态前缀未改动</div>' : "");
        feed.appendChild(el);
      } else if (m.role === "assistant") {
        const hasText = Boolean(m.content && m.content.trim());
        const hasTools = Boolean(m.tool_calls && m.tool_calls.length);
        if (hasText) {
          const el = document.createElement("div");
          el.className = "msg-bubble msg-assistant";
          const author = m.synthetic ? "🛡️ 系统风控回执 (Synthetic)" : "🤖 mini-release-harness";
          el.innerHTML = '<div class="msg-head"><span class="msg-author">' + esc(author) + '</span><span class="mono">' + esc(tsShort) + "</span></div>"
            + '<div class="md-body">' + renderSafeMarkdown(m.content) + "</div>";
          feed.appendChild(el);
        }
        if (hasTools) {
          const stack = document.createElement("div");
          stack.className = "tool-stack";
          for (const tc of m.tool_calls) {
            stack.appendChild(createToolCallCard(tc, tsMs));
          }
          feed.appendChild(stack);
        }
      } else if (m.role === "tool") {
        const standalone = attachToolResult(m, tsMs);
        if (standalone) feed.appendChild(standalone);
      }
    } else if (ev.type === "hitl_required") {
      const el = document.createElement("div");
      el.className = "callout-card callout-warn";
      el.innerHTML = '⚠️ <strong>已触发异步人工审批 (Async HITL)</strong>：高危工具 <code class="md-inline-code">' + esc(ev.toolName) + "</code> 已挂起，请在上方审批卡片中批准或拒绝。";
      feed.appendChild(el);
    } else if (ev.type === "hitl_resolved") {
      const el = document.createElement("div");
      el.className = "callout-card " + (ev.approved ? "callout-ok" : "callout-err");
      const verdict = ev.approved ? "✅ 人工已批准执行" : (ev.timedOut ? "⏱ 超时自动拒绝 (Fail-Closed)" : "⛔ 人工已拒绝执行");
      el.innerHTML = "<strong>" + verdict + '</strong> · <code class="md-inline-code">' + esc(ev.toolName) + "</code> — " + esc(ev.reason || "");
      feed.appendChild(el);
    } else if (ev.type === "compaction") {
      const el = document.createElement("details");
      el.className = "callout-card callout-warn callout-compact";
      el.innerHTML = "<summary>📦 上下文超过 75% 阈值，已执行整块摘要压缩（折叠 " + esc(Number(ev.droppedCount) || 0) + " 条历史消息 · 点击展开摘要）</summary>"
        + '<div class="md-body" style="margin-top:8px;">' + renderSafeMarkdown(ev.summary) + "</div>";
      feed.appendChild(el);
    } else if (ev.type === "circuit_breaker") {
      const el = document.createElement("div");
      el.className = "callout-card callout-err";
      el.innerHTML = '🛑 <strong>3 次同类失败熔断器已触发</strong>：工具 <code class="md-inline-code">' + esc(ev.toolName) + "</code> 连续失败 " + esc(Number(ev.consecutiveFailures) || 0) + " 次，已中止死循环（" + esc(ev.reason || "") + "）。";
      feed.appendChild(el);
    } else if (ev.type === "prefix_drift") {
      const el = document.createElement("div");
      el.className = "callout-card callout-err";
      el.innerHTML = '🚨 <strong>PREFIX DRIFT ALERT (Turn ' + esc(Number(ev.turn) || 0) + ')</strong>：预期 <code class="md-inline-code">' + esc(String(ev.expectedHash || "").slice(0, 12)) + '</code>，实际 <code class="md-inline-code">' + esc(String(ev.actualHash || "").slice(0, 12)) + "</code>。";
      feed.appendChild(el);
    } else if (ev.type === "prefix_rebased") {
      const el = document.createElement("div");
      el.className = "callout-card callout-warn";
      const ver = ev.newMemoryVersion !== undefined ? " · memory v" + esc(ev.previousMemoryVersion ?? 0) + " → v" + esc(ev.newMemoryVersion) : "";
      el.innerHTML = '🔄 <strong>PREFIX REBASED (Turn ' + esc(Number(ev.turn) || 0) + ')</strong> · reason=<code class="md-inline-code">' + esc(ev.reason || "unknown") + "</code>" + ver + ' · <code class="md-inline-code">' + esc(String(ev.previousHash || "").slice(0, 12)) + '</code> → <code class="md-inline-code">' + esc(String(ev.newHash || "").slice(0, 12)) + "</code>";
      feed.appendChild(el);
    } else if (ev.type === "run_error") {
      const el = document.createElement("div");
      el.className = "callout-card callout-err";
      el.innerHTML = "❌ <strong>运行异常：</strong>" + esc(ev.message || "未知错误");
      feed.appendChild(el);
    }

    feed.scrollTop = feed.scrollHeight;
  }

  function handleIncomingEvent(ev) {
    if (state.seenSeqs.has(ev.seq)) return;
    state.seenSeqs.add(ev.seq);
    if (ev.seq > state.lastSeq) {
      state.lastSeq = ev.seq;
      $("sseLastId").textContent = "Last-Event-ID: #" + state.lastSeq;
    }

    // 工程实时流全部进入右栏独立 SSE Inspector；业务对话进入中栏主视图
    appendSseEventRow(ev);
    appendChatItem(ev);

    if (ev.type === "hitl_required") {
      if (!state.pendingHitl.some((h) => h.approvalId === ev.approvalId)) {
        state.pendingHitl.push({
          approvalId: ev.approvalId,
          toolCallId: ev.toolCallId,
          toolName: ev.toolName,
          args: ev.args,
          reason: ev.reason,
          timeoutMs: ev.timeoutMs,
          expiresAt: ev.expiresAt,
        });
      }
      renderHitlBanner();
    } else if (ev.type === "hitl_resolved") {
      state.pendingHitl = state.pendingHitl.filter((h) => h.approvalId !== ev.approvalId);
      renderHitlBanner();
    }

    if (["usage", "turn_metrics", "phase_route", "prefix_drift", "prefix_rebased", "compaction", "circuit_breaker", "hitl_required", "hitl_resolved", "run_completed", "run_error"].includes(ev.type)) {
      scheduleRefresh();
    }
  }

  function closeSse() {
    if (state.sse) {
      state.sse.close();
      state.sse = null;
    }
  }

  function scheduleRefresh() {
    if (state.refreshTimer) clearTimeout(state.refreshTimer);
    state.refreshTimer = setTimeout(() => {
      state.refreshTimer = null;
      refreshActiveDetail();
      refreshSessions();
    }, 100);
  }

  function connectSse(sessionId, fromSeq, isSimulatedReconnect) {
    closeSse();
    const seqNum = Number(fromSeq || 0);
    state.reconnectingNotice = Boolean(isSimulatedReconnect);
    const url = "/api/sessions/" + encodeURIComponent(sessionId) + "/events?lastEventId=" + encodeURIComponent(String(seqNum));
    const es = new EventSource(url);
    state.sse = es;
    $("sseDot").className = "sse-dot reconnecting";
    $("sseStatus").textContent = isSimulatedReconnect ? "断线重连中..." : "SSE 连接中...";
    $("btnReconnect").disabled = false;

    es.onopen = () => {
      if (state.activeId !== sessionId || state.sse !== es) return;
      $("sseDot").className = "sse-dot connected";
      $("sseStatus").textContent = "SSE 已连接";
      if (state.reconnectingNotice) {
        state.reconnectingNotice = false;
        appendSseSystemRow(
          "断线续传确认 · Reconnected",
          "已携带 Last-Event-ID: #" + seqNum + " 无损重连成功，零丢包、零重复继续接收事件！",
          "ok"
        );
        showToast("🔄 SSE 断线续传成功：已携带 Last-Event-ID: #" + seqNum + " 恢复实时流（零重复）", "ok");
      }
    };

    es.onerror = () => {
      if (state.activeId !== sessionId || state.sse !== es) return;
      $("sseDot").className = "sse-dot reconnecting";
      $("sseStatus").textContent = "SSE 重连中 (#" + state.lastSeq + ")...";
    };

    const eventTypes = [
      "session_meta", "message", "usage", "compaction", "prefix_drift", "prefix_rebased",
      "tool_intercepted", "circuit_breaker", "hitl_required", "hitl_resolved",
      "turn_metrics", "phase_route", "run_completed", "run_error",
    ];
    for (const t of eventTypes) {
      es.addEventListener(t, (msg) => {
        if (state.activeId !== sessionId || state.sse !== es) return;
        try {
          handleIncomingEvent(JSON.parse(msg.data));
        } catch {}
      });
    }
  }

  async function refreshHealth() {
    try {
      const health = await api("/api/health");
      if (health && typeof health.currentPrefixHash === "string") {
        state.currentPrefixHash = health.currentPrefixHash;
      }
      if (health && typeof health.workspaceRoot === "string") {
        state.serverWorkspaceRoot = health.workspaceRoot;
      }
    } catch {}
  }

  async function refreshSessions() {
    try {
      const data = await api("/api/sessions");
      state.sessions = data.sessions || [];
      renderSessions();
    } catch {}
  }

  async function refreshActiveDetail(expectedToken) {
    const targetId = state.activeId;
    const token = expectedToken !== undefined ? expectedToken : state.selectToken;
    if (!targetId) return;
    try {
      const detail = await api("/api/sessions/" + encodeURIComponent(targetId));
      if (state.activeId !== targetId || state.selectToken !== token) return;
      state.activeDetail = detail;
      state.pendingHitl = detail.pendingHitl || [];
      renderMetrics(detail);
      renderHitlBanner();
    } catch {}
  }

  function showWelcome() {
    state.selectToken++;
    closeSse();
    if (state.refreshTimer) {
      clearTimeout(state.refreshTimer);
      state.refreshTimer = null;
    }
    state.activeId = null;
    state.activeDetail = null;
    state.lastSeq = 0;
    state.seenSeqs.clear();
    state.pendingHitl = [];
    state.toolCards.clear();
    state.userMsgCount = 0;
    $("sseDot").className = "sse-dot";
    $("sseStatus").textContent = "未连接会话";
    $("sseLastId").textContent = "Last-Event-ID: #0";
    $("btnReconnect").disabled = true;
    $("sseStreamLog").innerHTML = '<div class="sse-empty">选择或新建会话后，这里将实时展示底层 SSE 帧（#seq、事件类型与单行工程摘要），与中间业务对话完全分离。</div>';
    renderHitlBanner();
    renderSessions();
    renderMetrics(null);
    renderWelcomeView();
  }

  async function selectSession(sessionId) {
    const token = ++state.selectToken;
    closeSse();
    if (state.refreshTimer) {
      clearTimeout(state.refreshTimer);
      state.refreshTimer = null;
    }
    state.activeId = sessionId;
    state.activeDetail = null;
    state.lastSeq = 0;
    state.seenSeqs.clear();
    state.pendingHitl = [];
    state.toolCards.clear();
    state.userMsgCount = 0;
    $("chatFeed").innerHTML = '<div style="margin:auto;color:var(--text-muted);font-size:12.5px;">正在加载会话与同步 SSE 历史事件...</div>';
    $("sseStreamLog").innerHTML = "";
    $("sseLastId").textContent = "Last-Event-ID: #0";
    renderHitlBanner();
    renderSessions();
    await refreshActiveDetail(token);
    if (state.activeId !== sessionId || state.selectToken !== token) return;
    if (!(state.activeDetail && state.activeDetail.messages && state.activeDetail.messages.length)) {
      $("chatFeed").innerHTML = '<div class="chat-empty-hint" style="margin:auto;text-align:center;color:var(--text-muted);max-width:420px;">新会话已就绪。<br>在下方输入指令，或直接点击 <strong>一键演示</strong> 按钮体验发版审批、PR 评审或运行中插话。</div>';
    } else {
      $("chatFeed").innerHTML = "";
    }
    connectSse(sessionId, 0, false);
  }

  async function createSession(customTitle) {
    const rawTitle = typeof customTitle === "string" ? customTitle.trim() : $("newSessionTitle").value.trim();
    const created = await api("/api/sessions", {
      method: "POST",
      body: JSON.stringify(rawTitle ? { title: rawTitle } : {}),
    });
    if (typeof customTitle !== "string") $("newSessionTitle").value = "";
    await refreshSessions();
    await selectSession(created.sessionId);
    return created;
  }

  async function postMessageToActive(content) {
    const res = await api("/api/sessions/" + encodeURIComponent(state.activeId) + "/messages", {
      method: "POST",
      body: JSON.stringify({ content }),
    });
    if (res.queued === "steering") {
      $("composerHint").textContent = "⚡ 已插入运行中 Steering 队列！当前工具完成后立即转向。";
      showToast("⚡ 插话已受理（queued: steering）：将跳过剩余工具并即时转向新指令！", "warn");
    } else {
      $("composerHint").textContent = "已异步启动运行（HTTP 202 Accepted），请在右侧观察实时 SSE 流";
    }
    await refreshActiveDetail();
    await refreshSessions();
    return res;
  }

  async function sendMessage() {
    const content = $("composerInput").value.trim();
    if (!content) return;
    const currentSummary = state.sessions.find((s) => s.sessionId === state.activeId);
    try {
      if (!state.activeId || (currentSummary && isLegacySession(currentSummary))) {
        await createSession(content.slice(0, 28));
      }
      $("composerInput").value = "";
      await postMessageToActive(content);
    } catch (err) {
      $("composerHint").textContent = "发送失败：" + err.message;
      showToast("发送失败：" + err.message, "err");
    }
  }

  async function runQuickDemo(demoKey, forceNewSession) {
    const spec = DEMO_PROMPTS[demoKey];
    if (!spec) return;
    const activeStatus = state.activeDetail && state.activeDetail.status;
    const activeSummary = state.sessions.find((s) => s.sessionId === state.activeId);

    try {
      if (demoKey === "steer") {
        // 如果当前会话已在运行中，直接注入 Steering 插话
        if (!forceNewSession && state.activeId && activeStatus === "running") {
          await postMessageToActive(spec.steerPrompt);
          return;
        }
        if (!forceNewSession && state.activeId && activeStatus === "waiting_hitl") {
          showToast("⚠️ 当前会话正等待 HITL 审批，请先批准或拒绝高危卡片，或新建会话再演示插话。", "warn");
          return;
        }
        // 否则自动创建新会话，先发起多工具任务，再在运行中自动注入 Steering 插话
        await createSession(spec.title);
        showToast("⚡ 正在启动新会话并准备在运行中注入 Steering 插话...", "info");
        const targetId = state.activeId;
        await postMessageToActive(spec.initialPrompt);
        setTimeout(async () => {
          if (state.activeId !== targetId) return;
          try {
            await postMessageToActive(spec.steerPrompt);
          } catch (err) {
            showToast("Steering 注入提示：" + err.message, "warn");
          }
        }, 45);
        return;
      }

      if (!forceNewSession && state.activeId && activeStatus === "waiting_hitl") {
        showToast("⚠️ 当前会话正在等待 HITL 审批，已为你自动新建演示会话。", "info");
        await createSession(spec.title);
      } else if (forceNewSession || !state.activeId || activeStatus === "running" || (activeSummary && isLegacySession(activeSummary))) {
        await createSession(spec.title);
      }
      await postMessageToActive(spec.prompt);
    } catch (err) {
      showToast("演示启动失败：" + err.message, "err");
    }
  }

  async function resolveHitl(approved) {
    const current = state.pendingHitl[0];
    if (!current || !state.activeId) return;
    const reason = $("hitlComment").value.trim() || (approved ? "控制台人工批准执行" : "控制台人工拒绝执行");
    $("hitlComment").value = "";
    try {
      await api("/api/sessions/" + encodeURIComponent(state.activeId) + "/hitl/" + encodeURIComponent(current.approvalId), {
        method: "POST",
        body: JSON.stringify({ approved, reason }),
      });
      state.pendingHitl = state.pendingHitl.filter((h) => h.approvalId !== current.approvalId);
      renderHitlBanner();
      showToast(approved ? "✅ 已批准执行高危工具，Agent 将继续完成报告。" : "⛔ 已拒绝高危工具（Fail-Closed），未写入任何文件。", approved ? "ok" : "warn");
      await refreshActiveDetail();
      await refreshSessions();
    } catch (err) {
      showToast("HITL 审批提交失败：" + err.message, "err");
    }
  }

  $("brandHome").addEventListener("click", () => showWelcome());
  $("btnShowWelcome").addEventListener("click", () => showWelcome());
  $("btnCloseToast").addEventListener("click", () => hideToast());
  $("btnNewSession").addEventListener("click", () => createSession().catch((e) => showToast(e.message, "err")));
  $("newSessionTitle").addEventListener("keydown", (e) => { if (e.key === "Enter") createSession().catch((err) => showToast(err.message, "err")); });
  $("btnSend").addEventListener("click", () => sendMessage());
  $("composerInput").addEventListener("keydown", (e) => { if ((e.metaKey || e.ctrlKey) && e.key === "Enter") { e.preventDefault(); sendMessage(); } });
  $("btnHitlApprove").addEventListener("click", () => resolveHitl(true));
  $("btnHitlDeny").addEventListener("click", () => resolveHitl(false));

  $("btnReconnect").addEventListener("click", () => {
    if (!state.activeId) return;
    const fromSeq = state.lastSeq;
    appendSseSystemRow(
      "模拟断线 · Simulated Drop",
      "已主动关闭旧 EventSource，正在携带 Last-Event-ID: #" + fromSeq + " 发起无损续传...",
      "warn"
    );
    connectSse(state.activeId, fromSeq, true);
  });

  $("btnAbort").addEventListener("click", async () => {
    if (!state.activeId) return;
    try {
      await api("/api/sessions/" + encodeURIComponent(state.activeId) + "/abort", { method: "POST" });
      showToast("🛑 已发送中止信号 (Abort)，等待当前步骤安全收尾。", "warn");
      await refreshActiveDetail();
      await refreshSessions();
    } catch (err) {
      showToast("中止失败：" + err.message, "err");
    }
  });

  document.querySelectorAll("[data-demo]").forEach((btn) => {
    btn.addEventListener("click", () => runQuickDemo(btn.dataset.demo, false));
  });

  (async function init() {
    await refreshHealth();
    await refreshSessions();
    // 默认先展示中文欢迎与快速上手引导页；仅当存在正在运行或等待审批的当前新会话（如页面刷新）时自动恢复选中
    const liveCurrent = state.sessions.find((s) => !isLegacySession(s) && (s.status === "running" || s.status === "waiting_hitl"));
    if (liveCurrent) {
      await selectSession(liveCurrent.sessionId);
    } else {
      showWelcome();
    }
    setInterval(refreshSessions, 4000);
  })();
})();
</script>
</body>
</html>`;
}
