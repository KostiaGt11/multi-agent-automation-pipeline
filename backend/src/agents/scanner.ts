import { getAddress, type Address } from '../viem-shim'
import { getConfig } from '../config'
import {
  ADDRESSES,
  ZERO_ADDRESS,
  getCachedV4PoolHooks,
  getHftOrderflow,
  getLiveV4Tape,
  getRpcStatus,
  getTrackedV4OrderflowPools,
  isQuoteToken,
  probeOnChainLaunchPair,
  resolveV4PoolKey,
  startChainWatch,
  syncOrderflowPools,
} from '../chain'
import {
  dexCoolingDown,
  feeFromLabels,
  getBlockscoutTopTokens,
  getChainBoostsAndProfiles,
  getEthUsd,
  getGeckoTerminalFallbackPairs,
  getGeckoTerminalRadarTokens,
  getPair,
  getTokenPairs,
  getTokensBatch,
  searchPairs,
  type DexPair,
} from '../dex'
import { formatAge } from '../format'
import type { Candidate, FlowToken, MarketRegimeState } from '../types'

interface TpExitMemory {
  price: number
  exitedAt: number
  expiresAt: number
}

interface PairMemory {
  prices: { t: number; p: number }[]
  emittedYoung: boolean
  emittedNew: boolean
  lastLaunchAttempt?: number
  launchPeakPrice?: number
  launchDipLow?: number
  lastPullback?: number
  lastHftFlow?: number
  last: Partial<Record<'volume' | 'buy' | 'breakout' | 'tp_reentry', number>>
  stopCooldownUntil?: number
  stopExitedAt?: number
  stopEntryPrice?: number
  lossHistory?: number[]
  reclaimUsedAt?: number
  hardBanUntil?: number
  peakSeenPrice?: number
  tpExit?: TpExitMemory
}

export interface LaunchBreakerMemory {
  dayUtc: string
  consecLosses: number
  dailyLossUsd: number
  pausedUntil: number
  reason: string | null
}

export interface ScannerMemory {
  pairs: Record<string, PairMemory>
  bannedSymbols?: Record<string, number>
  bannedTokens?: Record<string, number>
  bannedDeployers?: string[]
  smartWallets?: string[]
  launchBreaker?: LaunchBreakerMemory
}

const DEFAULT_BANNED_DEPLOYERS = [
  '0x5f061b08502697dec1d6172321a1a3fb910fdbbe', // Confirmed $SI LP-pull scam deployer (2026-11-29)
  '0x9f6339e8f8aeed6ad4589d7ab8a40d6f7ee5a3c5', // Confirmed $PANIC V4 LP-pull scam deployer (2026-12-06)
  '0x5539c948807a35d64cdb2642084237f14f85ac98', // Confirmed $MONITOR V4 hook-honeypot deployer (2026-12-07)
  '0x694bc607532d2f1f7217e4722c955a70d95f0af9', // Confirmed $QI V4 hook-honeypot deployer (2026-12-07)
  '0xc3cbee8375e81680263729d54726d466b382c0ea', // Confirmed $Pistacio (...7777) 10m LP-pull farm (2026-12-07)
  '0x1251d179cab14e0024cbb84848c235f2579aef59', // Confirmed $GYAT (...7777) 10m LP-pull farm (2026-12-07)
  '0xa686fb0f7c4dda01964dee16fb1d863e97d35c31', // Confirmed $BERD (...7777) 10m LP-pull farm (2026-12-07)
  '0x8032f3ae5319a969580244ecfe591eb7dcef3003', // Confirmed $Bobo (...7777) 10m LP-pull farm (2026-12-07)
  '0x294b1e393f4fa26bb5fb1b3d24ce017f0ec11a4d', // Confirmed $Ollie (...7777) 10m LP-pull farm (2026-12-07)
  '0x026fcb379a1266595a16f9915fa84655b9ea59ad', // Confirmed $CLAWDE MULMOD transferFrom forced-burn backdoor deployer (2026-12-09)
  '0x6d9a8f38429e13c09e7d83f8b3c99796f28573cf', // Confirmed $CLAWDE MULMOD forced-burn attacker wallet (2026-12-09)
  '0x2e359100e53f7afe45e7626c0733e715db838874', // Confirmed fake $BEAT Block-0 bundle + mirror-wash rug deployer (2026-12-14)
  '0xe1812d9d07ff85c33de363514c90f03b5b2ac6de', // Confirmed fake $BEAT V4 IUnlockCallback sniper-bundler contract (2026-12-14)
  '0x693da6406cca2ecea6acdc57b3c370fae0eadf1b', // Confirmed $ASTRA V4 IUnlockCallback sniper-bundler contract (2026-12-12)
  '0xbc5acf66f8543da76413c3cdd053e148403c924d', // Confirmed $SANTABALL slow-farm sybil rug token deployer (2026-12-19)
  '0xbaa3366ac1e0f2c716d48e7cd1467b263250fde1', // Confirmed $SANTABALL pool initializer / Block-0 bundle sender (2026-12-19)
  '0xd6910279b5376068f50e894b00caa110d32b2666', // Confirmed $SANTABALL V4 IUnlockCallback sniper-bundler contract (2026-12-19)
  '0xaf6b4acd775b3ff485e2c54e11edcf9d03e6e606', // Confirmed $SANTABALL Dump #1 (30 ETH atomic -80% nuke) (2026-12-19)
  '0xa5cc75bff3af00e15aef3c3884a895429cd9ac50', // Confirmed $SANTABALL Dump #2 (20.16 ETH -98% nuke) (2026-12-19)
  '0x5a6c892b14a9158d7e8ec3da416b198eaa171171', // Confirmed $SANTABALL Dump #3 (7.13 ETH -99.9% nuke) (2026-12-19)
]

const DEFAULT_BANNED_TOKENS = [
  '0x928e218c70846db4addbb71fb8630a4f5cb0efff', // Confirmed $SANTABALL slow-farm sybil rug (2026-12-19)
]

interface PendingPool {
  pool: string
  token0: string
  token1: string
  fee: number
  seenAt: number
  nextTry: number
}

let memory: ScannerMemory = {
  pairs: {},
  bannedSymbols: {},
  bannedTokens: {},
  bannedDeployers: [...DEFAULT_BANNED_DEPLOYERS],
  smartWallets: [],
}
const pending: PendingPool[] = []
const feeByPool = new Map<string, number>()
const trackedTokens = new Set<string>()
const trackedTokenMeta = new Map<string, { lastSeenAt: number; score: number }>()
let batchRotationCursor = 0
const MAX_TRACKED_TOKENS = 360

function touchTrackedToken(tokenAddress: string, score = 1, now = Date.now()): void {
  const addr = tokenAddress.trim().toLowerCase()
  if (!/^0x[0-9a-f]{40}$/.test(addr) || isQuoteToken(addr)) return
  trackedTokens.add(addr)
  const prev = trackedTokenMeta.get(addr)
  trackedTokenMeta.set(addr, {
    lastSeenAt: now,
    score: prev ? Math.max(prev.score * 0.85, score) : score,
  })
  if (trackedTokenMeta.size > MAX_TRACKED_TOKENS) {
    const sorted = [...trackedTokenMeta.entries()].sort(
      (a, b) => b[1].score - a[1].score || b[1].lastSeenAt - a[1].lastSeenAt,
    )
    const keep = new Set(sorted.slice(0, MAX_TRACKED_TOKENS).map(([k]) => k))
    for (const k of [...trackedTokenMeta.keys()]) {
      if (!keep.has(k)) {
        trackedTokenMeta.delete(k)
        trackedTokens.delete(k)
      }
    }
  }
}

function selectBatchTokens(now = Date.now()): string[] {
  const entries = [...trackedTokenMeta.entries()]
    .filter(([k]) => trackedTokens.has(k))
    .sort((a, b) => {
      // Freshly discovered pools (<30m) and active high-volume tokens get top priority
      const aFresh = now - a[1].lastSeenAt < 30 * 60 * 1000 ? 1 : 0
      const bFresh = now - b[1].lastSeenAt < 30 * 60 * 1000 ? 1 : 0
      if (bFresh !== aFresh) return bFresh - aFresh
      if (Math.abs(b[1].score - a[1].score) >= 0.5) return b[1].score - a[1].score
      return b[1].lastSeenAt - a[1].lastSeenAt
    })
    .map(([k]) => k)
  // Include any trackedTokens not yet in meta
  for (const k of trackedTokens) {
    if (!trackedTokenMeta.has(k)) entries.push(k)
  }
  if (entries.length <= 90) return entries
  // Hot top-60 polled EVERY 5s cycle + 30 rotating slots so ALL 360 tracked tokens are refreshed within ~45s
  const hot = entries.slice(0, 60)
  const tail = entries.slice(60)
  const rotCount = Math.min(30, tail.length)
  const rotated: string[] = []
  const start = batchRotationCursor % tail.length
  for (let i = 0; i < rotCount; i += 1) {
    rotated.push(tail[(start + i) % tail.length])
  }
  batchRotationCursor = (start + rotCount) % tail.length
  return [...hot, ...rotated]
}
const symbolAnomalies = new Map<string, { addrs: Set<string>; firstAt: number }>()
const smartMoneyBuys = new Map<string, { wallets: Set<string>; lastAt: number }>()
const canonicalBySymbol = new Map<string, { token: string; liq: number; seenAt: number }>()
const CANONICAL_SYMBOL_TTL_MS = 6 * 60 * 60 * 1000
let ethPriceHistory: Array<{ t: number; p: number }> = []
let lastDisplay: FlowToken[] = []

function recordEthPrice(ethUsd: number | null, now = Date.now()): number {
  if (ethUsd && ethUsd > 0) {
    const last = ethPriceHistory[ethPriceHistory.length - 1]
    if (!last || now - last.t >= 15_000) {
      ethPriceHistory.push({ t: now, p: ethUsd })
    }
    ethPriceHistory = ethPriceHistory.filter((pt) => now - pt.t <= 10 * 60 * 1000)
  }
  const ref = ethPriceHistory.find((pt) => now - pt.t >= 4 * 60 * 1000) ?? ethPriceHistory[0]
  if (!ref || !ethUsd || !(ref.p > 0)) return 0
  return ((ethUsd - ref.p) / ref.p) * 100
}

const NEW_WINDOW_MS = 45 * 60 * 1000
const COOLDOWN_MS = 15 * 60 * 1000
const MIN_STOP_RECLAIM_WAIT_MS = 10 * 60 * 1000
const STOP_RECLAIM_BUFFER = 1.03
const STOP_RECLAIM_MAX_BUFFER = 1.12
const MAX_MEMORY_PAIRS = 360
const LOSS_WINDOW_24H_MS = 24 * 60 * 60 * 1000
const TWO_STRIKE_BAN_MS = 12 * 60 * 60 * 1000
const SYMBOL_BAN_MS = 12 * 60 * 60 * 1000

