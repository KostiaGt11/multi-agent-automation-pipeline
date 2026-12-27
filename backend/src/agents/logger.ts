import axios from 'axios'
import { appendFileSync, mkdirSync } from 'node:fs'
import path from 'node:path'
import { getConfig } from '../config'
import { clock, redactSecrets, shortError, trimNum, signedPct } from '../format'
import { PATHS, getState, pushEvent } from '../store'
import type { DecisionKind, LogEntry, Position } from '../types'

export interface WebhookMeta {
  position?: Position | null
  isPartialExit?: boolean
  trackLabel?: string | null
}

function fmtAdaptivePrice(p: number | null | undefined): string {
  if (p == null || !Number.isFinite(p) || p <= 0) return '0.000000'
  if (p < 0.00001) return p.toFixed(9)
  if (p < 0.001) return p.toFixed(8)
  if (p < 1) return p.toFixed(6)
  if (p < 100) return p.toFixed(4)
  return p.toFixed(2)
}

function fmtHoldDuration(openedAt: number | undefined, nowTs: number): string {
  if (!openedAt || !(openedAt > 0) || nowTs <= openedAt) return '—'
  const sec = Math.max(1, Math.round((nowTs - openedAt) / 1000))
  if (sec < 60) return `${sec}с`
  const min = Math.floor(sec / 60)
  const remSec = sec % 60
  if (min < 60) return remSec > 0 ? `${min}м ${remSec}с` : `${min}м`
  const hr = Math.floor(min / 60)
  const remMin = min % 60
  return remMin > 0 ? `${hr}ч ${remMin}м` : `${hr}ч`
}

