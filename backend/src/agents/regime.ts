import axios from 'axios'
import { getConfig } from '../config'
import { fmtCompactUsd } from '../format'
import type { MarketRegimeKind, MarketRegimeState } from '../types'

interface MacroCache {
  at: number
  btcChangeH1: number | null
  btcChangeH24: number | null
  ethChangeH1: number | null
  ethChangeH24: number | null
}

let macroCache: MacroCache = {
  at: 0,
  btcChangeH1: null,
  btcChangeH24: null,
  ethChangeH1: null,
  ethChangeH24: null,
}

const MACRO_TTL_MS = 60_000
// Canonical high-liquidity Uniswap V3 pools on Ethereum for clean BTC/ETH 1h & 24h momentum
const WBTC_USDC_ETH_POOL = '0x99ac8cA7087fA4A2A1FB6357269965A2014ABc35'
const WETH_USDC_ETH_POOL = '0x88e6A0c2dDD26FEEb64F039a2c41296FcB3f5640'

function numOrNull(v: unknown): number | null {
  const n = typeof v === 'number' ? v : typeof v === 'string' ? Number(v) : Number.NaN
  return Number.isFinite(n) ? n : null
}

async function fetchMacroMajors(): Promise<MacroCache> {
  const now = Date.now()
  if (now - macroCache.at < MACRO_TTL_MS && (macroCache.ethChangeH1 != null || macroCache.btcChangeH1 != null)) {
    return macroCache
  }
  try {
    const res = await axios.get(
      `https://api.dexscreener.com/latest/dex/pairs/ethereum/${WBTC_USDC_ETH_POOL},${WETH_USDC_ETH_POOL}`,
      { timeout: 6_000, headers: { accept: 'application/json' } },
    )
    const pairs = Array.isArray(res.data?.pairs) ? res.data.pairs : []
    let btcH1 = macroCache.btcChangeH1
    let btcH24 = macroCache.btcChangeH24
    let ethH1 = macroCache.ethChangeH1
    let ethH24 = macroCache.ethChangeH24

    for (const p of pairs) {
      const addr = String(p?.pairAddress ?? '').toLowerCase()
      const chg = p?.priceChange ?? {}
      if (addr === WBTC_USDC_ETH_POOL.toLowerCase()) {
        btcH1 = numOrNull(chg.h1) ?? btcH1
        btcH24 = numOrNull(chg.h24) ?? btcH24
      } else if (addr === WETH_USDC_ETH_POOL.toLowerCase()) {
        ethH1 = numOrNull(chg.h1) ?? ethH1
        ethH24 = numOrNull(chg.h24) ?? ethH24
      }
    }

    macroCache = {
      at: now,
      btcChangeH1: btcH1,
      btcChangeH24: btcH24,
      ethChangeH1: ethH1,
      ethChangeH24: ethH24,
    }
  } catch {
    macroCache = { ...macroCache, at: now - MACRO_TTL_MS + 15_000 }
  }
  return macroCache
}

export function defaultRegimeState(): MarketRegimeState {
  const cfg = getConfig()
  return {
    regime: 'NEUTRAL',
    score: 0,
    reason: 'calibrating macro & Robinhood Chain volume...',
    btcChangeH1: null,
    btcChangeH24: null,
    ethChangeH1: null,
    ethChangeH24: null,
    chainVolH1: 0,
    greenRatioPct: 0,
    maxOpenPositions: Math.min(2, cfg.maxOpenPositions),
    baseSizePct: Math.min(15, cfg.positionSizePct),
    takeProfitPct: Math.min(18, cfg.takeProfitPct),
    partialTpPct: 8,
    minConfluence: 2,
    minVolM5: 650,
    minBuysM5: 6,
    updatedAt: Date.now(),
  }
}

