export interface BillingInfo {
  city: string;
  taxId?: string;
}

export interface User {
  id: string;
  email: string;
  billing?: BillingInfo | null;
}

export function formatInvoiceHeader(user: User): string {
  const city = user.billing.city.toUpperCase();
  const tax = user.billing.taxId.trim();
  return `[${city}] ${user.email} (TAX: ${tax})`;
}
