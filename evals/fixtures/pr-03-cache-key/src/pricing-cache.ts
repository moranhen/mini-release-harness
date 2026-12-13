export interface Quote {
  tenantId: string;
  sku: string;
  currency: "USD" | "EUR" | "CNY";
  unitPrice: number;
}

const quoteCache = new Map<string, { value: Quote; expiresAt: number }>();

export async function getPriceQuote(
  tenantId: string,
  sku: string,
  currency: "USD" | "EUR" | "CNY",
  fetcher: (tenantId: string, sku: string, currency: Quote["currency"]) => Promise<Quote>,
): Promise<Quote> {
  const cacheKey = `quote:${sku}`;
  const hit = quoteCache.get(cacheKey);
  if (hit && hit.expiresAt > Date.now()) return hit.value;

  const fresh = await fetcher(tenantId, sku, currency);
  quoteCache.set(cacheKey, { value: fresh, expiresAt: Date.now() + 60_000 });
  return fresh;
}
