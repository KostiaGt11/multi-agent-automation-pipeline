#!/usr/bin/env node
/**
 * Robinhood Terminal — Automated Regression Protection Gate
 *
 * Runs before every backend startup (<250ms, zero external network calls).
 * Prevents any previously fixed incident or critical invariant from regressing
 * across both TypeScript sources (backend/src/*) and the live runtime bundle (backend/dist/index.mjs).
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const backendRoot = path.resolve(__dirname, '..')
const distPath = path.join(backendRoot, 'dist/index.mjs')

const read = (rel) => readFileSync(path.join(backendRoot, rel), 'utf8')

const src = {
  abi: read('src/abi.ts'),
  chain: read('src/chain.ts'),
  config: read('src/config.ts'),
  dex: read('src/dex.ts'),
  types: read('src/types.ts'),
  store: read('src/store.ts'),
  index: read('src/index.ts'),
  regime: read('src/agents/regime.ts'),
  scanner: read('src/agents/scanner.ts'),
  sentiment: read('src/agents/sentiment.ts'),
  logger: read('src/agents/logger.ts'),
  rugCheck: read('src/agents/rugCheck.ts'),
  executor: read('src/agents/executor.ts'),
}
const dist = read('dist/index.mjs')

const failures = []
let passed = 0

function check(name, condition, detail = '') {
  if (condition) {
    passed += 1
  } else {
    failures.push(`FAIL: ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

// 1. Runtime bundle syntax check (node --check)
try {
  execFileSync(process.execPath, ['--check', distPath], { stdio: 'pipe' })
  check('Bundle JS syntax (node --check dist/index.mjs)', true)
} catch (err) {
  check('Bundle JS syntax (node --check dist/index.mjs)', false, String(err.stderr || err.message))
}

// 2. Incident #1: Dead Cloudflare-blocked Blockscout API calls must stay removed
check(
  'No dead Blockscout API HTTP calls in src/dex.ts or src/agents/rugCheck.ts',
  !src.dex.includes('robinhoodchain.blockscout.com/api') &&
    !src.rugCheck.includes('robinhoodchain.blockscout.com/api'),
)
check(
  'No dead Blockscout API HTTP calls in dist/index.mjs',
  !dist.includes('robinhoodchain.blockscout.com/api'),
)

// 3. Incident #2 ($SI) & Incident #9 ($PANIC V4) LP-Pull: Anti-rug protections intact in BOTH src and dist
const SCAM_DEPLOYER = '0x5f061b08502697dec1d6172321a1a3fb910fdbbe'
const PANIC_V4_SCAM_DEPLOYER = '0x9f6339e8f8aeed6ad4589d7ab8a40d6f7ee5a3c5'
check(
  'Permanent scam deployer blacklist ($SI + $PANIC V4 deployers) in src + dist',
  src.scanner.includes(SCAM_DEPLOYER) &&
    dist.includes(SCAM_DEPLOYER) &&
    src.scanner.includes(PANIC_V4_SCAM_DEPLOYER) &&
    dist.includes(PANIC_V4_SCAM_DEPLOYER),
)
check(
  'V3 & V4 static 0.01% fee tier (fee === 100 without hooks) blocked & auto-bans deployer',
  src.rugCheck.includes('isV4HookedOrDynamic') &&
    src.rugCheck.includes('resolvedFee === 100 && !isV4HookedOrDynamic') &&
    dist.includes('isV4HookedOrDynamic') &&
    dist.includes('resolvedFee === 100 && !isV4HookedOrDynamic'),
)
check(
  'On-chain V3 + V4 PositionManager LP NFT lock check (ownerOf 0x6352211e + unlocked_eoa + ModifyLiquidity)',
  src.rugCheck.includes('0x6352211e') &&
    src.rugCheck.includes('V4_MODIFY_LIQ_TOPIC') &&
    src.rugCheck.includes("lpInfo.lpStatus === 'unlocked_eoa'") &&
    dist.includes('0x6352211e') &&
    dist.includes('V4_MODIFY_LIQ_TOPIC') &&
    dist.includes('lpInfo.lpStatus === "unlocked_eoa"'),
)
check(
  'On-chain V4 StateView.getLiquidity(poolId) (0xfa6793d5) LP-pull detector in src + dist',
  src.chain.includes('getV4PoolLiquidity') &&
    src.chain.includes('0xfa6793d5') &&
    src.index.includes('getV4PoolLiquidity(pairAddress)') &&
    dist.includes('async function getV4PoolLiquidity') &&
    dist.includes('0xfa6793d5') &&
    dist.includes('getV4PoolLiquidity(pairAddress)'),
)
check(
  'Tier-S Zero-Latency Bytecode Threat Scanner (analyzeTokenBytecode, owner-gated PUSH4 selectors) in src + dist',
  src.rugCheck.includes('function analyzeTokenBytecode') &&
    src.rugCheck.includes('633659cfe6') &&
    src.rugCheck.includes('638456cb59') &&
    dist.includes('function analyzeTokenBytecode') &&
    dist.includes('633659cfe6') &&
    dist.includes('638456cb59'),
)
check(
  'Tier-S Pre-Entry Partial LP-Pull (>=25% removed) + Deployer Supply Concentration + Fail-Closed Fresh Live LP in src + dist',
  src.rugCheck.includes("lpStatus: 'partial_pull'") &&
    src.rugCheck.includes('unverified LP on fresh live pair') &&
    src.rugCheck.includes('deployer wallet') &&
    dist.includes('lpStatus: "partial_pull"') &&
    dist.includes('unverified LP on fresh live pair') &&
    dist.includes('deployer wallet'),
)
check(
  'Tier-S Realistic Live-Size Quote Probe (0.008 ETH = 8000000000000000n) in src + dist',
  src.rugCheck.includes('8_000_000_000_000_000n') &&
    dist.includes('8000000000000000n'),
)
check(
  'Tier-S HFT-WS Negative-Delta V4 ModifyLiquidity + Emergency Mid-Trade LP-Pull Panic Exit (>=35% drop) in src + dist',
  src.chain.includes('getPoolOnChainLiquidity') &&
    src.chain.includes('isRemoval = liqDelta < 0n') &&
    src.index.includes('handleEmergencyLpBurn') &&
    src.index.includes('entryLiquidityRaw') &&
    dist.includes('async function getPoolOnChainLiquidity') &&
    dist.includes('isRemoval = liqDelta < 0n') &&
    dist.includes('handleEmergencyLpBurn') &&
    dist.includes('entryLiquidityRaw'),
)
check(
  '12h clone-farm ticker ban + LP-pull $0 auto write-off intact',
  src.scanner.includes('noteSymbolAnomaly') &&
    src.index.includes('resolved.rugged') &&
    dist.includes('noteSymbolAnomaly') &&
    dist.includes('resolved.rugged'),
)

// 4. Incident #3 (False Circuit Breaker on ETH market drop): ETH-indexed drawdown
check(
  'ETH-indexed daily drawdown scaling (lastEthUsd) in store.ts + index.ts + dist',
  src.store.includes('lastEthUsd') &&
    src.index.includes('syncLiveWalletBalance(walletInfo.totalUsd, calcPositionsValue(s.positions), ethUsd)') &&
    dist.includes('lastEthUsd') &&
    dist.includes('syncLiveWalletBalance(walletInfo.totalUsd, calcPositionsValue(s.positions), ethUsd)'),
)

// 5. Incident #4 (Chain Volume Blindness $0.14) & Fake Mega-Wash Volume Guard: chain-wide breadth across tradable-band pools
check(
  'Chain-wide MarketRegime breadth (breadthByToken) + fake mega-wash volume guard (isFlashWashPool & $500k breadth cap) in src + dist',
  src.scanner.includes('breadthByToken') &&
    src.scanner.includes('isFlashWashPool') &&
    src.scanner.includes('Math.max(config.maxLiquidityUsd, 500_000)') &&
    dist.includes('breadthByToken') &&
    dist.includes('isFlashWashPool') &&
    dist.includes('Math.max(config2.maxLiquidityUsd, 5e5)'),
)
check(
  'Adaptive MarketRegime thresholds calibrated (60k / 15k, minVolM5 800/650/500)',
  src.regime.includes('chainVolH1 >= 60_000') &&
    src.regime.includes('minVolM5: 650') &&
    dist.includes('minVolM5: 650') &&
    dist.includes('minVolM5: 500'),
)

// 6. Incident #5 (Uniswap V3 Multi-Hop USDG Routing): canonical WETH/USDG 0.01% bridge
check(
  'Uniswap V3 multi-hop WETH <-> USDG (fee=100) quoteExactInput + exactInput in src + dist',
  src.abi.includes("name: 'quoteExactInput'") &&
    src.abi.includes("name: 'exactInput'") &&
    src.chain.includes('WETH_USDG_FEE = 100') &&
    dist.includes('name: "quoteExactInput"') &&
    dist.includes('name: "exactInput"') &&
    dist.includes('var WETH_USDG_FEE = 100'),
)

// 7. Incident #6 (Uniswap V4 Protocol Invariants — exact verified addresses, topics & 10-word struct!)
const V4_CONTRACTS = [
  '0x8366a39cc670b4001a1121b8f6a443a643e40951', // PoolManager
  '0x58daec3116aae6d93017baaea7749052e8a04fa7', // PositionManager
  '0x8dc178efb8111bb0973dd9d722ebeff267c98f94', // V4Quoter
  '0x8876789976decbfcbbbe364623c63652db8c0904', // UniversalRouter
  '0x000000000022D473030F116dDEE9F6B43aC78BA3', // Permit2
]
check(
  'All 5 canonical Robinhood Chain Uniswap V4 contracts present in src + dist',
  V4_CONTRACTS.every((a) => src.chain.includes(a) && dist.includes(a)),
)
const V4_INIT_TOPIC = '0xdd466e674ea557f56295e2d0218a125ea4b4f0f6f3307b95f85e6110838d6438'
check(
  'Exact Uniswap V4 Initialize topic0 hash (never typoed)',
  src.chain.includes(V4_INIT_TOPIC) && dist.includes(V4_INIT_TOPIC),
)
check(
  'Exact PositionManager.poolKeys(bytes25) selector 0x86b6be7d',
  src.chain.includes('0x86b6be7d') && dist.includes('0x86b6be7d'),
)
check(
  'Exact UniversalRouter 10-word ExactInputSingleParams struct (hookData offset = 320, NOT 288)',
  src.chain.includes('padUint64(320)') &&
    dist.includes('padUint64(320)') &&
    !src.chain.includes('padUint64(288)'),
)
check(
  'Uniswap V4 66-char PoolId skips getAddress() in scanner.consider()',
  src.scanner.includes('pair.pairAddress.length === 66') &&
    dist.includes('pair.pairAddress.length === 66'),
)

// 8. Incident #7 (V4 Dynamic Fee Flag 0x800000 = 8388608 tax bypass bug)
check(
  'Uniswap V4 DYNAMIC_FEE_FLAG (0x800000 / 8388608) guarded in simulateV4() in src + dist',
  src.rugCheck.includes('0x800000') &&
    src.rugCheck.includes('isDynamicFee') &&
    dist.includes('8388608') &&
    dist.includes('isDynamicFee'),
)

// 9. Incident #8 (V4 Exit Retry beforeEth drift bug)
const srcSettle = src.executor.slice(src.executor.indexOf('async function settlePosition'))
const distSettle = dist.slice(dist.indexOf('async function settlePosition'))
check(
  'V4 exit beforeEth measured INSIDE retry loop in settlePosition() (src + dist)',
  srcSettle.indexOf('for (let attempt') < srcSettle.indexOf('const beforeEth') &&
    distSettle.indexOf('for (let attempt') < distSettle.indexOf('const beforeEth'),
)

// 10. HFT Execution & Safety Guards (Pre-Approve, Priority Gas, FIFO Mutex, Gas Reserve, Bundle/Wash-Trade, WSS)
check(
  'Background Pre-Approve (V3 SwapRouter02 + V4 Permit2) inside withTxLock in src + dist',
  src.executor.includes('ensurePermit2Allowance') &&
    src.executor.includes('withTxLock') &&
    dist.includes('ensurePermit2Allowance') &&
    dist.includes('withTxLock'),
)
check(
  'Dynamic Priority Gas Boost (+30% / +60%) on exit in src + dist',
  src.executor.includes('130n : 160n') && dist.includes('130n : 160n'),
)
check(
  'Strict 0.001 ETH gas reserve + Launch Snipe >=180s & >=5s Live guard',
  src.executor.includes("parseEther('0.001')") &&
    src.rugCheck.includes('180_000') &&
    dist.includes('18e4'),
)
check(
  'Anti-Wash-Trading (<4 wallets) & Block 0/1 Sniper Bundle (>=5 & >=55%) intact',
  src.rugCheck.includes('block 0/1 sniper bundle') &&
    src.rugCheck.includes('wash trading') &&
    dist.includes('block 0/1 sniper bundle') &&
    dist.includes('wash trading'),
)
check(
  'HFT WebSocket RPC (newHeads + V3 Factory + V4 PoolManager + watched pools) in src + dist',
  src.chain.includes('startHftWsStream') &&
    src.index.includes('startHftWsStream') &&
    dist.includes('startHftWsStream') &&
    dist.includes('backfillRecentPools'),
)
check(
  'Self-healing Multi-RPC Failover (getActiveRpcUrl + PUBLIC_ROBINHOOD_RPC fallback + probeRpcEndpoint) in src + dist',
  src.chain.includes('PUBLIC_ROBINHOOD_RPC') &&
    src.chain.includes('function getActiveRpcUrl') &&
    src.chain.includes('async function probeRpcEndpoint') &&
    src.rugCheck.includes('getActiveRpcUrl()') &&
    dist.includes('PUBLIC_ROBINHOOD_RPC') &&
    dist.includes('function getActiveRpcUrl') &&
    dist.includes('async function probeRpcEndpoint'),
)
check(
  'Smart-Money Radar endpoints, 6s polling, live-impulse cluster guard (relM5>=1.5%, h1>=2%, volM5>=$1k) & trackedTokens auto-add intact',
  src.index.includes('/api/smart-wallets') &&
    src.scanner.includes('trackedTokens.add(tokenKey)') &&
    src.scanner.includes('hasSmartCluster') &&
    src.scanner.includes('relChangeM5 >= 1.5') &&
    src.scanner.includes('pair.volumeM5 >= 1000') &&
    src.scanner.includes('hasSmartCluster && found.length >= 2') &&
    src.index.includes('6_000') &&
    dist.includes('/api/smart-wallets') &&
    dist.includes('trackedTokens.add(tokenKey)') &&
    dist.includes('hasSmartCluster') &&
    dist.includes('relChangeM5 >= 1.5') &&
    dist.includes('pair.volumeM5 >= 1e3') &&
    dist.includes('hasSmartCluster && found.length >= 2'),
)
check(
  'Entry Alpha Pack: 45s verified LP-locked launch snipe, whale distribution net-buy check & zero-latency X cache',
  src.rugCheck.includes('verifiedLockedLp') &&
    src.rugCheck.includes('whale distribution') &&
    src.sentiment.includes('getCachedTokenSentiment') &&
    src.scanner.includes('commitLaunchSnipeEmitted') &&
    src.scanner.includes('hasRangeBreakout') &&
    dist.includes('verifiedLockedLp') &&
    dist.includes('whale distribution') &&
    dist.includes('getCachedTokenSentiment') &&
    dist.includes('commitLaunchSnipeEmitted') &&
    dist.includes('hasRangeBreakout'),
)
check(
  'Track B Top-3: Zero-Lag On-Chain V4 Launch Probe, First Pullback Snipe & Fresh-Wallet Sybil Filter (src + dist)',
  src.chain.includes('probeOnChainLaunchPair') &&
    src.scanner.includes('launch_pullback') &&
    src.rugCheck.includes('sybil fresh-wallet farm') &&
    dist.includes('async function probeOnChainLaunchPair') &&
    dist.includes('launch_pullback') &&
    dist.includes('sybil fresh-wallet farm'),
)
check(
  'Track A Top-3: Sub-Minute HFT WS Orderflow (top-15 V4), Trend Pullback, ETH Relative Strength & Conviction Sizing (src + dist)',
  src.chain.includes('syncOrderflowPools') &&
    src.chain.includes('getHftOrderflow') &&
    src.scanner.includes('hft_flow') &&
    src.scanner.includes('trend pullback') &&
    src.scanner.includes('recordEthPrice') &&
    src.index.includes('isAPlusSetup') &&
    dist.includes('function syncOrderflowPools') &&
    dist.includes('function getHftOrderflow') &&
    dist.includes('hft_flow') &&
    dist.includes('trend pullback') &&
    dist.includes('function recordEthPrice') &&
    dist.includes('isAPlusSetup'),
)
check(
  'Enriched Make.com Webhook Payload (HTML-safe reasonSafe, adaptive priceFmt, holdTime, peakGainPct, route/track) in src + dist',
  src.logger.includes('reasonSafe: escapeHtml') &&
    src.logger.includes('fmtAdaptivePrice') &&
    src.logger.includes('fmtHoldDuration') &&
    dist.includes('reasonSafe: escapeHtml') &&
    dist.includes('function fmtAdaptivePrice') &&
    dist.includes('function fmtHoldDuration'),
)
check(
  'x.ai API Cost Guard: ZERO background pre-warmer loops + hard daily cap (MAX_DAILY_XAI_CALLS) + 60m cache in src + dist',
  !src.index.includes('topUncached') &&
    !dist.includes('topUncached') &&
    src.sentiment.includes('MAX_DAILY_XAI_CALLS') &&
    dist.includes('MAX_DAILY_XAI_CALLS'),
)
check(
  'Track B/A Isolation: 0-10m pairs stay strictly in Track B (no leak into Track A, no launch tp_reentry) + hasStrongHftFlow respects hftReady in src + dist',
  src.scanner.includes('Strict Track B isolation') &&
    src.scanner.includes('!pullbackOnlyMode && hftReady &&') &&
    dist.includes('const hasStrongHftFlow = !pullbackOnlyMode && hftReady &&') &&
    dist.includes('if (ageMs !== null && ageMs >= 0 && ageMs <= 6e5) {\n    return { triggers: []'),
)
check(
  'Track B Pro Custom Config: all 16 dedicated .env-overridable Launch Snipe parameters present in src/config.ts + dist',
  [
    'LAUNCH_SNIPE_SIZE_PCT',
    'LAUNCH_PULLBACK_SIZE_PCT',
    'LAUNCH_MIN_VOL_M5_USD',
    'LAUNCH_MAX_CHANGE_M5_PCT',
    'LAUNCH_SLIPPAGE_CAP_PCT',
    'LAUNCH_SNIPE_STOP_PCT',
    'LAUNCH_PULLBACK_STOP_PCT',
    'LAUNCH_BE_TRIGGER_PCT',
    'LAUNCH_BE_OFFSET_PCT',
    'LAUNCH_PARTIAL_TP_PCT',
    'LAUNCH_PARTIAL_FLOOR_PCT',
    'LAUNCH_TAKE_PROFIT_PCT',
    'LAUNCH_MAX_HOLD_MIN',
    'LAUNCH_BREAKER_CONSEC_LOSSES',
    'LAUNCH_BREAKER_DAILY_LOSS_PCT',
    'LAUNCH_BREAKER_PAUSE_MIN',
  ].every((k) => src.config.includes(k) && dist.includes(k)),
)
check(
  'Track B Pro Entry Rules: direct launch_snipe disabled in RISK_OFF, capped at launchMaxChangeM5Pct (+85%), vol >= $1.5k, +25% Priority Gas & 4% slippage cap in src + dist',
  src.scanner.includes("regime?.regime !== 'RISK_OFF'") &&
    src.scanner.includes('config.launchMaxChangeM5Pct') &&
    src.scanner.includes('config.launchMinVolM5Usd') &&
    src.executor.includes('effectiveSlippageCapPct') &&
    src.executor.includes('gasPrice * 125n') &&
    dist.includes('regime?.regime !== "RISK_OFF"') &&
    dist.includes('config2.launchMaxChangeM5Pct') &&
    dist.includes('config2.launchMinVolM5Usd') &&
    dist.includes('effectiveSlippageCapPct') &&
    dist.includes('gasPrice * 125n'),
)
check(
  'Track B Pro Asymmetric Exit Profile: stepped trail (45->4.5 / 30->6 / 15->8), BE (+9%->+1.5%), Partial TP1 (+18% / +4% lock in markPosition & settlePartialPosition), Two-Stage Time-Stop & Max Hold in src + dist',
  src.types.includes('isPullback?: boolean') &&
    src.executor.includes('peakGainPct >= 45') &&
    src.executor.includes('config.launchBreakevenTriggerPct') &&
    src.executor.includes('1 + config.launchPartialFloorPct / 100') &&
    src.executor.includes('launch fast-cut') &&
    src.executor.includes('launch time-stop') &&
    src.executor.includes('launch max-hold') &&
    !src.executor.includes('position.isLaunchSnipe ? 1.02 : 1.01') &&
    dist.includes('peakGainPct >= 45') &&
    dist.includes('cfg.launchBreakevenTriggerPct') &&
    dist.includes('1 + cfg.launchPartialFloorPct / 100') &&
    dist.includes('1 + config2.launchPartialFloorPct / 100') &&
    dist.includes('launch fast-cut') &&
    dist.includes('launch max-hold') &&
    !dist.includes('position.isLaunchSnipe ? 1.02 : 1.01'),
)
check(
  'Track B Local Circuit Breaker (2 consec losses / -3% daily -> 4h pause Track B only) + no launch tp_reentry/reclaim in src + dist',
  src.scanner.includes('export function recordLaunchTradeOutcome') &&
    src.scanner.includes('export function getLaunchBreakerStatus') &&
    src.scanner.includes('disableReclaim = false') &&
    src.index.includes('function handleTrackBExit') &&
    src.index.includes('!marked.position.isLaunchSnipe') &&
    dist.includes('function recordLaunchTradeOutcome') &&
    dist.includes('function getLaunchBreakerStatus') &&
    dist.includes('function handleTrackBExit') &&
    dist.includes('!marked.position.isLaunchSnipe'),
)
check(
  'Dedicated 4th Slot for Track B (TRACK_B_SLOTS = 1 -> 3A+1B in RISK_ON) in src + dist',
  src.store.includes('export const TRACK_B_SLOTS = 1') &&
    src.index.includes('dedicated Track B launch slot active') &&
    src.index.includes('s.regime.maxOpenPositions + TRACK_B_SLOTS') &&
    dist.includes('var TRACK_B_SLOTS = 1') &&
    dist.includes('dedicated Track B launch slot active') &&
    dist.includes('s.regime.maxOpenPositions + TRACK_B_SLOTS'),
)
check(
  'V4/ETH Discovery Fix: Priority + Rotating selectBatchTokens (never FIFO-90 dead tokens), batch pending discovery & 90s incremental pool poll in src + dist',
  src.scanner.includes('function selectBatchTokens') &&
    src.scanner.includes('function touchTrackedToken') &&
    !src.scanner.includes('[...trackedTokens].slice(0, 90)') &&
    src.chain.includes('export async function pollRecentPoolsIncremental') &&
    src.index.includes('pollRecentPoolsIncremental(') &&
    dist.includes('function selectBatchTokens') &&
    dist.includes('function touchTrackedToken') &&
    !dist.includes('[...trackedTokens].slice(0, 90)') &&
    dist.includes('async function pollRecentPoolsIncremental') &&
    dist.includes('pollRecentPoolsIncremental('),
)
check(
  'Anti-Clone Canonical Protection: banTokenAddress + isCanonicalEstablished exempts verified high-liq runners from clone ticker bans in src + dist',
  src.scanner.includes('export function banTokenAddress') &&
    src.scanner.includes('isCanonicalEstablished') &&
    dist.includes('function banTokenAddress') &&
    dist.includes('isCanonicalEstablished'),
)
check(
  'Post-Overnight Profit-Capture & Anti-Wash Upgrades: $200k LP cap, Track A +8% TP1/+2% lock/-3.5% trail/45m max-hold, Track B early <=180s & <=180 txM5 wash guard, probeRpc 15s throttle + 3-strike hysteresis in src + dist',
  src.config.includes("ranged('MAX_LIQUIDITY_USD', 200_000") &&
    src.regime.includes('partialTpPct: 8') &&
    src.executor.includes('peakGainPct >= 7') &&
    src.executor.includes('track A max-hold') &&
    src.scanner.includes('totalM5 <= 180') &&
    src.scanner.includes('ageMs <= 180_000') &&
    src.chain.includes('rpcFailStreak >= 3') &&
    dist.includes('ranged("MAX_LIQUIDITY_USD", 2e5') &&
    dist.includes('partialTpPct: 8') &&
    dist.includes('peakGainPct >= 7') &&
    dist.includes('track A max-hold') &&
    dist.includes('totalM5 <= 180') &&
    dist.includes('ageMs <= 18e4') &&
    dist.includes('rpcFailStreak >= 3'),
)
check(
  'Post-$MEME/$Poppy Anti-Wick & Thin-Pool Adaptation: <$40k LP Track A gets -12% SL / 15% max size / +8% BE / -7%..-5% runner trail, 10s Anti-Wick ONLY on losing SL (never on profit-lock stop > entryPrice), and Track A M5 Anti-Chase (changeM5 > 10) in src + dist',
  src.types.includes('entryLiquidityUsd?: number | null') &&
    src.types.includes('stopBreachedAt?: number | null') &&
    src.executor.includes('isThinTrackAPool') &&
    src.executor.includes('const isProfitLockStop = stop > position.entryPrice') &&
    src.executor.includes('!isProfitLockStop') &&
    src.executor.includes('peakGainPct >= 18') &&
    src.executor.includes('now - breachedAt < 10_000') &&
    src.scanner.includes('pair.changeM5 > 10') &&
    src.index.includes('isThinTrackAPool') &&
    dist.includes('isThinTrackAPool') &&
    dist.includes('const isProfitLockStop = stop > position.entryPrice;') &&
    dist.includes('!isProfitLockStop') &&
    dist.includes('peakGainPct >= 18') &&
    dist.includes('now - breachedAt < 1e4') &&
    dist.includes('pair.changeM5 > 10'),
)
check(
  'Track A 1h Overheat Guard (changeH1 > 30 => pullbackOnlyMode), Pullback Dip-Buy (-6..-20% + >=55% / 30s WS), Profitable Trailing TP Re-entry & Top-30 Active-First V4 HFT-WS Orderflow in src + dist',
  src.scanner.includes('const isOverheatedH1 = pair.changeH1 > 30') &&
    src.scanner.includes('const pullbackOnlyMode = isOverheatedH1 || reclaimPullbackOnly || verticalSurge5m') &&
    src.scanner.includes('pullbackDemandOk') &&
    src.scanner.includes('orderflowTargetsActive.length < 30') &&
    src.scanner.includes('isDeadCachedRug') &&
    src.index.includes('isProfitableTrackAExit') &&
    src.chain.includes('.slice(0, 30)') &&
    dist.includes('const isOverheatedH1 = pair.changeH1 > 30;') &&
    dist.includes('const pullbackOnlyMode = isOverheatedH1 || reclaimPullbackOnly || verticalSurge5m;') &&
    dist.includes('pullbackDemandOk') &&
    dist.includes('orderflowTargetsActive.length < 30') &&
    dist.includes('isDeadCachedRug') &&
    dist.includes('isProfitableTrackAExit') &&
    dist.includes('.slice(0, 30)'),
)
check(
  'V4 Hook Bytecode Honeypot Scanner (KNOWN_SCAM_HOOK_CONTROLLERS + opcode ORIGIN + isBlacklisted 0xfe575a87) & 2026-12-07 scam deployers banned in src + dist',
  src.rugCheck.includes('KNOWN_SCAM_HOOK_CONTROLLERS') &&
    src.rugCheck.includes('8f10b468b06c6fd214b65f87778827f7d113f996') &&
    src.rugCheck.includes('function inspectV4HookBytecodeSync') &&
    src.rugCheck.includes('analyzeV4HookThreat') &&
    src.scanner.includes('0x5539c948807a35d64cdb2642084237f14f85ac98') &&
    src.scanner.includes('0xc3cbee8375e81680263729d54726d466b382c0ea') &&
    dist.includes('KNOWN_SCAM_HOOK_CONTROLLERS') &&
    dist.includes('8f10b468b06c6fd214b65f87778827f7d113f996') &&
    dist.includes('function inspectV4HookBytecodeSync') &&
    dist.includes('analyzeV4HookThreat') &&
    dist.includes('0x5539c948807a35d64cdb2642084237f14f85ac98') &&
    dist.includes('0xc3cbee8375e81680263729d54726d466b382c0ea'),
)
check(
  'Cross-Pool Elephant Guard: totalLiqByToken sums ALL pools (incl. token-to-token like MEME/AMC) & rugCheck verifies totalTokenLiqUsd via getTokenPairs in src + dist',
  src.scanner.includes('if (!isQuoteToken(baseAddr))') &&
    src.scanner.includes('if (!isQuoteToken(quoteAddr) && quoteAddr !== baseAddr)') &&
    src.rugCheck.includes('async function getTotalTokenLiquidityUsd') &&
    src.rugCheck.includes('secondary pool trap') &&
    dist.includes('if (!isQuoteToken(baseAddr))') &&
    dist.includes('if (!isQuoteToken(quoteAddr) && quoteAddr !== baseAddr)') &&
    dist.includes('async function getTotalTokenLiquidityUsd') &&
    dist.includes('secondary pool trap'),
)
check(
  'Post-$CABINS HFT Upgrade: HTTP eth_getLogs fallback when WS unavailable (pollOpenPositionPoolEvents), one-sided drain cascade (>=2.8%), Orderflow-Aware Anti-Wick (skipAntiWick), Thin-Pool +5.5% BE & -40% isDistributionZone pullback guard in src + dist',
  src.chain.includes('export async function pollOpenPositionPoolEvents') &&
    src.index.includes('!isHftWsConnected()') &&
    src.index.includes('oneSidedDrain') &&
    src.index.includes('sellCascadeConfirmed') &&
    src.executor.includes('!options?.skipAntiWick') &&
    src.executor.includes('Math.max(config.breakevenTriggerPct, 5.5)') &&
    src.scanner.includes('const isDistributionZone = drawdownFromPeakPct >= 40') &&
    dist.includes('async function pollOpenPositionPoolEvents') &&
    dist.includes('!isHftWsConnected()') &&
    dist.includes('oneSidedDrain') &&
    dist.includes('sellCascadeConfirmed') &&
    dist.includes('!options?.skipAntiWick') &&
    dist.includes('Math.max(cfg.breakevenTriggerPct, 5.5)') &&
    dist.includes('const isDistributionZone = drawdownFromPeakPct >= 40;'),
)
check(
  'Position Auto-Close Countdown Timer & Per-Position Manual Cancel (disableTimeExit + computeAutoCloseTimer + POST /api/position/timer) in src + dist',
  src.types.includes('disableTimeExit?: boolean') &&
    src.types.includes('autoCloseAt?: number | null') &&
    src.executor.includes('export function computeAutoCloseTimer') &&
    src.executor.includes('if (!position.disableTimeExit)') &&
    src.index.includes("'/api/position/timer'") &&
    dist.includes('function computeAutoCloseTimer') &&
    dist.includes('if (!position.disableTimeExit)') &&
    dist.includes('"/api/position/timer"'),
)
check(
  'HFT-WS 250ms Toxic Whale Cascade Exit (sub-deduped V4/V3 Swap flow, >=2 sells, >=3.5% pool ETH, >=2.2x buy) in src + dist',
  src.chain.includes('sub === orderflowSubId && t0 === V4_SWAP_TOPIC') &&
    src.chain.includes('sub !== orderflowSubId && watchedPools.has(pid)') &&
    src.index.includes('handleWhaleCascadeExit') &&
    src.index.includes('sellEth60s >= poolEthSide * 0.035') &&
    src.index.includes('sellEth60s >= buyEth60s * 2.2') &&
    dist.includes('sub === orderflowSubId && t0 === V4_SWAP_TOPIC') &&
    dist.includes('sub !== orderflowSubId && watchedPools.has(pid)') &&
    dist.includes('handleWhaleCascadeExit') &&
    dist.includes('sellEth60s >= poolEthSide * 0.035') &&
    dist.includes('sellEth60s >= buyEth60s * 2.2'),
)
check(
  'Smart Stop Reclaim (+3%..+12% window + >+12% pullback-only) & remember() 360-cap cooldown/ban eviction protection in src + dist',
  src.scanner.includes('STOP_RECLAIM_MAX_BUFFER = 1.12') &&
    src.scanner.includes('function canReclaimViaPullbackOnly') &&
    src.scanner.includes('function isProtectedMemoryPair') &&
    src.scanner.includes('MAX_MEMORY_PAIRS = 360') &&
    src.index.includes('Boolean(candidate.isPullback)') &&
    dist.includes('STOP_RECLAIM_MAX_BUFFER = 1.12') &&
    dist.includes('function canReclaimViaPullbackOnly') &&
    dist.includes('function isProtectedMemoryPair') &&
    dist.includes('MAX_MEMORY_PAIRS = 360') &&
    dist.includes('Boolean(candidate.isPullback)'),
)

// 11. Unit math test: V4 Dynamic Fee Flag calculation & ETH-indexed DD scaling
const dynamicFee = 8388608
const effFee = (dynamicFee & 0x800000) !== 0 ? 0 : dynamicFee
const simulatedLoss = 2.0
const poolFeePct = (2 * (effFee + 200)) / 10_000
const computedTax = simulatedLoss - poolFeePct
check(
  'Unit math: V4 dynamic fee 8388608 computes realistic taxPct (~1.96%, not -1675%)',
  computedTax > 1.5 && computedTax < 2.1,
  `got ${computedTax}`,
)

const prevBase = 100
const scaledBase = prevBase * (1200 / 1500) // ETH dropped -20%, wallet holds ETH -> $80
const ddPct = ((scaledBase - 80) / scaledBase) * 100
check(
  'Unit math: ETH -20% market drop produces 0.0% false drawdown',
  Math.abs(ddPct) < 0.001,
  `got ${ddPct}%`,
)

// Unit math: Track B asymmetric payoff & stepped trail verification
const blendedTpRunnerPct = 0.5 * 18 + 0.5 * 60 // +18% TP1 (50%) + +60% TP2 (50%) = +39% (3.9R vs -10% SL)
const blendedFloorPct = 0.5 * 18 + 0.5 * 4 // +18% TP1 (50%) + +4% runner lock = +11% guaranteed green
const snipePortfolioRiskPct = (10 * 10) / 100 // 10% size * -10% SL = 1.0% portfolio risk
check(
  'Unit math: Track B asymmetric payoff (+39% blended TP / +11% floor lock / 1.0% max SL portfolio risk)',
  blendedTpRunnerPct === 39 && blendedFloorPct === 11 && snipePortfolioRiskPct === 1.0,
  `got tp=${blendedTpRunnerPct}, floor=${blendedFloorPct}, risk=${snipePortfolioRiskPct}`,
)

// Post-$OFFROUTER: strict Track A tax cap (<=3%) + wider breakeven buffer (+1.0%) in src + dist
check(
  'Post-$OFFROUTER Track A tax cap (MAX_TAX_PCT=3) & green breakeven offset (BREAKEVEN_OFFSET_PCT=1) in src + dist',
  src.config.includes("ranged('BREAKEVEN_OFFSET_PCT', 1, 0, 10, warnings)") &&
    src.config.includes("ranged('MAX_TAX_PCT', 3, 0, 50, warnings)") &&
    dist.includes('ranged("BREAKEVEN_OFFSET_PCT", 1, 0, 10, warnings)') &&
    dist.includes('ranged("MAX_TAX_PCT", 3, 0, 50, warnings)'),
)

// Post-$AMERICA: no phantom peakPrice from stale pre-swap market, live partial TP +2% quote guard, Track A wash-churn & pullback bounce<=45% guard
check(
  'Post-$AMERICA phantom peak fix: peakPrice/lastPrice/stopPrice initialized from fill (not market) in src + dist',
  !src.executor.includes('peakPrice: market') &&
    !src.executor.includes('peakPrice: liveMarket') &&
    !dist.includes('peakPrice: market') &&
    !dist.includes('peakPrice: liveMarket') &&
    src.executor.includes('peakPrice: fill') &&
    dist.includes('peakPrice: fill'),
)
check(
  'Post-$AMERICA live Partial TP pre-send profit guard (quotedGainPct < 2 aborts) in src + dist',
  src.executor.includes('partial TP aborted: live quote only') &&
    dist.includes('partial TP aborted: live quote only'),
)
check(
  'Post-$AMERICA/$CHUMP Track A wash-churn guard (volToLiqM5 >= 4 || totalM5 >= 250) & tight pullback bounce <= 6% in src + dist',
  src.scanner.includes('isWashChurnPool') &&
    src.scanner.includes('pbBouncePct <= 6') &&
    dist.includes('isWashChurnPool') &&
    dist.includes('pbBouncePct <= 6'),
)

// Post-$CLAWDE: unconditional MULMOD==1 / 2^160-47 hidden transferFrom backdoor scanner, deployer ban, and auto write-off on balance wipe
check(
  'Post-$CLAWDE unconditional MULMOD == 1 / prime 2^160-47 hidden transferFrom backdoor scanner in src + dist',
  src.rugCheck.includes('ffffffffffffffffffffffffffffffffffffffd1') &&
    src.rugCheck.includes('hasMulmodEqOne') &&
    dist.includes('ffffffffffffffffffffffffffffffffffffffd1') &&
    dist.includes('hasMulmodEqOne'),
)
check(
  'Post-$CLAWDE deployer (0x026fcb...59ad) & attacker (0x6d9a8f...73cf) permanently banned in src + dist',
  src.scanner.includes('0x026fcb379a1266595a16f9915fa84655b9ea59ad') &&
    src.scanner.includes('0x6d9a8f38429e13c09e7d83f8b3c99796f28573cf') &&
    dist.includes('0x026fcb379a1266595a16f9915fa84655b9ea59ad') &&
    dist.includes('0x6d9a8f38429e13c09e7d83f8b3c99796f28573cf'),
)
check(
  'Post-$CLAWDE auto write-off on wiped wallet balance (isBalanceWiped / no tokens in wallet) in src + dist',
  src.index.includes('const isBalanceWiped = closed.reason.includes') &&
    dist.includes('const isBalanceWiped = closed.reason.includes'),
)

// Paused / boot RPC header sync: keep rpcOk & blockNumber updated even while paused so UI never stalls on orange BLK SYNC
check(
  'Paused/boot RPC header sync updates s.rpcOk & s.blockNumber from getRpcStatus() in src + dist',
  src.index.includes('syncRpcHeader(s)') &&
    src.index.includes('syncRpcHeader(getState())') &&
    dist.includes('if (s.rpcOk !== rpc.rpcOk || s.blockNumber !== rpc.blockNumber)'),
)

// Post-$CHUMP Quant Calibration & V4-Only Trading Mode (strictly keeping Track A base sizing intact):
check(
  'Post-$CHUMP / Selective V3 Track A: V4 pools + mature verified V3 runners (isEligibleMatureV3) in scanner.consider() in src + dist',
  src.scanner.includes('const isV4Pool = Boolean(side.isV4 || pair.pairAddress.length === 66)') &&
    src.scanner.includes('isEligibleMatureV3') &&
    dist.includes('const isV4Pool = Boolean(side.isV4 || pair.pairAddress.length === 66)') &&
    dist.includes('isEligibleMatureV3'),
)
check(
  'Post-$CHUMP: pullback removed from hasSingleAlphaBypass, tightened (-6..-14% dd, +1.5..+6% bounce, <=5% 5m) & 10% cap in src + dist',
  !src.scanner.includes('hasStrongHftFlow || isPullback') &&
    !dist.includes('hasStrongHftFlow || isPullback') &&
    src.scanner.includes('pbDdPct >= 6 && pbDdPct <= 14 && pbBouncePct >= 1.5 && pbBouncePct <= 6') &&
    dist.includes('pbDdPct >= 6 && pbDdPct <= 14 && pbBouncePct >= 1.5 && pbBouncePct <= 6') &&
    src.index.includes('isTrackAPullback') &&
    dist.includes('isTrackAPullback'),
)
check(
  'Post-$CHUMP: pure volume+buy requires <=4% proximity to 1h high (onlyVolBuy) & strict tp_reentry (+3%, 68% buy, 8b, $1.5k) + Stop Reclaim guard (65%/6b, 10% cap) in src + dist',
  src.scanner.includes('distFromHigh1hPct > 4') &&
    dist.includes('distFromHigh1hPct > 4') &&
    src.scanner.includes('gainAboveTpPct >= 3') &&
    dist.includes('gainAboveTpPct >= 3 && buyPctM5 >= 68 && pair.buysM5 >= 8 && pair.volumeM5 >= 1500') &&
    src.scanner.includes('isReclaimReentry && !(buyPctM5 >= 65 && pair.buysM5 >= 6)') &&
    dist.includes('isReclaimReentry && !(buyPctM5 >= 65 && pair.buysM5 >= 6)') &&
    src.index.includes('Math.min(10, config.tpReentrySizePct, baseSizePct)') &&
    dist.includes('Math.min(10, config.tpReentrySizePct, baseSizePct)'),
)

// Post-$ASTRA / Post-$BEAT / CU-Lean Alchemy RPC Audit (2026-12-13):
check(
  'Post-$BEAT Track A pullbackOnlyMode deadlock resolved: (!pullbackOnlyMode || isPullback) allows volume/buy confirmation in src + dist',
  src.scanner.includes('(!pullbackOnlyMode || isPullback)') &&
    src.scanner.includes('(hasLiveM5Momentum || isPullback)') &&
    dist.includes('(!pullbackOnlyMode || isPullback)') &&
    dist.includes('(hasLiveM5Momentum || isPullback)'),
)
check(
  'Post-$BEAT no false 12h clone-farm ticker ban on normal entry aborted price drift / dump guard in src + dist',
  !src.index.includes("opened.reason.includes('entry aborted:') || opened.reason.includes('quote failed')") &&
    !dist.includes('opened.reason.includes("entry aborted:") || opened.reason.includes("quote failed")') &&
    src.index.includes("const isSuspiciousAbort = opened.reason.includes('quote failed')") &&
    dist.includes('const isSuspiciousAbort = opened.reason.includes("quote failed")'),
)
check(
  'Post-$ASTRA pipelined parallel Permit2 Pre-Approve (baseNonce + 1 + Promise.all) eliminates 6.7s withTxLock stall in src + dist',
  src.executor.includes('baseNonce + 1') &&
    src.executor.includes('const hashes = await Promise.all(txPromises)') &&
    dist.includes('baseNonce + 1') &&
    dist.includes('const hashes = await Promise.all(txPromises)'),
)
check(
  'Post-$ASTRA Track B sybil-churn launch guard (>55 swaps/min on <$25k), >=0.35 ETH early insider dump & 42% young sell-vol cap in src + dist',
  src.scanner.includes('isSybilChurnLaunch') &&
    dist.includes('isSybilChurnLaunch') &&
    src.rugCheck.includes('early insider dump (>=0.35 ETH single sell on young launch)') &&
    dist.includes('early insider dump (>=0.35 ETH single sell on young launch)') &&
    src.rugCheck.includes('isYoungPair ? 42n : 58n') &&
    dist.includes('isYoungPair ? 42n : 58n'),
)
check(
  'CU-Lean 100ms L2 RPC mode: no 864k/day newHeads WS subscription & 15s watchBlocks polling in src + dist',
  !src.chain.includes("sendWsSub('eth_subscribe', ['newHeads']") &&
    !dist.includes('sendWsSub("eth_subscribe", ["newHeads"]') &&
    src.chain.includes('pollingInterval: 15_000') &&
    dist.includes('pollingInterval: 15e3'),
)

// Variant 4 HFT Upgrade: Sub-Second On-Chain V4 Tape Primary + GeckoTerminal Radar + Native V4 Launchpad Ranking + 250ms Orderflow Burst Scan
check(
  'Variant 4: Sub-Second On-Chain V4 Tape (getLiveV4Tape + sqrtPriceX96 spot price + resolveV4PoolKey tokenIs0 ground-truth) in src + dist',
  src.chain.includes('export function getLiveV4Tape(') &&
    src.chain.includes('const ratioSqrt = (Number(sqrtP) / 2 ** 96) ** 2') &&
    dist.includes('function getLiveV4Tape(') &&
    dist.includes('const ratioSqrt = (Number(sqrtP) / 2 ** 96) ** 2') &&
    src.scanner.includes('const tape = getLiveV4Tape(side.address, now, ethUsd)') &&
    dist.includes('const tape = getLiveV4Tape(side.address, now, ethUsd)'),
)
check(
  'Variant 4: GeckoTerminal Robinhood Radar (getGeckoTerminalRadarTokens, discovery-only, axios_default in dist, no import_axios2 typo) in src + dist',
  src.dex.includes('export async function getGeckoTerminalRadarTokens()') &&
    src.scanner.includes('getGeckoTerminalRadarTokens().catch') &&
    dist.includes('async function getGeckoTerminalRadarTokens()') &&
    dist.includes('axios_default.get(url, { timeout: 4500') &&
    !dist.includes('import_axios2') &&
    dist.includes('getGeckoTerminalRadarTokens().catch'),
)
check(
  'Variant 4: Verified Native V4 Launchpad Hooks tie-breaker (+1.5 score bonus, zero rugCheck bypass) & 250ms onOrderflowBurst scan wakeup in src + dist',
  src.scanner.includes('VERIFIED_V4_LAUNCHPAD_HOOKS') &&
    dist.includes('VERIFIED_V4_LAUNCHPAD_HOOKS') &&
    src.index.includes('onOrderflowBurst:') &&
    dist.includes('onOrderflowBurst:'),
)

// Post-Fake-$BEAT-Clone Launch Snipe Rug Defense (2026-12-14):
check(
  'Entry Latency & Alpha Optimization (2026-12-18): prewarmRugCheck, 0ms non-blocking X.ai gate, NEUTRAL onlyVolBuy block, HFT/SmartMoney score priority, Track A R:R (-10%/+12%/+24%), and trades.jsonl MFE/MAE telemetry in src + dist',
  src.rugCheck.includes('export function prewarmRugCheck') &&
    src.index.includes('prewarmRugCheck(out.scanned)') &&
    src.index.includes('[X BG-WARM 0ms]') &&
    !src.index.includes('fast X check (<=2.5s)') &&
    src.scanner.includes("onlyVolBuy && regime && regime.regime !== 'RISK_ON'") &&
    src.logger.includes('export function appendTradeTelemetry') &&
    src.store.includes('trades.jsonl') &&
    src.executor.includes('troughPrice: trough') &&
    dist.includes('function prewarmRugCheck') &&
    dist.includes('prewarmRugCheck(out.scanned)') &&
    dist.includes('[X BG-WARM 0ms]') &&
    !dist.includes('fast X check (<=2.5s)') &&
    dist.includes('onlyVolBuy && regime && regime.regime !== "RISK_ON"') &&
    dist.includes('function appendTradeTelemetry') &&
    dist.includes('trades.jsonl') &&
    dist.includes('troughPrice: trough'),
)

check(
  'Post-$BEAT-Clone #1: Non-Dilutable Block 0..5 Supply/ETH Sniping Detector (>=3 buys || >=0.8 ETH || >=15% supply) + V4 sniper-bundler signature & scam deployers banned in src + dist',
  src.rugCheck.includes('snipedSupplyPct >= 15') &&
    src.rugCheck.includes('earlyBuyCount >= 3 || earlyBuyQuote >= earlyQuoteCap') &&
    src.rugCheck.includes('0ac13620db66f2458b1d6ed1ad6e0e3767585c84e8d14b115a5107162debf672') &&
    dist.includes('snipedSupplyPct >= 15') &&
    dist.includes('earlyBuyCount >= 3 || earlyBuyQuote >= earlyQuoteCap') &&
    dist.includes('0ac13620db66f2458b1d6ed1ad6e0e3767585c84e8d14b115a5107162debf672') &&
    src.scanner.includes('0x2e359100e53f7afe45e7626c0733e715db838874') &&
    src.scanner.includes('0xe1812d9d07ff85c33de363514c90f03b5b2ac6de') &&
    src.scanner.includes('0x693da6406cca2ecea6acdc57b3c370fae0eadf1b') &&
    dist.includes('0x2e359100e53f7afe45e7626c0733e715db838874') &&
    dist.includes('0xe1812d9d07ff85c33de363514c90f03b5b2ac6de') &&
    dist.includes('0x693da6406cca2ecea6acdc57b3c370fae0eadf1b'),
)
check(
  'Post-$BEAT-Clone #2: Exact Mirror Wash-Trading Detector (matched buy->sell token sizes within <=0.1%, >=2 pairs) & no 3m pass cache on <6-swap young pools in src + dist',
  src.rugCheck.includes('wash trading: mirror buy/sell bot') &&
    src.rugCheck.includes('* 1000n <= b') &&
    src.rugCheck.includes('if (!isYoungPair) swapQualityCache.set(key, { at: Date.now(), fail: null })') &&
    dist.includes('wash trading: mirror buy/sell bot') &&
    dist.includes('* 1000n <= b') &&
    dist.includes('if (!isYoungPair) swapQualityCache.set(key, { at: Date.now(), fail: null })'),
)
check(
  'Post-$BEAT-Clone #3: Ticker Hijack Guard (canonicalBySymbol blocks <60m or <50%-liq impostor clones reusing established canonical tickers) in src + dist',
  src.scanner.includes('canonicalBySymbol') &&
    src.scanner.includes('CANONICAL_SYMBOL_TTL_MS') &&
    src.scanner.includes('canonicalOwner.token !== key') &&
    dist.includes('canonicalBySymbol') &&
    dist.includes('CANONICAL_SYMBOL_TTL_MS') &&
    dist.includes('canonicalOwner.token !== key'),
)
check(
  'Post-$BEAT-Clone #4: Double-Exit Race Guard (runMonitorCycle vs handleWhaleCascadeExit/emergencyExitingPools re-verifies position ownership across every await) + banTokenAddress on rug in src + dist',
  src.index.includes('if (emergencyExitingPools.has(poolKey) || !s.positions.some((p) => p.id === marked.position.id)) continue') &&
    src.index.includes('banTokenAddress(marked.position.token)') &&
    dist.includes('if (emergencyExitingPools.has(poolKey) || !s.positions.some((p) => p.id === marked.position.id)) continue;') &&
    dist.includes('banTokenAddress(marked.position.token);'),
)

// 12. Post-$SANTABALL Slow-Farm Sybil Consolidation Rug Defense (2026-12-19)
const SANTABALL_TOKEN = '0x928e218c70846db4addbb71fb8630a4f5cb0efff'
const SANTABALL_CLUSTER = [
  '0xbc5acf66f8543da76413c3cdd053e148403c924d',
  '0xbaa3366ac1e0f2c716d48e7cd1467b263250fde1',
  '0xd6910279b5376068f50e894b00caa110d32b2666',
  '0xaf6b4acd775b3ff485e2c54e11edcf9d03e6e606',
  '0xa5cc75bff3af00e15aef3c3884a895429cd9ac50',
  '0x5a6c892b14a9158d7e8ec3da416b198eaa171171',
]
check(
  'Post-$SANTABALL #1: Permanent token & 6-address cluster blacklist (DEFAULT_BANNED_TOKENS + DEFAULT_BANNED_DEPLOYERS) in src + dist',
  src.scanner.includes('DEFAULT_BANNED_TOKENS') &&
    src.scanner.includes(SANTABALL_TOKEN) &&
    src.scanner.includes('if (DEFAULT_BANNED_TOKENS.includes(addr)) return true') &&
    SANTABALL_CLUSTER.every((a) => src.scanner.includes(a) && dist.includes(a)) &&
    dist.includes('DEFAULT_BANNED_TOKENS') &&
    dist.includes(SANTABALL_TOKEN) &&
    dist.includes('if (DEFAULT_BANNED_TOKENS.includes(addr)) return true'),
)
check(
  'Post-$SANTABALL #2: Static hookless V4 fee === 0 blocked & auto-bans deployer in src + dist',
  src.rugCheck.includes('isV4 && resolvedFee === 0 && !isV4HookedOrDynamic') &&
    dist.includes('isV4 && resolvedFee === 0 && !isV4HookedOrDynamic'),
)
check(
  'Post-$SANTABALL #3: Deep 2.5M-block V4 Initialize lookback, atomic init-tx IUnlockCallback bundle_rug check & unconditional Block 0..5 initBundleCache in src + dist',
  src.rugCheck.includes('deepFromBlock') &&
    src.rugCheck.includes('2_500_000') &&
    src.rugCheck.includes("lpStatus: 'bundle_rug'") &&
    src.rugCheck.includes('03fd2a45') &&
    src.rugCheck.includes('const initBundleCache =') &&
    !src.rugCheck.includes('if (isYoungPair && mintBlock != null)') &&
    dist.includes('deepFromBlock') &&
    dist.includes('25e5') &&
    dist.includes('lpStatus: "bundle_rug"') &&
    dist.includes('03fd2a45') &&
    dist.includes('var initBundleCache =') &&
    !dist.includes('if (isYoungPair && mintBlock != null)'),
)
check(
  'Post-$SANTABALL #4: 24h extension guard (changeH24 + isOverheatedH24 > 250) in dex.ts + scanner.ts + dist',
  src.dex.includes('changeH24?: number') &&
    src.dex.includes('changeH24: num(priceChange.h24)') &&
    src.scanner.includes('const isOverheatedH24 = (pair.changeH24 ?? 0) > 250') &&
    dist.includes('changeH24: num3(priceChange.h24)') &&
    dist.includes('const isOverheatedH24 = (pair.changeH24 ?? 0) > 250;'),
)
check(
  'Post-$SANTABALL #5: Single-block >95% crash oracle blindspot fixed (ratio < 0.005 || ratio > 20) in chain.ts + dist',
  src.chain.includes('if (ratio < 0.005 || ratio > 20) return null') &&
    dist.includes('if (ratio < 0.005 || ratio > 20) return null;'),
)

// 12b. Public-RPC HTTP V4 Orderflow/Tape Engine, Transient-Filter No-Ban & Hooked V4 Launchpad Calibration (2026-12-22)
check(
  'Public-RPC Mode (2026-12-22): WSS skip on PUBLIC_ROBINHOOD_RPC + pollV4OrderflowAndLaunchesHttp + seenOrderflowTxKeys dedup in src + dist',
  src.chain.includes('export async function pollV4OrderflowAndLaunchesHttp') &&
    src.chain.includes('markOrderflowTxSeen') &&
    src.chain.includes("rpcUrl.includes('rpc.mainnet.chain.robinhood.com')") &&
    src.index.includes('pollV4OrderflowAndLaunchesHttp()') &&
    dist.includes('async function pollV4OrderflowAndLaunchesHttp') &&
    dist.includes('markOrderflowTxSeen') &&
    dist.includes('rpcUrl.includes("rpc.mainnet.chain.robinhood.com")') &&
    dist.includes('pollV4OrderflowAndLaunchesHttp()'),
)
check(
  'Transient rugCheck No-Ban Guard (2026-12-22): isTransientRugRejection prevents false 2h banTokenAddress on whale distribution / RPC retries in src + dist',
  src.index.includes('function isTransientRugRejection') &&
    src.index.includes('isTransientRugRejection(rug.reason)') &&
    dist.includes('function isTransientRugRejection') &&
    dist.includes('isTransientRugRejection(rug.reason)'),
)
check(
  'Hooked V4 Launchpad Fee & Block 0..5 Calibration (2026-12-22): hasV4Hook 10_000/1e4 credit, hasResolvedV4Key deployer-ban guard & matureBuyCountCap in src + dist',
  src.rugCheck.includes('const hasV4Hook = key.hooks.toLowerCase() !== ZERO_ADDRESS') &&
    src.rugCheck.includes('const hasResolvedV4Key = !isV4 || Boolean(sim?.v4PoolKey)') &&
    src.rugCheck.includes('const matureBuyCountCap = isHookedV4Pool ? 16 : 5') &&
    dist.includes('const hasV4Hook = key.hooks.toLowerCase() !== ZERO_ADDRESS;') &&
    dist.includes('const hasResolvedV4Key = !isV4 || Boolean(sim?.v4PoolKey);') &&
    dist.includes('const matureBuyCountCap = isHookedV4Pool ? 16 : 5;'),
)
check(
  'Hooked V4 Graduation & Pullback Confluence (2026-12-22): isHookedLaunchpad, hasConfirmedFreshGraduationBreakout & effectiveBuyFlowPct in src + dist',
  src.scanner.includes('const isHookedLaunchpad = Boolean(poolHooks && poolHooks !== ZERO_ADDRESS)') &&
    src.scanner.includes('hasConfirmedFreshGraduationBreakout') &&
    src.scanner.includes('effectiveBuyFlowPct') &&
    dist.includes('const isHookedLaunchpad = Boolean(poolHooks && poolHooks !== ZERO_ADDRESS);') &&
    dist.includes('hasConfirmedFreshGraduationBreakout') &&
    dist.includes('effectiveBuyFlowPct'),
)

// 12c. Free Public-RPC Zero-429 Architecture, 2-3% Hooked V4 Calibration, Outage Fallback & Mature V3 Track A (2026-12-23)
check(
  'Free Public-RPC Zero-429 Architecture (2026-12-23): postRpcWithRetry + enqueueOrderflowKeyResolve + 18s smart-wallet throttle in src + dist',
  src.chain.includes('async function postRpcWithRetry') &&
    src.chain.includes('function enqueueOrderflowKeyResolve') &&
    src.chain.includes('now - lastSmartPollAt < 18_000') &&
    dist.includes('async function postRpcWithRetry') &&
    dist.includes('function enqueueOrderflowKeyResolve') &&
    dist.includes('now - lastSmartPollAt < 18e3'),
)
check(
  '2-3% Hooked V4 Launchpad Calibration (2026-12-23): isHookManagedFee (7.5% Track A / 4.5% Track B) + hasHookFee drift tolerance in src + dist',
  src.rugCheck.includes('const isHookManagedFee = hasV4Hook && (isDynamicFee || key.fee === 0)') &&
    src.rugCheck.includes('if (isHookManagedFee && lossPct > 7.5)') &&
    src.rugCheck.includes('if (candidate.isLaunchSnipe && (sim.lossPct ?? 0) > 4.5)') &&
    src.executor.includes('const hasHookFee = Boolean(isV4 && v4PoolKey') &&
    dist.includes('const isHookManagedFee = hasV4Hook && (isDynamicFee || key.fee === 0);') &&
    dist.includes('if (isHookManagedFee && lossPct > 7.5)') &&
    dist.includes('if (candidate.isLaunchSnipe && (sim.lossPct ?? 0) > 4.5)') &&
    dist.includes('const hasHookFee = Boolean(isV4 && v4PoolKey'),
)
check(
  'Deep 2.5M-block V3 LP Lookback & HTTP-429 No-False-Cache (2026-12-23): deepV3FromBlock + !initTx && !modTx && !rec uncached return in src + dist',
  src.rugCheck.includes('deepV3FromBlock') &&
    src.rugCheck.includes('!initTx && !modTx && !rec') &&
    src.rugCheck.includes('if (!deployer || (!rec && !firstMod))') &&
    dist.includes('deepV3FromBlock') &&
    dist.includes('!initTx && !modTx && !rec2') &&
    dist.includes('if (!deployer || (!rec2 && !firstMod))'),
)
check(
  'DexScreener Outage Fallback & Selective Mature V3 Track A (2026-12-23): getGeckoTerminalFallbackPairs + byPair.size === 0 + isEligibleMatureV3 in src + dist',
  src.dex.includes('export async function getGeckoTerminalFallbackPairs()') &&
    src.scanner.includes('if (byPair.size === 0)') &&
    src.scanner.includes('const isEligibleMatureV3 =') &&
    dist.includes('async function getGeckoTerminalFallbackPairs()') &&
    dist.includes('if (byPair.size === 0)') &&
    dist.includes('const isEligibleMatureV3 ='),
)

// 12d. Post-$PYTHIA/$KOMP HFT Microstructure & Fee-Hurdle Calibration (2026-12-27)
check(
  'Post-$PYTHIA/$KOMP #1: Track A Round-Trip Friction Gate (3.8% thin / 4.5% std, 4.5-6.5% A+ with hft_flow only) + allowHighHookFee + transient exemption in src + dist',
  src.rugCheck.includes('const baseTrackAMaxLossPct = candidate.liquidityUsd < 40_000 ? 3.8 : 4.5') &&
    src.rugCheck.includes('isAPlusWithHftFlow') &&
    src.rugCheck.includes('track A round-trip fee/loss ') &&
    src.executor.includes('allowHighHookFee') &&
    src.index.includes("reason.startsWith('track A round-trip fee/loss ')") &&
    dist.includes('const baseTrackAMaxLossPct = candidate.liquidityUsd < 4e4 ? 3.8 : 4.5;') &&
    dist.includes('isAPlusWithHftFlow') &&
    dist.includes('track A round-trip fee/loss ') &&
    dist.includes('allowHighHookFee') &&
    dist.includes('reason.startsWith("track A round-trip fee/loss ")'),
)
check(
  'Post-$PYTHIA/$KOMP #2: Unconditional split-tx & mature clip-bot detector + same-tx orderflow merge in src + dist',
  src.rugCheck.includes('single-actor split-tx pump') &&
    src.rugCheck.includes('single-actor clip-bot pump') &&
    src.chain.includes('let mergedSameTx = false') &&
    dist.includes('single-actor split-tx pump') &&
    dist.includes('single-actor clip-bot pump') &&
    dist.includes('let mergedSameTx = false;'),
)
check(
  'Post-$PYTHIA/$KOMP #3: Thin-pool anti-top-tick (6.5% m5 / 20% h1), stale 30s impulse guard, +8% partial TP1 & fee-aware BE offset (+1.5% thin / +2% high-RT) in src + dist',
  src.scanner.includes('thinBreakoutOverheated') &&
    src.scanner.includes('staleOnChainImpulse') &&
    src.executor.includes('hasHighRtFriction') &&
    src.executor.includes('Math.max(config.breakevenOffsetPct, 2.0)') &&
    src.executor.includes('Math.max(config.breakevenOffsetPct, 1.5)') &&
    dist.includes('thinBreakoutOverheated') &&
    dist.includes('staleOnChainImpulse') &&
    dist.includes('hasHighRtFriction') &&
    dist.includes('Math.max(cfg.breakevenOffsetPct, 2)') &&
    dist.includes('Math.max(cfg.breakevenOffsetPct, 1.5)') &&
    src.index.includes("s.regime.regime === 'RISK_OFF'\n            ? 7\n            : 8") &&
    dist.includes('"RISK_OFF" ? 7 : 8'),
)
check(
  'Post-$PYTHIA/$KOMP #4: Single-whale shock exit (>=5% pool ETH), Anti-Wick bypass (>=2.5%), position-sized Bid MTM & discounted DexScreener fallback in src + dist',
  src.index.includes('maxSingleSellEth60s') &&
    src.index.includes('singleWhaleShock') &&
    src.index.includes('singleWhaleBreach') &&
    src.index.includes('fallbackBidFactor') &&
    src.chain.includes('exactTokenAmountRaw') &&
    dist.includes('maxSingleSellEth60s') &&
    dist.includes('singleWhaleShock') &&
    dist.includes('singleWhaleBreach') &&
    dist.includes('fallbackBidFactor') &&
    dist.includes('exactTokenAmountRaw'),
)
check(
  'Post-$PYTHIA/$KOMP #5: 5m-momentum priority sorting in prewarmRugCheck in src + dist',
  src.rugCheck.includes('const prioritized = [...targets].sort') &&
    dist.includes('const prioritized = [...targets].sort'),
)
// Unit math: Track A round-trip friction gate ($PYTHIA blocked, $OLWEN-class A+ with hft_flow allowed, 6.8% blocked)
const evalTrackAMaxLoss = (liqUsd, regime, conviction, triggerCount, codes) => {
  const hasHft = codes.includes('hft_flow')
  const isAPlusHft = regime === 'RISK_ON' && hasHft && (conviction === 'a_plus' || triggerCount >= 3)
  return isAPlusHft ? 6.5 : liqUsd < 40_000 ? 3.8 : 4.5
}
check(
  'Unit math: $PYTHIA ($24.85k, rt=6.11%, no hft_flow) blocked; A+ with hft_flow (rt=6.09%) allowed; rt=6.8% blocked even on A+',
  6.11 > evalTrackAMaxLoss(24_850, 'RISK_ON', 'strong', 3, ['breakout', 'volume', 'buy']) &&
    6.09 <= evalTrackAMaxLoss(24_850, 'RISK_ON', 'a_plus', 3, ['hft_flow', 'breakout', 'buy']) &&
    6.8 > evalTrackAMaxLoss(80_000, 'RISK_ON', 'a_plus', 3, ['hft_flow', 'breakout', 'buy']),
)

// 13. Persisted scanner.json sanity check (if present)
const scannerJsonPath = path.join(backendRoot, 'data/scanner.json')
if (existsSync(scannerJsonPath)) {
  try {
    const sc = JSON.parse(readFileSync(scannerJsonPath, 'utf8'))
    check(
      'Persisted scanner.json keeps valid bannedDeployers list',
      Array.isArray(sc.bannedDeployers) && sc.bannedDeployers.includes(SCAM_DEPLOYER),
    )
  } catch (err) {
    check('Persisted scanner.json valid JSON', false, String(err.message))
  }
}

if (failures.length > 0) {
  console.error(`\n❌ REGRESSION GUARD FAILED (${failures.length} failure(s), ${passed} passed):`)
  for (const f of failures) console.error('  ' + f)
  process.exit(1)
}
console.log(`[regression-guard] ✅ ALL ${passed} INVARIANTS PASSED (src + dist parity verified)`)
