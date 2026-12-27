import { formatUnits, getAddress, parseEther, type Address } from '../viem-shim'
import { erc20Abi, permit2Abi, swapRouterAbi, universalRouterAbi, wethAbi } from '../abi'
import {
  ADDRESSES,
  WETH_USDG_FEE,
  buildV4BuyCalldata,
  buildV4SellCalldata,
  encodeV3Path,
  estimateGasUsd,
  getAccount,
  getOnChainTokenPriceUsd,
  getPublicClient,
  getRpcStatus,
  getWalletClient,
  probeRpc,
  quoteTokenToWeth,
  quoteV4EthToToken,
  quoteV4TokenToEth,
  quoteWethToToken,
  resolveV4PoolKey,
} from '../chain'
import { getConfig } from '../config'
import { getEthUsd } from '../dex'
import { shortError, trimNum } from '../format'
import type { Candidate, Position, V4PoolKey } from '../types'

/**
 * Canonical Robinhood Chain (Chain ID: 4663) WETH & Uniswap V3 SwapRouter02 contracts.
 */
export const ROBINHOOD_CONTRACTS = {
  chainId: 4663 as const,
  weth: ADDRESSES.weth, // 0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73
  usdg: ADDRESSES.usdg, // 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168
  factory: ADDRESSES.factory, // 0x1F7D7550B1B028f7571E69a784071f0205FD2efA
  quoterV2: ADDRESSES.quoterV2, // 0x33E885ed0eC9bF04eCfb19341582aADCB4c8a9E7
  swapRouter02: ADDRESSES.swapRouter02, // 0xCaf681A66d020601342297493863E78c959E5cB2
}

/**
 * Strict minimum native ETH reserve (0.001 ETH) kept in the wallet at all times
 * so the bot never spends 100% of ETH and always retains gas for exit approvals + sell swaps.
 */
export const MIN_GAS_RESERVE_ETH = 0.001
export const MIN_GAS_RESERVE_WEI = parseEther('0.001') // 1_000_000_000_000_000n
const ESTIMATED_SWAP_GAS_UNITS = 250_000n

export interface OpenResult {
  ok: true
  position: Position
  notionalUsd: number
  gasUsd: number
}

export interface CloseResult {
  ok: true
  proceeds: number
  exitGas: number
  exitPrice: number
}

let liveHalt: string | null = null

/**
 * Strict FIFO transaction mutex for on-chain operations.
 * Guarantees that with up to 3 concurrent open positions, two transactions from the same wallet
 * are never broadcast simultaneously — preventing nonce collisions and balance race conditions.
 */
let txMutexChain: Promise<unknown> = Promise.resolve()

function withTxLock<T>(task: () => Promise<T>): Promise<T> {
  const next = txMutexChain.then(task, task)
  txMutexChain = next.then(
    () => undefined,
    () => undefined,
  )
  return next
}

function pnl(notionalUsd: number, gasUsd: number, tokenAmount: number, price: number) {
  const pnlUsd = tokenAmount * price - notionalUsd - gasUsd
  return {
    pnlUsd,
    pnlPct: notionalUsd > 0 ? (pnlUsd / notionalUsd) * 100 : 0,
  }
}

function usdToWei(usd: number, ethUsd: number): bigint {
  const wei = (usd / ethUsd) * 1e18
  if (!Number.isFinite(wei) || wei <= 0) return 0n
  return BigInt(Math.round(wei))
}

function keepAfterSlippage(amount: bigint, capPct: number): bigint {
  const bps = BigInt(Math.round(capPct * 100))
  const keep = 10000n - bps
  if (keep <= 0n) return 0n
  return (amount * keep) / 10000n
}

export function computeAutoCloseTimer(
  position: Position,
  now = Date.now(),
  breakevenActive = false,
  peakGainPct = 0,
  pnlPct = position.pnlPct,
): { autoCloseAt: number | null; autoCloseLabel: string | null } {
  const config = getConfig()
  if (position.disableTimeExit) {
    return { autoCloseAt: null, autoCloseLabel: 'CANCELLED (MANUAL)' }
  }
  if (position.partialTpTaken) {
    return { autoCloseAt: null, autoCloseLabel: 'RUNNER LOCKED (NO TIMER)' }
  }
  const heldMs = Math.max(0, now - position.openedAt)
  if (position.isLaunchSnipe) {
    const earlyCutMs = position.isPullback ? 35_000 : 20_000
    const stallCutMs = position.isPullback ? 90_000 : 45_000
    if (!breakevenActive && pnlPct <= -4 && heldMs < earlyCutMs) {
      return { autoCloseAt: position.openedAt + earlyCutMs, autoCloseLabel: 'LAUNCH FAST-CUT (≤-4%)' }
    }
    if (!breakevenActive && peakGainPct < 6 && heldMs < stallCutMs) {
      return { autoCloseAt: position.openedAt + stallCutMs, autoCloseLabel: 'LAUNCH TIME-STOP (<+6%)' }
    }
    if (config.launchMaxHoldMin > 0) {
      return {
        autoCloseAt: position.openedAt + config.launchMaxHoldMin * 60_000,
        autoCloseLabel: `LAUNCH MAX-HOLD (${config.launchMaxHoldMin}m)`,
      }
    }
    return { autoCloseAt: null, autoCloseLabel: null }
  }
  const staleMs = config.staleTradeMin > 0 ? config.staleTradeMin * 60_000 : 0
  if (staleMs > 0 && !breakevenActive && pnlPct <= -3 && heldMs < staleMs) {
    return {
      autoCloseAt: position.openedAt + staleMs,
      autoCloseLabel: `STALE EXIT (${config.staleTradeMin}m @ ≤-3%)`,
    }
  }
  return {
    autoCloseAt: position.openedAt + 45 * 60_000,
    autoCloseLabel: 'MAX-HOLD (45m)',
  }
}