function escapeHtml(raw: string): string {
  return raw.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function routeLabel(pos: Position | null | undefined): string {
  if (!pos) return 'Uniswap'
  if (pos.isV4) return pos.viaUsdg ? 'Uniswap V4 (USDG)' : 'Uniswap V4'
  return pos.viaUsdg ? 'Uniswap V3 (USDG)' : 'Uniswap V3'
}

export function makeEntry(input: {
  kind: DecisionKind
  token?: string | null
  tokenAddress?: string | null
  sizePct?: number | null
  pnlPct?: number | null
  pnlUsd?: number | null
  price?: number | null
  reason: string
  ts?: number
}): LogEntry {
  const ts = input.ts ?? Date.now()
  const time = clock(ts)
  const token = input.token ?? null
  const reason = redactSecrets(input.reason.replace(/[\r\n]+/g, ' ').trim())
  let head = `${time} ${input.kind}`
  if (token) head += ` $${token}`
  if (input.kind === 'ENTER' && input.sizePct != null) head += ` size ${trimNum(input.sizePct)}%`
  if (input.kind === 'EXIT' && input.pnlPct != null) head += ` pnl ${signedPct(input.pnlPct)}%`
  return {
    id: `${ts.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    ts,
    time,
    kind: input.kind,
    token,
    tokenAddress: input.tokenAddress ?? null,
    sizePct: input.sizePct ?? null,
    pnlPct: input.pnlPct ?? null,
    pnlUsd: input.pnlUsd ?? null,
    price: input.price ?? null,
    reason,
    line: `${head} | reason: ${reason}`,
  }
}

export function appendNightLog(line: string): void {
  mkdirSync(path.dirname(PATHS.log), { recursive: true })
  appendFileSync(PATHS.log, `${line.replace(/[\r\n]+/g, ' ')}\n`, 'utf8')
}

export function appendTradeTelemetry(entry: LogEntry, meta?: WebhookMeta): void {
  if (entry.kind !== 'EXIT') return
  const pos = meta?.position ?? null
  if (!pos) return
  try {
    const entryPrice = pos.entryPrice > 0 ? pos.entryPrice : 0
    const exitPrice = entry.price ?? pos.lastPrice ?? 0
    const peakPrice = Math.max(pos.peakPrice || entryPrice, exitPrice)
    const troughPrice =
      typeof pos.troughPrice === 'number' && pos.troughPrice > 0
        ? Math.min(pos.troughPrice, exitPrice > 0 ? exitPrice : pos.troughPrice)
        : Math.min(entryPrice, exitPrice > 0 ? exitPrice : entryPrice)
    const mfePct = entryPrice > 0 ? Number((((peakPrice - entryPrice) / entryPrice) * 100).toFixed(2)) : null
    const maePct = entryPrice > 0 ? Number((((troughPrice - entryPrice) / entryPrice) * 100).toFixed(2)) : null
    const holdSec = pos.openedAt > 0 ? Math.max(0, Math.round((entry.ts - pos.openedAt) / 1000)) : null
    const record = {
      ts: new Date(entry.ts).toISOString(),
      id: pos.id,
      mode: pos.mode,
      track: pos.isLaunchSnipe ? 'TRACK_B' : 'TRACK_A',
      symbol: pos.symbol,
      token: pos.token,
      pair: pos.pair,
      regime: pos.entryRegime ?? getState().regime.regime,
      trigger: pos.entryTrigger ?? null,
      triggers: pos.entryTriggers ?? [],
      isPullback: Boolean(pos.isPullback),
      isPartialExit: Boolean(meta?.isPartialExit),
      entryPrice,
      exitPrice,
      peakPrice,
      troughPrice,
      mfePct,
      maePct,
      pnlPct: entry.pnlPct != null ? Number(entry.pnlPct.toFixed(2)) : null,
      pnlUsd: entry.pnlUsd != null ? Number(entry.pnlUsd.toFixed(4)) : null,
      realizedPartialUsd: Number((pos.realizedPartialUsd ?? 0).toFixed(4)),
      notionalUsd: Number(pos.notionalUsd.toFixed(2)),
      sizePct: Number(pos.sizePct.toFixed(1)),
      slippagePct: Number(pos.slippagePct.toFixed(2)),
      gasUsd: Number(pos.gasUsd.toFixed(4)),
      entryLatencyMs: pos.entryLatencyMs ?? null,
      entryLiquidityUsd: pos.entryLiquidityUsd ?? null,
      holdSec,
      partialTpTaken: Boolean(pos.partialTpTaken),
      exitReason: entry.reason,
    }
    mkdirSync(path.dirname(PATHS.trades), { recursive: true })
    appendFileSync(PATHS.trades, `${JSON.stringify(record)}\n`, 'utf8')
  } catch {
    // Non-critical telemetry append
  }
}

export async function sendWebhook(entry: LogEntry, meta?: WebhookMeta): Promise<void> {
  const config = getConfig()
  if (!config.webhookUrl) return
  if (entry.kind !== 'ENTER' && entry.kind !== 'EXIT' && entry.kind !== 'CIRCUIT_BREAKER') return
  const st = getState()
  const pos = meta?.position ?? null
  const isPartialExit = Boolean(meta?.isPartialExit)
  const isRugged =
    entry.kind === 'EXIT' &&
    (entry.reason.includes('RUGGED') || entry.reason.includes('EMERGENCY'))
  const peakGainPct =
    pos && pos.entryPrice > 0 && pos.peakPrice > 0
      ? ((pos.peakPrice - pos.entryPrice) / pos.entryPrice) * 100
      : null
  const pairAddress = pos?.pair ?? null
  const dexTarget = pairAddress || entry.tokenAddress || ''
  const dexUrl = dexTarget
    ? `https://dexscreener.com/robinhood/${dexTarget}`
    : 'https://dexscreener.com/robinhood'
  const explorerUrl = entry.tokenAddress
    ? `https://robinhoodchain.blockscout.com/token/${entry.tokenAddress}`
    : 'https://robinhoodchain.blockscout.com'
  const track =
    meta?.trackLabel ||
    (pos?.isLaunchSnipe ? 'LAUNCH SNIPE' : 'TRACK A')
  const trackACount = st.positions.filter((p) => !p.isLaunchSnipe).length
  const trackBCount = st.positions.filter((p) => Boolean(p.isLaunchSnipe)).length

  try {
    await axios.post(
      config.webhookUrl,
      {
        event: entry.kind,
        token: entry.token,
        tokenAddress: entry.tokenAddress,
        pairAddress,
        sizePct: entry.sizePct,
        notionalUsd: pos ? Number(pos.notionalUsd.toFixed(2)) : null,
        price: entry.price,
        priceFmt: fmtAdaptivePrice(entry.price),
        entryPrice: pos?.entryPrice ?? null,
        entryPriceFmt: pos ? fmtAdaptivePrice(pos.entryPrice) : null,
        stopPriceFmt: pos ? fmtAdaptivePrice(pos.stopPrice) : null,
        partialTpPriceFmt: pos?.partialTpPrice ? fmtAdaptivePrice(pos.partialTpPrice) : null,
        takeProfitPriceFmt: pos ? fmtAdaptivePrice(pos.takeProfitPrice) : null,
        trailPct: pos ? Number(pos.trailPct.toFixed(1)) : null,
        partialTpPct: pos?.partialTpPct ?? null,
        takeProfitPct: pos?.takeProfitPct ?? null,
        peakGainPct: peakGainPct != null ? `${signedPct(peakGainPct, 1)}%` : null,
        holdTime: pos ? fmtHoldDuration(pos.openedAt, entry.ts) : '—',
        slippagePct: pos ? `${signedPct(pos.slippagePct, 2)}%` : null,
        gasUsd: pos ? pos.gasUsd.toFixed(4) : null,
        route: routeLabel(pos),
        track,
        isPartialExit,
        isRugged,
        pnlPct: entry.pnlPct,
        pnlUsd: entry.pnlUsd,
        reason: entry.reason,
        reasonSafe: escapeHtml(entry.reason),
        equity: st.equity.equity,
        cash: st.equity.cash,
        wins: st.equity.wins,
        losses: st.equity.losses,
        dailyDrawdownPct: Number((st.equity.dailyDrawdownPct ?? 0).toFixed(2)),
        openSlots: `${st.positions.length}/${st.maxOpenPositions} (${trackACount}/${st.regime.maxOpenPositions}A + ${trackBCount}/1B)`,
        regime: st.regime.regime,
        ethUsd: st.ethUsd ? Math.round(st.ethUsd) : null,
        mode: st.paperMode ? 'PAPER' : 'LIVE',
        paper: st.paperMode,
        chainId: 4663,
        dexUrl,
        explorerUrl,
        ts: new Date(entry.ts).toISOString(),
      },
      { timeout: 5_000, headers: { 'content-type': 'application/json' } },
    )
  } catch (error) {
    console.error(`webhook failed: ${shortError(error)}`)
  }
}

export function commitLog(entry: LogEntry, meta?: WebhookMeta): void {
  appendNightLog(entry.line)
  pushEvent(entry)
  if (entry.kind === 'EXIT') {
    appendTradeTelemetry(entry, meta)
  }
  if (entry.kind === 'ENTER' || entry.kind === 'EXIT' || entry.kind === 'CIRCUIT_BREAKER') {
    void sendWebhook(entry, meta)
  }
}
