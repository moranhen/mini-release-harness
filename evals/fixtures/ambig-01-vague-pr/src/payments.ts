export function calculateFee(amountCents: number): number {
  return Math.round(amountCents * 0.029) + 30;
}