export function banSymbol(symbol: string, durationMs = SYMBOL_BAN_MS, now = Date.now()): void {
  const sym = symbol.trim().toUpperCase()
  if (!sym) return
  if (!memory.bannedSymbols) memory.bannedSymbols = {}
  memory.bannedSymbols[sym] = Math.max(memory.bannedSymbols[sym] ?? 0, now + durationMs)
}

export function isSymbolBanned(symbol: string, now = Date.now()): boolean {
  const sym = symbol.trim().toUpperCase()
  if (!sym || !memory.bannedSymbols) return false
  const until = memory.bannedSymbols[sym]
  if (!until) return false
  if (now >= until) {
    delete memory.bannedSymbols[sym]
    return false
  }
  return true
}

export function banTokenAddress(tokenAddress: string, durationMs = SYMBOL_BAN_MS, now = Date.now()): void {
  const addr = tokenAddress.trim().toLowerCase()
  if (!/^0x[0-9a-f]{40}$/.test(addr)) return
  if (!memory.bannedTokens) memory.bannedTokens = {}
  memory.bannedTokens[addr] = Math.max(memory.bannedTokens[addr] ?? 0, now + durationMs)
}

export function isTokenBanned(tokenAddress: string, now = Date.now()): boolean {
  const addr = tokenAddress.trim().toLowerCase()
  if (DEFAULT_BANNED_TOKENS.includes(addr)) return true
  if (!addr || !memory.bannedTokens) return false
  const until = memory.bannedTokens[addr]
  if (!until) return false
  if (now >= until) {
    delete memory.bannedTokens[addr]
    return false
  }
  return true
}

/**
 * Tracks repeated scam/clone contracts sharing the same ticker (e.g. serial $SI LP-pull farm).
 * Always bans the specific failing contract address (2h), and if >= 2 distinct contracts with the
 * same symbol fail safety within 60m, bans fresh/low-liq clones of that ticker for 12h while NEVER
 * blinding the bot to a canonical high-liquidity established pool (e.g. real $Orion).
 */
export function noteSymbolAnomaly(symbol: string, tokenAddress: string, now = Date.now()): boolean {
  const sym = symbol.trim().toUpperCase()
  if (!sym) return false
  const addr = tokenAddress.toLowerCase()
  banTokenAddress(addr, 2 * 60 * 60 * 1000, now)
  let rec = symbolAnomalies.get(sym)
  if (!rec || now - rec.firstAt > 60 * 60 * 1000) {
    rec = { addrs: new Set<string>(), firstAt: now }
    symbolAnomalies.set(sym, rec)
  }
  rec.addrs.add(addr)
  if (rec.addrs.size >= 2) {
    for (const badAddr of rec.addrs) {
      banTokenAddress(badAddr, SYMBOL_BAN_MS, now)
    }
    banSymbol(sym, SYMBOL_BAN_MS, now)
    return true
  }
  return false
}

export function banDeployer(address: string | null | undefined): void {
  if (!address || !/^0x[0-9a-fA-F]{40}$/.test(address.trim())) return
  const key = address.trim().toLowerCase()
  if (!memory.bannedDeployers) memory.bannedDeployers = [...DEFAULT_BANNED_DEPLOYERS]
  if (!memory.bannedDeployers.includes(key)) {
    memory.bannedDeployers.push(key)
  }
}

export function isDeployerBanned(address: string | null | undefined): boolean {
  if (!address) return false
  const key = address.trim().toLowerCase()
  if (DEFAULT_BANNED_DEPLOYERS.includes(key)) return true
  return Array.isArray(memory.bannedDeployers) && memory.bannedDeployers.includes(key)
}

export function getSmartWallets(): string[] {
  return Array.isArray(memory.smartWallets) ? memory.smartWallets : []
}

export function mutateSmartWallet(action: 'add' | 'remove', rawAddress: string): string[] {
  const clean = rawAddress.trim().toLowerCase()
  if (!/^0x[0-9a-f]{40}$/.test(clean)) return getSmartWallets()
  if (!Array.isArray(memory.smartWallets)) memory.smartWallets = []
  if (action === 'add') {
    if (!memory.smartWallets.includes(clean)) {
      memory.smartWallets = [clean, ...memory.smartWallets].slice(0, 30)
    }
  } else {
    memory.smartWallets = memory.smartWallets.filter((w) => w !== clean)
  }
  return memory.smartWallets
}

export function noteSmartMoneyBuy(tokenAddress: string, walletAddress: string, now = Date.now()): void {
  const tokenKey = tokenAddress.trim().toLowerCase()
  const walletKey = walletAddress.trim().toLowerCase()
  if (!/^0x[0-9a-f]{40}$/.test(tokenKey) || isQuoteToken(tokenKey)) return
  trackedTokens.add(tokenKey)
  touchTrackedToken(tokenKey, 4.5, now)
  let rec = smartMoneyBuys.get(tokenKey)
  if (!rec || now - rec.lastAt > 15 * 60 * 1000) {
    rec = { wallets: new Set<string>(), lastAt: now }
    smartMoneyBuys.set(tokenKey, rec)
  }
  rec.wallets.add(walletKey)
  rec.lastAt = now
}

export function getSmartMoneyBuyCount(tokenAddress: string, now = Date.now()): number {
  const rec = smartMoneyBuys.get(tokenAddress.toLowerCase())
  if (!rec) return 0
  if (now - rec.lastAt > 15 * 60 * 1000) {
    smartMoneyBuys.delete(tokenAddress.toLowerCase())
    return 0
  }
  return rec.wallets.size
}

/** Marks a fresh launch token as emitted ONLY after rugCheck passes (prevents transient retries from burning the slot). */
export function commitLaunchSnipeEmitted(tokenAddress: string): void {
  const mem = remember(tokenAddress.toLowerCase())
  mem.emittedYoung = true
}

export function exportMemory(): ScannerMemory {
  return memory
}

export function importMemory(next: ScannerMemory | null): void {
  if (!next || typeof next !== 'object' || !next.pairs) return
  const mergedDeployers = new Set<string>([
    ...DEFAULT_BANNED_DEPLOYERS,
    ...(Array.isArray(next.bannedDeployers) ? next.bannedDeployers.map((a) => a.toLowerCase()) : []),
  ])
  const mergedSmart = Array.isArray(next.smartWallets)
    ? [...new Set(next.smartWallets.map((a) => a.toLowerCase()).filter((a) => /^0x[0-9a-f]{40}$/.test(a)))]
    : []
  memory = {
    ...next,
    bannedSymbols: next.bannedSymbols ?? {},
    bannedTokens: next.bannedTokens ?? {},
    bannedDeployers: [...mergedDeployers],
    smartWallets: mergedSmart,
    launchBreaker: next.launchBreaker,
  }
  const cutoffMs = Date.now() - 48 * 60 * 60 * 1000
  for (const [addr, mem] of Object.entries(memory.pairs)) {
    const lastPt = Array.isArray(mem?.prices) && mem.prices.length > 0 ? mem.prices[mem.prices.length - 1] : null
    if (/^0x[0-9a-fA-F]{40}$/.test(addr) && !isQuoteToken(addr) && lastPt && lastPt.t >= cutoffMs) {
      touchTrackedToken(addr, 1.5, lastPt.t)
    }
  }
}

function launchUtcDayKey(ts = Date.now()): string {
  return new Date(ts).toISOString().slice(0, 10)
}

function ensureLaunchBreaker(now = Date.now()): LaunchBreakerMemory {
  const today = launchUtcDayKey(now)
  const cur = memory.launchBreaker
  if (!cur || cur.dayUtc !== today) {
    memory.launchBreaker = {
      dayUtc: today,
      consecLosses: 0,
      dailyLossUsd: 0,
      pausedUntil: cur && cur.pausedUntil > now ? cur.pausedUntil : 0,
      reason: cur && cur.pausedUntil > now ? cur.reason : null,
    }
  }
  return memory.launchBreaker!
}

export function getLaunchBreakerStatus(now = Date.now()): {
  active: boolean
  remainingMin: number
  consecLosses: number
  dailyLossUsd: number
  reason: string | null
} {
  const lb = ensureLaunchBreaker(now)
  const active = lb.pausedUntil > now
  return {
    active,
    remainingMin: active ? Math.max(1, Math.ceil((lb.pausedUntil - now) / 60_000)) : 0,
    consecLosses: lb.consecLosses,
    dailyLossUsd: Number(lb.dailyLossUsd.toFixed(2)),
    reason: active ? lb.reason : null,
  }
}

export function recordLaunchTradeOutcome(
  pnlUsd: number,
  equityUsd: number,
  now = Date.now(),
): { tripped: boolean; reason: string | null } {
  const cfg = getConfig()
  const lb = ensureLaunchBreaker(now)
  if (pnlUsd > 0) {
    lb.consecLosses = 0
    lb.dailyLossUsd = Math.max(0, lb.dailyLossUsd - pnlUsd)
    return { tripped: false, reason: null }
  }
  if (pnlUsd < 0) {
    lb.consecLosses += 1
    lb.dailyLossUsd += Math.abs(pnlUsd)
    const lossPctOfEq = equityUsd > 0 ? (lb.dailyLossUsd / equityUsd) * 100 : 0
    if (lb.consecLosses >= cfg.launchBreakerConsecLosses) {
      const reason = `${lb.consecLosses} consecutive Track B losses`
      lb.pausedUntil = now + cfg.launchBreakerPauseMin * 60_000
      lb.reason = reason
      lb.consecLosses = 0
      return { tripped: true, reason }
    }
    if (lossPctOfEq >= cfg.launchBreakerDailyLossPct) {
      const reason = `Track B daily loss -${lossPctOfEq.toFixed(1)}% >= -${cfg.launchBreakerDailyLossPct}%`
      lb.pausedUntil = now + cfg.launchBreakerPauseMin * 60_000
      lb.reason = reason
      lb.consecLosses = 0
      return { tripped: true, reason }
    }
  }
  return { tripped: false, reason: null }
}

/**
 * Records a post-stop-loss cooldown on a token.
 * - 1st loss in 24h: 4h cooldown, overridable AT MOST ONCE in 24h after >=10m if price reclaims >= +3% above entry
 *   (disabled for Track B launches where reclaims are statistically bull traps).
 * - 2nd loss in 24h (2-Strike Rule): hard 12-hour ban with NO reclaim override.
 */
