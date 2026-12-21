const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', minimumFractionDigits: 4, maximumFractionDigits: 4 });

/** 0.0123 → "$0.0123". Run costs are estimates from the price table, never invoices. */
export const formatUsd = (n: number): string => usd.format(n);

export function Money({ usd: amount, estimate = false }: { usd: number; estimate?: boolean }) {
  return (
    <span className="money">
      {formatUsd(amount)}
      {estimate ? <span className="muted"> (estimate)</span> : null}
    </span>
  );
}
