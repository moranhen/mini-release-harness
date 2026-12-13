export function readSessionToken(row: { session_token_v2: string }): string {
  return row.session_token_v2;
}
