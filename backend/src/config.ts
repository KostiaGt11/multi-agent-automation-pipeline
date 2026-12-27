import type { Config } from './types'

let cached: Config | null = null

function num(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw == null || raw.trim() === '') return fallback
  const value = Number(raw)
  return Number.isFinite(value) ? value : Number.NaN
}

function ranged(
  name: string,
  fallback: number,
  min: number,
  max: number,
  warnings: string[],
): number {
  const raw = process.env[name]
  if (raw == null || raw.trim() === '') return fallback
  const value = Number(raw)
  if (!Number.isFinite(value) || value < min || value > max) {
    warnings.push(`${name} must be between ${min} and ${max}, using ${fallback}`)
    return fallback
  }
  return value
}

function normalizeKey(raw: string | undefined): `0x${string}` | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed) return null
  const withPrefix = trimmed.startsWith('0x') ? trimmed : `0x${trimmed}`
  if (!/^0x[0-9a-fA-F]{64}$/.test(withPrefix)) return null
  return withPrefix as `0x${string}`
}

export function getConfig(): Config {
  if (cached) return cached
  const warnings: string[] = []
  const chainRaw = process.env.CHAIN_ID
  if (chainRaw != null && chainRaw.trim() !== '' && Number(chainRaw) !== 4663) {
    throw new Error('CHAIN_ID must be 4663 (Robinhood Chain)')
  }

  const paperRaw = process.env.PAPER_MODE
  const paperMode =
    paperRaw == null || paperRaw.trim() === ''
      ? true
      : ['1', 'true', 'yes', 'on'].includes(paperRaw.trim().toLowerCase())

  const key = normalizeKey(process.env.PRIVATE_KEY)
  if (process.env.PRIVATE_KEY && process.env.PRIVATE_KEY.trim() && !key) {
    warnings.push('PRIVATE_KEY is not 32-byte hex and will be ignored')
  }

  const initial = num('INITIAL_PAPER_BALANCE', 140)
  const initialPaperBalance = Number.isFinite(initial) && initial > 0 ? initial : 140
  if (process.env.INITIAL_PAPER_BALANCE && initialPaperBalance === 140 && Number(process.env.INITIAL_PAPER_BALANCE) !== 140) {
    warnings.push('INITIAL_PAPER_BALANCE must be positive, using 140')
  }

  cached = {
    rpcUrl: (process.env.RPC_URL || 'https://rpc.mainnet.chain.robinhood.com').trim(),
    privateKey: key,
    paperMode,
    initialPaperBalance,
    positionSizePct: ranged('POSITION_SIZE_PCT', 20, 0.1, 100, warnings),
    tpReentrySizePct: ranged('TP_REENTRY_SIZE_PCT', 15, 0.1, 100, warnings),
    tpReentryWindowMin: ranged('TP_REENTRY_WINDOW_MIN', 30, 1, 1440, warnings),
    maxOpenPositions: Math.round(ranged('MAX_OPEN_POSITIONS', 3, 1, 10, warnings)),
    slippageCapPct: ranged('SLIPPAGE_CAP_PCT', 2, 0.1, 15, warnings),
    paperSlippagePct: ranged('PAPER_SLIPPAGE_PCT', 1.5, 0, 10, warnings),
    minLiquidityUsd: ranged('MIN_LIQUIDITY_USD', 7500, 0, 1_000_000_000, warnings),
    maxLiquidityUsd: ranged('MAX_LIQUIDITY_USD', 200_000, 10_000, 1_000_000_000, warnings),
    trailingStopPct: ranged('TRAILING_STOP_PCT', 8, 0.5, 50, warnings),
    breakevenTriggerPct: ranged('BREAKEVEN_TRIGGER_PCT', 5, 1, 100, warnings),
    breakevenOffsetPct: ranged('BREAKEVEN_OFFSET_PCT', 1, 0, 10, warnings),
    stopLossCooldownMin: ranged('STOP_LOSS_COOLDOWN_MIN', 240, 0, 10_080, warnings),
    staleTradeMin: ranged('STALE_TRADE_MIN', 12, 0, 1440, warnings),
    takeProfitPct: ranged('TAKE_PROFIT_PCT', 20, 1, 500, warnings),
    maxDailyDrawdownPct: ranged('MAX_DAILY_DRAWDOWN_PCT', 15, 0.5, 99, warnings),
    maxTaxPct: ranged('MAX_TAX_PCT', 3, 0, 50, warnings),
    minPairAgeSec: ranged('MIN_PAIR_AGE_SEC', 120, 0, 86_400, warnings),
    smartAgeBypassLiqUsd: ranged('SMART_AGE_BYPASS_LIQ_USD', 9000, 0, 1_000_000_000, warnings),
    buyFlowPct: ranged('BUY_FLOW_PCT', 65, 50, 100, warnings),
    volumeSpikeX: ranged('VOLUME_SPIKE_X', 3, 1.5, 50, warnings),
    breakoutPct: ranged('BREAKOUT_PCT', 8, 1, 500, warnings),
    minTrendH1Pct: ranged('MIN_TREND_H1_PCT', 5, -50, 500, warnings),
    minTrendM5Pct: ranged('MIN_TREND_M5_PCT', 1.5, -50, 200, warnings),
    maxEntryChangeH1Pct: ranged('MAX_ENTRY_CHANGE_H1_PCT', 180, 20, 5000, warnings),
    maxHolderPct: ranged('MAX_HOLDER_PCT', 35, 5, 100, warnings),
    // Track B (Launch Snipe) dedicated pro profile — asymmetric payoff & isolated risk budget
    launchSnipeSizePct: ranged('LAUNCH_SNIPE_SIZE_PCT', 10, 1, 25, warnings),
    launchPullbackSizePct: ranged('LAUNCH_PULLBACK_SIZE_PCT', 12, 1, 25, warnings),
    launchMinVolM5Usd: ranged('LAUNCH_MIN_VOL_M5_USD', 1500, 200, 500_000, warnings),
    launchMaxChangeM5Pct: ranged('LAUNCH_MAX_CHANGE_M5_PCT', 85, 20, 500, warnings),
    launchSlippageCapPct: ranged('LAUNCH_SLIPPAGE_CAP_PCT', 4, 0.5, 15, warnings),
    launchSnipeStopPct: ranged('LAUNCH_SNIPE_STOP_PCT', 10, 2, 30, warnings),
    launchPullbackStopPct: ranged('LAUNCH_PULLBACK_STOP_PCT', 8, 2, 30, warnings),
    launchBreakevenTriggerPct: ranged('LAUNCH_BE_TRIGGER_PCT', 9, 2, 50, warnings),
    launchBreakevenOffsetPct: ranged('LAUNCH_BE_OFFSET_PCT', 1.5, 0, 10, warnings),
    launchPartialTpPct: ranged('LAUNCH_PARTIAL_TP_PCT', 18, 5, 100, warnings),
    launchPartialFloorPct: ranged('LAUNCH_PARTIAL_FLOOR_PCT', 4, 0, 25, warnings),
    launchTakeProfitPct: ranged('LAUNCH_TAKE_PROFIT_PCT', 60, 15, 500, warnings),
    launchMaxHoldMin: ranged('LAUNCH_MAX_HOLD_MIN', 10, 1, 120, warnings),
    launchBreakerConsecLosses: Math.round(ranged('LAUNCH_BREAKER_CONSEC_LOSSES', 2, 1, 10, warnings)),
    launchBreakerDailyLossPct: ranged('LAUNCH_BREAKER_DAILY_LOSS_PCT', 3, 0.5, 50, warnings),
    launchBreakerPauseMin: ranged('LAUNCH_BREAKER_PAUSE_MIN', 240, 10, 1440, warnings),
    webhookUrl: (process.env.WEBHOOK_URL || '').trim(),
    xaiApiKey: (process.env.XAI_API_KEY || '').trim(),
    xaiModel: (process.env.XAI_MODEL || 'grok-4-fast').trim(),
    xSentimentEnabled:
      process.env.X_SENTIMENT_ENABLED == null || process.env.X_SENTIMENT_ENABLED.trim() === ''
        ? Boolean((process.env.XAI_API_KEY || '').trim())
        : ['1', 'true', 'yes', 'on'].includes(process.env.X_SENTIMENT_ENABLED.trim().toLowerCase()),
    xSentimentCacheMin: ranged('X_SENTIMENT_CACHE_MIN', 60, 1, 1440, warnings),
    port: ranged('PORT', 8787, 1, 65535, warnings),
    chainId: 4663,
    warnings,
  }
  return cached
}