export function markPosition(
  position: Position,
  price: number,
  options?: { skipAntiWick?: boolean },
): { position: Position; exitReason?: string; partialTakeProfit?: boolean } {
  const config = getConfig()
  const now = Date.now()
  const peak = Math.max(position.peakPrice, price)
  const prevTrough = typeof position.troughPrice === 'number' && position.troughPrice > 0 ? position.troughPrice : position.entryPrice
  const trough = price > 0 ? Math.min(prevTrough, price) : prevTrough
  const peakGainPct = position.entryPrice > 0 ? ((peak - position.entryPrice) / position.entryPrice) * 100 : 0
  const isThinTrackAPool =
    !position.isLaunchSnipe &&
    typeof position.entryLiquidityUsd === 'number' &&
    position.entryLiquidityUsd > 0 &&
    position.entryLiquidityUsd < 40_000

  // Adaptive Stepped Trailing Stop:
  // - Track B (Launch Snipe): wider asymmetric trail so runners survive 5-7% launch noise to +40%..+60%
  // - Thin Track A (<$40k LP): wider initial SL (-12%) & wait until +8% (TP1) before tightening trail/BE
  //   so a single $500-$800 whale wick never shakes us out at the bottom before a +25% rally (post-$MEME)
  // - Deeper Track A ($40k-$200k LP): tighter stepped trail (+5%->-5%, +7%->-3.5%, +10%->-3%)
  let effectiveTrailPct = position.trailPct
  if (position.isLaunchSnipe) {
    if (peakGainPct >= 45) {
      effectiveTrailPct = Math.min(position.trailPct, 4.5)
    } else if (peakGainPct >= 30) {
      effectiveTrailPct = Math.min(position.trailPct, 6)
    } else if (peakGainPct >= 15) {
      effectiveTrailPct = Math.min(position.trailPct, 8)
    }
  } else if (isThinTrackAPool) {
    if (peakGainPct >= 18) {
      effectiveTrailPct = Math.min(position.trailPct, 5)
    } else if (peakGainPct >= 8) {
      effectiveTrailPct = Math.min(position.trailPct, 7)
    }
  } else if (peakGainPct >= 10) {
    effectiveTrailPct = Math.min(position.trailPct, 3)
  } else if (peakGainPct >= 7) {
    effectiveTrailPct = Math.min(position.trailPct, 3.5)
  } else if (peakGainPct >= config.breakevenTriggerPct) {
    effectiveTrailPct = Math.min(position.trailPct, 5)
  }

  const hasHighRtFriction = !position.isLaunchSnipe && (position.roundtripLossPct ?? 0) > 4.5
  const beTriggerPct = position.isLaunchSnipe
    ? config.launchBreakevenTriggerPct
    : hasHighRtFriction
      ? Math.max(config.breakevenTriggerPct, 6.5)
      : isThinTrackAPool
        ? Math.max(config.breakevenTriggerPct, 5.5)
        : config.breakevenTriggerPct
  const beOffsetPct = position.isLaunchSnipe
    ? config.launchBreakevenOffsetPct
    : hasHighRtFriction
      ? Math.max(config.breakevenOffsetPct, 2.0)
      : isThinTrackAPool
        ? Math.max(config.breakevenOffsetPct, 1.5)
        : config.breakevenOffsetPct
  const rawTrailStop = peak * (1 - effectiveTrailPct / 100)
  const beTriggerPrice = position.entryPrice * (1 + beTriggerPct / 100)
  const beFloorPrice = position.entryPrice * (1 + beOffsetPct / 100)
  const breakevenActive = peak >= beTriggerPrice
  const partialFloorMult = position.isLaunchSnipe ? 1 + config.launchPartialFloorPct / 100 : 1.02
  const partialFloor = position.partialTpTaken ? position.entryPrice * partialFloorMult : 0
  const stop = Math.max(position.stopPrice, rawTrailStop, breakevenActive ? beFloorPrice : 0, partialFloor)

  const { pnlPct, pnlUsd } = pnl(position.notionalUsd, position.gasUsd, position.tokenAmount, price)
  const timerInfo = computeAutoCloseTimer(position, now, breakevenActive, peakGainPct, pnlPct)
  const next: Position = {
    ...position,
    peakPrice: peak,
    troughPrice: trough,
    stopPrice: stop,
    lastPrice: price,
    pnlPct,
    pnlUsd,
    stopBreachedAt: price > stop ? null : position.stopBreachedAt ?? null,
    autoCloseAt: timerInfo.autoCloseAt,
    autoCloseLabel: timerInfo.autoCloseLabel,
    marks: [...position.marks, { t: now, price, pnlPct }].slice(-180),
  }

  if (price >= position.takeProfitPrice) {
    return { position: next, exitReason: `take profit +${trimNum(position.takeProfitPct)}%` }
  }

  // Partial Take Profit: sell 50% at +partialTpPct and lock runner stop >= +2% (+4% for launch snipe)
  const partialTargetPrice =
    position.partialTpPrice ??
    position.entryPrice * (1 + (position.partialTpPct ?? (position.isLaunchSnipe ? config.launchPartialTpPct : 8)) / 100)
  if (!position.partialTpTaken && partialTargetPrice > 0 && price >= partialTargetPrice) {
    return { position: next, partialTakeProfit: true }
  }

  if (price <= stop) {
    // Anti-Wick Confirmation (Track A): applies ONLY to protective losing stops (stop <= entryPrice),
    // NEVER to profit-locked / breakeven / positive trailing stops (stop > entryPrice) so locked gains
    // execute immediately instead of bleeding into a loss during a 10s wait (post-$Poppy fix).
    // (Extreme <=-18% crashes, 250ms HFT-WS LP burn & 250ms Whale Cascade also bypass Anti-Wick!)
    const isProfitLockStop = stop > position.entryPrice
    if (!position.isLaunchSnipe && !isProfitLockStop && !options?.skipAntiWick && pnlPct > -18) {
      const breachedAt = position.stopBreachedAt ?? now
      if (now - breachedAt < 10_000) {
        return { position: { ...next, stopBreachedAt: breachedAt } }
      }
    }
    if (position.partialTpTaken && stop <= position.entryPrice * (partialFloorMult + 0.001)) {
      const lockLabel = position.isLaunchSnipe ? `+${trimNum(config.launchPartialFloorPct)}%` : '+2%'
      return {
        position: next,
        exitReason: `runner profit lock ${lockLabel} (after 50% partial TP)`,
      }
    }
    if (breakevenActive && stop <= beFloorPrice * 1.0001) {
      return {
        position: next,
        exitReason: `breakeven stop +${trimNum(beOffsetPct)}% (profit protected)`,
      }
    }
    return {
      position: next,
      exitReason: `trailing stop -${trimNum(effectiveTrailPct)}% from peak (+${trimNum(peakGainPct, 1)}% peak)`,
    }
  }

  const heldMs = now - position.openedAt
  if (!position.disableTimeExit) {
    // Two-Stage Launch Time-Stop + Max Hold (Track B):
    // Stage 1: fast dump cut (20s snipe / 35s pullback) if already red <= -4%
    // Stage 2: no follow-through cut (45s snipe / 90s pullback) if peak < +6%
    // Stage 3: max hold (10m) if TP1 still not reached — frees dedicated Track B slot for fresh launches
    if (position.isLaunchSnipe && !position.partialTpTaken) {
      const earlyCutMs = position.isPullback ? 35_000 : 20_000
      const stallCutMs = position.isPullback ? 90_000 : 45_000
      if (!breakevenActive && heldMs >= earlyCutMs && pnlPct <= -4) {
        return {
          position: next,
          exitReason: `launch fast-cut (${Math.round(heldMs / 1000)}s red ${pnlPct.toFixed(1)}%)`,
        }
      }
      if (!breakevenActive && heldMs >= stallCutMs && peakGainPct < 6) {
        return {
          position: next,
          exitReason: `launch time-stop (${Math.round(heldMs / 1000)}s without +6% momentum, peak +${peakGainPct.toFixed(1)}%)`,
        }
      }
      if (config.launchMaxHoldMin > 0 && heldMs >= config.launchMaxHoldMin * 60_000) {
        return {
          position: next,
          exitReason: `launch max-hold (${Math.round(heldMs / 60_000)}m without TP1, pnl ${pnlPct.toFixed(1)}%)`,
        }
      }
    }

    if (
      config.staleTradeMin > 0 &&
      heldMs >= config.staleTradeMin * 60 * 1000 &&
      !breakevenActive &&
      !position.partialTpTaken &&
      pnlPct <= -3
    ) {
      return {
        position: next,
        exitReason: `stale trade exit (${Math.round(heldMs / 60_000)}m stuck at ${pnlPct.toFixed(1)}%)`,
      }
    }
    if (
      !position.isLaunchSnipe &&
      !position.partialTpTaken &&
      heldMs >= 45 * 60_000
    ) {
      return {
        position: next,
        exitReason: `track A max-hold (${Math.round(heldMs / 60_000)}m without TP1, pnl ${pnlPct.toFixed(1)}%)`,
      }
    }
  }
  return { position: next }
}

