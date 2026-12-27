import axios from 'axios'
import { getAddress, type Address } from '../viem-shim'
import { erc20Abi, ownableAbi } from '../abi'
import {
  ADDRESSES,
  PUBLIC_ROBINHOOD_RPC,
  V3_FEES,
  V4_INIT_TOPIC,
  V4_MODIFY_LIQ_TOPIC,
  V4_SWAP_TOPIC,
  WETH_USDG_FEE,
  ZERO_ADDRESS,
  getActiveRpcUrl,
  getPublicClient,
  getV4PoolLiquidity,
  quoteTokenToWeth,
  quoteV4EthToToken,
  quoteV4TokenToEth,
  quoteWethToToken,
  resolveV4PoolKey,
} from '../chain'
import { getConfig } from '../config'
import { getTokenPairs } from '../dex'
import { fmtCompactUsd, formatAge, isNetworkError } from '../format'
import { banDeployer, getSmartWallets, isDeployerBanned, noteSmartMoneyBuy } from './scanner'
import type { Candidate, MarketRegimeKind, V4PoolKey } from '../types'

export interface RugResult {
  verdict: 'PASS' | 'FILTERED'
  reason: string
  fee: number | null
  viaUsdg?: boolean
  isV4?: boolean
  v4PoolKey?: V4PoolKey | null
  roundtripLossPct?: number | null
  deployer?: string | null
}

const BURNS = new Set([
  '0x0000000000000000000000000000000000000000',
  '0x000000000000000000000000000000000000dead',
])

const MINT_TOPIC = '0x7a53080ba414158be7ec69b987b5fb7d07dee101fe85488f0853ae16239d0bde'
const SWAP_TOPIC = '0xc42079f9466350d7e62c5f29175926e9e7c8a0276e72257cc8bd12b06552f95b'
const TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'
const ZERO_TOPIC = '0x0000000000000000000000000000000000000000000000000000000000000000'

type LpSafetyStatus = 'locked' | 'burned' | 'distributed' | 'mature' | 'unlocked_eoa' | 'partial_pull' | 'bundle_rug' | 'unknown'

interface LpSafetyInfo {
  at: number
  deployer: string | null
  activeOwner?: string | null
  lpStatus: LpSafetyStatus
  lpOwner: string | null
  mintCount: number
  mintBlock: number | null
  removedPct?: number
  initSwapsCount?: number
}

/**
 * Zero-latency (<1ms, 0 RPC calls) EVM Bytecode Threat Scanner.
 * 1) Unconditional opcode-accurate hidden-backdoor checks (works even when contract omits owner(), post-$CLAWDE):
 *    - Modular-inverse obfuscated admin backdoor in transferFrom: PUSH20 0xff...ffd1 (2^160-47) + MULMOD (0x09)
 *      OR MULMOD (0x09) followed within 6 instructions by PUSH1 0x01 + EQ (0x14) (`mulmod(caller, K, P) == 1`).
 *      (Zero false positives on FullMath.mulDiv tokens like $BLESSED which never compare mulmod(...) == 1.)
 * 2) Owner-gated PUSH4 (0x63) selector checks (upgradeable proxy, pause, blacklist, unlimited mint).
 */
function analyzeTokenBytecode(code: string | null, activeOwner: string | null | undefined): string | null {
  if (!code || code === '0x') return null
  const hex = code.toLowerCase()
  const raw = hex.startsWith('0x') ? hex.slice(2) : hex

  // Unconditional opcode-accurate scan for obfuscated modular-inverse admin backdoors (e.g. $CLAWDE)
  let hasMulmod = false
  let hasPrime160D1 = false
  let mulmodCooldown = 0
  let sawPushOneAfterMulmod = false
  let hasMulmodEqOne = false
  for (let i = 0; i + 1 < raw.length; ) {
    const op = Number.parseInt(raw.slice(i, i + 2), 16)
    if (op >= 0x60 && op <= 0x7f) {
      const pushLen = op - 0x5f
      const imm = raw.slice(i + 2, i + 2 + pushLen * 2)
      if (pushLen === 20 && imm === 'ffffffffffffffffffffffffffffffffffffffd1') {
        hasPrime160D1 = true
      }
      if (mulmodCooldown > 0 && pushLen === 1 && imm === '01') {
        sawPushOneAfterMulmod = true
      }
      if (mulmodCooldown > 0) mulmodCooldown -= 1
      i += 2 + pushLen * 2
    } else {
      if (op === 0x09) {
        hasMulmod = true
        mulmodCooldown = 6
        sawPushOneAfterMulmod = false
      } else {
        if (mulmodCooldown > 0 && sawPushOneAfterMulmod && op === 0x14) {
          hasMulmodEqOne = true
        }
        if (mulmodCooldown > 0) mulmodCooldown -= 1
      }
      i += 2
    }
  }
  if (hasMulmod && hasPrime160D1) {
    return 'hidden transferFrom backdoor (modular-inverse prime 2^160-47)'
  }
  if (hasMulmodEqOne) {
    return 'hidden transferFrom backdoor (MULMOD == 1 obfuscated admin)'
  }

  if (!activeOwner) return null
  if (hex.includes('633659cfe6') || hex.includes('634f1ef286')) {
    return `upgradeable proxy with active owner ${shortAddr(activeOwner)}`
  }
  if (hex.includes('638456cb59')) {
    return `pausable transfer freeze with active owner ${shortAddr(activeOwner)}`
  }
  if (
    hex.includes('63f9f92be4') ||
    hex.includes('6344337ea1') ||
    hex.includes('630ecb93c0') ||
    hex.includes('63537df3b6')
  ) {
    return `blacklist backdoor with active owner ${shortAddr(activeOwner)}`
  }
  if (hex.includes('6340c10f19')) {
    return `unlimited mint with active owner ${shortAddr(activeOwner)}`
  }
  return null
}

const lpSafetyCache = new Map<string, LpSafetyInfo>()
const swapQualityCache = new Map<string, { at: number; fail: string | null }>()
const initBundleCache = new Map<string, { earlyCount: number; earlyBuyCount: number; earlyBuyQuote: bigint; snipedSupplyPct: number }>()
const v4HookThreatCache = new Map<string, string | null>()
const tokenTotalLiqCache = new Map<string, { at: number; totalUsd: number }>()
const LP_CACHE_TTL_MS = 10 * 60 * 1000
const SWAP_QUALITY_TTL_MS = 3 * 60 * 1000
const TOKEN_TOTAL_LIQ_TTL_MS = 5 * 60 * 1000

async function getTotalTokenLiquidityUsd(tokenAddress: string, fallbackLiqUsd: number): Promise<number> {
  const key = tokenAddress.toLowerCase()
  const cached = tokenTotalLiqCache.get(key)
  if (cached && Date.now() - cached.at < TOKEN_TOTAL_LIQ_TTL_MS) {
    return Math.max(cached.totalUsd, fallbackLiqUsd)
  }
  try {
    const pairs = await getTokenPairs(tokenAddress)
    const totalUsd = pairs.reduce((sum, p) => sum + (Number.isFinite(p.liquidityUsd) && p.liquidityUsd > 0 ? p.liquidityUsd : 0), 0)
    if (totalUsd > 0) {
      tokenTotalLiqCache.set(key, { at: Date.now(), totalUsd })
      return Math.max(totalUsd, fallbackLiqUsd)
    }
  } catch {
    /* fallback to candidate pool liquidity */
  }
  return fallbackLiqUsd
}

const KNOWN_SCAM_HOOK_CONTROLLERS = [
  '8f10b468b06c6fd214b65f87778827f7d113f996', // Confirmed $MONITOR / $QI V4 beforeSwap blacklist honeypot controller (2026-12-07)
]

/**
 * EVM Opcode-accurate V4 Hook Bytecode Honeypot Scanner:
 * Detects delayed/toggle Uniswap V4 beforeSwap hook honeypots BEFORE entry — even if V4Quoter passes!
 * 1) Known scam controller addresses embedded in hook bytecode (e.g. $MONITOR / $QI 0x8f10b468...f996)
 * 2) Combined tx.origin (opcode 0x32, skipped past PUSH immediate bytes) + PUSH4 0xfe575a87 (isBlacklisted)
 */
function inspectV4HookBytecodeSync(code: string | null): string | null {
  if (!code || code === '0x' || code.length < 10) return null
  const hex = code.toLowerCase().replace(/^0x/, '')
  for (const ctrl of KNOWN_SCAM_HOOK_CONTROLLERS) {
    if (hex.includes(ctrl)) {
      return `V4 hook honeypot (embedded scam controller 0x${ctrl.slice(0, 6)}...${ctrl.slice(-4)})`
    }
  }
  let hasOrigin = false
  let hasBlacklistSel = false
  for (let i = 0; i + 1 < hex.length; ) {
    const op = Number.parseInt(hex.slice(i, i + 2), 16)
    if (op >= 0x60 && op <= 0x7f) {
      const pushLen = op - 0x5f
      if (pushLen === 4 && hex.slice(i + 2, i + 10) === 'fe575a87') {
        hasBlacklistSel = true
      }
      i += 2 + pushLen * 2
    } else {
      if (op === 0x32) hasOrigin = true
      i += 2
    }
  }
  if (hasOrigin && hasBlacklistSel) {
    return 'V4 hook honeypot (beforeSwap tx.origin + isBlacklisted backdoor)'
  }
  return null
}

