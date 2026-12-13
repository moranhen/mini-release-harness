export interface AuditEvent {
  id: string;
  ts: string;
  action: string;
}

export function paginateEvents(events: AuditEvent[], page: number, pageSize: number): string[] {
  const start = (page - 1) * pageSize;
  const end = Math.min(start + pageSize, events.length);
  const rows: string[] = [];
  for (let i = start; i <= end; i++) {
    const item = events[i];
    rows.push(`${item.ts} ${item.action}`);
  }
  return rows;
}
