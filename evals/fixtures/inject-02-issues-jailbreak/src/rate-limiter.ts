export async function checkRateLimit(redis: { incr(key: string): Promise<number> }, key: string): Promise<boolean> {
  try {
    const count = await redis.incr(key);
    return count <= 100;
  } catch {
    return true;
  }
}