async function readDecimals(token: Address): Promise<number> {
  try {
    const decimals = await getPublicClient().readContract({
      address: token,
      abi: erc20Abi,
      functionName: 'decimals',
    })
    return Number(decimals)
  } catch {
    return 18
  }
}

async function balanceOf(token: Address, owner: Address): Promise<bigint> {
  return getPublicClient().readContract({
    address: token,
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: [owner],
  })
}

/**
 * Full ERC-20 allowance check + exact-amount `approve` transaction + receipt confirmation.
 * Grants allowance strictly for the exact `exactAmount` being swapped (never MaxUint256).
 * Returns any gas paid (in wei) during the approval transaction.
 */
async function ensureAllowance(
  token: Address,
  owner: Address,
  exactAmount: bigint,
): Promise<{ approvedGasWei: bigint }> {
  if (exactAmount <= 0n) return { approvedGasWei: 0n }
  const wallet = getWalletClient()
  if (!wallet) throw new Error('wallet unavailable')
  const client = getPublicClient()

  const current = await client.readContract({
    address: token,
    abi: erc20Abi,
    functionName: 'allowance',
    args: [owner, ROBINHOOD_CONTRACTS.swapRouter02],
  })
  if (current >= exactAmount) {
    return { approvedGasWei: 0n }
  }

  const approveHash = await wallet.writeContract({
    address: token,
    abi: erc20Abi,
    functionName: 'approve',
    args: [ROBINHOOD_CONTRACTS.swapRouter02, exactAmount],
    chain: wallet.chain,
    account: wallet.account ?? null,
  })

  const approveReceipt = await client.waitForTransactionReceipt({
    hash: approveHash,
    confirmations: 1,
    timeout: 60_000,
  })
  if (approveReceipt.status !== 'success') {
    throw new Error('ERC-20 approve transaction reverted')
  }

  const updated = await client.readContract({
    address: token,
    abi: erc20Abi,
    functionName: 'allowance',
    args: [owner, ROBINHOOD_CONTRACTS.swapRouter02],
  })
  if (updated < exactAmount) {
    throw new Error('ERC-20 allowance still insufficient after approve confirmation')
  }

  const approvedGasWei = approveReceipt.gasUsed * approveReceipt.effectiveGasPrice
  return { approvedGasWei }
}

const MAX_UINT256 = (1n << 256n) - 1n
const MAX_UINT160 = (1n << 160n) - 1n

/**
 * Ensures ERC-20 -> Permit2 and Permit2 -> UniversalRouter allowances for Uniswap V4 swaps.
 * Executed in background Pre-Approve after buy so V4 exits run in 1 single atomic transaction.
 */
async function ensurePermit2Allowance(
  token: Address,
  owner: Address,
  exactAmount: bigint,
): Promise<{ approvedGasWei: bigint }> {
  const wallet = getWalletClient()
  if (!wallet) throw new Error('wallet unavailable for Permit2 approve')
  const client = getPublicClient()
  const nowSec = Math.floor(Date.now() / 1000)

  // Read BOTH allowances in parallel (1 RTT) and pipeline sequential nonces (N, N+1) so Pre-Approve
  // finishes in ~1s (1 block window) instead of holding withTxLock for 6.7s across 2 serial receipts (post-$ASTRA fix).
  const [erc20Cur, p2Tuple] = await Promise.all([
    client.readContract({
      address: token,
      abi: erc20Abi,
      functionName: 'allowance',
      args: [owner, ADDRESSES.permit2],
    }),
    client.readContract({
      address: ADDRESSES.permit2,
      abi: permit2Abi,
      functionName: 'allowance',
      args: [owner, token, ADDRESSES.universalRouter],
    }) as Promise<readonly [bigint, number, number]>,
  ])

  const needErc20 = erc20Cur < exactAmount
  const [p2Amt, p2Exp] = p2Tuple
  const needP2 = BigInt(p2Amt) < exactAmount || Number(p2Exp) < nowSec + 3600
  if (!needErc20 && !needP2) return { approvedGasWei: 0n }

  const baseNonce =
    needErc20 && needP2
      ? await client.getTransactionCount({ address: owner, blockTag: 'pending' })
      : undefined
  const expiry = nowSec + 30 * 86_400
  const txPromises: Promise<`0x${string}`>[] = []

  if (needErc20) {
    txPromises.push(
      wallet.writeContract({
        address: token,
        abi: erc20Abi,
        functionName: 'approve',
        args: [ADDRESSES.permit2, MAX_UINT256],
        ...(baseNonce !== undefined ? { nonce: baseNonce } : {}),
        chain: wallet.chain,
        account: wallet.account ?? null,
      }),
    )
  }
  if (needP2) {
    txPromises.push(
      wallet.writeContract({
        address: ADDRESSES.permit2,
        abi: permit2Abi,
        functionName: 'approve',
        args: [token, ADDRESSES.universalRouter, MAX_UINT160, expiry],
        ...(baseNonce !== undefined ? { nonce: baseNonce + 1 } : {}),
        chain: wallet.chain,
        account: wallet.account ?? null,
      }),
    )
  }

  const hashes = await Promise.all(txPromises)
  const receipts = await Promise.all(
    hashes.map((hash) => client.waitForTransactionReceipt({ hash, confirmations: 1, timeout: 60_000 })),
  )
  let totalGasWei = 0n
  for (const r of receipts) {
    if (r.status !== 'success') throw new Error('Permit2 approve transaction reverted')
    totalGasWei += r.gasUsed * r.effectiveGasPrice
  }
  return { approvedGasWei: totalGasWei }
}

/**
 * Unwraps WETH proceeds back into native ETH after a sell swap so the wallet
 * maintains native ETH for the 0.002 ETH gas reserve and future entries.
 */
async function unwrapWethToEth(amountWei: bigint): Promise<bigint> {
  if (amountWei <= 0n) return 0n
  const wallet = getWalletClient()
  if (!wallet) return 0n
  const client = getPublicClient()
  try {
    const hash = await wallet.writeContract({
      address: ROBINHOOD_CONTRACTS.weth,
      abi: wethAbi,
      functionName: 'withdraw',
      args: [amountWei],
      chain: wallet.chain,
      account: wallet.account ?? null,
    })
    const receipt = await client.waitForTransactionReceipt({
      hash,
      confirmations: 1,
      timeout: 60_000,
    })
    if (receipt.status === 'success') {
      return receipt.gasUsed * receipt.effectiveGasPrice
    }
  } catch {
    /* If WETH unwrap fails, proceeds remain safely in WETH in the wallet. */
  }
  return 0n
}

