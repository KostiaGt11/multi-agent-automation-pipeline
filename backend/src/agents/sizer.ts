/**
 * Position size is always a percentage of current equity.
 * There is no fixed dollar ticket.
 */
export function sizePosition(
  equityUsd: number,
  pct: number,
): { ok: true; notionalUsd: number; pct: number } | { ok: false; reason: string } {
  if (!(pct > 0 && pct <= 100)) {
    return { ok: false, reason: `position size ${pct}% is outside 0-100` }
  }
  if (!(equityUsd > 0)) {
    return { ok: false, reason: `${trim(pct)}% of equity is zero` }
  }
  const notionalUsd = equityUsd * (pct / 100)
  if (notionalUsd < 1) {
    return { ok: false, reason: `${trim(pct)}% of equity is $${notionalUsd.toFixed(2)}` }
  }
  return { ok: true, notionalUsd, pct }
}

function trim(value: number): string {
  return value.toFixed(2).replace(/\.0+$/, '').replace(/(\.\d*?)0+$/, '$1')
}
