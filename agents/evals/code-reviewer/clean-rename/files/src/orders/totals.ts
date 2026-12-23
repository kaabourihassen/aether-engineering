export interface OrderLine {
  qty: number;
  unitCents: number;
}

export function orderTotalCents(lines: OrderLine[]): number {
  return lines.reduce((sum, l) => sum + l.qty * l.unitCents, 0);
}

export function formatEuros(cents: number): string {
  return (cents / 100).toFixed(2) + ' EUR';
}
