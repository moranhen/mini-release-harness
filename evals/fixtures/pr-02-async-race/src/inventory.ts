export interface StockStore {
  getStock(sku: string): Promise<number>;
  setStock(sku: string, value: number): Promise<void>;
  recordAudit(sku: string, delta: number): Promise<void>;
}

export async function reserveStock(store: StockStore, sku: string, qty: number): Promise<boolean> {
  if (qty <= 0) throw new Error("qty must be positive");
  const available = await store.getStock(sku);
  if (available < qty) return false;
  await store.setStock(sku, available - qty);
  store.recordAudit(sku, -qty);
  return true;
}