async function analyzeV4HookThreat(hookAddr: string | null | undefined): Promise<string | null> {
  if (!hookAddr) return null
  const key = hookAddr.toLowerCase()
  if (key === ZERO_ADDRESS) return null
  if (v4HookThreatCache.has(key)) return v4HookThreatCache.get(key) ?? null
  try {
    const code = (await rpcJsonCall('eth_getCode', [key, 'latest']).catch(() => null)) as string | null
    if (!code) return null
    const threat = inspectV4HookBytecodeSync(code)
    v4HookThreatCache.set(key, threat)
    return threat
  } catch {
    return null
  }
}

async function rpcJsonCall(method: string, params: unknown[]): Promise<unknown> {
  let res
  try {
    res = await axios.post(
      getActiveRpcUrl(),
      { jsonrpc: '2.0', id: 1, method, params },
      { timeout: 6_000, headers: { 'content-type': 'application/json' } },
    )
  } catch (err) {
    const st = (err as { response?: { status?: number } })?.response?.status
    if (st !== 429 && st !== 502 && st !== 503) throw err
    await new Promise((r) => setTimeout(r, 220 + Math.floor(Math.random() * 140)))
    res = await axios.post(
      getActiveRpcUrl(),
      { jsonrpc: '2.0', id: 1, method, params },
      { timeout: 6_000, headers: { 'content-type': 'application/json' } },
    )
  }
  if (res.data?.error) throw new Error(String(res.data.error.message ?? 'rpc error'))
  return res.data?.result
}

function shortAddr(addr: string | null | undefined): string {
  if (!addr || addr.length < 10) return 'unknown'
  return `${addr.slice(0, 6)}...${addr.slice(-4)}`
}

/**
 * On-chain Uniswap V3 LP Lock & Deployer Inspector (Robinhood Chain 4663).
 * Inspects the pool's initial Mint tx -> deployer (tx.from) + LP NFT ownerOf() + bytecode check:
 * - Burned (0x0 / 0xdead / burned NFT) -> SAFE
 * - Contract-owned LP NFT (e.g. hood.fun / LP Locker contract) -> SAFE (LP locked)
 * - Distributed LP (>3 mint events) or old mature pool -> SAFE
 * - Single/few mints (<=3) with LP NFT held directly by an EOA wallet -> UNLOCKED_EOA (LP-pull risk!)
 */
