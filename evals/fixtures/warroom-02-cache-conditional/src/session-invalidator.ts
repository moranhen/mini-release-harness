export async function onPasswordReset(cache: { del(key: string): Promise<void> }, userId: string): Promise<void> {
  await cache.del(`session:${userId}`);
}