export function noteStopLossExit(
  tokenAddress: string,
  entryPrice?: number,
  now = Date.now(),
  disableReclaim = false,
): void {
  const cfg = getConfig()
  const key = tokenAddress.toLowerCase()
  const mem = remember(key)
  const recentLosses = (mem.lossHistory ?? []).filter((t) => now - t < LOSS_WINDOW_24H_MS)
  recentLosses.push(now)
  mem.lossHistory = recentLosses
  mem.tpExit = undefined

  if (recentLosses.length >= 2) {
    mem.hardBanUntil = now + TWO_STRIKE_BAN_MS
    mem.stopCooldownUntil = mem.hardBanUntil
    mem.stopExitedAt = now
    mem.stopEntryPrice = undefined
    return
  }

  mem.stopCooldownUntil = now + cfg.stopLossCooldownMin * 60 * 1000
  mem.stopExitedAt = now
  mem.stopEntryPrice = !disableReclaim && entryPrice && entryPrice > 0 ? entryPrice : undefined
}

export function canReclaimStopCooldown(mem: PairMemory | undefined, priceUsd: number, now = Date.now()): boolean {
  if (!mem?.stopCooldownUntil || now >= mem.stopCooldownUntil) return false
  if (mem.hardBanUntil && now < mem.hardBanUntil) return false
  if (mem.reclaimUsedAt && now - mem.reclaimUsedAt < LOSS_WINDOW_24H_MS) return false
  if (!mem.stopExitedAt || now - mem.stopExitedAt < MIN_STOP_RECLAIM_WAIT_MS) return false
  if (!mem.stopEntryPrice || !(mem.stopEntryPrice > 0) || !(priceUsd > 0)) return false
  return (
    priceUsd >= mem.stopEntryPrice * STOP_RECLAIM_BUFFER &&
    priceUsd <= mem.stopEntryPrice * STOP_RECLAIM_MAX_BUFFER
  )
}

export function canReclaimViaPullbackOnly(mem: PairMemory | undefined, priceUsd: number, now = Date.now()): boolean {
  if (!mem?.stopCooldownUntil || now >= mem.stopCooldownUntil) return false
  if (mem.hardBanUntil && now < mem.hardBanUntil) return false
  if (mem.reclaimUsedAt && now - mem.reclaimUsedAt < LOSS_WINDOW_24H_MS) return false
  if (!mem.stopExitedAt || now - mem.stopExitedAt < MIN_STOP_RECLAIM_WAIT_MS) return false
  if (!mem.stopEntryPrice || !(mem.stopEntryPrice > 0) || !(priceUsd > 0)) return false
  return priceUsd > mem.stopEntryPrice * STOP_RECLAIM_MAX_BUFFER
}

export function consumeStopReclaim(tokenAddress: string, now = Date.now()): void {
  const key = tokenAddress.toLowerCase()
  const mem = memory.pairs[key]
  if (mem) {
    mem.reclaimUsedAt = now
    mem.stopCooldownUntil = undefined
    mem.stopExitedAt = undefined
    mem.stopEntryPrice = undefined
  }
}

export function getStopCooldownRemainingMs(
  tokenAddress: string,
  now = Date.now(),
  currentPrice?: number,
  allowPullbackReclaim = false,
): number {
  const key = tokenAddress.toLowerCase()
  const mem = memory.pairs[key]
  if (mem?.hardBanUntil && now < mem.hardBanUntil) {
    return Math.max(0, mem.hardBanUntil - now)
  }
  if (!mem?.stopCooldownUntil || now >= mem.stopCooldownUntil) return 0
  if (
    currentPrice != null &&
    (canReclaimStopCooldown(mem, currentPrice, now) ||
      (allowPullbackReclaim && canReclaimViaPullbackOnly(mem, currentPrice, now)))
  ) {
    return 0
  }
  return Math.max(0, mem.stopCooldownUntil - now)
}

/**
 * Records a Take-Profit exit so if price continues climbing above the TP exit price
 * within the quick re-entry window (default 30m), the bot can re-enter at reduced size (15%).
 */
export function noteTakeProfitExit(tokenAddress: string, exitPrice: number, now = Date.now()): void {
  const cfg = getConfig()
  const key = tokenAddress.toLowerCase()
  const mem = remember(key)
  mem.stopCooldownUntil = undefined
  mem.last = {}
  mem.tpExit = {
    price: exitPrice,
    exitedAt: now,
    expiresAt: now + cfg.tpReentryWindowMin * 60 * 1000,
  }
}

export function consumeTpReentry(tokenAddress: string): void {
  const key = tokenAddress.toLowerCase()
  const mem = memory.pairs[key]
  if (mem) mem.tpExit = undefined
}

export function notePool(pool: PendingPool): void {
  feeByPool.set(pool.pool.toLowerCase(), pool.fee)
  if (!isQuoteToken(pool.token0)) touchTrackedToken(pool.token0, 3.5)
  if (!isQuoteToken(pool.token1)) touchTrackedToken(pool.token1, 3.5)
  if (pending.some((item) => item.pool.toLowerCase() === pool.pool.toLowerCase())) return
  pending.push(pool)
  if (pending.length > 80) {
    pending.splice(0, pending.length - 80)
  }
}

export function trackToken(tokenAddress: string): void {
  touchTrackedToken(tokenAddress, 3)
}

export function watchChain(): void {
  startChainWatch((event) => {
    notePool({
      pool: event.pool,
      token0: event.token0,
      token1: event.token1,
      fee: event.fee,
      seenAt: Date.now(),
      nextTry: 0,
    })
  })
}

function isProtectedMemoryPair(mem: PairMemory | undefined, now: number): boolean {
  if (!mem) return false
  if (mem.stopCooldownUntil && now < mem.stopCooldownUntil) return true
  if (mem.hardBanUntil && now < mem.hardBanUntil) return true
  if (mem.tpExit && now <= mem.tpExit.expiresAt) return true
  if (Array.isArray(mem.lossHistory) && mem.lossHistory.some((t) => now - t < LOSS_WINDOW_24H_MS)) return true
  return false
}

function remember(key: string): PairMemory {
  const existing = memory.pairs[key]
  if (existing) return existing
  const created: PairMemory = { prices: [], emittedYoung: false, emittedNew: false, last: {} }
  memory.pairs[key] = created
  const keys = Object.keys(memory.pairs)
  if (keys.length > MAX_MEMORY_PAIRS) {
    const now = Date.now()
    const evictable = keys
      .filter((k) => k !== key && !isProtectedMemoryPair(memory.pairs[k], now))
      .sort(
        (a, b) =>
          (memory.pairs[a]?.prices.at(-1)?.t ?? 0) - (memory.pairs[b]?.prices.at(-1)?.t ?? 0),
      )
    const toRemove = Math.min(evictable.length, keys.length - MAX_MEMORY_PAIRS)
    for (const k of evictable.slice(0, toRemove)) delete memory.pairs[k]
  }
  return memory.pairs[key] ?? created
}

const EXCLUDED_MAJORS_AND_STABLES = new Set([
  // Native & LSTs
  'ETH',
  'WETH',
  'STETH',
  'WSTETH',
  'RETH',
  'CBETH',
  'WEETH',
  'EZETH',
  // Stablecoins & dollar variants
  'USDG',
  'USGD',
  'USDC',
  'USDC.E',
  'USDBC',
  'USDT',
  'USDT0',
  'DAI',
  'USDE',
  'SUSDE',
  'USDS',
  'FRAX',
  'LUSD',
  'PYUSD',
  'FDUSD',
  'TUSD',
  'BUSD',
  'GUSD',
  'EURC',
  'EURT',
  'PAXG',
  // Large-cap crypto majors (low intraday volatility)
  'BTC',
  'WBTC',
  'CBBTC',
  'TBTC',
  'SOL',
  'WSOL',
  'BNB',
  'WBNB',
  'TAO',
  'LINK',
  'UNI',
  'AAVE',
  'ARB',
  'OP',
  'AVAX',
  'XRP',
  'ADA',
  'SUI',
  'DOGE',
  'MATIC',
  'POL',
  'DOT',
  'ATOM',
  'LTC',
  'BCH',
  'TON',
  'TRX',
  // Tokenized equities / RWA stocks on Robinhood Chain
  'CRCL',
  'NVDA',
  'TSLA',
  'AAPL',
  'MSFT',
  'AMZN',
  'GOOGL',
  'META',
  'COIN',
  'HOOD',
  'MSTR',
  'NFLX',
  'SPY',
  'QQQ',
])

function isMajorOrStableSymbol(symbol: string, name: string): boolean {
  const upper = symbol.toUpperCase()
  if (EXCLUDED_MAJORS_AND_STABLES.has(upper)) return true
  // Also catch impersonator / bridged variants like USDG.e, USGD, WETH9, USD*, etc.
  if (/^(W?ETH\d*|USD[A-Z0-9._-]*|USGD\d*|W?BTC\d*|USDT\d*|USDC\d*)$/i.test(upper)) return true
  const nameUpper = name.trim().toUpperCase()
  if (
    nameUpper === 'ETHER' ||
    nameUpper === 'ETHEREUM' ||
    nameUpper === 'WRAPPED ETHER' ||
    nameUpper === 'USD COIN' ||
    nameUpper === 'TETHER USD' ||
    nameUpper === 'BITTENSOR' ||
    nameUpper.includes('ROBINHOOD TOKEN') ||
    nameUpper.includes('GLOBAL DOLLAR') ||
    nameUpper.includes('TOKENIZED') ||
    nameUpper.includes('TREASURY') ||
    nameUpper.includes('LIQUID STAKING') ||
    /\b(STOCK|EQUITY|ETF)\b/.test(nameUpper)
  ) {
    return true
  }
  return false
}

function cleanSymbol(symbol: string): string {
  const cleaned = symbol.replace(/[^A-Za-z0-9._-]/g, '').slice(0, 16)
  return cleaned || 'TOKEN'
}

function tradable(
  pair: DexPair,
): { address: string; symbol: string; name: string; quoteToken: 'WETH' | 'USDG' | 'ETH'; isV4: boolean } | null {
  const config = getConfig()
  // Exclude overly heavy / sluggish pools (e.g. >$500k liq) where +20% TP momentum rarely materializes
  if (pair.liquidityUsd > config.maxLiquidityUsd) return null
  // Support Uniswap V3 (42-char pool) and Uniswap V4 (66-char PoolId); exclude V2 and non-Uniswap DEXes
  const isV4 = pair.pairAddress.length === 66 || pair.labels.some((l) => l.toLowerCase() === 'v4')
  const isV3 = pair.pairAddress.length === 42 && !isV4
  if (!isV3 && !isV4) return null
  if (pair.dexId && !pair.dexId.toLowerCase().includes('uniswap')) return null
  if (pair.labels.some((l) => l.toLowerCase() === 'v2')) return null

  const baseIsQuote = isQuoteToken(pair.baseToken.address)
  const quoteIsQuote = isQuoteToken(pair.quoteToken.address)
  if (!baseIsQuote && !quoteIsQuote) return null
  if (baseIsQuote && quoteIsQuote) return null
  const side = !baseIsQuote ? pair.baseToken : pair.quoteToken
  const quoteSide = baseIsQuote ? pair.baseToken : pair.quoteToken
  if (!side || !quoteSide) return null
  const qAddr = quoteSide.address.toLowerCase()
  // Native ETH (0x0) pools exist on Uniswap V4 only
  if (qAddr === ZERO_ADDRESS && !isV4) return null
  const symbol = cleanSymbol(side.symbol)
  if (isMajorOrStableSymbol(symbol, side.name || '')) return null
  const quoteToken: 'WETH' | 'USDG' | 'ETH' =
    qAddr === ADDRESSES.usdg.toLowerCase() ? 'USDG' : qAddr === ZERO_ADDRESS ? 'ETH' : 'WETH'
  try {
    return { address: getAddress(side.address), symbol, name: side.name || side.symbol, quoteToken, isV4 }
  } catch {
    return null
  }
}