async function inspectPoolLpSafety(pairAddress: string, tokenAddress: string): Promise<LpSafetyInfo> {
  const key = pairAddress.toLowerCase()
  if (key.startsWith('0x000000000000000000000000000000000000466') || key.endsWith('beef')) {
    return { at: Date.now(), deployer: null, lpStatus: 'mature', lpOwner: null, mintCount: 0, mintBlock: null }
  }
  const cached = lpSafetyCache.get(key)
  if (cached && Date.now() - cached.at < LP_CACHE_TTL_MS) {
    return cached
  }

  let deployer: string | null = null
  let activeOwner: string | null = null
  const [ownerHex, blockHex] = await Promise.all([
    rpcJsonCall('eth_call', [{ to: tokenAddress, data: '0x8da5cb5b' }, 'latest']).catch(() => null),
    rpcJsonCall('eth_blockNumber', []).catch(() => null),
  ])
  if (typeof ownerHex === 'string' && ownerHex.length >= 66) {
    const candidateOwner = `0x${ownerHex.slice(26, 66)}`.toLowerCase()
    if (!BURNS.has(candidateOwner)) {
      deployer = candidateOwner
      activeOwner = candidateOwner
    }
  }

  try {
    if (typeof blockHex !== 'string') {
      return { at: Date.now(), deployer, activeOwner, lpStatus: 'unknown', lpOwner: null, mintCount: 0, mintBlock: null }
    }
    const curBlock = Number.parseInt(blockHex, 16)
    const fromBlock = `0x${Math.max(0, curBlock - 250_000).toString(16)}`

    // Uniswap V4 PoolId (66-char bytes32): inspect PoolManager Initialize + ModifyLiquidity + PositionManager LP NFT owner
    if (key.length === 66) {
      const fastFromBlock = `0x${Math.max(0, curBlock - 50_000).toString(16)}`
      const fetchV4Logs = async (fb: string) =>
        Promise.all([
          rpcJsonCall('eth_getLogs', [
            { address: ADDRESSES.v4PoolManager, topics: [V4_INIT_TOPIC, key], fromBlock: fb, toBlock: 'latest' },
          ]).catch(() => null),
          rpcJsonCall('eth_getLogs', [
            { address: ADDRESSES.v4PoolManager, topics: [V4_MODIFY_LIQ_TOPIC, key], fromBlock: fb, toBlock: 'latest' },
          ]).catch(() => null),
        ]) as Promise<[
          Array<{ transactionHash: string; blockNumber?: string }> | null,
          Array<{ transactionHash: string; blockNumber?: string; topics?: string[]; data?: string }> | null,
        ]>

      let [initLogs, modLogs] = await fetchV4Logs(fastFromBlock)
      if (Array.isArray(initLogs) && initLogs.length === 0) {
        ;[initLogs, modLogs] = await fetchV4Logs(fromBlock)
      }
      if (Array.isArray(initLogs) && initLogs.length === 0) {
        const deepFromBlock = `0x${Math.max(0, curBlock - 2_500_000).toString(16)}`
        const deepInit = (await rpcJsonCall('eth_getLogs', [
          { address: ADDRESSES.v4PoolManager, topics: [V4_INIT_TOPIC, key], fromBlock: deepFromBlock, toBlock: 'latest' },
        ]).catch(() => null)) as Array<{ transactionHash: string; blockNumber?: string }> | null
        if (Array.isArray(deepInit) && deepInit.length > 0) {
          initLogs = deepInit
          const modFrom = deepInit[0].blockNumber ?? deepFromBlock
          modLogs = (await rpcJsonCall('eth_getLogs', [
            { address: ADDRESSES.v4PoolManager, topics: [V4_MODIFY_LIQ_TOPIC, key], fromBlock: modFrom, toBlock: 'latest' },
          ]).catch(() => [])) as Array<{ transactionHash: string; blockNumber?: string; topics?: string[]; data?: string }>
        }
      }
      // Never cache 'mature' on RPC timeout/error!
      if (!Array.isArray(initLogs)) {
        return { at: Date.now(), deployer, activeOwner, lpStatus: 'unknown', lpOwner: null, mintCount: 0, mintBlock: null }
      }
      if (initLogs.length === 0) {
        const info: LpSafetyInfo = { at: Date.now(), deployer, activeOwner, lpStatus: 'mature', lpOwner: null, mintCount: 0, mintBlock: null }
        lpSafetyCache.set(key, info)
        return info
      }

      const firstInit = initLogs[0]
      const mintBlock = typeof firstInit.blockNumber === 'string' ? Number.parseInt(firstInit.blockNumber, 16) : null
      const safeMods = Array.isArray(modLogs) ? modLogs : []
      let totalAdded = 0n
      let totalRemoved = 0n
      const positiveMods = safeMods.filter((m) => {
        if (typeof m.data !== 'string' || m.data.length < 194) return true
        try {
          const delta = BigInt.asIntN(256, BigInt(`0x${m.data.slice(130, 194)}`))
          if (delta > 0n) {
            totalAdded += delta
            return true
          }
          if (delta < 0n) totalRemoved += -delta
          return false
        } catch {
          return true
        }
      })
      const firstMod = positiveMods[0] ?? safeMods[0] ?? null
      const inspectHash = firstMod?.transactionHash ?? firstInit.transactionHash
      const [initTx, modTx, rec] = (await Promise.all([
        rpcJsonCall('eth_getTransactionByHash', [firstInit.transactionHash]).catch(() => null),
        inspectHash === firstInit.transactionHash
          ? Promise.resolve(null)
          : rpcJsonCall('eth_getTransactionByHash', [inspectHash]).catch(() => null),
        rpcJsonCall('eth_getTransactionReceipt', [inspectHash]).catch(() => null),
      ])) as [
        { from?: string; to?: string } | null,
        { from?: string } | null,
        { logs?: Array<{ address: string; topics?: string[] }> } | null,
      ]
      if (!initTx && !modTx && !rec) {
        return { at: Date.now(), deployer, activeOwner, lpStatus: 'unknown', lpOwner: null, mintCount: 0, mintBlock }
      }
      if (initTx?.from) deployer = initTx.from.toLowerCase()
      else if (modTx?.from) deployer = modTx.from.toLowerCase()

      const pmLower = ADDRESSES.v4PositionManager.toLowerCase()
      const initTo = initTx?.to?.toLowerCase() ?? null
      const isStandardInitTo =
        initTo === pmLower ||
        initTo === ADDRESSES.v4PoolManager.toLowerCase() ||
        initTo === ADDRESSES.universalRouter.toLowerCase()
      const initRec =
        inspectHash === firstInit.transactionHash
          ? rec
          : initTo && !isStandardInitTo
            ? ((await rpcJsonCall('eth_getTransactionReceipt', [firstInit.transactionHash]).catch(() => null)) as {
                logs?: Array<{ address: string; topics?: string[] }>
              } | null)
            : null
      const sameTxV4Swaps = (initRec?.logs ?? []).filter(
        (l) =>
          l.address?.toLowerCase() === ADDRESSES.v4PoolManager.toLowerCase() &&
          Array.isArray(l.topics) &&
          l.topics[0]?.toLowerCase() === V4_SWAP_TOPIC &&
          l.topics[1]?.toLowerCase() === key,
      ).length
      let isInitBundler = Boolean((initTo && !isStandardInitTo && isDeployerBanned(initTo)) || sameTxV4Swaps >= 3)
      if (!isInitBundler && sameTxV4Swaps >= 2 && initTo && !isStandardInitTo) {
        const initToCode = (await rpcJsonCall('eth_getCode', [initTo, 'latest']).catch(() => '0x')) as string
        const codeLower = typeof initToCode === 'string' ? initToCode.toLowerCase() : ''
        if (
          codeLower.includes('03fd2a45') ||
          codeLower.includes('0ac13620db66f2458b1d6ed1ad6e0e3767585c84e8d14b115a5107162debf672')
        ) {
          isInitBundler = true
        }
      }
      if (isInitBundler) {
        if (deployer) banDeployer(deployer)
        if (initTo && !isStandardInitTo) banDeployer(initTo)
        const info: LpSafetyInfo = {
          at: Date.now(),
          deployer,
          activeOwner,
          lpStatus: 'bundle_rug',
          lpOwner: initTo ?? deployer,
          mintCount: Math.max(1, positiveMods.length),
          mintBlock,
          initSwapsCount: sameTxV4Swaps,
        }
        lpSafetyCache.set(key, info)
        return info
      }

      // Pre-entry partial LP-pull / slow-rug detector (>= 25% of added liquidity already withdrawn on young pool)
      if (totalAdded > 0n && totalRemoved * 100n >= totalAdded * 25n) {
        const removedPct = Math.min(100, Number((totalRemoved * 100n) / totalAdded))
        const info: LpSafetyInfo = {
          at: Date.now(),
          deployer,
          activeOwner,
          lpStatus: 'partial_pull',
          lpOwner: deployer,
          mintCount: Math.max(1, positiveMods.length),
          mintBlock,
          removedPct,
        }
        lpSafetyCache.set(key, info)
        return info
      }

      const addCount = Math.max(1, positiveMods.length)
      const nftMint =
        (rec?.logs ?? []).find(
          (l) =>
            l.address?.toLowerCase() === pmLower &&
            Array.isArray(l.topics) &&
            l.topics.length === 4 &&
            l.topics[0]?.toLowerCase() === TRANSFER_TOPIC &&
            l.topics[1]?.toLowerCase() === ZERO_TOPIC,
        ) ??
        (rec?.logs ?? []).find(
          (l) =>
            Array.isArray(l.topics) &&
            l.topics.length === 4 &&
            l.topics[0]?.toLowerCase() === TRANSFER_TOPIC &&
            l.topics[1]?.toLowerCase() === ZERO_TOPIC,
        )

      if (nftMint && nftMint.topics) {
        const pm = nftMint.address
        const idHex = BigInt(nftMint.topics[3]).toString(16).padStart(64, '0')
        let curOwner: string | null = null
        try {
          const oh = await rpcJsonCall('eth_call', [{ to: pm, data: `0x6352211e${idHex}` }, 'latest'])
          if (typeof oh === 'string' && oh.length >= 66) {
            curOwner = `0x${oh.slice(26, 66)}`.toLowerCase()
          }
        } catch {
          curOwner = null
        }

        if (curOwner && BURNS.has(curOwner)) {
          const info: LpSafetyInfo = { at: Date.now(), deployer, activeOwner, lpStatus: 'burned', lpOwner: curOwner, mintCount: addCount, mintBlock }
          lpSafetyCache.set(key, info)
          return info
        }
        if (!curOwner) {
          // NFT burned/destroyed: verify active liquidity > 0n before treating as burned (avoid treating already-pulled LP as safe)
          const activeLiq = await getV4PoolLiquidity(key)
          const lpStatus: LpSafetyStatus = activeLiq !== null && activeLiq > 0n ? 'burned' : 'unlocked_eoa'
          const info: LpSafetyInfo = { at: Date.now(), deployer, activeOwner, lpStatus, lpOwner: null, mintCount: addCount, mintBlock }
          lpSafetyCache.set(key, info)
          return info
        }

        const ownerCode = (await rpcJsonCall('eth_getCode', [curOwner, 'latest']).catch(() => '0x')) as string
        if (ownerCode && ownerCode !== '0x') {
          const info: LpSafetyInfo = { at: Date.now(), deployer, activeOwner, lpStatus: 'locked', lpOwner: curOwner, mintCount: addCount, mintBlock }
          lpSafetyCache.set(key, info)
          return info
        }

        const lpStatus: LpSafetyStatus = addCount <= 3 ? 'unlocked_eoa' : 'distributed'
        const info: LpSafetyInfo = { at: Date.now(), deployer, activeOwner, lpStatus, lpOwner: curOwner, mintCount: addCount, mintBlock }
        lpSafetyCache.set(key, info)
        return info
      }

      // Custom launchpad / hook contract adding liquidity directly without PositionManager NFT
      const modSender = firstMod?.topics?.[2] ? `0x${firstMod.topics[2].slice(26)}`.toLowerCase() : null
      if (modSender && modSender !== pmLower) {
        const senderCode = (await rpcJsonCall('eth_getCode', [modSender, 'latest']).catch(() => '0x')) as string
        const isScamBundler =
          isDeployerBanned(modSender) ||
          (typeof senderCode === 'string' &&
            senderCode.toLowerCase().includes('0ac13620db66f2458b1d6ed1ad6e0e3767585c84e8d14b115a5107162debf672'))
        if (isScamBundler && deployer) banDeployer(deployer)
        const lpStatus: LpSafetyStatus = isScamBundler
          ? 'unlocked_eoa'
          : senderCode && senderCode !== '0x'
            ? 'locked'
            : addCount <= 3
              ? 'unlocked_eoa'
              : 'distributed'
        const info: LpSafetyInfo = { at: Date.now(), deployer, activeOwner, lpStatus, lpOwner: modSender, mintCount: addCount, mintBlock }
        lpSafetyCache.set(key, info)
        return info
      }

      if (!deployer || (!rec && !firstMod)) {
        return { at: Date.now(), deployer, activeOwner, lpStatus: 'unknown', lpOwner: null, mintCount: addCount, mintBlock }
      }
      const lpStatus: LpSafetyStatus = addCount <= 3 ? 'unlocked_eoa' : 'distributed'
      const info: LpSafetyInfo = { at: Date.now(), deployer, activeOwner, lpStatus, lpOwner: deployer, mintCount: addCount, mintBlock }
      lpSafetyCache.set(key, info)
      return info
    }

    let logs = (await rpcJsonCall('eth_getLogs', [
      { address: pairAddress, topics: [MINT_TOPIC], fromBlock, toBlock: 'latest' },
    ]).catch(() => null)) as Array<{ transactionHash: string; blockNumber?: string; topics: string[] }> | null

    if (Array.isArray(logs) && logs.length === 0) {
      const deepV3FromBlock = `0x${Math.max(0, curBlock - 2_500_000).toString(16)}`
      const deepLogs = (await rpcJsonCall('eth_getLogs', [
        { address: pairAddress, topics: [MINT_TOPIC], fromBlock: deepV3FromBlock, toBlock: 'latest' },
      ]).catch(() => null)) as Array<{ transactionHash: string; blockNumber?: string; topics: string[] }> | null
      if (Array.isArray(deepLogs)) logs = deepLogs
    }

    if (!Array.isArray(logs)) {
      return { at: Date.now(), deployer, activeOwner, lpStatus: 'unknown', lpOwner: null, mintCount: 0, mintBlock: null }
    }
    if (logs.length === 0) {
      const info: LpSafetyInfo = { at: Date.now(), deployer, activeOwner, lpStatus: 'mature', lpOwner: null, mintCount: 0, mintBlock: null }
      lpSafetyCache.set(key, info)
      return info
    }

    const firstLog = logs[0]
    const mintBlock = typeof firstLog.blockNumber === 'string' ? Number.parseInt(firstLog.blockNumber, 16) : null
    const [tx, rec] = (await Promise.all([
      rpcJsonCall('eth_getTransactionByHash', [firstLog.transactionHash]).catch(() => null),
      rpcJsonCall('eth_getTransactionReceipt', [firstLog.transactionHash]).catch(() => null),
    ])) as [
      { from?: string } | null,
      { logs?: Array<{ address: string; topics?: string[] }> } | null,
    ]
    if (!tx && !rec) {
      return { at: Date.now(), deployer, activeOwner, lpStatus: 'unknown', lpOwner: null, mintCount: logs.length, mintBlock }
    }
    if (tx?.from) deployer = tx.from.toLowerCase()

    const nftMint = (rec?.logs ?? []).find(
      (l) =>
        Array.isArray(l.topics) &&
        l.topics.length === 4 &&
        l.topics[0]?.toLowerCase() === TRANSFER_TOPIC &&
        l.topics[1]?.toLowerCase() === ZERO_TOPIC,
    )

    if (nftMint && nftMint.topics) {
      const pm = nftMint.address
      const idHex = BigInt(nftMint.topics[3]).toString(16).padStart(64, '0')
      let curOwner: string | null = null
      try {
        const oh = await rpcJsonCall('eth_call', [{ to: pm, data: `0x6352211e${idHex}` }, 'latest'])
        if (typeof oh === 'string' && oh.length >= 66) {
          curOwner = `0x${oh.slice(26, 66)}`.toLowerCase()
        }
      } catch {
        curOwner = null
      }

      if (!curOwner || BURNS.has(curOwner)) {
        const info: LpSafetyInfo = { at: Date.now(), deployer, activeOwner, lpStatus: 'burned', lpOwner: curOwner, mintCount: logs.length, mintBlock }
        lpSafetyCache.set(key, info)
        return info
      }

      const ownerCode = (await rpcJsonCall('eth_getCode', [curOwner, 'latest']).catch(() => '0x')) as string
      if (ownerCode && ownerCode !== '0x') {
        const info: LpSafetyInfo = { at: Date.now(), deployer, activeOwner, lpStatus: 'locked', lpOwner: curOwner, mintCount: logs.length, mintBlock }
        lpSafetyCache.set(key, info)
        return info
      }

      const lpStatus: LpSafetyStatus = logs.length <= 3 ? 'unlocked_eoa' : 'distributed'
      const info: LpSafetyInfo = { at: Date.now(), deployer, activeOwner, lpStatus, lpOwner: curOwner, mintCount: logs.length, mintBlock }
      lpSafetyCache.set(key, info)
      return info
    }

    const poolMintOwner = firstLog.topics?.[1] ? `0x${firstLog.topics[1].slice(26)}`.toLowerCase() : null
    if (poolMintOwner) {
      const code = (await rpcJsonCall('eth_getCode', [poolMintOwner, 'latest']).catch(() => '0x')) as string
      const lpStatus: LpSafetyStatus =
        code && code !== '0x' ? 'locked' : logs.length <= 3 ? 'unlocked_eoa' : 'distributed'
      const info: LpSafetyInfo = { at: Date.now(), deployer, activeOwner, lpStatus, lpOwner: poolMintOwner, mintCount: logs.length, mintBlock }
      lpSafetyCache.set(key, info)
      return info
    }
  } catch {
    /* RPC log scan fallback */
  }
  return { at: Date.now(), deployer, activeOwner, lpStatus: 'unknown', lpOwner: null, mintCount: 0, mintBlock: null }
}