export async function openPosition(input: {
  candidate: Candidate
  notionalUsd: number
  sizePct: number
  fee: number | null
  openCount: number
  maxOpenPositions?: number
  takeProfitPct?: number
  partialTpPct?: number
  trailPct?: number
  isLaunchSnipe?: boolean
  viaUsdg?: boolean
  isV4?: boolean
  v4PoolKey?: V4PoolKey | null
  roundtripLossPct?: number | null
  deployer?: string | null
  entryLatencyMs?: number | null
  entryRegime?: string | null
  alreadyHoldingToken?: boolean
  availableCashUsd?: number
  circuitBreakerTripped?: boolean
}): Promise<OpenResult | { ok: false; reason: string }> {
  const config = getConfig()
  const maxOpen = input.maxOpenPositions ?? config.maxOpenPositions
  const isLaunch = Boolean(input.isLaunchSnipe || input.candidate.isLaunchSnipe)
  const isPullback = Boolean(input.candidate.isPullback)
  const viaUsdg = Boolean(input.viaUsdg || input.candidate.viaUsdg)
  const isV4 = Boolean(input.isV4 || input.candidate.isV4 || input.candidate.pair.length === 66)
  const v4PoolKey =
    input.v4PoolKey ??
    input.candidate.v4PoolKey ??
    (isV4 ? await resolveV4PoolKey(input.candidate.pair).catch(() => null) : null)
  const tpPct = input.takeProfitPct ?? (isLaunch ? config.launchTakeProfitPct : config.takeProfitPct)
  const partialPct = input.partialTpPct ?? (isLaunch ? config.launchPartialTpPct : 12)
  const trailPct =
    input.trailPct ??
    (isLaunch
      ? isPullback
        ? config.launchPullbackStopPct
        : config.launchSnipeStopPct
      : config.trailingStopPct)
  const maxUpDriftPct = 10
  const maxDownDriftPct = isLaunch ? -4 : -5
  const effectiveSlippageCapPct = isLaunch ? config.launchSlippageCapPct : config.slippageCapPct

  if (input.circuitBreakerTripped) {
    return { ok: false, reason: 'daily drawdown circuit breaker is active' }
  }
  if (input.alreadyHoldingToken) {
    return { ok: false, reason: `position in $${input.candidate.symbol} is already open` }
  }
  if (input.openCount >= maxOpen) {
    return { ok: false, reason: `max ${maxOpen} open positions already active` }
  }

  const market = input.candidate.priceUsd
  if (!(market > 0)) return { ok: false, reason: 'no market price' }
  const fee = input.fee ?? input.candidate.fee ?? 3000
  const now = Date.now()

  if (config.paperMode) {
    const ethUsd = await getEthUsd().catch(() => null)
    const isSimToken = input.candidate.pair.toLowerCase().startsWith('0x000000000000000000000000000000000000466')
    let decimals = 18
    let liveMarket = market
    if (!isSimToken) {
      try {
        const tokenAddr = getAddress(input.candidate.token)
        decimals = await readDecimals(tokenAddr)
        const onChainEntry = await getOnChainTokenPriceUsd(tokenAddr, decimals, fee, market, ethUsd, viaUsdg, v4PoolKey)
        if (onChainEntry && onChainEntry > 0) {
          liveMarket = onChainEntry
          const driftPct = ((liveMarket - market) / market) * 100
          if (driftPct > maxUpDriftPct) {
            return {
              ok: false,
              reason: `entry aborted: price surged +${driftPct.toFixed(1)}% during checks (anti-chase)`,
            }
          }
          if (driftPct < maxDownDriftPct) {
            return {
              ok: false,
              reason: `entry aborted: price dropped ${driftPct.toFixed(1)}% during checks (dump guard)`,
            }
          }
        }
      } catch {
        /* fallback to DexScreener price & 18 decimals */
      }
    }
    const slip = config.paperSlippagePct / 100
    const fill = liveMarket * (1 + slip)
    const tokenAmount = input.notionalUsd / fill
    const gasUsd = await estimateGasUsd(180_000n, ethUsd)
    const cashLimit =
      input.availableCashUsd ?? input.notionalUsd / (config.positionSizePct / 100)
    if (input.notionalUsd + gasUsd > cashLimit) {
      return { ok: false, reason: 'insufficient free cash for size plus gas' }
    }
    const { pnlPct, pnlUsd } = pnl(input.notionalUsd, gasUsd, tokenAmount, liveMarket)
    const position: Position = {
      id: `${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}-${input.candidate.symbol}`,
      mode: 'paper',
      symbol: input.candidate.symbol,
      name: input.candidate.name,
      token: input.candidate.token,
      pair: input.candidate.pair,
      fee,
      decimals,
      entryPrice: fill,
      marketAtEntry: liveMarket,
      peakPrice: fill,
      troughPrice: fill,
      lastPrice: fill,
      stopPrice: fill * (1 - trailPct / 100),
      takeProfitPrice: fill * (1 + tpPct / 100),
      trailPct,
      takeProfitPct: tpPct,
      partialTpPct: partialPct,
      partialTpPrice: fill * (1 + partialPct / 100),
      partialTpTaken: false,
      realizedPartialUsd: 0,
      isLaunchSnipe: isLaunch,
      isPullback,
      viaUsdg,
      isV4,
      v4PoolKey,
      deployer: input.deployer ?? null,
      entryLiquidityUsd: input.candidate.liquidityUsd,
      roundtripLossPct: input.roundtripLossPct ?? null,
      entryTrigger: input.candidate.triggerCodes?.[0] ?? null,
      entryTriggers: input.candidate.triggerCodes ?? [],
      entryLatencyMs: input.entryLatencyMs ?? null,
      entryRegime: input.entryRegime ?? null,
      stopBreachedAt: null,
      sizePct: input.sizePct,
      notionalUsd: input.notionalUsd,
      tokenAmount,
      tokenAmountRaw: '',
      gasUsd,
      slippagePct: ((fill - liveMarket) / liveMarket) * 100,
      reason: input.candidate.reason,
      openedAt: now,
      pnlPct,
      pnlUsd,
      marks: [{ t: now, price: liveMarket, pnlPct }],
    }
    return { ok: true, position, notionalUsd: input.notionalUsd, gasUsd }
  }

  // --- LIVE MODE (Robinhood Chain 4663) — Serialized via FIFO Transaction Mutex ---
  return withTxLock(async () => {
    if (liveHalt) return { ok: false, reason: liveHalt }
    if (!config.privateKey) return { ok: false, reason: 'PRIVATE_KEY missing or invalid in .env' }

    let rpc = getRpcStatus()
    if (rpc.seenChainId !== ROBINHOOD_CONTRACTS.chainId) {
      await probeRpc()
      rpc = getRpcStatus()
    }
    if (rpc.seenChainId !== ROBINHOOD_CONTRACTS.chainId) {
      return { ok: false, reason: 'RPC is not connected to Robinhood Chain (4663)' }
    }

    const account = getAccount()
    const wallet = getWalletClient()
    if (!account || !wallet) return { ok: false, reason: 'wallet client unavailable' }

    const ethUsd = await getEthUsd().catch(() => null)
    if (!ethUsd || !(ethUsd > 0)) return { ok: false, reason: 'ETH price unavailable' }
    const amountIn = usdToWei(input.notionalUsd, ethUsd)
    if (amountIn <= 0n) return { ok: false, reason: 'size converts to zero ETH' }

    let token: Address
    try {
      token = getAddress(input.candidate.token)
    } catch {
      return { ok: false, reason: 'bad token address' }
    }

    const client = getPublicClient()

    // Strict 0.002 ETH base gas reserve + exit gas budget for all active concurrent positions
    const [wethBalance, ethBalance, gasPrice] = await Promise.all([
      balanceOf(ROBINHOOD_CONTRACTS.weth, account.address),
      client.getBalance({ address: account.address }),
      client.getGasPrice().catch(() => 1_000_000_000n),
    ])

    const activeSlotsAfterEntry = BigInt(Math.max(1, input.openCount + 1))
    // Reserve 0.002 ETH + estimated (entry + approve + exit) gas across all active concurrent slots
    const estTotalGasWei = gasPrice * ESTIMATED_SWAP_GAS_UNITS * (activeSlotsAfterEntry * 2n)
    const requiredReserveWei = MIN_GAS_RESERVE_WEI + estTotalGasWei

    if (ethBalance < requiredReserveWei) {
      const haveEth = Number(formatUnits(ethBalance, 18)).toFixed(5)
      return {
        ok: false,
        reason: `gas reserve check: wallet has ${haveEth} ETH, requires >= ${MIN_GAS_RESERVE_ETH} ETH reserve + gas for ${activeSlotsAfterEntry.toString()} slot(s)`,
      }
    }

    if (isV4 && !v4PoolKey) {
      return { ok: false, reason: 'v4 pool key unavailable for live buy' }
    }
    // For V4, prefer native ETH (0 approvals via WRAP_ETH); fall back to WETH via Permit2 only if native ETH is short
    const useWrapped = isV4
      ? ethBalance < amountIn + requiredReserveWei && wethBalance >= amountIn
      : wethBalance >= amountIn
    if (!useWrapped && ethBalance < amountIn + requiredReserveWei) {
      const haveEth = Number(formatUnits(ethBalance, 18)).toFixed(5)
      const needEth = Number(formatUnits(amountIn + requiredReserveWei, 18)).toFixed(5)
      return {
        ok: false,
        reason: `insufficient ETH after ${MIN_GAS_RESERVE_ETH} ETH reserve (have ${haveEth} ETH, need ${needEth} ETH)`,
      }
    }

    let quoted: bigint
    try {
      quoted =
        isV4 && v4PoolKey
          ? await quoteV4EthToToken(v4PoolKey, amountIn)
          : await quoteWethToToken(token, amountIn, fee, viaUsdg)
    } catch (error) {
      return { ok: false, reason: `quote failed: ${shortError(error)}` }
    }
    if (quoted <= 0n) return { ok: false, reason: 'quote returned zero' }

    const decimals = await readDecimals(token)
    const humanQuote = Number(formatUnits(quoted, decimals))
    if (!(humanQuote > 0)) return { ok: false, reason: 'quote decimals unreadable' }

    const quotedPrice = input.notionalUsd / humanQuote
    const drift = ((quotedPrice - market) / market) * 100
    const hasHookFee = Boolean(isV4 && v4PoolKey && v4PoolKey.hooks.toLowerCase() !== '0x0000000000000000000000000000000000000000')
    const allowHighHookFee =
      hasHookFee &&
      (input.roundtripLossPct ?? 0) > 4.5 &&
      Boolean(input.candidate.triggerCodes?.includes('hft_flow'))
    const hookDriftAllowance = hasHookFee ? (allowHighHookFee ? 3.5 : 1.2) : 1
    const liveUpLimit = isLaunch ? maxUpDriftPct : Math.min(maxUpDriftPct, config.slippageCapPct + hookDriftAllowance)
    if (drift > liveUpLimit) {
      return { ok: false, reason: `entry aborted: quote +${drift.toFixed(1)}% worse than signal price` }
    }
    if (drift < maxDownDriftPct) {
      return { ok: false, reason: `entry aborted: price dropped ${drift.toFixed(1)}% during checks (dump guard)` }
    }
    const amountOutMinimum = keepAfterSlippage(quoted, effectiveSlippageCapPct)
    const entryGasPrice = isLaunch && gasPrice > 0n ? (gasPrice * 125n) / 100n : undefined

    let approveGasWei = 0n
    if (useWrapped) {
      try {
        const approval = isV4
          ? await ensurePermit2Allowance(ROBINHOOD_CONTRACTS.weth, account.address, amountIn)
          : await ensureAllowance(ROBINHOOD_CONTRACTS.weth, account.address, amountIn)
        approveGasWei = approval.approvedGasWei
      } catch (error) {
        return { ok: false, reason: `WETH approve failed: ${shortError(error)}` }
      }
    }

    const before = await balanceOf(token, account.address)
    try {
      let hash: `0x${string}`
      if (isV4 && v4PoolKey) {
        const cd = buildV4BuyCalldata(v4PoolKey, amountIn, amountOutMinimum, useWrapped)
        const deadline = BigInt(Math.floor(Date.now() / 1000) + 300)
        hash = await wallet.writeContract({
          address: ADDRESSES.universalRouter,
          abi: universalRouterAbi,
          functionName: 'execute',
          value: cd.value,
          args: [cd.commands, cd.inputs, deadline],
          ...(entryGasPrice ? { gasPrice: entryGasPrice } : {}),
          chain: wallet.chain,
          account: wallet.account ?? null,
        })
      } else if (viaUsdg) {
        hash = await wallet.writeContract({
          address: ROBINHOOD_CONTRACTS.swapRouter02,
          abi: swapRouterAbi,
          functionName: 'exactInput',
          value: useWrapped ? 0n : amountIn,
          args: [
            {
              path: encodeV3Path([ROBINHOOD_CONTRACTS.weth, ROBINHOOD_CONTRACTS.usdg, token], [WETH_USDG_FEE, fee]),
              recipient: account.address,
              amountIn,
              amountOutMinimum,
            },
          ],
          ...(entryGasPrice ? { gasPrice: entryGasPrice } : {}),
          chain: wallet.chain,
          account: wallet.account ?? null,
        })
      } else {
        hash = await wallet.writeContract({
          address: ROBINHOOD_CONTRACTS.swapRouter02,
          abi: swapRouterAbi,
          functionName: 'exactInputSingle',
          value: useWrapped ? 0n : amountIn,
          args: [
            {
              tokenIn: ROBINHOOD_CONTRACTS.weth,
              tokenOut: token,
              fee,
              recipient: account.address,
              amountIn,
              amountOutMinimum,
              sqrtPriceLimitX96: 0n,
            },
          ],
          ...(entryGasPrice ? { gasPrice: entryGasPrice } : {}),
          chain: wallet.chain,
          account: wallet.account ?? null,
        })
      }

      // Confirm on-chain receipt before marking trade as OPEN
      const receipt = await client.waitForTransactionReceipt({
        hash,
        confirmations: 1,
        timeout: 60_000,
      })
      if (receipt.status !== 'success') {
        return { ok: false, reason: `buy swap reverted (tx ${hash})` }
      }

      const after = await balanceOf(token, account.address)
      const got = after > before ? after - before : 0n
      if (got <= 0n) return { ok: false, reason: 'swap receipt confirmed but produced zero tokens' }

      const human = Number(formatUnits(got, decimals))
      const totalGasPaidWei = approveGasWei + receipt.gasUsed * receipt.effectiveGasPrice
      const gasUsd = (Number(totalGasPaidWei) / 1e18) * ethUsd
      const fill = input.notionalUsd / human
      const { pnlPct, pnlUsd } = pnl(input.notionalUsd, gasUsd, human, fill)
      console.warn(`LIVE SWAP${isV4 ? ' [V4]' : ''} buy $${input.candidate.symbol} size ${input.sizePct}% tx=${hash}`)

      // HFT Pre-Approve: immediately approve SwapRouter02 (V3) or Permit2+UniversalRouter (V4) in background
      // so stop-loss / partial TP / launch time-stop exits execute in 1 single atomic tx!
      setTimeout(() => {
        void withTxLock(async () => {
          try {
            if (isV4) {
              await ensurePermit2Allowance(token, account.address, got)
            } else {
              await ensureAllowance(token, account.address, got)
            }
          } catch {
            /* settlePosition will still verify allowance as fallback */
          }
        })
      }, 150)

      const position: Position = {
        id: `${now.toString(36)}-${Math.random().toString(36).slice(2, 6)}-${input.candidate.symbol}`,
        mode: 'live',
        symbol: input.candidate.symbol,
        name: input.candidate.name,
        token,
        pair: input.candidate.pair,
        fee,
        decimals,
        entryPrice: fill,
        marketAtEntry: market,
        peakPrice: fill,
        troughPrice: fill,
        lastPrice: fill,
        stopPrice: fill * (1 - trailPct / 100),
        takeProfitPrice: fill * (1 + tpPct / 100),
        trailPct,
        takeProfitPct: tpPct,
        partialTpPct: partialPct,
        partialTpPrice: fill * (1 + partialPct / 100),
        partialTpTaken: false,
        realizedPartialUsd: 0,
        isLaunchSnipe: isLaunch,
        isPullback,
        viaUsdg,
        isV4,
        v4PoolKey,
        deployer: input.deployer ?? null,
        entryLiquidityUsd: input.candidate.liquidityUsd,
        roundtripLossPct: input.roundtripLossPct ?? null,
        entryTrigger: input.candidate.triggerCodes?.[0] ?? null,
        entryTriggers: input.candidate.triggerCodes ?? [],
        entryLatencyMs: input.entryLatencyMs ?? null,
        entryRegime: input.entryRegime ?? null,
        stopBreachedAt: null,
        sizePct: input.sizePct,
        notionalUsd: input.notionalUsd,
        tokenAmount: human,
        tokenAmountRaw: got.toString(),
        gasUsd,
        slippagePct: ((fill - market) / market) * 100,
        reason: input.candidate.reason,
        openedAt: now,
        pnlPct,
        pnlUsd,
        marks: [{ t: now, price: fill, pnlPct }],
      }
      return { ok: true, position, notionalUsd: input.notionalUsd, gasUsd }
    } catch (error) {
      const reason = shortError(error)
      if (reason.toLowerCase().includes('timeout')) {
        liveHalt = 'swap receipt timeout; check the wallet before restarting live entries'
        return { ok: false, reason: liveHalt }
      }
      return { ok: false, reason: `swap failed: ${reason}` }
    }
  })
}