interface Trigger {
  code:
    | 'launch_snipe'
    | 'launch_pullback'
    | 'hft_flow'
    | 'smart_money'
    | 'pullback'
    | 'rs_leader'
    | 'tp_reentry'
    | 'volume'
    | 'buy'
    | 'breakout'
    | 'new'
  reason: string
}

function triggersFor(
  pair: DexPair,
  token: string,
  now: number,
  regime?: MarketRegimeState,
  quoteToken: 'WETH' | 'USDG' | 'ETH' = 'WETH',
  ethChangeM5 = 0,
  isHookedLaunchpad = false,
): {
  triggers: Trigger[]
  isTpReentry: boolean
  isReclaimReentry: boolean
  isLaunchSnipe: boolean
  isPullback: boolean
  conviction: 'base' | 'strong' | 'a_plus'
} {
  const config = getConfig()
  const key = token.toLowerCase()
  const mem = remember(key)
  const last = mem.prices[mem.prices.length - 1]
  if (!last || now - last.t >= 60_000) mem.prices.push({ t: now, p: pair.priceUsd })
  const hourAgo = now - 60 * 60 * 1000
  mem.prices = mem.prices.filter((point) => point.t >= hourAgo)
  mem.peakSeenPrice = Math.max(mem.peakSeenPrice ?? 0, pair.priceUsd)

  // Clear expired quick post-TP re-entry window
  if (mem.tpExit && now > mem.tpExit.expiresAt) {
    mem.tpExit = undefined
  }

  // Enforce 12-hour hard ban (2 losses in 24h — NO reclaim override)
  if (mem.hardBanUntil && now < mem.hardBanUntil) {
    return { triggers: [], isTpReentry: false, isReclaimReentry: false, isLaunchSnipe: false, isPullback: false, conviction: 'base' }
  }

  // Smart 4-hour post-stop-loss cooldown:
  // Blocks falling/choppy coins for 4h, EXCEPT after >=10m cooling (max 1 reclaim per 24h):
  // - +3%..+12% above stopped-out entry: full reclaim window
  // - > +12% above stopped-out entry: pullback-only re-entry (never chase parabolic tops!)
  let isReclaimReentry = false
  let reclaimPullbackOnly = false
  if (mem.stopCooldownUntil && now < mem.stopCooldownUntil) {
    if (canReclaimStopCooldown(mem, pair.priceUsd, now)) {
      isReclaimReentry = true
    } else if (canReclaimViaPullbackOnly(mem, pair.priceUsd, now)) {
      isReclaimReentry = true
      reclaimPullbackOnly = true
    } else {
      return { triggers: [], isTpReentry: false, isReclaimReentry: false, isLaunchSnipe: false, isPullback: false, conviction: 'base' }
    }
  }

  const found: Trigger[] = []
  let isTpReentry = false

  // --- TRACK B: ADAPTIVE LAUNCH SNIPE (45s verified LP-locked/burned + First Pullback Dip-Buy Snipe) ---
  const created = pair.pairCreatedAt
  const ageMs = created ? now - created : null
  const totalM5 = pair.buysM5 + pair.sellsM5
  const buyPctM5 = totalM5 > 0 ? (pair.buysM5 / totalM5) * 100 : 0
  const minLaunchAgeMs = regime?.regime === 'RISK_OFF' ? 180_000 : 45_000
  const minPullbackAgeMs = regime?.regime === 'RISK_OFF' ? 180_000 : 60_000
  const minLaunchSells = regime?.regime === 'RISK_OFF' ? 5 : 3
  const minLaunchVolM5 = config.launchMinVolM5Usd
  const launchRetryReady = !mem.lastLaunchAttempt || now - mem.lastLaunchAttempt >= 45_000
  const launchAgeMin = ageMs !== null && ageMs > 0 ? Math.max(0.75, Math.min(5, ageMs / 60_000)) : 1
  const launchSwapsPerMin = totalM5 / launchAgeMin
  const isSybilChurnLaunch = pair.liquidityUsd < 25_000 && launchSwapsPerMin > 55
  const minLaunchLiqUsd = isHookedLaunchpad
    ? Math.max(config.minLiquidityUsd, 7_500)
    : Math.max(config.smartAgeBypassLiqUsd, 10_000)
  const effectiveLaunchMaxChangeM5 = isHookedLaunchpad
    ? Math.max(config.launchMaxChangeM5Pct, 180)
    : config.launchMaxChangeM5Pct

  // Track B #2: Track launch peak & dip low during first 10 minutes for First Pullback Snipe
  // Reject wash-bot farms generating >180 swaps in 5m or >55 swaps/min on <$25k pools (post-$LAURA & post-$ASTRA)
  if (ageMs !== null && ageMs >= 0 && ageMs <= 600_000 && totalM5 <= 180 && !isSybilChurnLaunch) {
    mem.launchPeakPrice = Math.max(mem.launchPeakPrice ?? 0, pair.priceUsd)
    if (mem.launchPeakPrice > 0 && pair.priceUsd <= mem.launchPeakPrice * 0.88) {
      mem.launchDipLow = Math.min(mem.launchDipLow ?? pair.priceUsd, pair.priceUsd)
    }
    const launchDdPct =
      mem.launchPeakPrice > 0 ? ((mem.launchPeakPrice - pair.priceUsd) / mem.launchPeakPrice) * 100 : 0
    const launchBouncePct =
      mem.launchDipLow && mem.launchDipLow > 0
        ? ((pair.priceUsd - mem.launchDipLow) / mem.launchDipLow) * 100
        : 0
    if (
      ageMs >= minPullbackAgeMs &&
      !mem.emittedYoung &&
      launchRetryReady &&
      launchDdPct >= 12 &&
      launchDdPct <= 32 &&
      launchBouncePct >= 3 &&
      pair.liquidityUsd >= minLaunchLiqUsd &&
      pair.buysM5 >= 8 &&
      pair.sellsM5 >= minLaunchSells &&
      buyPctM5 >= 62 &&
      pair.volumeM5 >= minLaunchVolM5
    ) {
      mem.lastLaunchAttempt = now
      return {
        triggers: [
          {
            code: 'launch_pullback',
            reason: `LAUNCH PULLBACK SNIPE age ${formatAge(ageMs)} (-${launchDdPct.toFixed(0)}% dip, +${launchBouncePct.toFixed(1)}% bounce, ${pair.buysM5}b/${pair.sellsM5}s)`,
          },
        ],
        isTpReentry: false,
        isReclaimReentry: false,
        isLaunchSnipe: true,
        isPullback: true,
        conviction: 'strong',
      }
    }
  }

  // Direct launch_snipe: ONLY early start (45s–180s), disabled in RISK_OFF, capped at +launchMaxChangeM5Pct (+85%),
  // and protected against wash-bot farms (totalM5 <= 180). Launches aged 3m–10m MUST wait for launch_pullback!
  if (
    regime?.regime !== 'RISK_OFF' &&
    ageMs !== null &&
    ageMs >= minLaunchAgeMs &&
    ageMs <= 180_000 &&
    totalM5 <= 180 &&
    !isSybilChurnLaunch &&
    !mem.emittedYoung &&
    launchRetryReady &&
    pair.liquidityUsd >= minLaunchLiqUsd &&
    pair.buysM5 >= 8 &&
    pair.sellsM5 >= minLaunchSells &&
    pair.buysM5 > pair.sellsM5 &&
    buyPctM5 >= 68 &&
    buyPctM5 <= 94 &&
    pair.changeM5 >= 15 &&
    pair.changeM5 <= effectiveLaunchMaxChangeM5 &&
    pair.volumeM5 >= minLaunchVolM5
  ) {
    mem.lastLaunchAttempt = now
    return {
      triggers: [
        {
          code: 'launch_snipe',
          reason: `LAUNCH SNIPE age ${formatAge(ageMs)} (${pair.buysM5}b/${pair.sellsM5}s ${Math.round(buyPctM5)}%, +${pair.changeM5.toFixed(0)}% 5m)`,
        },
      ],
      isTpReentry: false,
      isReclaimReentry: false,
      isLaunchSnipe: true,
      isPullback: false,
      conviction: 'base',
    }
  }

  // Strict Track B isolation: pairs aged 0-10m belong EXCLUSIVELY to Track B (no leak into Track A, no launch tp_reentry).
  if (ageMs !== null && ageMs >= 0 && ageMs <= 600_000) {
    return {
      triggers: [],
      isTpReentry: false,
      isReclaimReentry: false,
      isLaunchSnipe: false,
      isPullback: false,
      conviction: 'base',
    }
  }

  // --- TRACK A: MATURE PAIRS ---
  // Wash-Trading / Extraction-Bot Guard (post-$AMERICA: $400k volM5 on $30k liq = 13.3x, 1037 txns/5m):
  // Block extreme wash-churn pools where 5m volume >= 4x liquidity or >= 250 swaps/5m on <$150k pools.
  const volToLiqM5 = pair.liquidityUsd > 0 ? pair.volumeM5 / pair.liquidityUsd : 0
  const isWashChurnPool =
    volToLiqM5 >= 4 || (totalM5 >= 250 && pair.liquidityUsd < 150_000)
  if (isWashChurnPool) {
    return {
      triggers: [],
      isTpReentry: false,
      isReclaimReentry: false,
      isLaunchSnipe: false,
      isPullback: false,
      conviction: 'base',
    }
  }

  // Quick post-TP continuation pattern: require confirmed follow-through (+3% above TP, >=68% buy flow, >=8 buys, >=$1.5k 5m vol)
  if (mem.tpExit && now <= mem.tpExit.expiresAt) {
    if (pair.priceUsd > mem.tpExit.price) {
      isTpReentry = true
      const gainAboveTpPct = ((pair.priceUsd - mem.tpExit.price) / mem.tpExit.price) * 100
      const tpReady = !mem.last.tp_reentry || now - mem.last.tp_reentry >= 60_000
      if (
        tpReady &&
        gainAboveTpPct >= 3 &&
        buyPctM5 >= 68 &&
        pair.buysM5 >= 8 &&
        pair.volumeM5 >= 1500 &&
        pair.changeH1 > 0
      ) {
        mem.last.tp_reentry = now
        found.push({
          code: 'tp_reentry',
          reason: `post-TP continuation (+${gainAboveTpPct.toFixed(1)}% above TP)`,
        })
      }
    }
  }

  // Dead-Cat Bounce / Drawdown-from-Peak Guard
  const drawdownFromPeakPct =
    mem.peakSeenPrice && mem.peakSeenPrice > 0
      ? ((mem.peakSeenPrice - pair.priceUsd) / mem.peakSeenPrice) * 100
      : 0
  const isDeadCatZone = drawdownFromPeakPct >= 60
  const isDistributionZone = drawdownFromPeakPct >= 40
  const hasStrongRevival = pair.volumeM5 >= 5000 && pair.buysM5 >= 15 && pair.buysM5 > pair.sellsM5
  if (isDeadCatZone && !hasStrongRevival) {
    return {
      triggers: found,
      isTpReentry: isTpReentry && found.length > 0,
      isReclaimReentry: isReclaimReentry && found.length > 0,
      isLaunchSnipe: false,
      isPullback: false,
      conviction: 'base',
    }
  }

  // Smart 5-minute Anti-Chase Guard & 1h Overheat Guard (for mature pairs):
  // Never chase >+10% 5m green candles, +15% 5m vertical surges, >+30% 1h overheat, or >+12% stop reclaims —
  // allow ONLY pullback (still -6%..-20% off 1h high) or post-TP continuation (tp_reentry).
  const fiveMinAgo = now - 5 * 60 * 1000
  const recentPrices = mem.prices.filter((point) => point.t >= fiveMinAgo)
  const recentLow5m = recentPrices.length >= 2 ? Math.min(...recentPrices.map((point) => point.p)) : 0
  const verticalSurge5m =
    pair.changeM5 > 10 || (recentLow5m > 0 && pair.priceUsd / recentLow5m >= 1.15)
  const isOverheatedH1 = pair.changeH1 > 30
  const pullbackOnlyMode = isOverheatedH1 || reclaimPullbackOnly || verticalSurge5m
  const isOverheatedH24 = (pair.changeH24 ?? 0) > 250

  // Track A #3: Relative Strength vs ETH (prevents fake ETH-pump USD gains from triggering flat WETH pairs)
  const relChangeM5 = quoteToken === 'USDG' ? pair.changeM5 : pair.changeM5 - Math.max(0, ethChangeM5)
  const isRsLeader = !pullbackOnlyMode && ethChangeM5 <= -0.4 && pair.changeM5 >= 2.5 && buyPctM5 >= 65
  if (isRsLeader) {
    found.push({
      code: 'rs_leader',
      reason: `ETH-decoupled leader (+${pair.changeM5.toFixed(1)}% vs ETH ${ethChangeM5.toFixed(1)}%)`,
    })
  }

  // Track A #1: Sub-Minute HFT WebSocket Orderflow Trigger (30s rolling Swap velocity / Whale impulse)
  const hftFlow = getHftOrderflow(key, now)
  const hftReady = !mem.lastHftFlow || now - mem.lastHftFlow >= 120_000
  const hasStrongHftFlow =
    !pullbackOnlyMode && hftReady && hftFlow.buyEth30s >= 0.45 && hftFlow.buys30s >= 4 && hftFlow.buyShare30s >= 78
  const hasHftFlowTrigger =
    !pullbackOnlyMode &&
    hftReady &&
    ((hftFlow.buyEth30s >= 0.25 && hftFlow.buys30s >= 3 && hftFlow.buyShare30s >= 72) ||
      (hftFlow.whaleBuyEth30s >= 0.2 && hftFlow.buyShare30s >= 70 && hftFlow.buys30s >= 2))
  if (hasHftFlowTrigger) {
    found.push({
      code: 'hft_flow',
      reason: `HFT WS FLOW 30s (${hftFlow.buyEth30s.toFixed(2)} ETH, ${hftFlow.buys30s}b ${Math.round(hftFlow.buyShare30s)}%${hftFlow.whaleBuyEth30s >= 0.2 ? `, whale ${hftFlow.whaleBuyEth30s.toFixed(2)}E` : ''})`,
    })
  }

  // Smart-Money Wallet Radar signal (requires genuine live breakout impulse so arb bots in flat high-LP pairs never trigger)
  const smCount = getSmartMoneyBuyCount(key, now)
  const hasSmartCluster =
    !pullbackOnlyMode &&
    smCount >= 2 &&
    relChangeM5 >= 1.5 &&
    pair.changeH1 >= 2 &&
    pair.buysM5 >= 5 &&
    pair.buysM5 > pair.sellsM5 &&
    pair.volumeM5 >= 1000
  if (hasSmartCluster) {
    found.push({
      code: 'smart_money',
      reason: `SMART MONEY CLUSTER (${smCount} tracked wallets bought)`,
    })
  } else if (!pullbackOnlyMode && smCount === 1 && relChangeM5 >= 0.5 && pair.buysM5 >= 3) {
    found.push({
      code: 'smart_money',
      reason: 'SMART MONEY (1 tracked wallet bought)',
    })
  }

  // Live momentum & pool-activity guards (supports early range breakout from flat 1h + calibrated Robinhood Chain turnover):
  const hasRangeBreakout = pair.changeH1 >= -2 && relChangeM5 >= 3 && buyPctM5 >= 65
  const hasPositiveTrend = pair.changeH1 >= config.minTrendH1Pct || hasRangeBreakout
  const hasLiveM5Momentum = relChangeM5 >= config.minTrendM5Pct
  const baseMinVolM5 = regime?.minVolM5 ?? 650
  const minVolM5 = Math.max(baseMinVolM5, Math.min(1200, pair.liquidityUsd * 0.012))
  const hasActiveTurnover =
    pair.volumeM5 >= minVolM5 || (pair.liquidityUsd > 0 && pair.volumeH1 >= pair.liquidityUsd * 0.12)
  const minBuysM5 = regime?.minBuysM5 ?? 6
  const minConfluence = regime?.minConfluence ?? 2
  const hasBuyerDemand = pair.buysM5 >= minBuysM5 && pair.buysM5 > pair.sellsM5 && buyPctM5 >= 60

  // Track A #2: Tight Early Trend Pullback / Higher-Low Entry (dip -6%..-14% off 1h high, fresh +1.5%..+6% bounce, <=+5% 5m)
  // Post-$CHUMP calibration: never buy exhausted +15% bounces under overhead 1h resistance; requires confluence (no solo bypass).
  let isPullback = false
  const pullbackReady = !mem.lastPullback || now - mem.lastPullback >= COOLDOWN_MS
  const pullbackDemandOk = buyPctM5 >= 55 || (hftFlow.buys30s >= 2 && hftFlow.buyShare30s >= 65)
  if (
    pullbackReady &&
    !isDistributionZone &&
    pair.changeH1 >= 10 &&
    pair.changeM5 <= 5 &&
    pair.volumeH1 >= 3000 &&
    pair.volumeM5 >= minVolM5 * 0.7 &&
    pair.buysM5 >= 5 &&
    pullbackDemandOk &&
    relChangeM5 >= 0.5 &&
    mem.prices.length >= 6
  ) {
    const high1h = Math.max(...mem.prices.map((pt) => pt.p))
    const tenMinAgo = now - 10 * 60 * 1000
    const recent10m = mem.prices.filter((pt) => pt.t >= tenMinAgo)
    const low10m = recent10m.length >= 2 ? Math.min(...recent10m.map((pt) => pt.p)) : 0
    const pbDdPct = high1h > 0 ? ((high1h - pair.priceUsd) / high1h) * 100 : 0
    const pbBouncePct = low10m > 0 ? ((pair.priceUsd - low10m) / low10m) * 100 : 0
    if (pbDdPct >= 6 && pbDdPct <= 14 && pbBouncePct >= 1.5 && pbBouncePct <= 6) {
      isPullback = true
      found.push({
        code: 'pullback',
        reason: `trend pullback (-${pbDdPct.toFixed(1)}% off 1h high, +${pbBouncePct.toFixed(1)}% bounce)`,
      })
      if (
        !hasHftFlowTrigger &&
        hftReady &&
        ((hftFlow.buyEth30s >= 0.25 && hftFlow.buys30s >= 3 && hftFlow.buyShare30s >= 72) ||
          (hftFlow.whaleBuyEth30s >= 0.2 && hftFlow.buyShare30s >= 70 && hftFlow.buys30s >= 2))
      ) {
        found.push({
          code: 'hft_flow',
          reason: `HFT WS FLOW 30s (${hftFlow.buyEth30s.toFixed(2)} ETH, ${hftFlow.buys30s}b ${Math.round(hftFlow.buyShare30s)}%)`,
        })
      }
    }
  }

  const hasEarlyMomentum =
    pair.buysM5 >= Math.max(5, minBuysM5) &&
    pair.buysM5 > pair.sellsM5 &&
    pair.volumeM5 >= Math.max(500, minVolM5 * 0.5) &&
    hasPositiveTrend &&
    hasLiveM5Momentum

  let pendingNewFlag: 'young' | 'mature' | null = null
  if (!pullbackOnlyMode && created && now - created >= 0 && now - created <= NEW_WINDOW_MS && hasEarlyMomentum) {
    const age = now - created
    const mature = age >= config.minPairAgeSec * 1000
    const reason = `new pair age ${formatAge(age)} (${pair.buysM5} buys/5m, +${pair.changeM5.toFixed(1)}% 5m)`
    if (!mature && !mem.emittedYoung) {
      pendingNewFlag = 'young'
      found.push({ code: 'new', reason })
    } else if (mature && !mem.emittedNew) {
      pendingNewFlag = 'mature'
      found.push({ code: 'new', reason })
    }
  }

  // Volume spike REQUIRES real buyer demand; in pullbackOnlyMode it is allowed ONLY to confirm an active isPullback
  const rest = Math.max(pair.volumeH1 - pair.volumeM5, 0)
  const baseline = rest / 11
  const volumeReady = !mem.last.volume || now - mem.last.volume >= COOLDOWN_MS
  if (
    (!pullbackOnlyMode || isPullback) &&
    volumeReady &&
    hasPositiveTrend &&
    (hasLiveM5Momentum || isPullback) &&
    hasActiveTurnover &&
    hasBuyerDemand &&
    pair.volumeM5 >= minVolM5
  ) {
    if (baseline <= 1) {
      found.push({
        code: 'volume',
        reason: `volume spike from flat hour (+${pair.changeM5.toFixed(1)}% 5m, ${pair.buysM5} buys/${Math.round(buyPctM5)}%)`,
      })
    } else if (pair.volumeM5 / baseline >= config.volumeSpikeX) {
      found.push({
        code: 'volume',
        reason: `volume spike ${(pair.volumeM5 / baseline).toFixed(1)}x (+${pair.changeM5.toFixed(1)}% 5m, ${pair.buysM5} buys/${Math.round(buyPctM5)}%)`,
      })
    }
  }

  // Live 5-minute buy flow ONLY (no stale H1 window); in pullbackOnlyMode allowed ONLY to confirm an active isPullback
  const buyReady = !mem.last.buy || now - mem.last.buy >= COOLDOWN_MS
  if (
    (!pullbackOnlyMode || isPullback) &&
    buyReady &&
    hasPositiveTrend &&
    (hasLiveM5Momentum || isPullback) &&
    hasActiveTurnover &&
    pair.volumeM5 >= (isPullback ? minVolM5 * 0.7 : minVolM5) &&
    totalM5 >= Math.max(8, minBuysM5)
  ) {
    const effectiveBuyFlowPct = isPullback ? Math.min(config.buyFlowPct, 56) : config.buyFlowPct
    if (buyPctM5 >= effectiveBuyFlowPct || (isPullback && hftFlow.buys30s >= 2 && hftFlow.buyShare30s >= 65)) {
      found.push({
        code: 'buy',
        reason: `live 5m buy flow ${Math.round(buyPctM5)}% (+${pair.changeM5.toFixed(1)}% 5m, +${pair.changeH1.toFixed(1)}% 1h)`,
      })
    }
  }

  const isThinPool = pair.liquidityUsd < 40_000
  const hasLive30sImpulse = hftFlow.buys30s >= 2 && hftFlow.buyShare30s >= 68
  const thinBreakoutOverheated =
    isThinPool &&
    (pair.changeM5 > 6.5 || pair.changeH1 > 20) &&
    !hasHftFlowTrigger &&
    !hasLive30sImpulse &&
    !hasSmartCluster
  const staleOnChainImpulse =
    isThinPool &&
    hftFlow.buyEth60s + hftFlow.sellEth60s > 0 &&
    hftFlow.buys30s === 0 &&
    !hasSmartCluster

  const breakoutReady = !mem.last.breakout || now - mem.last.breakout >= COOLDOWN_MS
  if (
    !pullbackOnlyMode &&
    !thinBreakoutOverheated &&
    !staleOnChainImpulse &&
    breakoutReady &&
    hasLiveM5Momentum &&
    hasActiveTurnover &&
    hasBuyerDemand &&
    pair.volumeM5 >= minVolM5 &&
    pair.changeH1 >= config.breakoutPct
  ) {
    const prior = mem.prices.filter((point) => now - point.t >= 60_000)
    const high = prior.length ? Math.max(...prior.map((point) => point.p)) : 0
    // Require at least 3 minutes of observed price history so brand-new 30s launches don't emit fake breakouts
    const throughHigh = prior.length >= 3 && high > 0 && pair.priceUsd > high * 1.001
    if (throughHigh) {
      found.push({
        code: 'breakout',
        reason: `breakout over 1h high (+${pair.changeM5.toFixed(1)}% 5m, ${pair.buysM5} buys/${Math.round(buyPctM5)}%)`,
      })
    }
  }

  // Stop Reclaim demand guard: require confirmed live buyer flow (>=65% buy share, >=6 buys/5m)
  if (isReclaimReentry && !(buyPctM5 >= 65 && pair.buysM5 >= 6)) {
    return { triggers: [], isTpReentry: false, isReclaimReentry: false, isLaunchSnipe: false, isPullback: false, conviction: 'base' }
  }

  // Breakout-Proximity Guard & Regime Alpha Filter:
  // In NEUTRAL / RISK_OFF tape, block pure reactive volume+buy entries (require hft_flow / smart_money / breakout / pullback / rs_leader / tp_reentry).
  // In RISK_ON, pure volume+buy must still sit within <=4% of the observed 1h high (prevents buying mid-range chop under overhead resistance).
  const onlyVolBuy = found.length > 0 && found.every((t) => t.code === 'volume' || t.code === 'buy')
  if (onlyVolBuy && (thinBreakoutOverheated || staleOnChainImpulse)) {
    return { triggers: [], isTpReentry: false, isReclaimReentry: false, isLaunchSnipe: false, isPullback: false, conviction: 'base' }
  }
  if (onlyVolBuy && regime && regime.regime !== 'RISK_ON') {
    return { triggers: [], isTpReentry: false, isReclaimReentry: false, isLaunchSnipe: false, isPullback: false, conviction: 'base' }
  }
  if (onlyVolBuy && mem.prices.length >= 3) {
    const high1hAll = Math.max(...mem.prices.map((pt) => pt.p))
    const distFromHigh1hPct = high1hAll > 0 ? ((high1hAll - pair.priceUsd) / high1hAll) * 100 : 0
    if (distFromHigh1hPct > 4) {
      return { triggers: [], isTpReentry: false, isReclaimReentry: false, isLaunchSnipe: false, isPullback: false, conviction: 'base' }
    }
  }

  // Post-$SANTABALL 24h Extension Guard: on pairs already up >+250% (>3.5x) in 24h,
  // block late-cycle plain breakout/volume/buy chasing unless confirmed by pullback, tp_reentry, hft_flow, smart_money cluster,
  // or a fresh hooked V4 launchpad graduation breakout (<=12h old, <=+1200% 24h, not in distribution zone).
  const hasConfirmedFreshGraduationBreakout =
    isHookedLaunchpad &&
    ageMs !== null &&
    ageMs > 600_000 &&
    ageMs <= 12 * 60 * 60 * 1000 &&
    (pair.changeH24 ?? 0) <= 1200 &&
    !isDistributionZone &&
    found.some((t) => t.code === 'breakout') &&
    buyPctM5 >= 65 &&
    pair.buysM5 >= 8 &&
    pair.volumeM5 >= 1200
  if (
    isOverheatedH24 &&
    !isPullback &&
    !isTpReentry &&
    !hasHftFlowTrigger &&
    !hasSmartCluster &&
    !hasConfirmedFreshGraduationBreakout
  ) {
    return { triggers: [], isTpReentry: false, isReclaimReentry: false, isLaunchSnipe: false, isPullback: false, conviction: 'base' }
  }

  // Multi-signal confluence gate: require >= 2 simultaneous triggers (prevents weak single-trigger entries)
  // Exempt: confirmed post-TP continuation, explosive new launch, Smart-Money cluster, or Strong HFT WS flow (pullback requires confluence!)
  const hasTpReentry = found.some((t) => t.code === 'tp_reentry')
  const explosiveNewLaunch =
    found.some((t) => t.code === 'new') &&
    regime?.regime !== 'RISK_OFF' &&
    pair.buysM5 >= 10 &&
    buyPctM5 >= 70 &&
    pair.volumeM5 >= 1500
  const hasSingleAlphaBypass = hasTpReentry || explosiveNewLaunch || hasSmartCluster || hasStrongHftFlow

  if (found.length < minConfluence && !hasSingleAlphaBypass) {
    return { triggers: [], isTpReentry: false, isReclaimReentry: false, isLaunchSnipe: false, isPullback: false, conviction: 'base' }
  }

  // Commit cooldowns ONLY after confluence passes so rejected single triggers never burn cooldowns
  for (const t of found) {
    if (t.code === 'volume' || t.code === 'buy' || t.code === 'breakout') {
      mem.last[t.code] = now
    } else if (t.code === 'pullback') {
      mem.lastPullback = now
    } else if (t.code === 'hft_flow') {
      mem.lastHftFlow = now
    }
  }
  if (pendingNewFlag === 'young') mem.emittedYoung = true
  if (pendingNewFlag === 'mature') mem.emittedNew = true

  const conviction: 'base' | 'strong' | 'a_plus' =
    (hasSmartCluster && found.length >= 2) || (found.length >= 3 && (hasHftFlowTrigger || smCount >= 1))
      ? 'a_plus'
      : found.length >= 3 || hasHftFlowTrigger || smCount >= 1 || isRsLeader
        ? 'strong'
        : 'base'

  return {
    triggers: found,
    isTpReentry: isTpReentry && found.length > 0,
    isReclaimReentry: isReclaimReentry && found.length > 0,
    isLaunchSnipe: false,
    isPullback,
    conviction,
  }
}