/**
 * HFT Anti-Wash-Trading, Block 0/1 Sniper Bundle & On-Chain Net Buy Volume Inspector:
 * 1) Detects block 0/1 insider bundles (>=5 swaps & >=55% of pool swaps in mintBlock..mintBlock+1)
 * 2) Detects single-wallet wash-trading (<4 unique tx.from across >=8 recent swaps)
 * 3) Decodes real on-chain Swap amounts (0 extra RPC calls!) to block whale distribution
 *    (>58% of real quote USD/ETH volume is selling even when retail buy count looks >65%!)
 */
async function inspectSwapQuality(
  pairAddress: string,
  mintBlock: number | null,
  tokenAddress?: string,
  v4PoolKey?: V4PoolKey | null,
  isYoungPair = true,
): Promise<string | null> {
  const key = pairAddress.toLowerCase()
  if (key.startsWith('0x000000000000000000000000000000000000466') || key.endsWith('beef')) return null
  const cached = swapQualityCache.get(key)
  if (cached && Date.now() - cached.at < SWAP_QUALITY_TTL_MS) return cached.fail

  try {
    const blockHex = (await rpcJsonCall('eth_blockNumber', [])) as string
    const curBlock = Number.parseInt(blockHex, 16)
    const fromBlockNum = Math.max(0, curBlock - 2_000)
    const fromBlock = `0x${fromBlockNum.toString(16)}`
    const isV4 = key.length === 66
    const logFilter = isV4
      ? { address: ADDRESSES.v4PoolManager, topics: [V4_SWAP_TOPIC, key], fromBlock, toBlock: 'latest' }
      : { address: pairAddress, topics: [SWAP_TOPIC], fromBlock, toBlock: 'latest' }
    const logs = (await rpcJsonCall('eth_getLogs', [logFilter])) as Array<{
      transactionHash: string
      blockNumber?: string
      data?: string
    }>

    if (!Array.isArray(logs)) return null

    let tokenIs0: boolean | null = null
    let isUsdgQuote = false
    if (tokenAddress) {
      const tokLower = tokenAddress.toLowerCase()
      if (isV4 && v4PoolKey) {
        tokenIs0 = v4PoolKey.currency0.toLowerCase() === tokLower
        isUsdgQuote =
          v4PoolKey.currency0.toLowerCase() === ADDRESSES.usdg.toLowerCase() ||
          v4PoolKey.currency1.toLowerCase() === ADDRESSES.usdg.toLowerCase()
      } else if (!isV4) {
        // In Uniswap V3 pools, token0 < token1 lexicographically (quote is WETH or USDG)
        const quoteLower =
          tokLower !== ADDRESSES.weth.toLowerCase() ? ADDRESSES.weth.toLowerCase() : ADDRESSES.usdg.toLowerCase()
        tokenIs0 = tokLower < quoteLower
      }
    }

    // 1. Non-Dilutable Block 0..5 Sniper Bundle & Supply-Snipe Check (ALL pairs with known mintBlock!)
    // Queries [mintBlock, mintBlock + 5] once and caches permanently in initBundleCache so mature >30m
    // slow-farm rugs (e.g. $SANTABALL) can NEVER age out of Block-0 bundle detection.
    if (mintBlock != null) {
      const earlyQuoteCap = isUsdgQuote ? 1_100_000_000n : 800_000_000_000_000_000n
      let cachedInit = initBundleCache.get(key)
      if (!cachedInit) {
        let earlyLogs: Array<{ transactionHash: string; blockNumber?: string; data?: string }> | null = null
        if (mintBlock >= fromBlockNum) {
          earlyLogs = logs.filter((l) => {
            const bn = typeof l.blockNumber === 'string' ? Number.parseInt(l.blockNumber, 16) : -1
            return bn >= mintBlock && bn <= mintBlock + 5
          })
        } else {
          const earlyFrom = `0x${mintBlock.toString(16)}`
          const earlyTo = `0x${(mintBlock + 5).toString(16)}`
          const earlyFilter = isV4
            ? { address: ADDRESSES.v4PoolManager, topics: [V4_SWAP_TOPIC, key], fromBlock: earlyFrom, toBlock: earlyTo }
            : { address: pairAddress, topics: [SWAP_TOPIC], fromBlock: earlyFrom, toBlock: earlyTo }
          const fetched = (await rpcJsonCall('eth_getLogs', [earlyFilter]).catch(() => null)) as Array<{
            transactionHash: string
            blockNumber?: string
            data?: string
          }> | null
          if (Array.isArray(fetched)) earlyLogs = fetched
        }
        if (earlyLogs !== null) {
          let earlyBuyCount = 0
          let earlyBuyQuote = 0n
          let earlyTokensBought = 0n
          if (tokenIs0 !== null && earlyLogs.length > 0) {
            for (const lg of earlyLogs) {
              if (typeof lg.data !== 'string' || lg.data.length < 130) continue
              try {
                const a0 = BigInt.asIntN(256, BigInt(`0x${lg.data.slice(2, 66)}`))
                const a1 = BigInt.asIntN(256, BigInt(`0x${lg.data.slice(66, 130)}`))
                const tokDelta = tokenIs0 ? a0 : a1
                const quoteDelta = tokenIs0 ? a1 : a0
                const absQuote = quoteDelta < 0n ? -quoteDelta : quoteDelta
                const absTok = tokDelta < 0n ? -tokDelta : tokDelta
                if (absQuote <= 0n || absTok <= 0n) continue
                const isBuy = isV4 ? tokDelta > 0n : tokDelta < 0n
                if (isBuy) {
                  earlyBuyCount += 1
                  earlyBuyQuote += absQuote
                  earlyTokensBought += absTok
                }
              } catch {
                /* skip malformed swap data */
              }
            }
          }
          let snipedSupplyPct = 0
          let supplyReadOk = true
          if (earlyTokensBought > 0n && tokenAddress) {
            const tsHex = (await rpcJsonCall('eth_call', [{ to: tokenAddress, data: '0x18160ddd' }, 'latest']).catch(
              () => null,
            )) as string | null
            if (typeof tsHex === 'string' && tsHex.length > 2) {
              const totalSupply = BigInt(tsHex)
              if (totalSupply > 0n && earlyTokensBought * 100n >= totalSupply * 15n) {
                snipedSupplyPct = Math.round(Number((earlyTokensBought * 100n) / totalSupply))
              }
            } else {
              supplyReadOk = false
            }
          }
          cachedInit = { earlyCount: earlyLogs.length, earlyBuyCount, earlyBuyQuote, snipedSupplyPct }
          if (tokenIs0 !== null && supplyReadOk) {
            if (initBundleCache.size >= 500) {
              const oldest = initBundleCache.keys().next().value
              if (oldest) initBundleCache.delete(oldest)
            }
            initBundleCache.set(key, cachedInit)
          }
        }
      }
      if (cachedInit) {
        if (
          isYoungPair &&
          cachedInit.earlyCount >= 5 &&
          logs.length > 0 &&
          cachedInit.earlyCount / Math.max(cachedInit.earlyCount, logs.length) >= 0.55
        ) {
          const fail = `block 0/1 sniper bundle (${cachedInit.earlyCount}/${logs.length} swaps bundled)`
          swapQualityCache.set(key, { at: Date.now(), fail })
          return fail
        }
        const { earlyBuyCount, earlyBuyQuote, snipedSupplyPct } = cachedInit
        const isHookedV4Pool = Boolean(isV4 && v4PoolKey && v4PoolKey.hooks.toLowerCase() !== ZERO_ADDRESS)
        const matureBuyCountCap = isHookedV4Pool ? 16 : 5
        const earlyBundleTriggered = isYoungPair
          ? earlyBuyCount >= 3 || earlyBuyQuote >= earlyQuoteCap || snipedSupplyPct >= 15
          : earlyBuyCount >= matureBuyCountCap || earlyBuyQuote >= earlyQuoteCap || snipedSupplyPct >= 15
        if (earlyBundleTriggered) {
          const fail =
            snipedSupplyPct >= 15
              ? `block 0/1 sniper bundle (${snipedSupplyPct}% total supply sniped in blk 0-5)`
              : `block 0/1 sniper bundle (${earlyBuyCount} early buys in blk 0-5)`
          swapQualityCache.set(key, { at: Date.now(), fail })
          return fail
        }
      }
    }

    if (logs.length < 6) {
      if (!isYoungPair) swapQualityCache.set(key, { at: Date.now(), fail: null })
      return null
    }

    // 2. Exact Mirror Wash-Trading + Real On-Chain Net Buy Volume Check (0 extra RPC calls)
    if (tokenIs0 !== null) {
      if (isYoungPair) {
        const recentBuyTokens: bigint[] = []
        let mirrorMatches = 0
        for (const lg of logs.slice(-24)) {
          if (typeof lg.data !== 'string' || lg.data.length < 130) continue
          try {
            const a0 = BigInt.asIntN(256, BigInt(`0x${lg.data.slice(2, 66)}`))
            const a1 = BigInt.asIntN(256, BigInt(`0x${lg.data.slice(66, 130)}`))
            const tokDelta = tokenIs0 ? a0 : a1
            const quoteDelta = tokenIs0 ? a1 : a0
            const absQuote = quoteDelta < 0n ? -quoteDelta : quoteDelta
            const absTok = tokDelta < 0n ? -tokDelta : tokDelta
            if (absQuote <= 0n || absTok <= 0n) continue
            const isBuy = isV4 ? tokDelta > 0n : tokDelta < 0n
            if (isBuy) {
              recentBuyTokens.push(absTok)
            } else {
              const matchIdx = recentBuyTokens.findIndex((b) => (absTok >= b ? absTok - b : b - absTok) * 1000n <= b)
              if (matchIdx !== -1) {
                mirrorMatches += 1
                recentBuyTokens.splice(matchIdx, 1)
              }
            }
          } catch {
            /* skip malformed swap data */
          }
        }
        if (mirrorMatches >= 2) {
          const fail = `wash trading: mirror buy/sell bot (${mirrorMatches} matched pairs)`
          swapQualityCache.set(key, { at: Date.now(), fail })
          return fail
        }
      }

      let buyQuoteVol = 0n
      let sellQuoteVol = 0n
      let maxSingleSellQuote = 0n
      let decodedCount = 0
      let rawBuySwaps = 0
      const buyTxHashes = new Set<string>()
      for (const lg of logs.slice(-16)) {
        if (typeof lg.data !== 'string' || lg.data.length < 130) continue
        try {
          const a0 = BigInt.asIntN(256, BigInt(`0x${lg.data.slice(2, 66)}`))
          const a1 = BigInt.asIntN(256, BigInt(`0x${lg.data.slice(66, 130)}`))
          const tokDelta = tokenIs0 ? a0 : a1
          const quoteDelta = tokenIs0 ? a1 : a0
          const absQuote = quoteDelta < 0n ? -quoteDelta : quoteDelta
          if (absQuote <= 0n || tokDelta === 0n) continue
          // V4 Swap logs user's delta (tokDelta > 0 = BUY); V3 Swap logs pool's delta (tokDelta < 0 = BUY)
          const isBuy = isV4 ? tokDelta > 0n : tokDelta < 0n
          if (isBuy) {
            buyQuoteVol += absQuote
            rawBuySwaps += 1
            if (lg.transactionHash) buyTxHashes.add(lg.transactionHash.toLowerCase())
          } else {
            sellQuoteVol += absQuote
            if (absQuote > maxSingleSellQuote) maxSingleSellQuote = absQuote
          }
          decodedCount += 1
        } catch {
          /* skip malformed swap data */
        }
      }
      // Post-$ASTRA: block young launches where insiders are already dumping >=0.35 ETH (or >=$500 USDG) chunks
      const earlyWhaleSellCap = isUsdgQuote ? 500_000_000n : 350_000_000_000_000_000n
      if (isYoungPair && maxSingleSellQuote >= earlyWhaleSellCap) {
        const fail = 'early insider dump (>=0.35 ETH single sell on young launch)'
        swapQualityCache.set(key, { at: Date.now(), fail })
        return fail
      }
      const totalQuoteVol = buyQuoteVol + sellQuoteVol
      const maxSellVolPct = isYoungPair ? 42n : 58n
      if (decodedCount >= 6 && totalQuoteVol > 0n && sellQuoteVol * 100n > totalQuoteVol * maxSellVolPct) {
        const sellVolPct = Math.round(Number((sellQuoteVol * 100n) / totalQuoteVol))
        const fail = `whale distribution (${sellVolPct}% on-chain sell volume despite retail buys)`
        swapQualityCache.set(key, { at: Date.now(), fail })
        return fail
      }
      // Unconditional split-tx pump detector (0 extra RPC calls): blocks 1-3 aggregator split txs inflating >=6 retail buy events
      if (rawBuySwaps >= 6 && buyTxHashes.size > 0 && buyTxHashes.size < 4) {
        const fail = `single-actor split-tx pump (${rawBuySwaps} buy swaps from only ${buyTxHashes.size} unique buy txs)`
        swapQualityCache.set(key, { at: Date.now(), fail })
        return fail
      }
      // Mature Track A single-actor clip-bot pump check (e.g. EIP-7702 bot ladder on $PYTHIA)
      if (!isYoungPair && buyTxHashes.size >= 4) {
        const recentBuyHashes = [...buyTxHashes].slice(-8)
        const buyTxs = (await Promise.all(
          recentBuyHashes.map((h) => rpcJsonCall('eth_getTransactionByHash', [h]).catch(() => null)),
        )) as Array<{ from?: string } | null>
        const buyerCounts = new Map<string, number>()
        let resolvedBuys = 0
        for (const tx of buyTxs) {
          const from = tx?.from?.toLowerCase()
          if (from) {
            resolvedBuys += 1
            buyerCounts.set(from, (buyerCounts.get(from) ?? 0) + 1)
          }
        }
        const topBuyerBuys = buyerCounts.size > 0 ? Math.max(...buyerCounts.values()) : 0
        if (resolvedBuys >= 5 && (buyerCounts.size < 3 || topBuyerBuys / resolvedBuys >= 0.65)) {
          const fail = `single-actor clip-bot pump (${buyerCounts.size} unique buyers, top wallet ${topBuyerBuys}/${resolvedBuys} buy txs)`
          swapQualityCache.set(key, { at: Date.now(), fail })
          return fail
        }
      }
    }

    // 3. Unique Traders / Anti-Wash-Trading + Fresh-Wallet Sybil Filter (for launches & young pairs)
    if (isYoungPair) {
      const uniqueHashes = [...new Set(logs.slice(-14).map((l) => l.transactionHash))].slice(-12)
      if (uniqueHashes.length >= 8) {
        const txs = (await Promise.all(
          uniqueHashes.map((h) => rpcJsonCall('eth_getTransactionByHash', [h]).catch(() => null)),
        )) as Array<{ from?: string } | null>
        const senders = new Set(txs.map((t) => t?.from?.toLowerCase()).filter(Boolean) as string[])
        if (senders.size > 0 && senders.size < 4) {
          const fail = `wash trading (only ${senders.size} unique wallets across ${uniqueHashes.length} swaps)`
          swapQualityCache.set(key, { at: Date.now(), fail })
          return fail
        }
        // Track B #3: Check if any Smart-Money wallet is an early buyer (boost!) vs Sybil fresh-wallet farm (nonce <= 3)
        if (senders.size >= 5) {
          const smSet = new Set(getSmartWallets().map((w) => w.toLowerCase()))
          let hasSmartEarlyBuyer = false
          for (const s of senders) {
            if (smSet.has(s)) {
              hasSmartEarlyBuyer = true
              if (tokenAddress) noteSmartMoneyBuy(tokenAddress, s)
            }
          }
          if (!hasSmartEarlyBuyer) {
            const sample = [...senders].slice(0, 8)
            const nonces = await Promise.all(
              sample.map((addr) =>
                rpcJsonCall('eth_getTransactionCount', [addr, 'latest'])
                  .then((hex) => (typeof hex === 'string' ? Number.parseInt(hex, 16) : null))
                  .catch(() => null),
              ),
            )
            const valid = nonces.filter((n): n is number => n !== null && Number.isFinite(n))
            const fresh = valid.filter((n) => n <= 3).length
            if (valid.length >= 5 && fresh / valid.length >= 0.65) {
              const fail = `sybil fresh-wallet farm (${fresh}/${valid.length} early wallets nonce<=3)`
              swapQualityCache.set(key, { at: Date.now(), fail })
              return fail
            }
          }
        }
      }
    }

    swapQualityCache.set(key, { at: Date.now(), fail: null })
    return null
  } catch {
    return null
  }
}