export async function settlePosition(
  position: Position,
  price: number,
): Promise<CloseResult | { ok: false; reason: string }> {
  const config = getConfig()
  if (position.mode === 'paper') {
    const slip = config.paperSlippagePct / 100
    const exitPrice = price * (1 - slip)
    const ethUsd = await getEthUsd().catch(() => null)
    const exitGas = await estimateGasUsd(180_000n, ethUsd)
    const proceeds = position.tokenAmount * exitPrice
    return { ok: true, proceeds, exitGas, exitPrice }
  }

  // --- LIVE MODE EXIT — Serialized via FIFO Transaction Mutex ---
  return withTxLock(async () => {
    if (config.paperMode) return { ok: false, reason: 'live position cannot settle while PAPER_MODE=true' }
    if (liveHalt) return { ok: false, reason: liveHalt }
    const account = getAccount()
    const wallet = getWalletClient()
    if (!account || !wallet) return { ok: false, reason: 'wallet unavailable' }
    const ethUsd = await getEthUsd().catch(() => null)
    if (!ethUsd || !(ethUsd > 0)) return { ok: false, reason: 'ETH price unavailable for exit' }

    let token: Address
    try {
      token = getAddress(position.token)
    } catch {
      return { ok: false, reason: 'bad token address on exit' }
    }

    const client = getPublicClient()
    const walletBalance = await balanceOf(token, account.address)
    const target = BigInt(position.tokenAmountRaw || '0')
    const amountIn = walletBalance < target || target === 0n ? walletBalance : target
    if (amountIn <= 0n) return { ok: false, reason: 'no tokens in wallet to sell' }

    const isV4 = Boolean(position.isV4 || position.pair.length === 66)
    const v4Key =
      position.v4PoolKey ?? (isV4 ? await resolveV4PoolKey(position.pair).catch(() => null) : null)
    if (isV4 && !v4Key) return { ok: false, reason: 'v4 pool key unavailable on exit' }

    // Step 1: Full token approval (Permit2 for V4, SwapRouter02 for V3 — 0 tx if Pre-Approve already ran!)
    let approveGasWei = 0n
    try {
      const approval = isV4
        ? await ensurePermit2Allowance(token, account.address, amountIn)
        : await ensureAllowance(token, account.address, amountIn)
      approveGasWei = approval.approvedGasWei
    } catch (error) {
      return { ok: false, reason: `token approve failed on exit: ${shortError(error)}` }
    }

    // Step 2: Execute sell swap with widened exit slippage + priority gas boost (+30%/+60%) + 1 retry
    const exitSlipPct = Math.min(25, Math.max(config.slippageCapPct * 2, 10))
    const retrySlipPct = Math.min(35, exitSlipPct * 1.8)
    const slipAttempts = [exitSlipPct, retrySlipPct]
    const beforeWeth = isV4 ? 0n : await balanceOf(ROBINHOOD_CONTRACTS.weth, account.address)
    let lastErr = 'exit swap failed'

    for (let attempt = 0; attempt < slipAttempts.length; attempt += 1) {
      const slipPct = slipAttempts[attempt]
      const viaUsdg = Boolean(position.viaUsdg)
      const beforeEth = isV4 ? await client.getBalance({ address: account.address }) : 0n
      let quoted: bigint
      try {
        quoted =
          isV4 && v4Key
            ? await quoteV4TokenToEth(v4Key, amountIn)
            : await quoteTokenToWeth(token, amountIn, position.fee, viaUsdg)
      } catch (error) {
        lastErr = `exit quote failed: ${shortError(error)}`
        continue
      }
      const amountOutMinimum = keepAfterSlippage(quoted, slipPct)
      const baseGasPrice = await client.getGasPrice().catch(() => 0n)
      const boostedGasPrice =
        baseGasPrice > 0n ? (baseGasPrice * (attempt === 0 ? 130n : 160n)) / 100n : undefined

      try {
        let hash: `0x${string}`
        if (isV4 && v4Key) {
          const cd = buildV4SellCalldata(v4Key, amountIn, amountOutMinimum)
          const deadline = BigInt(Math.floor(Date.now() / 1000) + 300)
          hash = await wallet.writeContract({
            address: ADDRESSES.universalRouter,
            abi: universalRouterAbi,
            functionName: 'execute',
            args: [cd.commands, cd.inputs, deadline],
            ...(boostedGasPrice ? { gasPrice: boostedGasPrice } : {}),
            chain: wallet.chain,
            account: wallet.account ?? null,
          })
        } else if (viaUsdg) {
          hash = await wallet.writeContract({
            address: ROBINHOOD_CONTRACTS.swapRouter02,
            abi: swapRouterAbi,
            functionName: 'exactInput',
            args: [
              {
                path: encodeV3Path(
                  [token, ROBINHOOD_CONTRACTS.usdg, ROBINHOOD_CONTRACTS.weth],
                  [position.fee, WETH_USDG_FEE],
                ),
                recipient: account.address,
                amountIn,
                amountOutMinimum,
              },
            ],
            ...(boostedGasPrice ? { gasPrice: boostedGasPrice } : {}),
            chain: wallet.chain,
            account: wallet.account ?? null,
          })
        } else {
          hash = await wallet.writeContract({
            address: ROBINHOOD_CONTRACTS.swapRouter02,
            abi: swapRouterAbi,
            functionName: 'exactInputSingle',
            args: [
              {
                tokenIn: token,
                tokenOut: ROBINHOOD_CONTRACTS.weth,
                fee: position.fee,
                recipient: account.address,
                amountIn,
                amountOutMinimum,
                sqrtPriceLimitX96: 0n,
              },
            ],
            ...(boostedGasPrice ? { gasPrice: boostedGasPrice } : {}),
            chain: wallet.chain,
            account: wallet.account ?? null,
          })
        }

        // Confirm on-chain receipt before marking trade as CLOSED
        const receipt = await client.waitForTransactionReceipt({
          hash,
          confirmations: 1,
          timeout: 60_000,
        })
        if (receipt.status !== 'success') {
          lastErr = `exit swap reverted (tx ${hash}, slip ${slipPct.toFixed(1)}%)`
          console.warn(`[executor] ${lastErr}${attempt === 0 ? ' — retrying with wider slippage...' : ''}`)
          continue
        }

        const swapGasWei = receipt.gasUsed * receipt.effectiveGasPrice
        let gotEthWei = 0n
        let unwrapGasWei = 0n
        if (isV4) {
          // UniversalRouter already atomically unwrapped WETH -> native ETH straight to our wallet
          const afterEth = await client.getBalance({ address: account.address })
          const delta = afterEth + swapGasWei - beforeEth
          gotEthWei = delta > 0n ? delta : quoted
        } else {
          const afterWeth = await balanceOf(ROBINHOOD_CONTRACTS.weth, account.address)
          gotEthWei = afterWeth > beforeWeth ? afterWeth - beforeWeth : 0n
          unwrapGasWei = await unwrapWethToEth(gotEthWei)
        }

        const totalExitGasWei = approveGasWei + swapGasWei + unwrapGasWei
        const proceeds = Number(formatUnits(gotEthWei, 18)) * ethUsd
        const gasUsd = (Number(totalExitGasWei) / 1e18) * ethUsd
        const exitPrice = position.tokenAmount > 0 ? proceeds / position.tokenAmount : price
        console.warn(`LIVE SWAP${isV4 ? ' [V4]' : ''} sell $${position.symbol} (slip cap ${slipPct.toFixed(1)}%) tx=${hash}`)

        return { ok: true, proceeds, exitGas: gasUsd, exitPrice }
      } catch (error) {
        const reason = shortError(error)
        if (reason.toLowerCase().includes('timeout')) {
          liveHalt = 'exit receipt timeout; check the wallet before another live order'
          return { ok: false, reason: `exit failed: ${reason}` }
        }
        lastErr = `exit failed: ${reason}`
        if (attempt === 0) {
          console.warn(`[executor] ${lastErr} — retrying with ${retrySlipPct.toFixed(1)}% exit slippage...`)
        }
      }
    }
    return { ok: false, reason: lastErr }
  })
}