export async function evaluateMarketRegime(input: {
  chainVolH1: number
  greenRatioPct: number
}): Promise<MarketRegimeState> {
  const cfg = getConfig()
  const macro = await fetchMacroMajors()
  const now = Date.now()

  let score = 0
  if (input.chainVolH1 >= 60_000) score += 2
  else if (input.chainVolH1 < 15_000) score -= 2

  if (input.greenRatioPct >= 50) score += 1
  else if (input.greenRatioPct < 25) score -= 1

  const majorH1List = [macro.btcChangeH1, macro.ethChangeH1].filter((v): v is number => v != null)
  const majorH24List = [macro.btcChangeH24, macro.ethChangeH24].filter((v): v is number => v != null)
  const avgH1 = majorH1List.length > 0 ? majorH1List.reduce((a, b) => a + b, 0) / majorH1List.length : 0
  const avgH24 = majorH24List.length > 0 ? majorH24List.reduce((a, b) => a + b, 0) / majorH24List.length : 0

  if (avgH1 >= 0.4) score += 1
  else if (avgH1 <= -0.6) score -= 1

  if (avgH24 >= 1.5) score += 1
  else if (avgH24 <= -2.5) score -= 1

  let regime: MarketRegimeKind = 'NEUTRAL'
  if (input.chainVolH1 < 15_000 || score <= -2) {
    regime = 'RISK_OFF'
  } else if (score >= 2 && input.chainVolH1 >= 60_000) {
    regime = 'RISK_ON'
  }

  const fmtChg = (v: number | null) => (v == null ? '—' : `${v >= 0 ? '+' : ''}${v.toFixed(1)}%`)
  const reason = `RH 1h vol ${fmtCompactUsd(input.chainVolH1)} · green ${Math.round(input.greenRatioPct)}% · ETH ${fmtChg(macro.ethChangeH1)} · BTC ${fmtChg(macro.btcChangeH1)}`

  if (regime === 'RISK_ON') {
    return {
      regime,
      score,
      reason,
      btcChangeH1: macro.btcChangeH1,
      btcChangeH24: macro.btcChangeH24,
      ethChangeH1: macro.ethChangeH1,
      ethChangeH24: macro.ethChangeH24,
      chainVolH1: input.chainVolH1,
      greenRatioPct: input.greenRatioPct,
      maxOpenPositions: cfg.maxOpenPositions,
      baseSizePct: cfg.positionSizePct,
      takeProfitPct: cfg.takeProfitPct,
      partialTpPct: 8,
      minConfluence: 2,
      minVolM5: 800,
      minBuysM5: 6,
      updatedAt: now,
    }
  }

  if (regime === 'RISK_OFF') {
    return {
      regime,
      score,
      reason,
      btcChangeH1: macro.btcChangeH1,
      btcChangeH24: macro.btcChangeH24,
      ethChangeH1: macro.ethChangeH1,
      ethChangeH24: macro.ethChangeH24,
      chainVolH1: input.chainVolH1,
      greenRatioPct: input.greenRatioPct,
      maxOpenPositions: 1,
      baseSizePct: Math.min(10, cfg.positionSizePct),
      takeProfitPct: Math.min(14, cfg.takeProfitPct),
      partialTpPct: 7,
      minConfluence: 2,
      minVolM5: 500,
      minBuysM5: 6,
      updatedAt: now,
    }
  }

  return {
    regime,
    score,
    reason,
    btcChangeH1: macro.btcChangeH1,
    btcChangeH24: macro.btcChangeH24,
    ethChangeH1: macro.ethChangeH1,
    ethChangeH24: macro.ethChangeH24,
    chainVolH1: input.chainVolH1,
    greenRatioPct: input.greenRatioPct,
    maxOpenPositions: Math.min(2, cfg.maxOpenPositions),
    baseSizePct: Math.min(15, cfg.positionSizePct),
    takeProfitPct: Math.min(18, cfg.takeProfitPct),
    partialTpPct: 8,
    minConfluence: 2,
    minVolM5: 650,
    minBuysM5: 6,
    updatedAt: now,
  }
}