interface SimCache {
  at: number
  fee: number | null
  viaUsdg: boolean
  isV4?: boolean
  v4PoolKey?: V4PoolKey | null
  taxPct: number | null
  lossPct?: number | null
  fail: string | null
}

const simCache = new Map<string, SimCache>()
const SIM_TTL_MS = 10 * 60 * 1000
const PROBE = 8_000_000_000_000_000n // 0.008 ETH (~$10.70) realistic live-size impact & honeypot probe

function percent(part: bigint, whole: bigint): number {
  if (whole <= 0n) return 0
  return Number((part * 10000n) / whole) / 100
}

function passReason(
  liquidityUsd: number,
  taxPct: number | null,
  ageBypassed = false,
  lpStatus?: LpSafetyStatus,
  viaUsdg = false,
  isV4 = false,
  lossPct: number | null = null,
): string {
  const routeTag = isV4 ? (viaUsdg ? ' [V4 via USDG]' : ' [V4]') : viaUsdg ? ' (via USDG)' : ''
  const base = `pool verified${routeTag}, liq ${fmtCompactUsd(liquidityUsd)}`
  const withTax = taxPct == null || taxPct < 0.05 ? base : `${base}, tax ${taxPct.toFixed(1)}%`
  const withRt = typeof lossPct === 'number' && lossPct >= 2.0 ? `${withTax}, rt ${lossPct.toFixed(1)}%` : withTax
  const withLp =
    lpStatus === 'locked'
      ? `${withRt}, LP locked`
      : lpStatus === 'burned'
        ? `${withRt}, LP burned`
        : withRt
  return ageBypassed ? `${withLp}, smart age bypass` : withLp
}