function scoreOf(liquidityUsd: number, codes: string[]): number {
  let score = Math.log10(Math.max(liquidityUsd, 10))
  if (codes.includes('launch_pullback')) score += 8
  if (codes.includes('launch_snipe')) score += 7
  if (codes.includes('smart_money')) score += 8
  if (codes.includes('hft_flow')) score += 8
  if (codes.includes('pullback')) score += 5
  if (codes.includes('tp_reentry')) score += 6
  if (codes.includes('rs_leader')) score += 4
  if (codes.includes('new')) score += 5
  if (codes.includes('volume')) score += 3
  if (codes.includes('buy')) score += 2
  if (codes.includes('breakout')) score += 3
  return score
}

const REASON_ORDER = [
  'launch_pullback',
  'launch_snipe',
  'smart_money',
  'hft_flow',
  'pullback',
  'tp_reentry',
  'rs_leader',
  'breakout',
  'volume',
  'buy',
  'new',
]

// Verified native Robinhood Chain V4 launchpad hooks (e.g. Pons V2/V3 auto-locked V4 pools).
// Used strictly as a +1.5 candidate ranking tie-breaker — NEVER bypasses rugCheck or V4 hook bytecode inspection!
const VERIFIED_V4_LAUNCHPAD_HOOKS = new Set([
  '0x2c668601193e4a081dd82604785e436aff6a2acc',
  '0x48b8f6ad3a1b4aa477314c9a23035b8f84dde8cc',
  '0x4e3468951d49f2eea976ed0d6e75ffcb44a9a544',
  '0xb496109611aafb4f4b3792fff19f7bc80e5d65cc',
])