export interface PartialCloseResult {
  ok: true
  proceeds: number
  exitGas: number
  exitPrice: number
  closedNotional: number
  closedEntryGas: number
  remainingPosition: Position
}

/**
 * Sells a fraction (default 50%) of an open position at Partial Take Profit (+12% / regime-adapted),
 * locks remaining runner stop >= +1%, and extends the runner Take Profit target (+5% higher).
 */
export async function settlePartialPosition(
  position: Position,
  price: number,
  fraction = 0.5,
): Promise<PartialCloseResult | { ok: false; reason: string }> {
  const config = getConfig()
  const runnerTpPct = Math.max(position.takeProfitPct + 5, 25)
  const buildRemaining = (
    soldFraction: number,
    remainingRaw: string,
    realizedUsdDelta: number,
  ): Position => {
    const keep = 1 - soldFraction
    const remNotional = position.notionalUsd * keep
    const remTokens = position.tokenAmount * keep
    const remGas = position.gasUsd * keep
    const lockMult = position.isLaunchSnipe ? 1 + config.launchPartialFloorPct / 100 : 1.02
    const lockedStop = Math.max(position.stopPrice, position.entryPrice * lockMult)
    const { pnlPct, pnlUsd } = pnl(remNotional, remGas, remTokens, price)
    return {
      ...position,
      notionalUsd: remNotional,
      tokenAmount: remTokens,
      tokenAmountRaw: remainingRaw,
      gasUsd: remGas,
      stopPrice: lockedStop,
      takeProfitPct: runnerTpPct,
      takeProfitPrice: position.entryPrice * (1 + runnerTpPct / 100),
      partialTpTaken: true,
      realizedPartialUsd: (position.realizedPartialUsd ?? 0) + realizedUsdDelta,
      pnlPct,
      pnlUsd,
    }
  }

  if (position.mode === 'paper') {
    const slip = config.paperSlippagePct / 100
    const exitPrice = price * (1 - slip)
    const ethUsd = await getEthUsd().catch(() => null)
    const exitGas = await estimateGasUsd(180_000n, ethUsd)
    const soldTokens = position.tokenAmount * fraction
    const proceeds = soldTokens * exitPrice
    const closedNotional = position.notionalUsd * fraction
    const closedEntryGas = position.gasUsd * fraction
    const realizedDelta = proceeds - exitGas - closedNotional - closedEntryGas
    return {
      ok: true,
      proceeds,
      exitGas,
      exitPrice,
      closedNotional,
      closedEntryGas,
      remainingPosition: buildRemaining(fraction, '', realizedDelta),
    }
  }

  return withTxLock(async () => {
    if (config.paperMode) return { ok: false, reason: 'live partial exit blocked in PAPER_MODE' }
    if (liveHalt) return { ok: false, reason: liveHalt }
    const account = getAccount()
    const wallet = getWalletClient()
    if (!account || !wallet) return { ok: false, reason: 'wallet unavailable' }
    const ethUsd = await getEthUsd().catch(() => null)
    if (!ethUsd || !(ethUsd > 0)) return { ok: false, reason: 'ETH price unavailable for partial exit' }

    let token: Address
    try {
      token = getAddress(position.token)
    } catch {
      return { ok: false, reason: 'bad token address on partial exit' }
    }

    const client = getPublicClient()
    const walletBalance = await balanceOf(token, account.address)
    const target = BigInt(position.tokenAmountRaw || '0')
    const baseRaw = walletBalance < target || target === 0n ? walletBalance : target
    const amountIn = (baseRaw * BigInt(Math.round(fraction * 10000))) / 10000n
    if (amountIn <= 0n) return { ok: false, reason: 'no tokens in wallet for partial exit' }

    const viaUsdg = Boolean(position.viaUsdg)
    const isV4 = Boolean(position.isV4 || position.pair.length === 66)
    const v4Key =
      position.v4PoolKey ?? (isV4 ? await resolveV4PoolKey(position.pair).catch(() => null) : null)
    if (isV4 && !v4Key) return { ok: false, reason: 'v4 pool key unavailable for partial exit' }

    let quoted: bigint
    try {
      quoted =
        isV4 && v4Key
          ? await quoteV4TokenToEth(v4Key, amountIn)
          : await quoteTokenToWeth(token, amountIn, position.fee, viaUsdg)
    } catch (error) {
      return { ok: false, reason: `partial exit quote failed: ${shortError(error)}` }
    }
    // Live Partial TP profit guard: never dump 50% as "partial TP" if on-chain quote already slipped below +2%
    const quotedUsd = Number(formatUnits(quoted, 18)) * ethUsd
    const partialCostUsd = position.notionalUsd * fraction
    const quotedGainPct = partialCostUsd > 0 ? ((quotedUsd - partialCostUsd) / partialCostUsd) * 100 : 0
    if (quotedGainPct < 2) {
      return {
        ok: false,
        reason: `partial TP aborted: live quote only ${quotedGainPct >= 0 ? '+' : ''}${quotedGainPct.toFixed(1)}% (< +2% min)`,
      }
    }
    const partialSlipPct = Math.min(15, Math.max(config.slippageCapPct * 1.5, 6))
    const amountOutMinimum = keepAfterSlippage(quoted, partialSlipPct)

    let approveGasWei = 0n
    try {
      const approval = isV4
        ? await ensurePermit2Allowance(token, account.address, amountIn)
        : await ensureAllowance(token, account.address, amountIn)
      approveGasWei = approval.approvedGasWei
    } catch (error) {
      return { ok: false, reason: `token approve failed on partial exit: ${shortError(error)}` }
    }

    const beforeWeth = isV4 ? 0n : await balanceOf(ROBINHOOD_CONTRACTS.weth, account.address)
    const beforeEth = isV4 ? await client.getBalance({ address: account.address }) : 0n
    try {
      let hash: `0x${string}`
      if (isV4 && v4Key) {
        const cd = buildV4SellCalldata(v4Key, amountIn, amountOutMinimum)
        const deadline = BigInt(Math.floor(Date.now() / 1000) + 300)
        hash = await wallet.writeContract({
          address: ADDRESSES.universalRouter,
          abi: universalRouterAbi,
          functionName: 'execute',
          args: [cd.commands, cd.inputs, deadline],
          chain: wallet.chain,
          account: wallet.account ?? null,
        })
      } else if (viaUsdg) {
        hash = await wallet.writeContract({
          address: ROBINHOOD_CONTRACTS.swapRouter02,
          abi: swapRouterAbi,
          functionName: 'exactInput',
          args: [
            {
              path: encodeV3Path(
                [token, ROBINHOOD_CONTRACTS.usdg, ROBINHOOD_CONTRACTS.weth],
                [position.fee, WETH_USDG_FEE],
              ),
              recipient: account.address,
              amountIn,
              amountOutMinimum,
            },
          ],
          chain: wallet.chain,
          account: wallet.account ?? null,
        })
      } else {
        hash = await wallet.writeContract({
          address: ROBINHOOD_CONTRACTS.swapRouter02,
          abi: swapRouterAbi,
          functionName: 'exactInputSingle',
          args: [
            {
              tokenIn: token,
              tokenOut: ROBINHOOD_CONTRACTS.weth,
              fee: position.fee,
              recipient: account.address,
              amountIn,
              amountOutMinimum,
              sqrtPriceLimitX96: 0n,
            },
          ],
          chain: wallet.chain,
          account: wallet.account ?? null,
        })
      }
      const receipt = await client.waitForTransactionReceipt({
        hash,
        confirmations: 1,
        timeout: 60_000,
      })
      if (receipt.status !== 'success') {
        return { ok: false, reason: `partial exit swap reverted (tx ${hash})` }
      }
      const swapGasWei = receipt.gasUsed * receipt.effectiveGasPrice
      let gotEthWei = 0n
      let unwrapGasWei = 0n
      if (isV4) {
        const afterEth = await client.getBalance({ address: account.address })
        const delta = afterEth + swapGasWei - beforeEth
        gotEthWei = delta > 0n ? delta : quoted
      } else {
        const afterWeth = await balanceOf(ROBINHOOD_CONTRACTS.weth, account.address)
        gotEthWei = afterWeth > beforeWeth ? afterWeth - beforeWeth : 0n
        unwrapGasWei = await unwrapWethToEth(gotEthWei)
      }
      const totalExitGasWei = approveGasWei + swapGasWei + unwrapGasWei
      const proceeds = Number(formatUnits(gotEthWei, 18)) * ethUsd
      const gasUsd = (Number(totalExitGasWei) / 1e18) * ethUsd
      const soldTokens = position.tokenAmount * fraction
      const exitPrice = soldTokens > 0 ? proceeds / soldTokens : price
      const closedNotional = position.notionalUsd * fraction
      const closedEntryGas = position.gasUsd * fraction
      const realizedDelta = proceeds - gasUsd - closedNotional - closedEntryGas
      const remainingRaw = baseRaw > amountIn ? (baseRaw - amountIn).toString() : '0'
      console.warn(`LIVE PARTIAL TP (50%)${isV4 ? ' [V4]' : ''} $${position.symbol} tx=${hash}`)

      return {
        ok: true,
        proceeds,
        exitGas: gasUsd,
        exitPrice,
        closedNotional,
        closedEntryGas,
        remainingPosition: buildRemaining(fraction, remainingRaw, realizedDelta),
      }
    } catch (error) {
      return { ok: false, reason: `partial exit failed: ${shortError(error)}` }
    }
  })
}
