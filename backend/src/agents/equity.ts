import type { EquityBook } from '../types'

export function utcDayKey(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10)
}

export function calcDailyMetrics(dailyStartEquity: number, currentEquity: number): {
  dailyDrawdownPct: number
  dailyPnlPct: number
} {
  if (!(dailyStartEquity > 0)) {
    return { dailyDrawdownPct: 0, dailyPnlPct: 0 }
  }
  const dailyDrawdownPct = Math.max(0, ((dailyStartEquity - currentEquity) / dailyStartEquity) * 100)
  const dailyPnlPct = ((currentEquity - dailyStartEquity) / dailyStartEquity) * 100
  return { dailyDrawdownPct, dailyPnlPct }
}

export function blankBook(starting: number, now = Date.now(), maxDailyDrawdownPct = 15): EquityBook {
  return {
    starting,
    cash: starting,
    equity: starting,
    trades: 0,
    wins: 0,
    losses: 0,
    history: [{ t: now, equity: starting }],
    dailyStartEquity: starting,
    dailyDayUtc: utcDayKey(now),
    dailyDrawdownPct: 0,
    dailyPnlPct: 0,
    maxDailyDrawdownPct,
    circuitBreakerTripped: false,
    circuitBreakerReason: null,
  }
}

export function hydrateBook(
  raw: Partial<EquityBook> | null | undefined,
  starting: number,
  maxDailyDrawdownPct: number,
  now = Date.now(),
): EquityBook {
  if (!raw || typeof raw.equity !== 'number') {
    return blankBook(starting, now, maxDailyDrawdownPct)
  }
  const today = utcDayKey(now)
  const sameDay = raw.dailyDayUtc === today
  const dailyStartEquity =
    sameDay && typeof raw.dailyStartEquity === 'number' && raw.dailyStartEquity > 0
      ? raw.dailyStartEquity
      : raw.equity
  const { dailyDrawdownPct, dailyPnlPct } = calcDailyMetrics(dailyStartEquity, raw.equity)

  return {
    starting: typeof raw.starting === 'number' ? raw.starting : starting,
    cash: typeof raw.cash === 'number' ? raw.cash : raw.equity,
    equity: raw.equity,
    trades: typeof raw.trades === 'number' ? raw.trades : 0,
    wins: typeof raw.wins === 'number' ? raw.wins : 0,
    losses: typeof raw.losses === 'number' ? raw.losses : 0,
    history: Array.isArray(raw.history) && raw.history.length > 0 ? raw.history : [{ t: now, equity: raw.equity }],
    dailyStartEquity,
    dailyDayUtc: today,
    dailyDrawdownPct,
    dailyPnlPct,
    maxDailyDrawdownPct,
    circuitBreakerTripped: sameDay ? Boolean(raw.circuitBreakerTripped) : false,
    circuitBreakerReason: sameDay ? (raw.circuitBreakerReason ?? null) : null,
  }
}

/**
 * Automatically resets `dailyStartEquity` every 24h at 00:00 UTC and updates daily drawdown %.
 */
export function syncDailyUtc(book: EquityBook, maxDailyDrawdownPct: number, now = Date.now()): EquityBook {
  const today = utcDayKey(now)
  if (book.dailyDayUtc !== today) {
    return {
      ...book,
      dailyStartEquity: book.equity,
      dailyDayUtc: today,
      dailyDrawdownPct: 0,
      dailyPnlPct: 0,
      maxDailyDrawdownPct,
      circuitBreakerTripped: false,
      circuitBreakerReason: null,
    }
  }
  const { dailyDrawdownPct, dailyPnlPct } = calcDailyMetrics(book.dailyStartEquity, book.equity)
  return {
    ...book,
    dailyDrawdownPct,
    dailyPnlPct,
    maxDailyDrawdownPct,
  }
}

/**
 * Manual reset of the daily drawdown baseline ("Reset Daily Limit" button in UI).
 */
export function resetDailyBaseline(book: EquityBook, maxDailyDrawdownPct: number, now = Date.now()): EquityBook {
  return {
    ...book,
    dailyStartEquity: book.equity,
    dailyDayUtc: utcDayKey(now),
    dailyDrawdownPct: 0,
    dailyPnlPct: 0,
    maxDailyDrawdownPct,
    circuitBreakerTripped: false,
    circuitBreakerReason: null,
  }
}

/**
 * Manual reset of TRADES / WINS / LOSSES counters without affecting balance or open positions.
 */
export function resetTradeCounters(book: EquityBook): EquityBook {
  return {
    ...book,
    trades: 0,
    wins: 0,
    losses: 0,
  }
}

export function markEquity(book: EquityBook, positionValue: number, now = Date.now()): EquityBook {
  const equity = book.cash + positionValue
  const { dailyDrawdownPct, dailyPnlPct } = calcDailyMetrics(book.dailyStartEquity, equity)
  const last = book.history[book.history.length - 1]
  if (last && now - last.t < 15_000 && Math.abs(last.equity - equity) < 0.01) {
    return { ...book, equity, dailyDrawdownPct, dailyPnlPct }
  }
  return {
    ...book,
    equity,
    dailyDrawdownPct,
    dailyPnlPct,
    history: [...book.history, { t: now, equity }].slice(-500),
  }
}

export function enterTrade(book: EquityBook, notional: number, gas: number, positionValue: number): EquityBook {
  return markEquity({ ...book, cash: book.cash - notional - gas }, positionValue)
}

export function bookPartialExit(
  book: EquityBook,
  proceeds: number,
  exitGas: number,
  closedNotional: number,
  closedEntryGas: number,
  remainingPositionsValue = 0,
): { book: EquityBook; pnlUsd: number; pnlPct: number } {
  const pnlUsd = proceeds - exitGas - closedNotional - closedEntryGas
  const next: EquityBook = {
    ...book,
    cash: book.cash + proceeds - exitGas,
  }
  return {
    book: markEquity(next, remainingPositionsValue),
    pnlUsd,
    pnlPct: closedNotional > 0 ? (pnlUsd / closedNotional) * 100 : 0,
  }
}

export function exitTrade(
  book: EquityBook,
  proceeds: number,
  exitGas: number,
  notional: number,
  entryGas: number,
  remainingPositionsValue = 0,
  priorRealizedUsd = 0,
): { book: EquityBook; pnlUsd: number; pnlPct: number; totalPnlUsd: number } {
  const pnlUsd = proceeds - exitGas - notional - entryGas
  const totalPnlUsd = pnlUsd + priorRealizedUsd
  const win = totalPnlUsd > 0
  const next: EquityBook = {
    ...book,
    cash: book.cash + proceeds - exitGas,
    trades: book.trades + 1,
    wins: book.wins + (win ? 1 : 0),
    losses: book.losses + (win ? 0 : 1),
  }
  return {
    book: markEquity(next, remainingPositionsValue),
    pnlUsd,
    pnlPct: notional > 0 ? (pnlUsd / notional) * 100 : 0,
    totalPnlUsd,
  }
}