function consider(
  pair: DexPair,
  side: { address: string; symbol: string; name: string; quoteToken: 'WETH' | 'USDG' | 'ETH'; isV4: boolean },
  now: number,
  regime?: MarketRegimeState,
  ethChangeM5 = 0,
  ethUsd: number | null = null,
): { row: FlowToken; candidate: Candidate | null } | null {
  const isV4Pool = Boolean(side.isV4 || pair.pairAddress.length === 66)
  let pairAddress = pair.pairAddress
  if (isV4Pool) {
    pairAddress = pair.pairAddress.toLowerCase()
  } else {
    try {
      pairAddress = getAddress(pair.pairAddress)
    } catch {
      return null
    }
    // Selective Mature Verified V3 Track A Mode: allow established non-0.01% V3 runners (>=30m, >=$25k LP, >=$10k 1h vol)
    const v3Fee = feeByPool.get(pair.pairAddress.toLowerCase()) ?? feeFromLabels(pair.labels)
    const v3AgeMs = pair.pairCreatedAt ? now - pair.pairCreatedAt : null
    const isEligibleMatureV3 =
      pair.liquidityUsd >= 25_000 &&
      pair.volumeH1 >= 10_000 &&
      v3AgeMs !== null &&
      v3AgeMs >= 30 * 60 * 1000 &&
      v3Fee !== 100
    if (!isEligibleMatureV3) {
      return {
        row: {
          symbol: side.symbol,
          name: side.name,
          token: side.address,
          pair: pairAddress,
          priceUsd: pair.priceUsd,
          liquidityUsd: pair.liquidityUsd,
          changeH1: pair.changeH1,
          volumeH1: pair.volumeH1,
          trigger: null,
          buysM5: pair.buysM5,
          changeM5: pair.changeM5,
          volumeM5: pair.volumeM5,
        },
        candidate: null,
      }
    }
  }

  // Primary Sub-Second On-Chain V4 Tape Fusion (beats DexScreener 5m/price lag by 15–25s via live Alchemy WS Swap logs):
  const tape = getLiveV4Tape(side.address, now, ethUsd)
  const useLiveTape =
    isV4Pool &&
    tape.fresh &&
    tape.livePriceUsd > 0 &&
    pair.priceUsd > 0 &&
    tape.livePriceUsd >= pair.priceUsd * 0.2 &&
    tape.livePriceUsd <= pair.priceUsd * 5
  const driftPct = useLiveTape ? ((tape.livePriceUsd - pair.priceUsd) / pair.priceUsd) * 100 : 0
  const effectivePair: DexPair = useLiveTape
    ? {
        ...pair,
        priceUsd: tape.livePriceUsd,
        volumeM5: Math.max(pair.volumeM5, tape.volM5Usd),
        buysM5: Math.max(pair.buysM5, tape.buysM5),
        sellsM5: Math.max(pair.sellsM5, tape.sellsM5),
        changeM5: pair.changeM5 + driftPct,
        changeH1: pair.changeH1 + driftPct,
      }
    : pair

  const poolHooks = isV4Pool ? (getCachedV4PoolHooks(pairAddress) ?? tape.hooks) : null
  const isHookedLaunchpad = Boolean(poolHooks && poolHooks !== ZERO_ADDRESS)
  const { triggers, isTpReentry, isReclaimReentry, isLaunchSnipe, isPullback, conviction } = triggersFor(
    effectivePair,
    side.address,
    now,
    regime,
    side.quoteToken,
    ethChangeM5,
    isHookedLaunchpad,
  )
  const ordered = [...triggers].sort((a, b) => REASON_ORDER.indexOf(a.code) - REASON_ORDER.indexOf(b.code))
  const reason = ordered.map((trigger) => trigger.reason).join(' + ')
  const fee = feeByPool.get(pair.pairAddress.toLowerCase()) ?? feeFromLabels(pair.labels)
  const row: FlowToken = {
    symbol: side.symbol,
    name: side.name,
    token: side.address,
    pair: pairAddress,
    priceUsd: effectivePair.priceUsd,
    liquidityUsd: effectivePair.liquidityUsd,
    changeH1: effectivePair.changeH1,
    volumeH1: effectivePair.volumeH1,
    trigger: reason || null,
    buysM5: effectivePair.buysM5,
    changeM5: effectivePair.changeM5,
    volumeM5: effectivePair.volumeM5,
  }
  if (!reason) return { row, candidate: null }
  const launchpadBonus = poolHooks && VERIFIED_V4_LAUNCHPAD_HOOKS.has(poolHooks) ? 1.5 : 0
  return {
    row,
    candidate: {
      ...row,
      trigger: reason,
      reason,
      score: scoreOf(effectivePair.liquidityUsd, ordered.map((trigger) => trigger.code)) + launchpadBonus,
      pairCreatedAt: effectivePair.pairCreatedAt,
      fee,
      quoteToken: side.quoteToken,
      viaUsdg: side.quoteToken === 'USDG',
      isV4: side.isV4,
      isTpReentry,
      isReclaimReentry,
      isLaunchSnipe,
      isPullback,
      conviction,
      triggerCount: ordered.length,
      triggerCodes: ordered.map((trigger) => trigger.code),
      hasMarketTrigger: ordered.some((trigger) => trigger.code !== 'new'),
      buysM5: effectivePair.buysM5,
      sellsM5: effectivePair.sellsM5,
    },
  }
}