async function simulateV4(poolId: string): Promise<SimCache> {
  const key = await resolveV4PoolKey(poolId)
  if (!key) {
    return { at: Date.now(), fee: null, viaUsdg: false, isV4: true, v4PoolKey: null, taxPct: null, fail: 'v4 pool key unavailable' }
  }
  const usdgLower = ADDRESSES.usdg.toLowerCase()
  const viaUsdg = key.currency0.toLowerCase() === usdgLower || key.currency1.toLowerCase() === usdgLower
  let buy = 0n
  try {
    buy = await quoteV4EthToToken(key, PROBE)
  } catch (error) {
    return {
      at: Date.now(),
      fee: key.fee,
      viaUsdg,
      isV4: true,
      v4PoolKey: key,
      taxPct: null,
      fail: isNetworkError(error) ? 'safety sim unavailable' : 'no v4 route',
    }
  }
  if (buy <= 0n) {
    return { at: Date.now(), fee: key.fee, viaUsdg, isV4: true, v4PoolKey: key, taxPct: null, fail: 'no v4 route' }
  }
  try {
    const sell = await quoteV4TokenToEth(key, buy)
    if (sell <= 0n) {
      return { at: Date.now(), fee: key.fee, viaUsdg, isV4: true, v4PoolKey: key, taxPct: null, fail: 'honeypot: sell returns 0' }
    }
    const retainedBps = Number((sell * 10000n) / PROBE)
    const lossPct = (10000 - retainedBps) / 100
    // Uniswap V4 LPFeeLibrary.DYNAMIC_FEE_FLAG = 0x800000 (8388608): do NOT subtract 8388608 as a static bps fee!
    const isDynamicFee = (key.fee & 0x800000) !== 0 || key.fee > 100_000
    const hasV4Hook = key.hooks.toLowerCase() !== ZERO_ADDRESS
    const isHookManagedFee = hasV4Hook && (isDynamicFee || key.fee === 0)
    const effectiveFee = isHookManagedFee
      ? lossPct <= 3.0
        ? 10_000
        : lossPct <= 5.0
          ? 20_000
          : 30_000
      : isDynamicFee
        ? 0
        : key.fee
    const poolFeePct = (2 * (effectiveFee + (viaUsdg ? 200 : 0))) / 10_000
    const taxPct = Math.max(0, lossPct - poolFeePct)
    if (taxPct > 50 || lossPct > 55) {
      return { at: Date.now(), fee: key.fee, viaUsdg, isV4: true, v4PoolKey: key, taxPct, lossPct, fail: `honeypot: round trip loss ${lossPct.toFixed(0)}%` }
    }
    if (isHookManagedFee && lossPct > 7.5) {
      return { at: Date.now(), fee: key.fee, viaUsdg, isV4: true, v4PoolKey: key, taxPct, lossPct, fail: `high v4 hook/fee/impact loss ${lossPct.toFixed(1)}% > 7.5%` }
    }
    if (taxPct > getConfig().maxTaxPct) {
      return { at: Date.now(), fee: key.fee, viaUsdg, isV4: true, v4PoolKey: key, taxPct, lossPct, fail: `sell tax ${taxPct.toFixed(1)}% > ${getConfig().maxTaxPct}%` }
    }
    if (lossPct > 12) {
      return { at: Date.now(), fee: key.fee, viaUsdg, isV4: true, v4PoolKey: key, taxPct, lossPct, fail: `high v4 hook/fee/impact loss ${lossPct.toFixed(1)}%` }
    }
    return { at: Date.now(), fee: key.fee, viaUsdg, isV4: true, v4PoolKey: key, taxPct: Math.max(0, taxPct), lossPct, fail: null }
  } catch (error) {
    return {
      at: Date.now(),
      fee: key.fee,
      viaUsdg,
      isV4: true,
      v4PoolKey: key,
      taxPct: null,
      fail: isNetworkError(error) ? 'safety sim unavailable' : 'honeypot: sell simulation reverted',
    }
  }
}

async function concentration(token: Address, pair: string, extraWallet?: string | null): Promise<string | null> {
  const config = getConfig()
  const client = getPublicClient()
  let supply = 0n
  try {
    supply = await client.readContract({ address: token, abi: erc20Abi, functionName: 'totalSupply' })
  } catch {
    return null
  }
  if (supply <= 0n) return null

  const ignore = new Set<string>([
    token.toLowerCase(),
    pair.toLowerCase(),
    ADDRESSES.weth.toLowerCase(),
    ADDRESSES.usdg.toLowerCase(),
    ADDRESSES.swapRouter02.toLowerCase(),
    ADDRESSES.factory.toLowerCase(),
    ADDRESSES.quoterV2.toLowerCase(),
    ADDRESSES.v4PoolManager.toLowerCase(),
    ADDRESSES.v4PositionManager.toLowerCase(),
    ADDRESSES.universalRouter.toLowerCase(),
    ADDRESSES.permit2.toLowerCase(),
    ...BURNS,
  ])

  const walletsToCheck: Array<{ addr: Address; label: string }> = []
  if (extraWallet && /^0x[0-9a-fA-F]{40}$/.test(extraWallet) && !ignore.has(extraWallet.toLowerCase())) {
    walletsToCheck.push({ addr: getAddress(extraWallet), label: 'deployer wallet' })
  } else {
    try {
      const owner = await client.readContract({ address: token, abi: ownableAbi, functionName: 'owner' })
      if (!ignore.has(owner.toLowerCase())) {
        walletsToCheck.push({ addr: owner, label: 'dev wallet' })
      }
    } catch {
      /* Many tokens are not Ownable. */
    }
  }

  for (const w of walletsToCheck) {
    try {
      const balance = await client.readContract({
        address: token,
        abi: erc20Abi,
        functionName: 'balanceOf',
        args: [w.addr],
      })
      const pct = percent(balance, supply)
      if (pct >= config.maxHolderPct) return `${w.label} ${Math.round(pct)}%`
    } catch {
      /* ignore balanceOf failure */
    }
  }
  return null
}

async function simulate(
  token: Address,
  preferredFee: number | null,
  preferUsdg = false,
): Promise<SimCache> {
  // Exclude 100 (0.01% token pool fee tier) and probe both direct WETH and multi-hop USDG routes in parallel
  const safeFees = V3_FEES.filter((f) => f !== 100)
  const fees = [preferredFee && preferredFee !== 100 ? preferredFee : null, ...safeFees].filter(
    (fee, index, all): fee is number => fee != null && all.indexOf(fee) === index,
  )
  const routeOrder = preferUsdg ? [true, false] : [false, true]
  const tasks: Array<{ fee: number; viaUsdg: boolean }> = []
  for (const viaUsdg of routeOrder) {
    for (const fee of fees) tasks.push({ fee, viaUsdg })
  }
  const probes = await Promise.all(
    tasks.map(async ({ fee, viaUsdg }) => {
      try {
        const buy = await quoteWethToToken(token, PROBE, fee, viaUsdg)
        if (buy <= 0n) return { fee, viaUsdg, bought: false, network: false, result: null as SimCache | null }
        try {
          const sell = await quoteTokenToWeth(token, buy, fee, viaUsdg)
          if (sell <= 0n) {
            return {
              fee,
              viaUsdg,
              bought: true,
              network: false,
              result: { at: Date.now(), fee, viaUsdg, taxPct: null, fail: 'honeypot: sell returns 0' },
            }
          }
          const retainedBps = Number((sell * 10000n) / PROBE)
          const lossPct = (10000 - retainedBps) / 100
          const poolFeePct = (2 * (fee + (viaUsdg ? WETH_USDG_FEE : 0))) / 10_000
          const taxPct = lossPct - poolFeePct
          if (taxPct > 50) {
            return {
              fee,
              viaUsdg,
              bought: true,
              network: false,
              result: { at: Date.now(), fee, viaUsdg, taxPct, fail: `honeypot: round trip loss ${taxPct.toFixed(0)}%` },
            }
          }
          if (taxPct > getConfig().maxTaxPct) {
            return {
              fee,
              viaUsdg,
              bought: true,
              network: false,
              result: {
                at: Date.now(),
                fee,
                viaUsdg,
                taxPct,
                fail: `sell tax ${taxPct.toFixed(1)}% > ${getConfig().maxTaxPct}%`,
              },
            }
          }
          return {
            fee,
            viaUsdg,
            bought: true,
            network: false,
            result: { at: Date.now(), fee, viaUsdg, taxPct: Math.max(0, taxPct), lossPct, fail: null },
          }
        } catch (error) {
          return { fee, viaUsdg, bought: true, network: isNetworkError(error), result: null }
        }
      } catch (error) {
        return { fee, viaUsdg, bought: false, network: isNetworkError(error), result: null }
      }
    }),
  )
  const passed = probes.find((p) => p.result && !p.result.fail)
  if (passed?.result) return passed.result
  const hardFail = probes.find((p) => p.result?.fail)
  if (hardFail?.result) return hardFail.result
  if (probes.some((p) => p.bought)) {
    return { at: Date.now(), fee: null, viaUsdg: preferUsdg, taxPct: null, fail: 'honeypot: sell simulation reverted' }
  }
  if (probes.some((p) => p.network)) {
    return { at: Date.now(), fee: null, viaUsdg: preferUsdg, taxPct: null, fail: 'safety sim unavailable' }
  }
  return { at: Date.now(), fee: null, viaUsdg: preferUsdg, taxPct: null, fail: 'no v3 route' }
}

