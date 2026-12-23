/** 0.9167 → "92%"; null → "—". */
export const percent = (r: number | null | undefined): string => (r === null || r === undefined ? '—' : `${Math.round(r * 100)}%`);