async function discoverIndexedPools(ethUsd: number | null): Promise<DexPair[]> {
  const now = Date.now()
  const extra: DexPair[] = []
  const alive = pending.filter((item) => now - item.seenAt <= 30 * 60 * 1000)
  if (alive.length === 0) {
    pending.length = 0
    return extra
  }

  // Batch-query up to 30 NEWEST pending pools in 1 single DexScreener batch call (beats 1-by-1 10x!)
  const newestFirst = [...alive].reverse()
  const batchTokens: string[] = []
  const seenTok = new Set<string>()
  for (const item of newestFirst) {
    const tok = (isQuoteToken(item.token0) ? item.token1 : item.token0).toLowerCase()
    if (!seenTok.has(tok) && !isQuoteToken(tok)) {
      seenTok.add(tok)
      batchTokens.push(tok)
      if (batchTokens.length >= 30) break
    }
  }

  const foundByPool = new Map<string, DexPair>()
  const foundByToken = new Map<string, DexPair>()
  if (batchTokens.length > 0) {
    const batchPairs = await getTokensBatch(batchTokens).catch(() => [] as DexPair[])
    for (const p of batchPairs) {
      foundByPool.set(p.pairAddress.toLowerCase(), p)
      const tok = (isQuoteToken(p.baseToken.address) ? p.quoteToken.address : p.baseToken.address).toLowerCase()
      const prev = foundByToken.get(tok)
      if (!prev || p.liquidityUsd > prev.liquidityUsd) {
        foundByToken.set(tok, p)
      }
    }
  }

  const kept: PendingPool[] = []
  let synthProbes = 0
  for (const item of newestFirst) {
    const poolKey = item.pool.toLowerCase()
    const tok = (isQuoteToken(item.token0) ? item.token1 : item.token0).toLowerCase()
    const matched = foundByPool.get(poolKey) ?? foundByToken.get(tok)
    if (matched) {
      if (!matched.pairCreatedAt) matched.pairCreatedAt = item.seenAt
      extra.push(matched)
      touchTrackedToken(tok, matched.liquidityUsd >= 7500 ? 4.5 : 2.5, now)
      continue
    }
    const ageMs = now - item.seenAt
    // Track B #1: Zero-Lag On-Chain V4 Launch Synthesizer — beats DexScreener indexing by 15–45s!
    if (
      synthProbes < 3 &&
      item.nextTry <= now &&
      item.pool.length === 66 &&
      ageMs >= 35_000 &&
      ageMs <= 10 * 60 * 1000
    ) {
      synthProbes += 1
      item.nextTry = now + 8_000
      try {
        const synth = await probeOnChainLaunchPair({
          pool: item.pool,
          token0: item.token0,
          token1: item.token1,
          fee: item.fee,
          seenAt: item.seenAt,
          ethUsd,
        })
        if (synth) {
          extra.push(synth as DexPair)
          touchTrackedToken(tok, 4.5, now)
        }
      } catch {
        /* keep queued until DexScreener indexes */
      }
    }
    kept.push(item)
  }
  pending.length = 0
  pending.push(...kept.reverse().slice(-80))
  return extra
}

export interface ScanOutput {
  scanned: FlowToken[]
  totalPairs: number
  candidates: Candidate[]
  metric: string
  blockNumber: string | null
  rpcOk: boolean
  ethUsd: number | null
  waitingPools: number
  chainVolH1: number
  greenRatioPct: number
}