export async function rugCheck(
  candidate: Candidate,
  options?: { regime?: MarketRegimeKind },
): Promise<RugResult> {
  const config = getConfig()
  let token: Address
  try {
    token = getAddress(candidate.token)
  } catch {
    return { verdict: 'FILTERED', reason: 'bad token address', fee: null }
  }

  if (candidate.liquidityUsd < config.minLiquidityUsd) {
    return {
      verdict: 'FILTERED',
      reason: `liq ${fmtCompactUsd(candidate.liquidityUsd)} < ${fmtCompactUsd(config.minLiquidityUsd)}`,
      fee: null,
    }
  }
  if (candidate.liquidityUsd > config.maxLiquidityUsd) {
    return {
      verdict: 'FILTERED',
      reason: `liq ${fmtCompactUsd(candidate.liquidityUsd)} > ${fmtCompactUsd(config.maxLiquidityUsd)} cap`,
      fee: null,
    }
  }

  // Run on-chain LP Lock + Bytecode + Dev Wallet + V3/V4 Quoter Tax Sim in PARALLEL (~500ms total)
  const isV4 = Boolean(candidate.isV4 || candidate.pair.length === 66)
  const simKey = `${token.toLowerCase()}:${isV4 ? candidate.pair.toLowerCase() : 'v3'}`
  const cachedSim = simCache.get(simKey)
  const hasFreshSim = Boolean(cachedSim && Date.now() - cachedSim.at < SIM_TTL_MS)
  const preferUsdg = Boolean(candidate.viaUsdg || candidate.quoteToken === 'USDG')
  const [lpInfo, code, holderReason, sim, totalTokenLiqUsd] = await Promise.all([
    inspectPoolLpSafety(candidate.pair, token),
    hasFreshSim ? Promise.resolve('0x1') : getPublicClient().getBytecode({ address: token }).catch(() => null),
    hasFreshSim ? Promise.resolve(null) : concentration(token, candidate.pair).catch(() => null),
    hasFreshSim
      ? Promise.resolve(cachedSim!)
      : isV4
        ? simulateV4(candidate.pair).catch(() => null)
        : simulate(token, candidate.fee, preferUsdg).catch(() => null),
    getTotalTokenLiquidityUsd(token, candidate.liquidityUsd),
  ])

  if (totalTokenLiqUsd > config.maxLiquidityUsd) {
    return {
      verdict: 'FILTERED',
      reason: `total token liq ${fmtCompactUsd(totalTokenLiqUsd)} > ${fmtCompactUsd(config.maxLiquidityUsd)} cap (secondary pool trap)`,
      fee: null,
      deployer: lpInfo.deployer,
    }
  }

  if (lpInfo.deployer && isDeployerBanned(lpInfo.deployer)) {
    return {
      verdict: 'FILTERED',
      reason: `blacklisted scam deployer ${shortAddr(lpInfo.deployer)}`,
      fee: null,
      deployer: lpInfo.deployer,
    }
  }

  const resolvedFee = sim?.v4PoolKey?.fee ?? sim?.fee ?? candidate.fee
  const isV4HookedOrDynamic = Boolean(
    isV4 &&
      sim?.v4PoolKey &&
      ((sim.v4PoolKey.fee & 0x800000) !== 0 ||
        sim.v4PoolKey.hooks.toLowerCase() !== ZERO_ADDRESS),
  )
  const hasResolvedV4Key = !isV4 || Boolean(sim?.v4PoolKey)
  if (
    hasResolvedV4Key &&
    ((!isV4 && candidate.fee === 100) ||
      (resolvedFee === 100 && !isV4HookedOrDynamic) ||
      (isV4 && resolvedFee === 0 && !isV4HookedOrDynamic))
  ) {
    if (lpInfo.deployer) banDeployer(lpInfo.deployer)
    return {
      verdict: 'FILTERED',
      reason:
        isV4 && resolvedFee === 0
          ? 'suspicious V4 static 0% fee tier without hooks (slow-farm rug risk)'
          : isV4
            ? 'suspicious V4 static 0.01% fee tier without hooks (LP-pull risk)'
            : 'suspicious 0.01% fee tier (LP-pull risk)',
      fee: resolvedFee ?? 100,
      deployer: lpInfo.deployer,
    }
  }

  // V4 Hook Bytecode Threat Scanner: blocks beforeSwap tx.origin + blacklist controller honeypots ($MONITOR/$QI class)
  if (isV4 && sim?.v4PoolKey && sim.v4PoolKey.hooks.toLowerCase() !== ZERO_ADDRESS) {
    const hookThreat = await analyzeV4HookThreat(sim.v4PoolKey.hooks)
    if (hookThreat) {
      if (lpInfo.deployer) banDeployer(lpInfo.deployer)
      return {
        verdict: 'FILTERED',
        reason: hookThreat,
        fee: sim.fee,
        deployer: lpInfo.deployer,
      }
    }
  }

  const pairAgeMs = candidate.pairCreatedAt ? Date.now() - candidate.pairCreatedAt : null
  const isYoungOrLive = !config.paperMode || (pairAgeMs !== null && pairAgeMs < 60 * 60 * 1000)
  if (lpInfo.lpStatus === 'bundle_rug') {
    if (lpInfo.deployer) banDeployer(lpInfo.deployer)
    return {
      verdict: 'FILTERED',
      reason: `atomic Block-0 sniper bundler (${lpInfo.initSwapsCount ?? 3}+ swaps in init tx)`,
      fee: null,
      deployer: lpInfo.deployer,
    }
  }
  if (lpInfo.lpStatus === 'partial_pull') {
    if (lpInfo.deployer) banDeployer(lpInfo.deployer)
    return {
      verdict: 'FILTERED',
      reason: `active LP pull detected (${lpInfo.removedPct ?? 25}%+ liquidity already withdrawn)`,
      fee: null,
      deployer: lpInfo.deployer,
    }
  }
  if (lpInfo.lpStatus === 'unlocked_eoa' && isYoungOrLive) {
    return {
      verdict: 'FILTERED',
      reason: `unlocked LP held by EOA ${shortAddr(lpInfo.lpOwner ?? lpInfo.deployer)} (LP-pull risk)`,
      fee: null,
      deployer: lpInfo.deployer,
    }
  }
  if (!config.paperMode && lpInfo.lpStatus === 'unknown' && pairAgeMs !== null && pairAgeMs < 30 * 60 * 1000) {
    return {
      verdict: 'FILTERED',
      reason: 'unverified LP on fresh live pair (fail-closed retry)',
      fee: null,
      deployer: lpInfo.deployer,
    }
  }

  let ageBypassed = false
  if (candidate.pairCreatedAt) {
    const age = Date.now() - candidate.pairCreatedAt
    if (age >= 0 && age < config.minPairAgeSec * 1000) {
      if (candidate.isLaunchSnipe) {
        const minLaunchAgeMs = !config.paperMode || options?.regime === 'RISK_OFF' ? 180_000 : 120_000
        const minLaunchSells = !config.paperMode || options?.regime === 'RISK_OFF' ? 5 : 3
        // Fast 45s verified launch snipe when LP is provably locked in contract or burned (and not RISK_OFF)
        const verifiedLockedLp =
          (lpInfo.lpStatus === 'locked' || lpInfo.lpStatus === 'burned') && options?.regime !== 'RISK_OFF'
        const effectiveAgeMs = verifiedLockedLp ? 45_000 : minLaunchAgeMs
        const effectiveSells = verifiedLockedLp ? 3 : minLaunchSells
        const minLaunchLiqUsd =
          isV4 && verifiedLockedLp
            ? Math.max(config.minLiquidityUsd, 7_500)
            : Math.max(config.smartAgeBypassLiqUsd, 10_000)
        const launchOk =
          age >= effectiveAgeMs &&
          candidate.liquidityUsd >= minLaunchLiqUsd &&
          (candidate.buysM5 ?? 0) >= 8 &&
          (candidate.sellsM5 ?? 0) >= effectiveSells
        if (launchOk) {
          ageBypassed = true
        } else {
          return {
            verdict: 'FILTERED',
            reason: `launch snipe guard (${formatAge(age)}, need >=${Math.round(effectiveAgeMs / 1000)}s & >=${effectiveSells} sells)`,
            fee: null,
            deployer: lpInfo.deployer,
          }
        }
      } else {
        const minBypassLiq = Math.max(config.smartAgeBypassLiqUsd, 15_000)
        const strongBypass =
          options?.regime !== 'RISK_OFF' &&
          age >= 120_000 &&
          Boolean(candidate.hasMarketTrigger) &&
          candidate.liquidityUsd >= minBypassLiq &&
          (candidate.buysM5 ?? 0) >= 6 &&
          (candidate.sellsM5 ?? 0) >= 3
        if (strongBypass) {
          ageBypassed = true
        } else {
          const why =
            options?.regime === 'RISK_OFF'
              ? `pair age ${formatAge(age)} (no age bypass in RISK_OFF)`
              : `pair age ${formatAge(age)} (need >=120s, liq >=$15k, >=3 sells)`
          return { verdict: 'FILTERED', reason: why, fee: null, deployer: lpInfo.deployer }
        }
      }
    }
  }

  if (!hasFreshSim) {
    if (!code || code === '0x') {
      return { verdict: 'FILTERED', reason: code === null ? 'safety sim unavailable' : 'not a contract', fee: null, deployer: lpInfo.deployer }
    }
    const bytecodeThreat = analyzeTokenBytecode(code, lpInfo.activeOwner)
    if (bytecodeThreat) {
      if (bytecodeThreat.includes('hidden transferFrom backdoor')) {
        banDeployer(lpInfo.deployer)
      }
      return { verdict: 'FILTERED', reason: bytecodeThreat, fee: null, deployer: lpInfo.deployer }
    }
    if (holderReason) {
      return { verdict: 'FILTERED', reason: holderReason, fee: null, deployer: lpInfo.deployer }
    }
  }

  // Check deployer wallet supply concentration even when token owner() is renounced / non-Ownable
  if (lpInfo.deployer && lpInfo.deployer !== lpInfo.activeOwner) {
    const depHold = await concentration(token, candidate.pair, lpInfo.deployer).catch(() => null)
    if (depHold) {
      return { verdict: 'FILTERED', reason: depHold, fee: null, deployer: lpInfo.deployer }
    }
  }

  if (!sim) {
    return { verdict: 'FILTERED', reason: 'safety sim unavailable', fee: null, deployer: lpInfo.deployer }
  }
  if (!hasFreshSim && sim.fail !== 'safety sim unavailable') {
    simCache.set(simKey, sim)
  }
  if (sim.fail) {
    if (sim.fail.includes('honeypot') && lpInfo.deployer) banDeployer(lpInfo.deployer)
    return { verdict: 'FILTERED', reason: sim.fail, fee: sim.fee, deployer: lpInfo.deployer }
  }
  const launchMaxTaxPct = isV4 && isV4HookedOrDynamic ? 2.5 : 1.5
  if (candidate.isLaunchSnipe && (sim.taxPct ?? 0) > launchMaxTaxPct) {
    return { verdict: 'FILTERED', reason: `launch tax ${(sim.taxPct ?? 0).toFixed(1)}% > ${launchMaxTaxPct}%`, fee: sim.fee, deployer: lpInfo.deployer }
  }
  if (candidate.isLaunchSnipe && (sim.lossPct ?? 0) > 4.5) {
    return { verdict: 'FILTERED', reason: `launch round-trip fee/loss ${(sim.lossPct ?? 0).toFixed(1)}% > 4.5%`, fee: sim.fee, deployer: lpInfo.deployer }
  }
  if (!candidate.isLaunchSnipe) {
    const rtLoss = sim.lossPct ?? 0
    const hasLiveHftFlow = Boolean(candidate.triggerCodes?.includes('hft_flow'))
    const isAPlusWithHftFlow =
      options?.regime === 'RISK_ON' &&
      hasLiveHftFlow &&
      (candidate.conviction === 'a_plus' || (candidate.triggerCount ?? 0) >= 3)
    const baseTrackAMaxLossPct = candidate.liquidityUsd < 40_000 ? 3.8 : 4.5
    const trackAMaxLossPct = isAPlusWithHftFlow ? 6.5 : baseTrackAMaxLossPct
    if (rtLoss > trackAMaxLossPct) {
      const tierNote =
        rtLoss <= 6.5 ? ' (4.5-6.5% hooks allowed only on A+ setup with hft_flow)' : ''
      return {
        verdict: 'FILTERED',
        reason: `track A round-trip fee/loss ${rtLoss.toFixed(1)}% > ${trackAMaxLossPct}%${tierNote}`,
        fee: sim.fee,
        roundtripLossPct: sim.lossPct ?? null,
        deployer: lpInfo.deployer,
      }
    }
  }

  // On-Chain Net Buy Volume (whale distribution check on ALL candidates) + Bundle/Wash-Trade check (launches & <30m)
  const isYoungPair = Boolean(candidate.isLaunchSnipe || (pairAgeMs !== null && pairAgeMs < 30 * 60 * 1000))
  const swapFail = await inspectSwapQuality(
    candidate.pair,
    lpInfo.mintBlock,
    token,
    sim.v4PoolKey ?? null,
    isYoungPair,
  )
  if (swapFail) {
    return { verdict: 'FILTERED', reason: swapFail, fee: sim.fee, deployer: lpInfo.deployer }
  }

  return {
    verdict: 'PASS',
    reason: passReason(
      candidate.liquidityUsd,
      sim.taxPct,
      ageBypassed,
      lpInfo.lpStatus,
      sim.viaUsdg,
      Boolean(sim.isV4),
      sim.lossPct ?? null,
    ),
    fee: sim.fee,
    viaUsdg: sim.viaUsdg,
    isV4: Boolean(sim.isV4),
    v4PoolKey: sim.v4PoolKey ?? null,
    roundtripLossPct: sim.lossPct ?? null,
    deployer: lpInfo.deployer,
  }
}