export async function scan(options?: {
  circuitBreakerTripped?: boolean
  regime?: MarketRegimeState
}): Promise<ScanOutput> {
  const status = getRpcStatus()
  const ethUsd = await getEthUsd().catch(() => null)
  const ethChangeM5 = recordEthPrice(ethUsd)
  if (options?.circuitBreakerTripped) {
    return {
      scanned: lastDisplay,
      totalPairs: lastDisplay.length,
      candidates: [],
      metric: 'halted: daily drawdown circuit breaker active',
      blockNumber: status.blockNumber,
      rpcOk: status.rpcOk,
      ethUsd,
      waitingPools: pending.length,
      chainVolH1: 0,
      greenRatioPct: 0,
    }
  }
  if (dexCoolingDown()) {
    return {
      scanned: lastDisplay,
      totalPairs: lastDisplay.length,
      candidates: [],
      metric: 'dexscreener backoff 20s',
      blockNumber: status.blockNumber,
      rpcOk: status.rpcOk,
      ethUsd,
      waitingPools: pending.length,
      chainVolH1: 0,
      greenRatioPct: 0,
    }
  }

  const [boostTokens, geckoTokens, blockscoutTokens] = await Promise.all([
    getChainBoostsAndProfiles().catch(() => [] as string[]),
    getGeckoTerminalRadarTokens().catch(() => [] as string[]),
    getBlockscoutTopTokens().catch(() => [] as string[]),
  ])
  for (const addr of boostTokens) {
    touchTrackedToken(addr, 4)
  }
  for (const addr of geckoTokens) {
    touchTrackedToken(addr, 4.5)
  }
  for (const addr of blockscoutTokens) {
    touchTrackedToken(addr, 2.5)
  }
  const batchTokenList = selectBatchTokens()

  const [wethPools, usdgPools, batchPools, robinhoodSearch, indexed] = await Promise.all([
    getTokenPairs(ADDRESSES.weth).catch(() => [] as DexPair[]),
    getTokenPairs(ADDRESSES.usdg).catch(() => [] as DexPair[]),
    getTokensBatch(batchTokenList).catch(() => [] as DexPair[]),
    searchPairs('robinhood').catch(() => [] as DexPair[]),
    discoverIndexedPools(ethUsd).catch(() => [] as DexPair[]),
  ])

  const byPair = new Map<string, DexPair>()
  for (const pair of [
    ...wethPools,
    ...usdgPools,
    ...batchPools,
    ...robinhoodSearch,
    ...indexed,
  ]) {
    const prev = byPair.get(pair.pairAddress.toLowerCase())
    if (!prev || pair.liquidityUsd >= prev.liquidityUsd) {
      byPair.set(pair.pairAddress.toLowerCase(), pair)
    }
  }

  // DexScreener Outage Fallback: use GeckoTerminal verified pools + top tracked on-chain V4 pools
  if (byPair.size === 0) {
    const gtPairs = await getGeckoTerminalFallbackPairs().catch(() => [] as DexPair[])
    for (const pair of gtPairs) {
      const prev = byPair.get(pair.pairAddress.toLowerCase())
      if (!prev || pair.liquidityUsd >= prev.liquidityUsd) {
        byPair.set(pair.pairAddress.toLowerCase(), pair)
      }
    }
    const trackedV4 = getTrackedV4OrderflowPools().slice(0, 3)
    for (const t of trackedV4) {
      if (byPair.has(t.poolId.toLowerCase())) continue
      const pk = await resolveV4PoolKey(t.poolId).catch(() => null)
      if (!pk) continue
      const synth = await probeOnChainLaunchPair({
        pool: t.poolId,
        token0: pk.currency0,
        token1: pk.currency1,
        fee: pk.fee,
        seenAt: Date.now() - 20 * 60_000,
        ethUsd,
      }).catch(() => null)
      if (synth) {
        byPair.set(synth.pairAddress.toLowerCase(), synth as DexPair)
      }
    }
  }

  const now = Date.now()
  const config = getConfig()
  const rows: FlowToken[] = []
  const candidates: Candidate[] = []
  const seenTokens = new Set<string>()
  const seenSymbols = new Set<string>()

  // Aggregate total liquidity per token address across ALL pools (including token-to-token pairs like MEME/AMC)
  // so heavy >maxLiquidityUsd elephants cannot sneak in via a smaller secondary WETH/USDG pool.
  const totalLiqByToken = new Map<string, number>()
  for (const pair of byPair.values()) {
    if (!(pair.liquidityUsd > 0)) continue
    const baseAddr = pair.baseToken.address.toLowerCase()
    const quoteAddr = pair.quoteToken.address.toLowerCase()
    if (!isQuoteToken(baseAddr)) {
      totalLiqByToken.set(baseAddr, (totalLiqByToken.get(baseAddr) ?? 0) + pair.liquidityUsd)
    }
    if (!isQuoteToken(quoteAddr) && quoteAddr !== baseAddr) {
      totalLiqByToken.set(quoteAddr, (totalLiqByToken.get(quoteAddr) ?? 0) + pair.liquidityUsd)
    }
    // Register canonical established tickers BEFORE maxLiquidityUsd / cooldown filtering so
    // fresh Launch Snipe impostor clones (e.g. fake $BEAT / fake $Orion) can NEVER hijack an established symbol.
    const side = tradable(pair)
    if (
      side &&
      pair.liquidityUsd >= 15_000 &&
      pair.volumeH1 >= 1_500 &&
      pair.pairCreatedAt != null &&
      now - pair.pairCreatedAt >= 30 * 60 * 1000
    ) {
      const sym = side.symbol.trim().toUpperCase()
      const tok = side.address.toLowerCase()
      if (sym && !isTokenBanned(tok, now)) {
        const prev = canonicalBySymbol.get(sym)
        if (!prev || now - prev.seenAt >= CANONICAL_SYMBOL_TTL_MS || prev.token === tok || pair.liquidityUsd > prev.liq) {
          canonicalBySymbol.set(sym, { token: tok, liq: pair.liquidityUsd, seenAt: now })
        }
      }
    }
  }

  // Sort pools so active (non-cooldown) canonical verified tokens ALWAYS take priority over
  // cooldown-locked or lower-liquidity duplicate tickers.
  const isLockedInStopCooldown = (pair: DexPair): boolean => {
    const side = tradable(pair)
    if (!side) return false
    return getStopCooldownRemainingMs(side.address, now, pair.priceUsd) > 0
  }
  const allPairs = [...byPair.values()].sort((a, b) => {
    const aActive = isLockedInStopCooldown(a) ? 0 : 1
    const bActive = isLockedInStopCooldown(b) ? 0 : 1
    if (bActive !== aActive) return bActive - aActive
    const aVerified = a.liquidityUsd >= config.minLiquidityUsd ? 1 : 0
    const bVerified = b.liquidityUsd >= config.minLiquidityUsd ? 1 : 0
    if (bVerified !== aVerified) return bVerified - aVerified
    return b.liquidityUsd + b.volumeH1 * 2 - (a.liquidityUsd + a.volumeH1 * 2)
  })

  const orderflowTargetsActive: Array<{
    poolId: string
    token: string
    quoteToken: 'WETH' | 'USDG' | 'ETH'
    refPriceUsd?: number
  }> = []
  const orderflowTargetsIdle: Array<{
    poolId: string
    token: string
    quoteToken: 'WETH' | 'USDG' | 'ETH'
    refPriceUsd?: number
  }> = []
  for (const pair of allPairs) {
    if (!(pair.priceUsd > 0)) continue
    const side = tradable(pair)
    if (!side) continue
    const key = side.address.toLowerCase()
    if ((totalLiqByToken.get(key) ?? pair.liquidityUsd) > config.maxLiquidityUsd) continue
    const symUpper = side.symbol.toUpperCase()
    // Block specific failing scam contracts always; apply ticker-wide clone-farm ban ONLY to
    // fresh/low-liq clones so scammers can NEVER blind the bot to a canonical high-liq runner (e.g. real $Orion)!
    if (isTokenBanned(key, now)) continue
    // Ticker Hijack Guard: block young (<60m) or smaller (<50% liq) impostor clones reusing an established canonical ticker
    const canonicalOwner = canonicalBySymbol.get(symUpper)
    if (
      canonicalOwner &&
      canonicalOwner.token !== key &&
      now - canonicalOwner.seenAt < CANONICAL_SYMBOL_TTL_MS &&
      (pair.pairCreatedAt == null ||
        now - pair.pairCreatedAt < 60 * 60 * 1000 ||
        pair.liquidityUsd < canonicalOwner.liq * 0.5)
    ) {
      continue
    }
    const isCanonicalEstablished =
      pair.liquidityUsd >= 15_000 &&
      pair.volumeH1 >= 5_000 &&
      pair.pairCreatedAt != null &&
      now - pair.pairCreatedAt >= 30 * 60 * 1000
    if (isSymbolBanned(symUpper, now) && !isCanonicalEstablished) continue
    if (seenTokens.has(key) || seenSymbols.has(symUpper)) continue
    const item = consider(pair, side, now, options?.regime, ethChangeM5, ethUsd)
    if (!item) continue
    seenTokens.add(key)
    seenSymbols.add(symUpper)
    const activityScore =
      pair.volumeH1 >= 1000
        ? 3 + Math.min(3, Math.log10(Math.max(10, pair.volumeH1)))
        : pair.liquidityUsd >= config.minLiquidityUsd
          ? 2
          : 0.5
    touchTrackedToken(key, activityScore, now)
    if (side.isV4 && pair.pairAddress.length === 66) {
      const target = {
        poolId: pair.pairAddress.toLowerCase(),
        token: side.address,
        quoteToken: side.quoteToken,
        refPriceUsd: pair.priceUsd,
      }
      const isLiveM5 = pair.buysM5 + pair.sellsM5 > 0 || pair.volumeM5 > 0
      if (isLiveM5 && orderflowTargetsActive.length < 30) {
        orderflowTargetsActive.push(target)
      } else if (!isLiveM5 && orderflowTargetsIdle.length < 30) {
        orderflowTargetsIdle.push(target)
      }
    }

    rows.push(item.row)
    if (item.candidate) candidates.push(item.candidate)
  }
  const orderflowTargets = [...orderflowTargetsActive, ...orderflowTargetsIdle].slice(0, 30)
  if (orderflowTargets.length > 0) {
    syncOrderflowPools(orderflowTargets, ethUsd)
  }

  rows.sort((a, b) => b.volumeH1 - a.volumeH1 || b.liquidityUsd - a.liquidityUsd)
  const triggered = rows.filter((row) => row.trigger)
  const watching = rows.filter((row) => !row.trigger)
  const scanned = [...triggered, ...watching].slice(0, 30)
  lastDisplay = scanned
  candidates.sort((a, b) => b.score - a.score)

  // Compute chain-wide meme/alt volume & breadth across tradable-band Robinhood Chain pools (WETH + ETH + USDG)
  // excluding >maxLiquidityUsd fake-wash mega-pools ($CASHCAT/$PONS clones), flash-wash outliers, and cached dead rugs (...7777).
  let chainVolH1 = 0
  const breadthByToken = new Map<string, { liq: number; changeH1: number }>()
  for (const pair of byPair.values()) {
    const baseIsQuote = isQuoteToken(pair.baseToken.address)
    const quoteIsQuote = isQuoteToken(pair.quoteToken.address)
    if (!baseIsQuote && !quoteIsQuote) continue
    if (baseIsQuote && quoteIsQuote) continue
    if (pair.liquidityUsd > Math.max(config.maxLiquidityUsd, 500_000) || pair.liquidityUsd < 1_000) continue
    const tokenSide = !baseIsQuote ? pair.baseToken : pair.quoteToken
    if (isMajorOrStableSymbol(cleanSymbol(tokenSide.symbol), tokenSide.name || '')) continue
    const txH1 = (pair.buysH1 ?? 0) + (pair.sellsH1 ?? 0)
    const isFlashWashPool = pair.volumeH1 > 50_000 && txH1 < 25
    // Exclude cached dead 10-min LP-pull rugs (e.g. ...7777 farm: >150 H1 swaps, >=$15k H1 vol, but 0 swaps in 5m & <2h old)
    const isDeadCachedRug =
      pair.buysM5 === 0 &&
      pair.sellsM5 === 0 &&
      pair.volumeM5 === 0 &&
      txH1 >= 150 &&
      pair.volumeH1 >= 15_000 &&
      pair.pairCreatedAt != null &&
      now - pair.pairCreatedAt <= 2 * 60 * 60 * 1000
    if (isDeadCachedRug) continue
    if (Number.isFinite(pair.volumeH1) && pair.volumeH1 > 0 && !isFlashWashPool) {
      chainVolH1 += Math.min(pair.volumeH1, Math.max(25_000, pair.liquidityUsd * 8))
    }
    if (pair.liquidityUsd >= config.minLiquidityUsd) {
      const tk = tokenSide.address.toLowerCase()
      const prev = breadthByToken.get(tk)
      if (!prev || pair.liquidityUsd > prev.liq) {
        breadthByToken.set(tk, { liq: pair.liquidityUsd, changeH1: pair.changeH1 })
      }
    }
  }
  const breadthValues = [...breadthByToken.values()]
  const greenCount = breadthValues.filter((r) => r.changeH1 > 0).length
  const greenRatioPct = breadthValues.length > 0 ? (greenCount / breadthValues.length) * 100 : 0

  const block = status.blockNumber ? Number(status.blockNumber).toLocaleString('en-US') : '—'
  return {
    scanned,
    totalPairs: rows.length,
    candidates,
    metric: `${rows.length} pairs · ${candidates.length} triggers · blk ${block}`,
    blockNumber: status.blockNumber,
    rpcOk: status.rpcOk,
    ethUsd,
    waitingPools: pending.length,
    chainVolH1,
    greenRatioPct,
  }
}

export type { Address }