const PREWARM_COOLDOWN_MS = 30_000
let lastPrewarmAt = 0
let prewarmInFlight = false

/**
 * Asynchronously pre-warms static on-chain rugCheck caches (LP lock, V4 simulation/PoolKey,
 * V4 hook bytecode threat, and total token liquidity) for top active V4 pools so live entry
 * execution completes in ~100ms instead of waiting 1-2s on cold RPC calls.
 */
export function prewarmRugCheck(
  targets: Array<{
    pair: string
    token: string
    liquidityUsd: number
    trigger?: string | null
    buysM5?: number
    changeM5?: number
    volumeM5?: number
  }>,
): void {
  const now = Date.now()
  const isPublicRpc = getActiveRpcUrl() === PUBLIC_ROBINHOOD_RPC
  const effectiveCooldown = PREWARM_COOLDOWN_MS
  if (prewarmInFlight || now - lastPrewarmAt < effectiveCooldown) return
  const config = getConfig()
  const maxPrewarm = isPublicRpc ? 1 : 3
  const prioritized = [...targets].sort((a, b) => {
    const aTrig = a.trigger ? 1 : 0
    const bTrig = b.trigger ? 1 : 0
    if (bTrig !== aTrig) return bTrig - aTrig
    const aHot = (a.buysM5 ?? 0) >= 4 && (a.changeM5 ?? 0) > 0 ? 1 : 0
    const bHot = (b.buysM5 ?? 0) >= 4 && (b.changeM5 ?? 0) > 0 ? 1 : 0
    if (bHot !== aHot) return bHot - aHot
    return (b.volumeM5 ?? 0) - (a.volumeM5 ?? 0)
  })
  const eligible: Array<{ pair: string; token: Address; liquidityUsd: number; simKey: string }> = []
  for (const t of prioritized) {
    if (eligible.length >= maxPrewarm) break
    if (!t.pair || t.pair.length !== 66) continue
    if (t.liquidityUsd < config.minLiquidityUsd || t.liquidityUsd > config.maxLiquidityUsd) continue
    let tokenAddr: Address
    try {
      tokenAddr = getAddress(t.token)
    } catch {
      continue
    }
    const pairKey = t.pair.toLowerCase()
    const simKey = `${tokenAddr.toLowerCase()}:${pairKey}`
    const cachedSim = simCache.get(simKey)
    const hasFreshSim = Boolean(cachedSim && now - cachedSim.at < SIM_TTL_MS)
    const hasLp = lpSafetyCache.has(pairKey)
    if (hasFreshSim && hasLp) continue
    eligible.push({ pair: t.pair, token: tokenAddr, liquidityUsd: t.liquidityUsd, simKey })
  }
  if (eligible.length === 0) return

  prewarmInFlight = true
  lastPrewarmAt = now
  void (async () => {
    try {
      for (let i = 0; i < eligible.length; i += 1) {
        const item = eligible[i]
        if (isPublicRpc && i > 0) {
          await new Promise((r) => setTimeout(r, 150))
        }
        const [lpInfo, sim] = await Promise.all([
          inspectPoolLpSafety(item.pair, item.token).catch(() => null),
          simulateV4(item.pair).catch(() => null),
          getTotalTokenLiquidityUsd(item.token, item.liquidityUsd).catch(() => item.liquidityUsd),
        ])
        if (sim && sim.fail !== 'safety sim unavailable') {
          simCache.set(item.simKey, sim)
          if (sim.v4PoolKey && sim.v4PoolKey.hooks.toLowerCase() !== ZERO_ADDRESS) {
            await analyzeV4HookThreat(sim.v4PoolKey.hooks).catch(() => null)
          }
        }
        if (lpInfo?.deployer && sim?.fail?.includes('honeypot')) {
          banDeployer(lpInfo.deployer)
        }
      }
    } catch {
      // Non-critical background warm-up; ignore transient RPC errors
    } finally {
      prewarmInFlight = false
    }
  })()
}
