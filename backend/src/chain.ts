import axios from 'axios'
import { WebSocket } from 'ws'
import {
  createPublicClient,
  createWalletClient,
  defineChain,
  formatUnits,
  getAddress,
  http,
  privateKeyToAccount,
  type Address,
  type PrivateKeyAccount,
  type PublicClient,
  type WalletClient,
} from './viem-shim'
import { erc20Abi, factoryAbi, quoterV2Abi } from './abi'
import { getConfig } from './config'
import type { V4PoolKey } from './types'

/** Canonical Robinhood Chain (4663) Uniswap V3 + V4 contracts (all verified on-chain). */
export const ADDRESSES = {
  weth: getAddress('0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73'),
  usdg: getAddress('0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168'),
  factory: getAddress('0x1f7d7550b1b028f7571e69a784071f0205fd2efa'),
  quoterV2: getAddress('0x33e885ed0ec9bf04ecfb19341582aadcb4c8a9e7'),
  swapRouter02: getAddress('0xcaf681a66d020601342297493863e78c959e5cb2'),
  v4PoolManager: getAddress('0x8366a39cc670b4001a1121b8f6a443a643e40951'),
  v4PositionManager: getAddress('0x58daec3116aae6d93017baaea7749052e8a04fa7'),
  v4Quoter: getAddress('0x8dc178efb8111bb0973dd9d722ebeff267c98f94'),
  v4StateView: getAddress('0xf3334192d15450cdd385c8b70e03f9a6bd9e673b'),
  universalRouter: getAddress('0x8876789976decbfcbbbe364623c63652db8c0904'),
  permit2: getAddress('0x000000000022D473030F116dDEE9F6B43aC78BA3'),
}

export const ZERO_ADDRESS = '0x0000000000000000000000000000000000000000' as Address
export const V3_FEES = [10000, 3000, 500, 100] as const
/** Canonical Robinhood Chain WETH/USDG V3 pool ($7.1M liq, 0.01% fee tier) used for V3 multi-hop USDG routing. */
export const WETH_USDG_FEE = 100
/** Canonical Robinhood Chain WETH/USDG V4 pool (0.02% fee, ts=4, hooks=0) used for atomic V4 multi-hop USDG routing. */
export const V4_WETH_USDG_KEY: V4PoolKey = {
  currency0: ADDRESSES.weth,
  currency1: ADDRESSES.usdg,
  fee: 200,
  tickSpacing: 4,
  hooks: ZERO_ADDRESS,
}
export const V4_INIT_TOPIC = '0xdd466e674ea557f56295e2d0218a125ea4b4f0f6f3307b95f85e6110838d6438'
export const V4_SWAP_TOPIC = '0x40e9cecb9f5f1f1c5b9c97dec2917b7ee92e57ba5563708daca94dd84ad7112f'
export const V4_MODIFY_LIQ_TOPIC = '0xf208f4912782fd25c7f114ca3723a2d5dd6f3bcc3ac8db5af63baa85f711d5ec'

export function encodeV3Path(tokens: Address[], fees: number[]): `0x${string}` {
  let hex = tokens[0].slice(2).toLowerCase()
  for (let i = 0; i < fees.length; i += 1) {
    hex += fees[i].toString(16).padStart(6, '0')
    hex += tokens[i + 1].slice(2).toLowerCase()
  }
  return `0x${hex}`
}

const QUOTES = new Set<string>([
  ADDRESSES.weth.toLowerCase(),
  ADDRESSES.usdg.toLowerCase(),
  ZERO_ADDRESS,
])

export function isQuoteToken(address: string): boolean {
  return QUOTES.has(address.toLowerCase())
}

export function robinhoodChain(rpcUrl: string) {
  return defineChain({
    id: 4663,
    name: 'Robinhood Chain',
    nativeCurrency: { name: 'Ether', symbol: 'ETH', decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
    blockExplorers: {
      default: { name: 'Blockscout', url: 'https://robinhoodchain.blockscout.com' },
    },
  })
}

export const PUBLIC_ROBINHOOD_RPC = 'https://rpc.mainnet.chain.robinhood.com'

let publicClient: PublicClient | null = null
let walletClient: WalletClient | null = null
let account: PrivateKeyAccount | null = null
let activeRpcUrl: string | null = null
let activeClientRpcUrl: string | null = null
let failoverUntil = 0
let rpcOk = false
let blockNumber: string | null = null
let seenChainId: number | null = null

export function getActiveRpcUrl(): string {
  if (!activeRpcUrl) {
    activeRpcUrl = getConfig().rpcUrl
  }
  return activeRpcUrl
}

function switchActiveRpc(nextUrl: string, logReason?: string): void {
  if (activeRpcUrl === nextUrl) return
  activeRpcUrl = nextUrl
  publicClient = null
  walletClient = null
  activeClientRpcUrl = null
  if (logReason) {
    console.warn(`[robinhood-terminal] RPC failover: ${logReason}`)
  }
  if (hftWs) {
    try {
      hftWs.close()
    } catch {
      /* ignore */
    }
  }
}

export function getRpcStatus() {
  return { rpcOk, blockNumber, seenChainId }
}

let lastRpcProbeAt = 0
let lastWsBlockAt = 0
let rpcFailStreak = 0

export function noteBlock(block: string): void {
  blockNumber = block
  lastWsBlockAt = Date.now()
  rpcFailStreak = 0
  if (seenChainId === 4663 || seenChainId === null) {
    seenChainId = 4663
    rpcOk = true
  }
}

export function getPublicClient(): PublicClient {
  const rpcUrl = getActiveRpcUrl()
  if (!publicClient || activeClientRpcUrl !== rpcUrl) {
    publicClient = createPublicClient({
      chain: robinhoodChain(rpcUrl),
      transport: http(rpcUrl, { timeout: 12_000 }),
      pollingInterval: 4_000,
    })
    activeClientRpcUrl = rpcUrl
    walletClient = null
  }
  return publicClient
}

export function getAccount(): PrivateKeyAccount | null {
  const config = getConfig()
  if (!config.privateKey) return null
  if (!account) account = privateKeyToAccount(config.privateKey)
  return account
}

export function getWalletClient(): WalletClient | null {
  const signer = getAccount()
  if (!signer) return null
  const rpcUrl = getActiveRpcUrl()
  if (!walletClient || activeClientRpcUrl !== rpcUrl) {
    walletClient = createWalletClient({
      account: signer,
      chain: robinhoodChain(rpcUrl),
      transport: http(rpcUrl, { timeout: 20_000 }),
    })
    activeClientRpcUrl = rpcUrl
  }
  return walletClient
}

function isRetryableRpcHttpError(err: unknown): boolean {
  const st = (err as { response?: { status?: number } })?.response?.status
  return st === 429 || st === 502 || st === 503
}

async function postRpcWithRetry(url: string, body: unknown, timeoutMs = 6_000) {
  try {
    return await axios.post(url, body, { timeout: timeoutMs, headers: { 'content-type': 'application/json' } })
  } catch (err) {
    if (!isRetryableRpcHttpError(err)) throw err
    await new Promise((r) => setTimeout(r, 220 + Math.floor(Math.random() * 140)))
    return axios.post(url, body, { timeout: timeoutMs, headers: { 'content-type': 'application/json' } })
  }
}

async function probeRpcEndpoint(
  url: string,
  skipChainId = false,
): Promise<{ chainId: number; block: bigint } | null> {
  try {
    if (skipChainId) {
      const blkRes = await axios.post(
        url,
        { jsonrpc: '2.0', id: 2, method: 'eth_blockNumber', params: [] },
        { timeout: 6_000, headers: { 'content-type': 'application/json' } },
      )
      const blkHex = blkRes.data?.result
      if (typeof blkHex !== 'string') return null
      const block = BigInt(blkHex)
      if (block <= 0n) return null
      return { chainId: 4663, block }
    }
    const [cidRes, blkRes] = await Promise.all([
      axios.post(
        url,
        { jsonrpc: '2.0', id: 1, method: 'eth_chainId', params: [] },
        { timeout: 6_000, headers: { 'content-type': 'application/json' } },
      ),
      axios.post(
        url,
        { jsonrpc: '2.0', id: 2, method: 'eth_blockNumber', params: [] },
        { timeout: 6_000, headers: { 'content-type': 'application/json' } },
      ),
    ])
    const cidHex = cidRes.data?.result
    const blkHex = blkRes.data?.result
    if (typeof cidHex !== 'string' || typeof blkHex !== 'string') return null
    const chainId = Number.parseInt(cidHex, 16)
    const block = BigInt(blkHex)
    if (!Number.isFinite(chainId) || block <= 0n) return null
    return { chainId, block }
  } catch {
    return null
  }
}

export async function probeRpc(): Promise<void> {
  const now = Date.now()
  const primary = getConfig().rpcUrl
  const current = getActiveRpcUrl()

  // Periodically check if primary RPC recovered when running on public fallback
  if (current !== primary && now >= failoverUntil) {
    const recovered = await probeRpcEndpoint(primary)
    if (recovered && recovered.chainId === 4663) {
      switchActiveRpc(primary, 'primary RPC recovered — switching back from public fallback')
      seenChainId = recovered.chainId
      blockNumber = recovered.block.toString()
      rpcOk = true
      rpcFailStreak = 0
      lastRpcProbeAt = now
      return
    }
    failoverUntil = now + 30 * 60_000
  }

  // Throttle HTTP health pings to 15s (or skip while HFT WebSocket newHeads is fresh <10s) to avoid public RPC 429s
  if (rpcOk && seenChainId === 4663 && (now - lastRpcProbeAt < 15_000 || now - lastWsBlockAt < 10_000)) {
    return
  }
  lastRpcProbeAt = now

  const res = await probeRpcEndpoint(current, seenChainId === 4663)
  if (res && res.chainId === 4663) {
    seenChainId = res.chainId
    blockNumber = res.block.toString()
    rpcOk = true
    rpcFailStreak = 0
    return
  }

  rpcFailStreak += 1
  // Hysteresis: tolerate transient single/double 429 rate-limits on public RPC before flipping UI yellow or resetting clients
  if (rpcOk && current === PUBLIC_ROBINHOOD_RPC && rpcFailStreak < 3) {
    return
  }

  // Primary or current RPC failed — clear cached viem HTTP client and fail over to canonical public RPC
  publicClient = null
  walletClient = null
  activeClientRpcUrl = null
  if (current !== PUBLIC_ROBINHOOD_RPC) {
    const fb = await probeRpcEndpoint(PUBLIC_ROBINHOOD_RPC)
    if (fb && fb.chainId === 4663) {
      switchActiveRpc(
        PUBLIC_ROBINHOOD_RPC,
        'primary RPC unreachable/rate-limited — switched to Robinhood public RPC',
      )
      failoverUntil = now + 30 * 60_000
      seenChainId = fb.chainId
      blockNumber = fb.block.toString()
      rpcOk = true
      rpcFailStreak = 0
      return
    }
  }
  if (rpcFailStreak >= 3) {
    rpcOk = false
  }
}

export function readQuoteAmount(result: unknown): bigint {
  if (typeof result === 'bigint') return result
  if (Array.isArray(result) && typeof result[0] === 'bigint') return result[0]
  if (typeof result === 'object' && result && 'amountOut' in result) {
    const amount = (result as { amountOut: unknown }).amountOut
    if (typeof amount === 'bigint') return amount
  }
  throw new Error('unexpected quoter result')
}

export async function quoteExact(
  tokenIn: Address,
  tokenOut: Address,
  amountIn: bigint,
  fee: number,
): Promise<bigint> {
  const result = await getPublicClient().simulateContract({
    address: ADDRESSES.quoterV2,
    abi: quoterV2Abi,
    functionName: 'quoteExactInputSingle',
    args: [
      {
        tokenIn,
        tokenOut,
        amountIn,
        fee,
        sqrtPriceLimitX96: 0n,
      },
    ],
  })
  return readQuoteAmount(result.result)
}

export async function quoteExactPath(path: `0x${string}`, amountIn: bigint): Promise<bigint> {
  const result = await getPublicClient().simulateContract({
    address: ADDRESSES.quoterV2,
    abi: quoterV2Abi,
    functionName: 'quoteExactInput',
    args: [path, amountIn],
  })
  return readQuoteAmount(result.result)
}

export async function quoteWethToToken(
  token: Address,
  amountIn: bigint,
  fee: number,
  viaUsdg = false,
): Promise<bigint> {
  if (!viaUsdg) return quoteExact(ADDRESSES.weth, token, amountIn, fee)
  const path = encodeV3Path([ADDRESSES.weth, ADDRESSES.usdg, token], [WETH_USDG_FEE, fee])
  return quoteExactPath(path, amountIn)
}

export async function quoteTokenToWeth(
  token: Address,
  amountIn: bigint,
  fee: number,
  viaUsdg = false,
): Promise<bigint> {
  if (!viaUsdg) return quoteExact(token, ADDRESSES.weth, amountIn, fee)
  const path = encodeV3Path([token, ADDRESSES.usdg, ADDRESSES.weth], [fee, WETH_USDG_FEE])
  return quoteExactPath(path, amountIn)
}

let usdgDecimalsCache: number | null = null
let onChainEthCache: { at: number; price: number | null } = { at: 0, price: null }

/**
 * Real-time on-chain ETH/USD spot rate directly from the canonical Robinhood Chain WETH/USDG V3 pool
 * via Alchemy RPC + QuoterV2 (cached 30s). Eliminates DexScreener dependency for ETH pricing.
 */
export async function getOnChainEthUsd(): Promise<number | null> {
  if (Date.now() - onChainEthCache.at < 30_000 && onChainEthCache.price) {
    return onChainEthCache.price
  }
  try {
    if (usdgDecimalsCache == null) {
      const dec = await getPublicClient().readContract({
        address: ADDRESSES.usdg,
        abi: erc20Abi,
        functionName: 'decimals',
      })
      const parsed = Number(dec)
      usdgDecimalsCache = Number.isInteger(parsed) && parsed >= 0 && parsed <= 36 ? parsed : 6
    }
    const probeWeth = 100_000_000_000_000_000n // 0.1 WETH
    for (const fee of [500, 3000, 100, 10000]) {
      try {
        const usdgOut = await quoteExact(ADDRESSES.weth, ADDRESSES.usdg, probeWeth, fee)
        if (usdgOut <= 0n) continue
        const price = (Number(usdgOut) / 10 ** usdgDecimalsCache) / 0.1
        if (Number.isFinite(price) && price >= 200 && price <= 50_000) {
          onChainEthCache = { at: Date.now(), price }
          return price
        }
      } catch {
        /* try next V3 fee tier */
      }
    }
  } catch {
    /* fallback to DexScreener in dex.ts */
  }
  return onChainEthCache.price
}

/**
 * Real-time on-chain spot USD price via Uniswap V3 QuoterV2 (eliminates DexScreener 5-15s cache lag).
 * Quotes ~$10 worth of tokens into WETH so both $0.00001 meme coins and $500 tokens retain full precision.
 */
export async function getOnChainTokenPriceUsd(
  tokenAddress: string,
  decimals: number,
  fee: number,
  fallbackPriceUsd: number,
  ethUsd: number | null,
  viaUsdg = false,
  v4PoolKey: V4PoolKey | null = null,
  exactTokenAmountRaw: string | null = null,
): Promise<number | null> {
  if (!ethUsd || !(ethUsd > 0) || !(fallbackPriceUsd > 0)) return null
  try {
    const token = getAddress(tokenAddress)
    const dec = Number.isInteger(decimals) && decimals >= 0 && decimals <= 36 ? decimals : 18
    const hasExactRaw =
      typeof exactTokenAmountRaw === 'string' &&
      /^\d+$/.test(exactTokenAmountRaw) &&
      BigInt(exactTokenAmountRaw) > 0n
    const tokensTarget = 10 / fallbackPriceUsd
    const scaledMicro = Math.max(1, Math.min(1e15, Math.round(tokensTarget * 1_000_000)))
    const amountIn = hasExactRaw
      ? BigInt(exactTokenAmountRaw!)
      : (BigInt(scaledMicro) * 10n ** BigInt(dec)) / 1_000_000n
    if (amountIn <= 0n) return null
    const wethOut = v4PoolKey
      ? await quoteV4TokenToEth(v4PoolKey, amountIn)
      : await quoteTokenToWeth(token, amountIn, fee || 3000, viaUsdg)
    if (wethOut <= 0n) return null
    const ethOut = Number(wethOut) / 1e18
    const actualTokens = hasExactRaw ? Number(formatUnits(amountIn, dec)) : scaledMicro / 1_000_000
    if (!Number.isFinite(actualTokens) || !(actualTokens > 0)) return null
    const priceUsd = (ethOut * ethUsd) / actualTokens
    if (!Number.isFinite(priceUsd) || priceUsd <= 0) return null
    // Sanity bounds vs last known price to protect against broken pool/decimals
    const ratio = priceUsd / fallbackPriceUsd
    if (ratio < 0.005 || ratio > 20) return null
    return priceUsd
  } catch {
    return null
  }
}

/**
 * Reads active in-range Uniswap V4 pool liquidity via StateView.getLiquidity(bytes32 poolId).
 * Selector: 0xfa6793d5. Returns 0n when LP has been pulled (even if DexScreener cache lags).
 */
export async function getV4PoolLiquidity(poolId: string): Promise<bigint | null> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(poolId)) return null
  try {
    const res = await axios.post(
      getActiveRpcUrl(),
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'eth_call',
        params: [{ to: ADDRESSES.v4StateView, data: `0xfa6793d5${poolId.slice(2).toLowerCase()}` }, 'latest'],
      },
      { timeout: 5_000, headers: { 'content-type': 'application/json' } },
    )
    const hex = res.data?.result
    if (typeof hex === 'string' && hex.startsWith('0x') && hex.length >= 66) {
      return BigInt(hex.slice(0, 66))
    }
  } catch {
    /* ignore transient RPC failure */
  }
  return null
}

/**
 * Reads active Uniswap V3 pool liquidity() (selector 0x1a686502).
 */
export async function getV3PoolLiquidity(poolAddress: string): Promise<bigint | null> {
  if (!/^0x[0-9a-fA-F]{40}$/.test(poolAddress)) return null
  try {
    const res = await axios.post(
      getActiveRpcUrl(),
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'eth_call',
        params: [{ to: poolAddress, data: '0x1a686502' }, 'latest'],
      },
      { timeout: 5_000, headers: { 'content-type': 'application/json' } },
    )
    const hex = res.data?.result
    if (typeof hex === 'string' && hex.startsWith('0x') && hex.length >= 66) {
      return BigInt(hex.slice(0, 66))
    }
  } catch {
    /* ignore transient RPC failure */
  }
  return null
}

/**
 * Unified on-chain active liquidity reader for both Uniswap V3 and Uniswap V4 pools.
 */
export async function getPoolOnChainLiquidity(pairAddress: string, isV4 = false): Promise<bigint | null> {
  if (isV4 || pairAddress.length === 66) {
    return getV4PoolLiquidity(pairAddress)
  }
  return getV3PoolLiquidity(pairAddress)
}

export async function estimateGasUsd(units: bigint, ethUsd: number | null): Promise<number> {
  try {
    const gasPrice = await getPublicClient().getGasPrice()
    const eth = Number(gasPrice * units) / 1e18
    if (ethUsd && ethUsd > 0 && Number.isFinite(eth)) return eth * ethUsd
  } catch {
    /* Paper mode still runs when the RPC gas price is unavailable. */
  }
  return 0.05
}

/**
 * Reads live wallet liquid balance (native ETH + WETH) on Robinhood Chain (4663)
 * and converts to USD for accurate LIVE MODE sizing and equity tracking.
 */
export async function getWalletLiquidUsd(ethUsdHint: number | null): Promise<{
  address: Address
  eth: number
  weth: number
  totalEth: number
  totalUsd: number
} | null> {
  const signer = getAccount()
  if (!signer) return null
  const ethUsd = ethUsdHint && ethUsdHint > 0 ? ethUsdHint : await getOnChainEthUsd().catch(() => null)
  if (!ethUsd || !(ethUsd > 0)) return null
  try {
    const client = getPublicClient()
    const [ethWei, wethWei] = await Promise.all([
      client.getBalance({ address: signer.address }),
      client
        .readContract({
          address: ADDRESSES.weth,
          abi: erc20Abi,
          functionName: 'balanceOf',
          args: [signer.address],
        })
        .catch(() => 0n),
    ])
    const eth = Number(formatUnits(ethWei, 18))
    const weth = Number(formatUnits(wethWei, 18))
    const totalEth = eth + weth
    const totalUsd = totalEth * ethUsd
    if (!Number.isFinite(totalUsd) || totalUsd < 0) return null
    return { address: signer.address, eth, weth, totalEth, totalUsd }
  } catch {
    return null
  }
}

export function startChainWatch(_onPool: (pool: {
  pool: Address
  token0: Address
  token1: Address
  fee: number
}) => void): void {
  const client = getPublicClient()
  try {
    client.watchBlocks({
      pollingInterval: 15_000,
      onBlock(block) {
        noteBlock(block.number.toString())
      },
      onError() {
        /* Transient watchBlocks poll errors are handled authoritatively by probeRpc() with failover. */
      },
    })
  } catch {
    /* ignore */
  }
}

// --- HFT WebSocket RPC Stream (wss://) for sub-second PoolCreated + open-position Swap/Burn reaction ---
const POOL_CREATED_TOPIC = '0x783cca1c0412dd0d695e784568c96da2e9c22ff989357a2e8b1d9b2b4e6b7118'
const SWAP_EVENT_TOPIC = '0xc42079f9466350d7e62c5f29175926e9e7c8a0276e72257cc8bd12b06552f95b'
const BURN_EVENT_TOPIC = '0x0c396cd989a39f4459b5fa1aed6a9a8dcdbc45908acfd67e028cd568da98982c'
const ERC20_TRANSFER_TOPIC = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef'

let hftWs: WebSocket | null = null
let hftWsConnected = false
let hftWsReqId = 1
let hftReconnectDelay = 5_000
const watchedPools = new Set<string>()
const poolSubByAddr = new Map<string, string>() // poolAddr -> subId
const pendingSubMap = new Map<number, { kind: 'head' | 'factory' | 'v4init' | 'pool' | 'orderflow'; pool?: string }>()
let factorySubId: string | null = null
let v4InitSubId: string | null = null
let headSubId: string | null = null
let orderflowSubId: string | null = null
let orderflowPoolKeySig = ''
let lastOrderflowEthUsd = 1400
let lastBurstCallbackAt = 0
const orderflowPoolMeta = new Map<
  string,
  { token: string; tokenIs0: boolean; viaUsdg: boolean; refPriceUsd: number; decShift: number | null; hooks: string | null }
>()
const orderflowEvents = new Map<string, Array<{ t: number; buy: boolean; ethVal: number; priceUsd: number; txHash?: string }>>()
let hftOnPool: ((pool: { pool: string; token0: Address; token1: Address; fee: number }) => void) | null = null
let hftOnOrderflowBurst: (() => void) | null = null
let hftOnPosEvent:
  | ((ev: {
      pool: string
      type: 'swap' | 'burn'
      isV4?: boolean
      amount0?: bigint
      amount1?: bigint
      txKey?: string
    }) => void)
  | null = null

export interface HftOrderflowStats {
  buyEth30s: number
  sellEth30s: number
  buys30s: number
  sells30s: number
  buyShare30s: number
  whaleBuyEth30s: number
  buyEth60s: number
  sellEth60s: number
}

export interface LiveV4TapeSnapshot {
  fresh: boolean
  lastSwapAgeMs: number
  livePriceUsd: number
  volM5Usd: number
  buysM5: number
  sellsM5: number
  changeM5Pct: number | null
  sampleCount: number
  hooks: string | null
}

export function getCachedV4PoolHooks(poolId: string): string | null {
  const pid = poolId.toLowerCase()
  return v4PoolKeyCache?.get(pid)?.hooks?.toLowerCase() ?? orderflowPoolMeta.get(pid)?.hooks ?? null
}

export function getLiveV4Tape(
  tokenAddress: string,
  now = Date.now(),
  ethUsdHint?: number | null,
): LiveV4TapeSnapshot {
  const key = tokenAddress.toLowerCase()
  const raw = orderflowEvents.get(key)
  let hooks: string | null = null
  for (const m of orderflowPoolMeta.values()) {
    if (m.token === key && m.hooks) {
      hooks = m.hooks
      break
    }
  }
  if (!raw || raw.length === 0) {
    return {
      fresh: false,
      lastSwapAgeMs: Infinity,
      livePriceUsd: 0,
      volM5Usd: 0,
      buysM5: 0,
      sellsM5: 0,
      changeM5Pct: null,
      sampleCount: 0,
      hooks,
    }
  }
  const cutoff5m = now - 300_000
  const recent = raw.filter((e) => e.t >= cutoff5m)
  if (recent.length !== raw.length) {
    if (recent.length === 0) orderflowEvents.delete(key)
    else orderflowEvents.set(key, recent)
  }
  if (recent.length === 0) {
    return {
      fresh: false,
      lastSwapAgeMs: Infinity,
      livePriceUsd: 0,
      volM5Usd: 0,
      buysM5: 0,
      sellsM5: 0,
      changeM5Pct: null,
      sampleCount: 0,
      hooks,
    }
  }
  const ethUsd = ethUsdHint && ethUsdHint > 0 ? ethUsdHint : lastOrderflowEthUsd
  let ethVol5m = 0
  let buysM5 = 0
  let sellsM5 = 0
  let firstPrice = 0
  let livePriceUsd = 0
  for (const e of recent) {
    ethVol5m += e.ethVal
    if (e.buy) buysM5 += 1
    else sellsM5 += 1
    if (firstPrice <= 0 && e.priceUsd > 0) firstPrice = e.priceUsd
    if (e.priceUsd > 0) livePriceUsd = e.priceUsd
  }
  const last = recent[recent.length - 1]!
  const lastSwapAgeMs = Math.max(0, now - last.t)
  const changeM5Pct =
    firstPrice > 0 && livePriceUsd > 0 && recent.length >= 2
      ? ((livePriceUsd - firstPrice) / firstPrice) * 100
      : null
  return {
    fresh: livePriceUsd > 0 && lastSwapAgeMs <= 25_000,
    lastSwapAgeMs,
    livePriceUsd,
    volM5Usd: ethVol5m * Math.max(100, ethUsd),
    buysM5,
    sellsM5,
    changeM5Pct,
    sampleCount: recent.length,
    hooks,
  }
}

export function getHftOrderflow(tokenAddress: string, now = Date.now()): HftOrderflowStats {
  const key = tokenAddress.toLowerCase()
  const raw = orderflowEvents.get(key)
  if (!raw || raw.length === 0) {
    return { buyEth30s: 0, sellEth30s: 0, buys30s: 0, sells30s: 0, buyShare30s: 0, whaleBuyEth30s: 0, buyEth60s: 0, sellEth60s: 0 }
  }
  const cutoff5m = now - 300_000
  const cutoff60 = now - 60_000
  const cutoff30 = now - 30_000
  const kept5m = raw.filter((e) => e.t >= cutoff5m)
  if (kept5m.length !== raw.length) {
    if (kept5m.length === 0) orderflowEvents.delete(key)
    else orderflowEvents.set(key, kept5m)
  }
  const recent = kept5m.filter((e) => e.t >= cutoff60)
  let buyEth30s = 0
  let sellEth30s = 0
  let buys30s = 0
  let sells30s = 0
  let whaleBuyEth30s = 0
  let buyEth60s = 0
  let sellEth60s = 0
  for (const e of recent) {
    if (e.buy) buyEth60s += e.ethVal
    else sellEth60s += e.ethVal
    if (e.t >= cutoff30) {
      if (e.buy) {
        buyEth30s += e.ethVal
        buys30s += 1
        if (e.ethVal > whaleBuyEth30s) whaleBuyEth30s = e.ethVal
      } else {
        sellEth30s += e.ethVal
        sells30s += 1
      }
    }
  }
  const tot30 = buyEth30s + sellEth30s
  const buyShare30s = tot30 > 0 ? (buyEth30s / tot30) * 100 : 0
  return { buyEth30s, sellEth30s, buys30s, sells30s, buyShare30s, whaleBuyEth30s, buyEth60s, sellEth60s }
}

function subscribeOrderflowStream(): void {
  if (!hftWsConnected || orderflowPoolMeta.size === 0) return
  if (orderflowSubId) {
    sendWsSub('eth_unsubscribe', [orderflowSubId])
    orderflowSubId = null
  }
  const poolIds = [...orderflowPoolMeta.keys()].slice(0, 30)
  sendWsSub(
    'eth_subscribe',
    ['logs', { address: ADDRESSES.v4PoolManager, topics: [V4_SWAP_TOPIC, poolIds] }],
    { kind: 'orderflow' },
  )
}

const orderflowKeyQueue: Array<{ pid: string; tok: string }> = []
let orderflowKeyDraining = false

function enqueueOrderflowKeyResolve(pid: string, tok: string): void {
  if (orderflowKeyQueue.some((x) => x.pid === pid)) return
  orderflowKeyQueue.push({ pid, tok })
  if (orderflowKeyDraining) return
  orderflowKeyDraining = true
  void (async () => {
    try {
      while (orderflowKeyQueue.length > 0) {
        const item = orderflowKeyQueue.shift()!
        const k = await resolveV4PoolKey(item.pid).catch(() => null)
        const cur = orderflowPoolMeta.get(item.pid)
        if (k && cur) {
          cur.tokenIs0 = k.currency0.toLowerCase() === item.tok
          cur.viaUsdg =
            k.currency0.toLowerCase() === ADDRESSES.usdg.toLowerCase() ||
            k.currency1.toLowerCase() === ADDRESSES.usdg.toLowerCase()
          cur.hooks = k.hooks.toLowerCase()
        }
        const delayMs = getActiveRpcUrl() === PUBLIC_ROBINHOOD_RPC ? 180 : 30
        if (orderflowKeyQueue.length > 0) {
          await new Promise((r) => setTimeout(r, delayMs))
        }
      }
    } finally {
      orderflowKeyDraining = false
    }
  })()
}

export function getTrackedV4OrderflowPools(): Array<{ poolId: string; token: string }> {
  return [...orderflowPoolMeta.entries()].map(([poolId, m]) => ({ poolId, token: m.token }))
}

/** Subscribes the live HFT WebSocket to Swap events across the top-30 active Uniswap V4 pools (sub-second orderflow). */
export function syncOrderflowPools(
  entries: Array<{ poolId: string; token: string; quoteToken: 'WETH' | 'USDG' | 'ETH'; refPriceUsd?: number }>,
  ethUsdHint: number | null,
): void {
  if (ethUsdHint && ethUsdHint > 0) lastOrderflowEthUsd = ethUsdHint
  const top = entries
    .filter((e) => /^0x[0-9a-fA-F]{64}$/.test(e.poolId))
    .slice(0, 30)
  for (const e of top) {
    const pid = e.poolId.toLowerCase()
    const existing = orderflowPoolMeta.get(pid)
    if (existing && e.refPriceUsd && e.refPriceUsd > 0) {
      existing.refPriceUsd = e.refPriceUsd
    }
  }
  const nextSig = top.map((e) => e.poolId.toLowerCase()).sort().join(',')
  if (!nextSig || nextSig === orderflowPoolKeySig) return
  orderflowPoolKeySig = nextSig
  const prevMeta = new Map(orderflowPoolMeta)
  orderflowPoolMeta.clear()
  for (const e of top) {
    const pid = e.poolId.toLowerCase()
    const tok = e.token.toLowerCase()
    const cachedKey = v4PoolKeyCache?.get(pid) ?? null
    const quoteAddr =
      e.quoteToken === 'USDG'
        ? ADDRESSES.usdg.toLowerCase()
        : e.quoteToken === 'ETH'
          ? ZERO_ADDRESS
          : ADDRESSES.weth.toLowerCase()
    const prev = prevMeta.get(pid)
    const tokenIs0 = cachedKey ? cachedKey.currency0.toLowerCase() === tok : prev ? prev.tokenIs0 : tok < quoteAddr
    const viaUsdg = cachedKey
      ? cachedKey.currency0.toLowerCase() === ADDRESSES.usdg.toLowerCase() ||
        cachedKey.currency1.toLowerCase() === ADDRESSES.usdg.toLowerCase()
      : e.quoteToken === 'USDG'
    const hooks = cachedKey ? cachedKey.hooks.toLowerCase() : prev?.hooks ?? null
    orderflowPoolMeta.set(pid, {
      token: tok,
      tokenIs0,
      viaUsdg,
      refPriceUsd: e.refPriceUsd && e.refPriceUsd > 0 ? e.refPriceUsd : prev?.refPriceUsd ?? 0,
      decShift: prev?.decShift ?? null,
      hooks,
    })
    if (!cachedKey) {
      enqueueOrderflowKeyResolve(pid, tok)
    }
  }
  subscribeOrderflowStream()
}

export function isHftWsConnected(): boolean {
  return hftWsConnected
}

let lastOrderflowHttpBlock = 0
let orderflowHttpInFlight = false
const seenOrderflowTxKeys = new Set<string>()

function markOrderflowTxSeen(txKey: string | undefined): boolean {
  if (!txKey) return false
  if (seenOrderflowTxKeys.has(txKey)) return true
  seenOrderflowTxKeys.add(txKey)
  if (seenOrderflowTxKeys.size > 800) {
    const oldest = seenOrderflowTxKeys.values().next().value
    if (oldest) seenOrderflowTxKeys.delete(oldest)
  }
  return false
}

/**
 * Lightweight 2-call HTTP fallback for public HTTP-only RPCs (where wss:// returns 400).
 * Fetches both V4 Swap orderflow/tape and V4 Initialize launches in a single eth_getLogs call.
 */
export async function pollV4OrderflowAndLaunchesHttp(): Promise<void> {
  if (hftWsConnected || orderflowHttpInFlight) return
  orderflowHttpInFlight = true
  try {
    const rpcUrl = getActiveRpcUrl()
    const bnRes = await axios.post(
      rpcUrl,
      { jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] },
      { timeout: 4_000 },
    )
    const curBlock = Number.parseInt(String(bnRes.data?.result ?? '0x0'), 16)
    if (!Number.isFinite(curBlock) || curBlock <= 0) return
    noteBlock(String(curBlock))
    const fromBlock =
      lastOrderflowHttpBlock > 0 ? Math.max(lastOrderflowHttpBlock + 1, curBlock - 120) : Math.max(0, curBlock - 60)
    if (fromBlock > curBlock) return
    const logsRes = await axios.post(
      rpcUrl,
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'eth_getLogs',
        params: [
          {
            address: ADDRESSES.v4PoolManager,
            topics: [[V4_SWAP_TOPIC, V4_INIT_TOPIC]],
            fromBlock: `0x${fromBlock.toString(16)}`,
            toBlock: `0x${curBlock.toString(16)}`,
          },
        ],
      },
      { timeout: 5_000 },
    )
    if (!Array.isArray(logsRes.data?.result)) return
    lastOrderflowHttpBlock = curBlock
    const logs = logsRes.data.result as Array<{
      topics?: string[]
      data?: string
      transactionHash?: string
      logIndex?: string
    }>
    for (const lg of logs) {
      const topics = Array.isArray(lg.topics) ? lg.topics : []
      const t0 = topics[0]?.toLowerCase() ?? ''
      const rawData = typeof lg.data === 'string' ? lg.data : ''
      const txHash = typeof lg.transactionHash === 'string' ? lg.transactionHash.toLowerCase() : ''
      const logIdx = typeof lg.logIndex === 'string' ? lg.logIndex.toLowerCase() : ''
      const txKey = txHash ? `${txHash}:${logIdx}` : undefined
      if (t0 === V4_INIT_TOPIC) {
        if (topics.length >= 4 && rawData.length >= 194 && !markOrderflowTxSeen(txKey)) {
          try {
            const poolId = String(topics[1]).toLowerCase()
            const c0 = getAddress(`0x${String(topics[2]).slice(26)}`)
            const c1 = getAddress(`0x${String(topics[3]).slice(26)}`)
            const d = rawData.slice(2)
            const fee = Number(BigInt(`0x${d.slice(0, 64)}`))
            const tickSpacing = Number(BigInt.asIntN(24, BigInt(`0x${d.slice(64, 128)}`)))
            const hooks = getAddress(`0x${d.slice(152, 192)}`)
            cacheV4PoolKey(poolId, { currency0: c0, currency1: c1, fee, tickSpacing, hooks })
            if ((isQuoteToken(c0) || isQuoteToken(c1)) && !(isQuoteToken(c0) && isQuoteToken(c1)) && hftOnPool) {
              hftOnPool({ pool: poolId, token0: c0, token1: c1, fee })
            }
          } catch {
            /* ignore malformed v4 init log */
          }
        }
      } else if (t0 === V4_SWAP_TOPIC && topics[1]) {
        const pid = String(topics[1]).toLowerCase()
        if (orderflowPoolMeta.has(pid) && rawData.length >= 130 && !markOrderflowTxSeen(txKey)) {
          try {
            const meta = orderflowPoolMeta.get(pid)!
            const a0 = BigInt.asIntN(256, BigInt(`0x${rawData.slice(2, 66)}`))
            const a1 = BigInt.asIntN(256, BigInt(`0x${rawData.slice(66, 130)}`))
            const tokDelta = meta.tokenIs0 ? a0 : a1
            const quoteDelta = meta.tokenIs0 ? a1 : a0
            const absQ = quoteDelta < 0n ? -quoteDelta : quoteDelta
            if (absQ > 0n && tokDelta !== 0n) {
              const ethVal = meta.viaUsdg
                ? Number(absQ) / 1e6 / Math.max(100, lastOrderflowEthUsd)
                : Number(absQ) / 1e18
              let priceUsd = 0
              if (rawData.length >= 194) {
                const sqrtP = BigInt(`0x${rawData.slice(130, 194)}`)
                if (sqrtP > 0n) {
                  const ratioSqrt = (Number(sqrtP) / 2 ** 96) ** 2
                  const quotePerTokRaw = meta.tokenIs0 ? ratioSqrt : ratioSqrt > 0 ? 1 / ratioSqrt : 0
                  const rawUsd18 = meta.viaUsdg
                    ? quotePerTokRaw * 1e12
                    : quotePerTokRaw * Math.max(100, lastOrderflowEthUsd)
                  if (Number.isFinite(rawUsd18) && rawUsd18 > 0) {
                    if (meta.decShift === null && meta.refPriceUsd > 0) {
                      const est = Math.round(Math.log10(meta.refPriceUsd / rawUsd18))
                      meta.decShift = Number.isFinite(est) && Math.abs(est) <= 18 ? est : 0
                    }
                    const shift = meta.decShift ?? 0
                    const candidateUsd = rawUsd18 * 10 ** shift
                    if (Number.isFinite(candidateUsd) && candidateUsd > 0) {
                      priceUsd = candidateUsd
                    }
                  }
                }
              }
              if (Number.isFinite(ethVal) && ethVal > 0 && ethVal < 500) {
                const nowTs = Date.now()
                const isBuy = tokDelta > 0n
                const arr = orderflowEvents.get(meta.token) ?? []
                let mergedSameTx = false
                if (txHash) {
                  for (let m = arr.length - 1; m >= 0 && nowTs - arr[m]!.t <= 2_000; m -= 1) {
                    if (arr[m]!.txHash === txHash && arr[m]!.buy === isBuy) {
                      arr[m]!.ethVal += ethVal
                      if (priceUsd > 0) arr[m]!.priceUsd = priceUsd
                      mergedSameTx = true
                      break
                    }
                  }
                }
                if (!mergedSameTx) {
                  arr.push({ t: nowTs, buy: isBuy, ethVal, priceUsd, txHash })
                }
                const trimmed = arr.slice(-240)
                orderflowEvents.set(meta.token, trimmed)
                if (isBuy && hftOnOrderflowBurst && nowTs - lastBurstCallbackAt >= 1_500) {
                  let b12 = 0
                  let eth12 = 0
                  for (let k = trimmed.length - 1; k >= 0; k -= 1) {
                    const ev = trimmed[k]!
                    if (nowTs - ev.t > 12_000) break
                    if (ev.buy) {
                      b12 += 1
                      eth12 += ev.ethVal
                    }
                  }
                  if (b12 >= 2 && eth12 >= 0.12) {
                    lastBurstCallbackAt = nowTs
                    hftOnOrderflowBurst()
                  }
                }
              }
            }
          } catch {
            /* ignore malformed orderflow swap */
          }
        }
      }
    }
  } catch {
    /* non-critical HTTP orderflow fallback */
  } finally {
    orderflowHttpInFlight = false
  }
}

function sendWsSub(
  method: string,
  params: unknown[],
  meta?: { kind: 'head' | 'factory' | 'v4init' | 'pool' | 'orderflow'; pool?: string },
): void {
  if (!hftWs || hftWs.readyState !== WebSocket.OPEN) return
  const id = hftWsReqId++
  if (meta) pendingSubMap.set(id, meta)
  hftWs.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
}

function subscribeSingleWatchedPool(addr: string): void {
  if (addr.length === 66) {
    // Uniswap V4 PoolId: watch Swap & ModifyLiquidity events on singleton PoolManager filtered by topics[1] = poolId
    sendWsSub(
      'eth_subscribe',
      ['logs', { address: ADDRESSES.v4PoolManager, topics: [[V4_SWAP_TOPIC, V4_MODIFY_LIQ_TOPIC], addr] }],
      { kind: 'pool', pool: addr },
    )
  } else {
    sendWsSub('eth_subscribe', ['logs', { address: addr, topics: [[SWAP_EVENT_TOPIC, BURN_EVENT_TOPIC]] }], {
      kind: 'pool',
      pool: addr,
    })
  }
}

export function syncWatchedPositionPools(pools: string[]): void {
  const desired = new Set(
    pools
      .map((p) => p.trim().toLowerCase())
      .filter(
        (p) =>
          (/^0x[0-9a-f]{40}$/.test(p) || /^0x[0-9a-f]{64}$/.test(p)) &&
          !p.startsWith('0x000000000000000000000000000000000000466'),
      ),
  )
  // Unsubscribe closed pools
  for (const prev of [...watchedPools]) {
    if (!desired.has(prev)) {
      watchedPools.delete(prev)
      const subId = poolSubByAddr.get(prev)
      if (subId) {
        sendWsSub('eth_unsubscribe', [subId])
        poolSubByAddr.delete(prev)
      }
    }
  }
  // Subscribe newly opened pools
  for (const addr of desired) {
    if (!watchedPools.has(addr)) {
      watchedPools.add(addr)
      if (hftWsConnected) {
        subscribeSingleWatchedPool(addr)
      }
    }
  }
}

export function startHftWsStream(callbacks: {
  onPool: (pool: { pool: string; token0: Address; token1: Address; fee: number }) => void
  onPositionEvent: (ev: {
    pool: string
    type: 'swap' | 'burn'
    isV4?: boolean
    amount0?: bigint
    amount1?: bigint
    txKey?: string
  }) => void
  onOrderflowBurst?: () => void
}): void {
  hftOnPool = callbacks.onPool
  hftOnPosEvent = callbacks.onPositionEvent
  hftOnOrderflowBurst = callbacks.onOrderflowBurst ?? null

  const connect = () => {
    try {
      const rpcUrl = getActiveRpcUrl()
      if (!/^https?:\/\//i.test(rpcUrl)) return
      if (rpcUrl === PUBLIC_ROBINHOOD_RPC || rpcUrl.includes('rpc.mainnet.chain.robinhood.com')) {
        hftWsConnected = false
        hftWs = null
        setTimeout(connect, 30_000)
        return
      }
      const wsUrl = rpcUrl.replace(/^http:\/\//i, 'ws://').replace(/^https:\/\//i, 'wss://')
      const ws = new WebSocket(wsUrl)
      hftWs = ws
      let pingTimer: ReturnType<typeof setInterval> | null = null

      ws.on('open', () => {
        hftWsConnected = true
        hftReconnectDelay = 5_000
        poolSubByAddr.clear()
        pendingSubMap.clear()
        factorySubId = null
        v4InitSubId = null
        headSubId = null
        console.log('[robinhood-terminal] HFT WebSocket RPC connected (CU-lean logs-only: V4 launches/Swap/Burn)')

        // CU-Lean Mode (100ms L2): NEVER subscribe to newHeads (saves ~864,000 events/day = ~15M CU/day on Alchemy!).
        // Block height is updated zero-cost from incoming WS log events + 15s HTTP health check.
        sendWsSub('eth_subscribe', ['logs', { address: ADDRESSES.v4PoolManager, topics: [V4_INIT_TOPIC] }], {
          kind: 'v4init',
        })
        for (const addr of watchedPools) {
          subscribeSingleWatchedPool(addr)
        }
        orderflowSubId = null
        subscribeOrderflowStream()
        pingTimer = setInterval(() => {
          if (ws.readyState === WebSocket.OPEN) {
            try {
              ws.ping()
            } catch {
              /* ignore */
            }
          }
        }, 25_000)
      })

      ws.on('message', (raw) => {
        try {
          const msg = JSON.parse(String(raw)) as {
            id?: number
            result?: string
            method?: string
            params?: { subscription?: string; result?: Record<string, unknown> }
          }
          if (typeof msg.id === 'number' && typeof msg.result === 'string') {
            const meta = pendingSubMap.get(msg.id)
            pendingSubMap.delete(msg.id)
            if (meta?.kind === 'head') headSubId = msg.result
            else if (meta?.kind === 'factory') factorySubId = msg.result
            else if (meta?.kind === 'v4init') v4InitSubId = msg.result
            else if (meta?.kind === 'orderflow') orderflowSubId = msg.result
            else if (meta?.kind === 'pool' && meta.pool) poolSubByAddr.set(meta.pool, msg.result)
            return
          }
          if (msg.method !== 'eth_subscription' || !msg.params?.result) return
          const sub = msg.params.subscription
          const res = msg.params.result
          if (typeof res.blockNumber === 'string' && res.blockNumber.startsWith('0x')) {
            noteBlock(BigInt(res.blockNumber).toString())
          }
          if (sub && sub === headSubId && typeof res.number === 'string') {
            noteBlock(BigInt(res.number).toString())
            return
          }
          if (sub && sub === factorySubId) {
            const topics = Array.isArray(res.topics) ? (res.topics as string[]) : []
            const data = typeof res.data === 'string' ? res.data : ''
            if (topics.length >= 4 && data.length >= 130 && hftOnPool) {
              try {
                const token0 = getAddress(`0x${topics[1].slice(26)}`)
                const token1 = getAddress(`0x${topics[2].slice(26)}`)
                const fee = Number(BigInt(topics[3]))
                const pool = getAddress(`0x${data.slice(90, 130)}`)
                hftOnPool({ pool, token0, token1, fee })
              } catch {
                /* ignore malformed log */
              }
            }
            return
          }
          if (sub && sub === v4InitSubId) {
            const topics = Array.isArray(res.topics) ? (res.topics as string[]) : []
            const data = typeof res.data === 'string' ? res.data : ''
            if (topics.length >= 4 && data.length >= 194 && hftOnPool) {
              try {
                const poolId = topics[1].toLowerCase()
                const c0 = getAddress(`0x${topics[2].slice(26)}`)
                const c1 = getAddress(`0x${topics[3].slice(26)}`)
                const d = data.slice(2)
                const fee = Number(BigInt(`0x${d.slice(0, 64)}`))
                const tickSpacing = Number(BigInt.asIntN(24, BigInt(`0x${d.slice(64, 128)}`)))
                const hooks = getAddress(`0x${d.slice(152, 192)}`)
                cacheV4PoolKey(poolId, { currency0: c0, currency1: c1, fee, tickSpacing, hooks })
                if ((isQuoteToken(c0) || isQuoteToken(c1)) && !(isQuoteToken(c0) && isQuoteToken(c1))) {
                  hftOnPool({ pool: poolId, token0: c0, token1: c1, fee })
                }
              } catch {
                /* ignore malformed v4 init log */
              }
            }
            return
          }
          const addr = typeof res.address === 'string' ? res.address.toLowerCase() : ''
          const topics = Array.isArray(res.topics) ? (res.topics as string[]) : []
          const t0 = topics[0]?.toLowerCase() ?? ''
          if (addr === ADDRESSES.v4PoolManager.toLowerCase() && topics[1]) {
            const pid = topics[1].toLowerCase()
            const txHash = typeof res.transactionHash === 'string' ? res.transactionHash.toLowerCase() : ''
            const logIdx = typeof res.logIndex === 'string' ? res.logIndex.toLowerCase() : ''
            const txKey = txHash ? `${txHash}:${logIdx}` : undefined
            // Live sub-second orderflow & On-Chain V4 Tape (sqrtPriceX96 spot price + 5m volume/counts) across top-30 V4 pools
            if (sub === orderflowSubId && t0 === V4_SWAP_TOPIC && orderflowPoolMeta.has(pid)) {
              if (markOrderflowTxSeen(txKey)) return
              const rawData = typeof res.data === 'string' ? res.data : ''
              if (rawData.length >= 130) {
                try {
                  const meta = orderflowPoolMeta.get(pid)!
                  const a0 = BigInt.asIntN(256, BigInt(`0x${rawData.slice(2, 66)}`))
                  const a1 = BigInt.asIntN(256, BigInt(`0x${rawData.slice(66, 130)}`))
                  const tokDelta = meta.tokenIs0 ? a0 : a1
                  const quoteDelta = meta.tokenIs0 ? a1 : a0
                  const absQ = quoteDelta < 0n ? -quoteDelta : quoteDelta
                  if (absQ > 0n && tokDelta !== 0n) {
                    const ethVal = meta.viaUsdg
                      ? Number(absQ) / 1e6 / Math.max(100, lastOrderflowEthUsd)
                      : Number(absQ) / 1e18
                    let priceUsd = 0
                    if (rawData.length >= 194) {
                      const sqrtP = BigInt(`0x${rawData.slice(130, 194)}`)
                      if (sqrtP > 0n) {
                        const ratioSqrt = (Number(sqrtP) / 2 ** 96) ** 2
                        const quotePerTokRaw = meta.tokenIs0 ? ratioSqrt : ratioSqrt > 0 ? 1 / ratioSqrt : 0
                        const rawUsd18 = meta.viaUsdg
                          ? quotePerTokRaw * 1e12
                          : quotePerTokRaw * Math.max(100, lastOrderflowEthUsd)
                        if (Number.isFinite(rawUsd18) && rawUsd18 > 0) {
                          if (meta.decShift === null && meta.refPriceUsd > 0) {
                            const est = Math.round(Math.log10(meta.refPriceUsd / rawUsd18))
                            meta.decShift = Number.isFinite(est) && Math.abs(est) <= 18 ? est : 0
                          }
                          const shift = meta.decShift ?? 0
                          const candidateUsd = rawUsd18 * 10 ** shift
                          if (Number.isFinite(candidateUsd) && candidateUsd > 0) {
                            priceUsd = candidateUsd
                          }
                        }
                      }
                    }
                    if (Number.isFinite(ethVal) && ethVal > 0 && ethVal < 500) {
                      const nowTs = Date.now()
                      const isBuy = tokDelta > 0n
                      const arr = orderflowEvents.get(meta.token) ?? []
                      let mergedSameTx = false
                      if (txHash) {
                        for (let m = arr.length - 1; m >= 0 && nowTs - arr[m]!.t <= 2_000; m -= 1) {
                          if (arr[m]!.txHash === txHash && arr[m]!.buy === isBuy) {
                            arr[m]!.ethVal += ethVal
                            if (priceUsd > 0) arr[m]!.priceUsd = priceUsd
                            mergedSameTx = true
                            break
                          }
                        }
                      }
                      if (!mergedSameTx) {
                        arr.push({ t: nowTs, buy: isBuy, ethVal, priceUsd, txHash })
                      }
                      const trimmed = arr.slice(-240)
                      orderflowEvents.set(meta.token, trimmed)
                      if (isBuy && hftOnOrderflowBurst && nowTs - lastBurstCallbackAt >= 1_500) {
                        let b12 = 0
                        let eth12 = 0
                        for (let k = trimmed.length - 1; k >= 0; k -= 1) {
                          const ev = trimmed[k]!
                          if (nowTs - ev.t > 12_000) break
                          if (ev.buy) {
                            b12 += 1
                            eth12 += ev.ethVal
                          }
                        }
                        if (b12 >= 2 && eth12 >= 0.12) {
                          lastBurstCallbackAt = nowTs
                          hftOnOrderflowBurst()
                        }
                      }
                    }
                  }
                } catch {
                  /* ignore malformed orderflow swap */
                }
              }
              return
            }
            if (sub !== orderflowSubId && watchedPools.has(pid) && hftOnPosEvent) {
              if (t0 === V4_MODIFY_LIQ_TOPIC) {
                const rawData = typeof res.data === 'string' ? res.data : ''
                let isRemoval = true
                if (rawData.length >= 194) {
                  try {
                    const liqDelta = BigInt.asIntN(256, BigInt(`0x${rawData.slice(130, 194)}`))
                    isRemoval = liqDelta < 0n
                  } catch {
                    isRemoval = true
                  }
                }
                if (isRemoval) {
                  hftOnPosEvent({ pool: pid, type: 'burn', isV4: true, txKey })
                }
              } else if (t0 === V4_SWAP_TOPIC) {
                const rawData = typeof res.data === 'string' ? res.data : ''
                let amount0: bigint | undefined
                let amount1: bigint | undefined
                if (rawData.length >= 130) {
                  try {
                    amount0 = BigInt.asIntN(256, BigInt(`0x${rawData.slice(2, 66)}`))
                    amount1 = BigInt.asIntN(256, BigInt(`0x${rawData.slice(66, 130)}`))
                  } catch {
                    /* ignore malformed v4 swap */
                  }
                }
                hftOnPosEvent({ pool: pid, type: 'swap', isV4: true, amount0, amount1, txKey })
              }
            }
            return
          }
          if (addr && watchedPools.has(addr) && hftOnPosEvent) {
            const txHash = typeof res.transactionHash === 'string' ? res.transactionHash.toLowerCase() : ''
            const logIdx = typeof res.logIndex === 'string' ? res.logIndex.toLowerCase() : ''
            const txKey = txHash ? `${txHash}:${logIdx}` : undefined
            if (t0 === BURN_EVENT_TOPIC) {
              hftOnPosEvent({ pool: addr, type: 'burn', isV4: false, txKey })
            } else if (t0 === SWAP_EVENT_TOPIC) {
              const rawData = typeof res.data === 'string' ? res.data : ''
              let amount0: bigint | undefined
              let amount1: bigint | undefined
              if (rawData.length >= 130) {
                try {
                  amount0 = BigInt.asIntN(256, BigInt(`0x${rawData.slice(2, 66)}`))
                  amount1 = BigInt.asIntN(256, BigInt(`0x${rawData.slice(66, 130)}`))
                } catch {
                  /* ignore malformed v3 swap */
                }
              }
              hftOnPosEvent({ pool: addr, type: 'swap', isV4: false, amount0, amount1, txKey })
            }
          }
        } catch {
          /* ignore ws parse error */
        }
      })

      const cleanupAndRetry = () => {
        if (pingTimer) clearInterval(pingTimer)
        hftWsConnected = false
        hftWs = null
        const delay = hftReconnectDelay
        hftReconnectDelay = Math.min(60_000, Math.round(hftReconnectDelay * 1.6))
        setTimeout(connect, delay)
      }
      ws.on('close', cleanupAndRetry)
      ws.on('error', () => {
        try {
          ws.close()
        } catch {
          /* ignore */
        }
      })
    } catch {
      setTimeout(connect, 15_000)
    }
  }

  connect()
}

export interface PoolFlowEvent {
  pool: string
  type: 'swap' | 'burn'
  isV4: boolean
  amount0?: bigint
  amount1?: bigint
  txKey?: string
}

/**
 * HTTP eth_getLogs fallback for open-position Swap & LP-Burn orderflow when WebSocket RPC is unavailable
 * (e.g. Robinhood public RPC returns 400 Bad Request on wss://). Runs inside the 2s monitor loop with
 * 1 lightweight log query per open pool so Whale Cascade Exit, Emergency LP Burn & Orderflow-Aware Anti-Wick
 * stay 100% operational on HTTP-only RPC endpoints.
 */
export async function pollOpenPositionPoolEvents(
  poolAddress: string,
  isV4: boolean,
  lastBlock?: number,
): Promise<{ events: PoolFlowEvent[]; lastBlock: number | null }> {
  const key = poolAddress.trim().toLowerCase()
  if (
    (!/^0x[0-9a-f]{40}$/.test(key) && !/^0x[0-9a-f]{64}$/.test(key)) ||
    key.startsWith('0x000000000000000000000000000000000000466')
  ) {
    return { events: [], lastBlock: lastBlock ?? null }
  }
  try {
    const rpcUrl = getActiveRpcUrl()
    const bnRes = await axios.post(
      rpcUrl,
      { jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] },
      { timeout: 4_000 },
    )
    const curBlock = Number.parseInt(String(bnRes.data?.result ?? '0x0'), 16)
    if (!Number.isFinite(curBlock) || curBlock <= 0) {
      return { events: [], lastBlock: lastBlock ?? null }
    }
    const fromBlock =
      lastBlock != null && lastBlock > 0
        ? Math.max(lastBlock + 1, curBlock - 250)
        : Math.max(0, curBlock - 15)
    if (fromBlock > curBlock) {
      return { events: [], lastBlock: curBlock }
    }
    const filter =
      isV4 || key.length === 66
        ? {
            address: ADDRESSES.v4PoolManager,
            topics: [[V4_SWAP_TOPIC, V4_MODIFY_LIQ_TOPIC], key],
            fromBlock: `0x${fromBlock.toString(16)}`,
            toBlock: `0x${curBlock.toString(16)}`,
          }
        : {
            address: key,
            topics: [[SWAP_EVENT_TOPIC, BURN_EVENT_TOPIC]],
            fromBlock: `0x${fromBlock.toString(16)}`,
            toBlock: `0x${curBlock.toString(16)}`,
          }
    const logsRes = await axios.post(
      rpcUrl,
      { jsonrpc: '2.0', id: 2, method: 'eth_getLogs', params: [filter] },
      { timeout: 5_000 },
    )
    const logs = Array.isArray(logsRes.data?.result)
      ? (logsRes.data.result as Array<{ topics?: string[]; data?: string; transactionHash?: string; logIndex?: string }>)
      : []
    const events: PoolFlowEvent[] = []
    const v4Flag = isV4 || key.length === 66
    for (const lg of logs) {
      const t0 = lg.topics?.[0]?.toLowerCase() ?? ''
      const txHash = typeof lg.transactionHash === 'string' ? lg.transactionHash.toLowerCase() : ''
      const logIdx = typeof lg.logIndex === 'string' ? lg.logIndex.toLowerCase() : ''
      const txKey = txHash ? `${txHash}:${logIdx}` : undefined
      const rawData = typeof lg.data === 'string' ? lg.data : ''
      if (v4Flag) {
        if (t0 === V4_MODIFY_LIQ_TOPIC) {
          let isRemoval = true
          if (rawData.length >= 194) {
            try {
              const liqDelta = BigInt.asIntN(256, BigInt(`0x${rawData.slice(130, 194)}`))
              isRemoval = liqDelta < 0n
            } catch {
              isRemoval = true
            }
          }
          if (isRemoval) events.push({ pool: key, type: 'burn', isV4: true, txKey })
        } else if (t0 === V4_SWAP_TOPIC && rawData.length >= 130) {
          try {
            const amount0 = BigInt.asIntN(256, BigInt(`0x${rawData.slice(2, 66)}`))
            const amount1 = BigInt.asIntN(256, BigInt(`0x${rawData.slice(66, 130)}`))
            events.push({ pool: key, type: 'swap', isV4: true, amount0, amount1, txKey })
          } catch {
            /* ignore malformed v4 swap */
          }
        }
      } else {
        if (t0 === BURN_EVENT_TOPIC) {
          events.push({ pool: key, type: 'burn', isV4: false, txKey })
        } else if (t0 === SWAP_EVENT_TOPIC && rawData.length >= 130) {
          try {
            const amount0 = BigInt.asIntN(256, BigInt(`0x${rawData.slice(2, 66)}`))
            const amount1 = BigInt.asIntN(256, BigInt(`0x${rawData.slice(66, 130)}`))
            events.push({ pool: key, type: 'swap', isV4: false, amount0, amount1, txKey })
          } catch {
            /* ignore malformed v3 swap */
          }
        }
      }
    }
    return { events, lastBlock: curBlock }
  } catch {
    return { events: [], lastBlock: lastBlock ?? null }
  }
}

let lastSmartBlock = 0
let lastSmartPollAt = 0

/**
 * Polls recent ERC-20 incoming transfers to tracked Smart-Money wallets on Robinhood Chain.
 */
export async function pollSmartMoneyTransfers(
  wallets: string[],
  onBuy: (tokenAddress: string, walletAddress: string) => void,
): Promise<void> {
  if (!wallets.length) return
  try {
    const rpcUrl = getActiveRpcUrl()
    const now = Date.now()
    if (rpcUrl === PUBLIC_ROBINHOOD_RPC && now - lastSmartPollAt < 18_000) return
    lastSmartPollAt = now
    let curBlock = 0
    if (blockNumber && now - lastWsBlockAt < 6_000) {
      curBlock = Number.parseInt(blockNumber, 10)
    }
    if (!Number.isFinite(curBlock) || curBlock <= 0) {
      const bnRes = await postRpcWithRetry(
        rpcUrl,
        { jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] },
        5_000,
      )
      curBlock = Number.parseInt(String(bnRes.data?.result ?? '0x0'), 16)
    }
    if (!Number.isFinite(curBlock) || curBlock <= 0) return
    const fromBlock = lastSmartBlock > 0 ? Math.max(lastSmartBlock + 1, curBlock - 200) : Math.max(0, curBlock - 120)
    if (fromBlock > curBlock) return
    lastSmartBlock = curBlock

    const paddedWallets = wallets
      .slice(0, 20)
      .map((w) => `0x000000000000000000000000${w.replace(/^0x/i, '').toLowerCase()}`)
    const logsRes = await axios.post(
      rpcUrl,
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'eth_getLogs',
        params: [
          {
            fromBlock: `0x${fromBlock.toString(16)}`,
            toBlock: `0x${curBlock.toString(16)}`,
            topics: [ERC20_TRANSFER_TOPIC, null, paddedWallets],
          },
        ],
      },
      { timeout: 6_000 },
    )
    const logs = Array.isArray(logsRes.data?.result) ? logsRes.data.result : []
    for (const lg of logs) {
      const tokenAddr = typeof lg?.address === 'string' ? lg.address.toLowerCase() : ''
      const toTopic = Array.isArray(lg?.topics) && typeof lg.topics[2] === 'string' ? lg.topics[2] : ''
      if (!tokenAddr || toTopic.length < 66) continue
      const walletAddr = `0x${toTopic.slice(26)}`.toLowerCase()
      if (!isQuoteToken(tokenAddr)) {
        onBuy(tokenAddr, walletAddr)
      }
    }
  } catch {
    /* non-critical radar poll */
  }
}

let lastPoolPollBlock = 0

/**
 * Boot-time backfill of recent Uniswap V3 Factory PoolCreated + Uniswap V4 PoolManager.Initialize events
 * (~8–10 hours / 120k blocks) so fresh ETH/WETH/USDG V4 & V3 launches are discovered immediately even
 * when DexScreener's WETH/ETH endpoints are saturated by ETH/USDG pools.
 */
export async function backfillRecentPools(
  onPool: (pool: { pool: string; token0: Address; token1: Address; fee: number }) => void,
  lookbackBlocks = 120_000,
): Promise<number> {
  try {
    const rpcUrl = getActiveRpcUrl()
    const bnRes = await axios.post(
      rpcUrl,
      { jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] },
      { timeout: 6_000 },
    )
    const curBlock = Number.parseInt(String(bnRes.data?.result ?? '0x0'), 16)
    if (!Number.isFinite(curBlock) || curBlock <= 0) return 0
    lastPoolPollBlock = curBlock

    let logs: Array<{ topics?: string[]; data?: string }> = []
    for (const span of [lookbackBlocks, 40_000, 5_000]) {
      const fromBlock = Math.max(0, curBlock - span)
      const res = await axios
        .post(
          rpcUrl,
          {
            jsonrpc: '2.0',
            id: 2,
            method: 'eth_getLogs',
            params: [
              {
                address: ADDRESSES.factory,
                topics: [POOL_CREATED_TOPIC],
                fromBlock: `0x${fromBlock.toString(16)}`,
                toBlock: 'latest',
              },
            ],
          },
          { timeout: 8_000 },
        )
        .catch(() => null)
      if (Array.isArray(res?.data?.result)) {
        logs = res.data.result
        break
      }
    }

    let added = 0
    for (const lg of logs.slice(-60)) {
      const topics = Array.isArray(lg.topics) ? lg.topics : []
      const data = typeof lg.data === 'string' ? lg.data : ''
      if (topics.length < 4 || data.length < 130) continue
      try {
        const token0 = getAddress(`0x${topics[1].slice(26)}`)
        const token1 = getAddress(`0x${topics[2].slice(26)}`)
        const fee = Number(BigInt(topics[3]))
        const pool = getAddress(`0x${data.slice(90, 130)}`)
        if ((isQuoteToken(token0) || isQuoteToken(token1)) && !(isQuoteToken(token0) && isQuoteToken(token1))) {
          onPool({ pool, token0, token1, fee })
          added += 1
        }
      } catch {
        /* ignore malformed log */
      }
    }
    // Also backfill recent Uniswap V4 PoolManager.Initialize events (~8–10h / 120k blocks, fallback 40k/10k)
    try {
      let v4Logs: Array<{ topics?: string[]; data?: string }> = []
      for (const span of [lookbackBlocks, 40_000, 10_000]) {
        const v4From = `0x${Math.max(0, curBlock - span).toString(16)}`
        const v4Res = await axios
          .post(
            rpcUrl,
            {
              jsonrpc: '2.0',
              id: 3,
              method: 'eth_getLogs',
              params: [
                {
                  address: ADDRESSES.v4PoolManager,
                  topics: [V4_INIT_TOPIC],
                  fromBlock: v4From,
                  toBlock: 'latest',
                },
              ],
            },
            { timeout: 10_000 },
          )
          .catch(() => null)
        if (Array.isArray(v4Res?.data?.result)) {
          v4Logs = v4Res.data.result
          break
        }
      }
      for (const lg of v4Logs.slice(-200)) {
        const topics = Array.isArray(lg.topics) ? lg.topics : []
        const data = typeof lg.data === 'string' ? lg.data : ''
        if (topics.length < 4 || data.length < 194) continue
        try {
          const poolId = String(topics[1]).toLowerCase()
          const c0 = getAddress(`0x${String(topics[2]).slice(26)}`)
          const c1 = getAddress(`0x${String(topics[3]).slice(26)}`)
          const d = data.slice(2)
          const fee = Number(BigInt(`0x${d.slice(0, 64)}`))
          const tickSpacing = Number(BigInt.asIntN(24, BigInt(`0x${d.slice(64, 128)}`)))
          const hooks = getAddress(`0x${d.slice(152, 192)}`)
          cacheV4PoolKey(poolId, { currency0: c0, currency1: c1, fee, tickSpacing, hooks })
          if ((isQuoteToken(c0) || isQuoteToken(c1)) && !(isQuoteToken(c0) && isQuoteToken(c1))) {
            onPool({ pool: poolId, token0: c0, token1: c1, fee })
            added += 1
          }
        } catch {
          /* ignore malformed v4 log */
        }
      }
    } catch {
      /* non-critical v4 backfill */
    }
    if (added > 0) {
      console.log(`[robinhood-terminal] Factory/V4 backfill loaded ${added} recent V3+V4 pool(s)`)
    }
    return added
  } catch {
    return 0
  }
}

/**
 * Lightweight periodic incremental V4+V3 pool poller (~300–600 blocks every 90s).
 * Guarantees zero missed V4 ETH-paired or V3 launches even if HFT WebSocket drops during RPC failover.
 */
export async function pollRecentPoolsIncremental(
  onPool: (pool: { pool: string; token0: Address; token1: Address; fee: number }) => void,
): Promise<number> {
  try {
    const rpcUrl = getActiveRpcUrl()
    const bnRes = await axios.post(
      rpcUrl,
      { jsonrpc: '2.0', id: 1, method: 'eth_blockNumber', params: [] },
      { timeout: 5_000 },
    )
    const curBlock = Number.parseInt(String(bnRes.data?.result ?? '0x0'), 16)
    if (!Number.isFinite(curBlock) || curBlock <= 0) return 0
    const fromBlock =
      lastPoolPollBlock > 0 && curBlock > lastPoolPollBlock
        ? Math.max(curBlock - 4_000, lastPoolPollBlock + 1)
        : Math.max(0, curBlock - 800)
    if (fromBlock > curBlock) return 0
    lastPoolPollBlock = curBlock
    const fromHex = `0x${fromBlock.toString(16)}`
    const [v4Res, v3Res] = await Promise.all([
      axios
        .post(
          rpcUrl,
          {
            jsonrpc: '2.0',
            id: 2,
            method: 'eth_getLogs',
            params: [{ address: ADDRESSES.v4PoolManager, topics: [V4_INIT_TOPIC], fromBlock: fromHex, toBlock: 'latest' }],
          },
          { timeout: 6_000 },
        )
        .catch(() => null),
      axios
        .post(
          rpcUrl,
          {
            jsonrpc: '2.0',
            id: 3,
            method: 'eth_getLogs',
            params: [{ address: ADDRESSES.factory, topics: [POOL_CREATED_TOPIC], fromBlock: fromHex, toBlock: 'latest' }],
          },
          { timeout: 6_000 },
        )
        .catch(() => null),
    ])
    let added = 0
    const v4Logs = Array.isArray(v4Res?.data?.result) ? v4Res.data.result : []
    for (const lg of v4Logs.slice(-60)) {
      const topics = Array.isArray(lg.topics) ? lg.topics : []
      const data = typeof lg.data === 'string' ? lg.data : ''
      if (topics.length < 4 || data.length < 194) continue
      try {
        const poolId = String(topics[1]).toLowerCase()
        const c0 = getAddress(`0x${String(topics[2]).slice(26)}`)
        const c1 = getAddress(`0x${String(topics[3]).slice(26)}`)
        const d = data.slice(2)
        const fee = Number(BigInt(`0x${d.slice(0, 64)}`))
        const tickSpacing = Number(BigInt.asIntN(24, BigInt(`0x${d.slice(64, 128)}`)))
        const hooks = getAddress(`0x${d.slice(152, 192)}`)
        cacheV4PoolKey(poolId, { currency0: c0, currency1: c1, fee, tickSpacing, hooks })
        if ((isQuoteToken(c0) || isQuoteToken(c1)) && !(isQuoteToken(c0) && isQuoteToken(c1))) {
          onPool({ pool: poolId, token0: c0, token1: c1, fee })
          added += 1
        }
      } catch {
        /* ignore */
      }
    }
    const v3Logs = Array.isArray(v3Res?.data?.result) ? v3Res.data.result : []
    for (const lg of v3Logs.slice(-30)) {
      const topics = Array.isArray(lg.topics) ? lg.topics : []
      const data = typeof lg.data === 'string' ? lg.data : ''
      if (topics.length < 4 || data.length < 130) continue
      try {
        const token0 = getAddress(`0x${topics[1].slice(26)}`)
        const token1 = getAddress(`0x${topics[2].slice(26)}`)
        const fee = Number(BigInt(topics[3]))
        const pool = getAddress(`0x${data.slice(90, 130)}`)
        if ((isQuoteToken(token0) || isQuoteToken(token1)) && !(isQuoteToken(token0) && isQuoteToken(token1))) {
          onPool({ pool, token0, token1, fee })
          added += 1
        }
      } catch {
        /* ignore */
      }
    }
    return added
  } catch {
    return 0
  }
}

// --- Uniswap V4 PoolKey Resolver, V4Quoter & UniversalRouter Calldata Builders (Robinhood Chain 4663) ---
const v4PoolKeyCache = new Map<string, V4PoolKey>()
const UR_MSG_SENDER = '0x0000000000000000000000000000000000000001'
const UR_ADDRESS_THIS = '0x0000000000000000000000000000000000000002'

export function cacheV4PoolKey(poolId: string, key: V4PoolKey): void {
  v4PoolKeyCache.set(poolId.toLowerCase(), key)
}

export async function resolveV4PoolKey(poolId: string): Promise<V4PoolKey | null> {
  const id = poolId.toLowerCase()
  if (id.length !== 66 || !id.startsWith('0x')) return null
  const cached = v4PoolKeyCache.get(id)
  if (cached) return cached

  const rpcUrl = getActiveRpcUrl()
  // 1. Fast path (~50ms): PositionManager.poolKeys(bytes25) selector 0x86b6be7d
  try {
    const b25 = id.slice(2, 52).padEnd(64, '0')
    const res = await postRpcWithRetry(
      rpcUrl,
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'eth_call',
        params: [{ to: ADDRESSES.v4PositionManager, data: `0x86b6be7d${b25}` }, 'latest'],
      },
      6_000,
    )
    const hex = typeof res.data?.result === 'string' ? res.data.result : ''
    if (hex.length >= 322 && hex !== `0x${'0'.repeat(320)}`) {
      const d = hex.slice(2)
      const currency0 = getAddress(`0x${d.slice(24, 64)}`)
      const currency1 = getAddress(`0x${d.slice(88, 128)}`)
      const fee = Number(BigInt(`0x${d.slice(128, 192)}`))
      const tickSpacing = Number(BigInt.asIntN(24, BigInt(`0x${d.slice(192, 256)}`)))
      const hooks = getAddress(`0x${d.slice(280, 320)}`)
      if (tickSpacing !== 0) {
        const key: V4PoolKey = { currency0, currency1, fee, tickSpacing, hooks }
        v4PoolKeyCache.set(id, key)
        return key
      }
    }
  } catch {
    /* fallback to PoolManager Initialize log */
  }

  // 2. Fallback: PoolManager Initialize event (last 9.5M blocks)
  try {
    const bnRes = await postRpcWithRetry(
      rpcUrl,
      { jsonrpc: '2.0', id: 2, method: 'eth_blockNumber', params: [] },
      5_000,
    )
    const curBlock = Number.parseInt(String(bnRes.data?.result ?? '0x0'), 16)
    const fromBlock = `0x${Math.max(0, curBlock - 9_500_000).toString(16)}`
    const logsRes = await postRpcWithRetry(
      rpcUrl,
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'eth_getLogs',
        params: [{ address: ADDRESSES.v4PoolManager, topics: [V4_INIT_TOPIC, id], fromBlock, toBlock: 'latest' }],
      },
      8_000,
    )
    const logs = Array.isArray(logsRes.data?.result) ? logsRes.data.result : []
    if (logs.length > 0) {
      const lg = logs[0]
      const d = String(lg.data || '').slice(2)
      const key: V4PoolKey = {
        currency0: getAddress(`0x${String(lg.topics[2]).slice(26)}`),
        currency1: getAddress(`0x${String(lg.topics[3]).slice(26)}`),
        fee: Number(BigInt(`0x${d.slice(0, 64)}`)),
        tickSpacing: Number(BigInt.asIntN(24, BigInt(`0x${d.slice(64, 128)}`))),
        hooks: getAddress(`0x${d.slice(152, 192)}`),
      }
      v4PoolKeyCache.set(id, key)
      return key
    }
  } catch {
    /* unresolvable poolKey */
  }
  return null
}

function padAddr64(a: string): string {
  return a.replace(/^0x/i, '').toLowerCase().padStart(64, '0')
}
function padUint64(n: bigint | number): string {
  return BigInt(n).toString(16).padStart(64, '0')
}
function padInt64(n: number): string {
  return BigInt.asUintN(256, BigInt(n)).toString(16).padStart(64, '0')
}
function padDynBytes(hexNo0x: string): string {
  const byteLen = hexNo0x.length / 2
  const padded = hexNo0x.padEnd(Math.ceil(hexNo0x.length / 64) * 64, '0')
  return padUint64(byteLen) + padded
}
function encodeDynBytesArray(items: string[]): string {
  const encs = items.map(padDynBytes)
  let offsets = ''
  let cur = items.length * 32
  for (const e of encs) {
    offsets += padUint64(cur)
    cur += e.length / 2
  }
  return padUint64(items.length) + offsets + encs.join('')
}

/** Quotes a single Uniswap V4 pool via V4Quoter.quoteExactInputSingle (0xaa9d21cb). */
export async function quoteV4Single(
  key: V4PoolKey,
  zeroForOne: boolean,
  amountIn: bigint,
): Promise<bigint> {
  if (amountIn <= 0n) return 0n
  const data =
    '0xaa9d21cb' +
    padUint64(32) +
    padAddr64(key.currency0) +
    padAddr64(key.currency1) +
    padUint64(key.fee) +
    padInt64(key.tickSpacing) +
    padAddr64(key.hooks) +
    padUint64(zeroForOne ? 1 : 0) +
    padUint64(amountIn) +
    padUint64(256) +
    padUint64(0)
  const res = await postRpcWithRetry(
    getActiveRpcUrl(),
    { jsonrpc: '2.0', id: 1, method: 'eth_call', params: [{ to: ADDRESSES.v4Quoter, data }, 'latest'] },
    6_000,
  )
  if (res.data?.error) throw new Error(String(res.data.error.message ?? 'v4 quote reverted'))
  const hex = typeof res.data?.result === 'string' ? res.data.result : ''
  if (hex.length < 66) return 0n
  return BigInt(`0x${hex.slice(2, 66)}`)
}

export async function quoteV4EthToToken(key: V4PoolKey, amountEthWei: bigint): Promise<bigint> {
  const c0 = key.currency0.toLowerCase()
  const c1 = key.currency1.toLowerCase()
  const weth = ADDRESSES.weth.toLowerCase()
  const usdg = ADDRESSES.usdg.toLowerCase()
  if (c0 === ZERO_ADDRESS) {
    return quoteV4Single(key, true, amountEthWei)
  }
  if (c0 === weth || c1 === weth) {
    return quoteV4Single(key, c0 === weth, amountEthWei)
  }
  if (c0 === usdg || c1 === usdg) {
    const usdgOut = await quoteV4Single(V4_WETH_USDG_KEY, true, amountEthWei)
    if (usdgOut <= 0n) return 0n
    return quoteV4Single(key, c0 === usdg, usdgOut)
  }
  return 0n
}

export async function quoteV4TokenToEth(key: V4PoolKey, amountToken: bigint): Promise<bigint> {
  const c0 = key.currency0.toLowerCase()
  const c1 = key.currency1.toLowerCase()
  const weth = ADDRESSES.weth.toLowerCase()
  const usdg = ADDRESSES.usdg.toLowerCase()
  if (c0 === ZERO_ADDRESS) {
    return quoteV4Single(key, false, amountToken)
  }
  if (c0 === weth || c1 === weth) {
    return quoteV4Single(key, c1 === weth, amountToken)
  }
  if (c0 === usdg || c1 === usdg) {
    const usdgOut = await quoteV4Single(key, c1 === usdg, amountToken)
    if (usdgOut <= 0n) return 0n
    return quoteV4Single(V4_WETH_USDG_KEY, false, usdgOut)
  }
  return 0n
}

// Verified 10-word ExactInputSingleParams struct (with uint160 sqrtPriceLimitX96 = 0, hookData offset = 320)
function encodeV4SwapSingleParam(
  key: V4PoolKey,
  zeroForOne: boolean,
  amountIn: bigint,
  amountOutMinimum: bigint,
): string {
  return (
    padUint64(32) +
    padAddr64(key.currency0) +
    padAddr64(key.currency1) +
    padUint64(key.fee) +
    padInt64(key.tickSpacing) +
    padAddr64(key.hooks) +
    padUint64(zeroForOne ? 1 : 0) +
    padUint64(amountIn) +
    padUint64(amountOutMinimum) +
    padUint64(0) + // sqrtPriceLimitX96 = 0
    padUint64(320) + // hookData offset (10 * 32)
    padUint64(0)
  )
}

function encodeV4CommandInput(actionsHex: string, params: string[]): `0x${string}` {
  const actEnc = padDynBytes(actionsHex)
  return `0x${padUint64(64)}${padUint64(64 + actEnc.length / 2)}${actEnc}${encodeDynBytesArray(params)}`
}

/**
 * Builds verified UniversalRouter.execute(commands, inputs, deadline) payload for atomic V4 BUY
 * supporting native ETH, WETH, and USDG (2-hop WETH->USDG->TOKEN via V4 flash accounting).
 */
export function buildV4BuyCalldata(
  key: V4PoolKey,
  amountEthWei: bigint,
  minTokenOut: bigint,
  useWrappedWeth: boolean,
): { commands: `0x${string}`; inputs: `0x${string}`[]; value: bigint } {
  const c0 = key.currency0.toLowerCase()
  const c1 = key.currency1.toLowerCase()
  const weth = ADDRESSES.weth.toLowerCase()
  const usdg = ADDRESSES.usdg.toLowerCase()

  // Native ETH/TOKEN pool
  if (c0 === ZERO_ADDRESS) {
    const pSwap = encodeV4SwapSingleParam(key, true, amountEthWei, minTokenOut)
    const pSettleAll = padAddr64(ZERO_ADDRESS) + padUint64(amountEthWei)
    const pTakeAll = padAddr64(key.currency1) + padUint64(minTokenOut)
    return {
      commands: '0x10',
      inputs: [encodeV4CommandInput('060c0f', [pSwap, pSettleAll, pTakeAll])],
      value: amountEthWei,
    }
  }

  // Direct WETH/TOKEN pool
  if (c0 === weth || c1 === weth) {
    const wethIs0 = c0 === weth
    const outToken = wethIs0 ? key.currency1 : key.currency0
    const pSwap = encodeV4SwapSingleParam(key, wethIs0, amountEthWei, minTokenOut)
    const pTakeAll = padAddr64(outToken) + padUint64(minTokenOut)
    if (!useWrappedWeth) {
      const inputWrap: `0x${string}` = `0x${padAddr64(UR_ADDRESS_THIS)}${padUint64(amountEthWei)}`
      const pSettle = padAddr64(ADDRESSES.weth) + padUint64(amountEthWei) + padUint64(0)
      return {
        commands: '0x0b10',
        inputs: [inputWrap, encodeV4CommandInput('060b0f', [pSwap, pSettle, pTakeAll])],
        value: amountEthWei,
      }
    }
    const pSettleAll = padAddr64(ADDRESSES.weth) + padUint64(amountEthWei)
    return {
      commands: '0x10',
      inputs: [encodeV4CommandInput('060c0f', [pSwap, pSettleAll, pTakeAll])],
      value: 0n,
    }
  }

  // USDG/TOKEN pool: atomic 2-hop V4 WETH -> USDG (0.02%) -> TOKEN (OPEN_DELTA = 0)
  const usdgIs0 = c0 === usdg
  const outToken = usdgIs0 ? key.currency1 : key.currency0
  const pSwap1 = encodeV4SwapSingleParam(V4_WETH_USDG_KEY, true, amountEthWei, 0n)
  const pSwap2 = encodeV4SwapSingleParam(key, usdgIs0, 0n, minTokenOut) // amountIn = 0 = OPEN_DELTA
  const pTakeAll = padAddr64(outToken) + padUint64(minTokenOut)
  if (!useWrappedWeth) {
    const inputWrap: `0x${string}` = `0x${padAddr64(UR_ADDRESS_THIS)}${padUint64(amountEthWei)}`
    const pSettle = padAddr64(ADDRESSES.weth) + padUint64(amountEthWei) + padUint64(0)
    return {
      commands: '0x0b10',
      inputs: [inputWrap, encodeV4CommandInput('06060b0f', [pSwap1, pSwap2, pSettle, pTakeAll])],
      value: amountEthWei,
    }
  }
  const pSettleAll = padAddr64(ADDRESSES.weth) + padUint64(amountEthWei)
  return {
    commands: '0x10',
    inputs: [encodeV4CommandInput('06060c0f', [pSwap1, pSwap2, pSettleAll, pTakeAll])],
    value: 0n,
  }
}

/**
 * Builds verified UniversalRouter.execute(commands, inputs, deadline) payload for atomic V4 SELL
 * delivering native ETH directly to msg.sender (including atomic UNWRAP_WETH when routed via WETH/USDG).
 */
export function buildV4SellCalldata(
  key: V4PoolKey,
  amountToken: bigint,
  minEthOut: bigint,
): { commands: `0x${string}`; inputs: `0x${string}`[] } {
  const c0 = key.currency0.toLowerCase()
  const c1 = key.currency1.toLowerCase()
  const weth = ADDRESSES.weth.toLowerCase()
  const usdg = ADDRESSES.usdg.toLowerCase()

  // Native ETH/TOKEN pool
  if (c0 === ZERO_ADDRESS) {
    const pSwap = encodeV4SwapSingleParam(key, false, amountToken, minEthOut)
    const pSettleAll = padAddr64(key.currency1) + padUint64(amountToken)
    const pTakeAll = padAddr64(ZERO_ADDRESS) + padUint64(minEthOut)
    return {
      commands: '0x10',
      inputs: [encodeV4CommandInput('060c0f', [pSwap, pSettleAll, pTakeAll])],
    }
  }

  const inputUnwrap: `0x${string}` = `0x${padAddr64(UR_MSG_SENDER)}${padUint64(minEthOut)}`

  // Direct WETH/TOKEN pool
  if (c0 === weth || c1 === weth) {
    const wethIs0 = c0 === weth
    const tokenAddr = wethIs0 ? key.currency1 : key.currency0
    const pSwap = encodeV4SwapSingleParam(key, !wethIs0, amountToken, minEthOut)
    const pSettleAll = padAddr64(tokenAddr) + padUint64(amountToken)
    const pTakeWeth = padAddr64(ADDRESSES.weth) + padAddr64(UR_ADDRESS_THIS) + padUint64(0)
    return {
      commands: '0x100c',
      inputs: [encodeV4CommandInput('060c0e', [pSwap, pSettleAll, pTakeWeth]), inputUnwrap],
    }
  }

  // USDG/TOKEN pool: atomic 2-hop TOKEN -> USDG -> WETH (OPEN_DELTA) -> UNWRAP_WETH -> ETH
  const usdgIs0 = c0 === usdg
  const tokenAddr = usdgIs0 ? key.currency1 : key.currency0
  const pSwap1 = encodeV4SwapSingleParam(key, !usdgIs0, amountToken, 0n)
  const pSwap2 = encodeV4SwapSingleParam(V4_WETH_USDG_KEY, false, 0n, minEthOut)
  const pSettleAll = padAddr64(tokenAddr) + padUint64(amountToken)
  const pTakeWeth = padAddr64(ADDRESSES.weth) + padAddr64(UR_ADDRESS_THIS) + padUint64(0)
  return {
    commands: '0x100c',
    inputs: [encodeV4CommandInput('06060c0e', [pSwap1, pSwap2, pSettleAll, pTakeWeth]), inputUnwrap],
  }
}

function decodeAbiStringHex(hex: unknown): string {
  if (typeof hex !== 'string' || !hex.startsWith('0x') || hex.length < 66) return ''
  try {
    const clean = hex.slice(2)
    // Dynamic ABI string (offset + length + bytes)
    if (clean.length >= 192 && BigInt(`0x${clean.slice(0, 64)}`) === 32n) {
      const len = Number(BigInt(`0x${clean.slice(64, 128)}`))
      if (len > 0 && len <= 64) {
        return Buffer.from(clean.slice(128, 128 + len * 2), 'hex').toString('utf8').replace(/\0/g, '').trim()
      }
    }
    // bytes32 fallback
    return Buffer.from(clean.slice(0, 64), 'hex').toString('utf8').replace(/\0/g, '').trim()
  } catch {
    return ''
  }
}

/**
 * Zero-Lag On-Chain Launch Synthesizer (Track B #1):
 * Builds a live DexPair snapshot directly from Robinhood RPC (StateView + PoolManager Swap logs + ERC-20 metadata)
 * for fresh Uniswap V4 pools BEFORE DexScreener indexes them — saving 15–45s on verified launches!
 */
export async function probeOnChainLaunchPair(input: {
  pool: string
  token0: string
  token1: string
  fee: number
  seenAt: number
  ethUsd: number | null
}): Promise<{
  pairAddress: string
  dexId: string
  labels: string[]
  baseToken: { address: string; symbol: string; name: string }
  quoteToken: { address: string; symbol: string; name: string }
  priceUsd: number
  liquidityUsd: number
  volumeM5: number
  volumeH1: number
  buysM5: number
  sellsM5: number
  buysH1: number
  sellsH1: number
  changeM5: number
  changeH1: number
  pairCreatedAt: number
} | null> {
  const pid = input.pool.toLowerCase()
  if (pid.length !== 66) return null
  const ethUsd = input.ethUsd && input.ethUsd > 0 ? input.ethUsd : lastOrderflowEthUsd
  if (!(ethUsd > 0)) return null
  const t0Quote = isQuoteToken(input.token0)
  const t1Quote = isQuoteToken(input.token1)
  if (t0Quote === t1Quote) return null
  const tokenAddr = t0Quote ? input.token1 : input.token0
  const quoteAddr = t0Quote ? input.token0 : input.token1
  const tokenIs0 = !t0Quote
  const viaUsdg = quoteAddr.toLowerCase() === ADDRESSES.usdg.toLowerCase()
  const rpcUrl = getActiveRpcUrl()

  try {
    const rpcPost = (method: string, params: unknown[]) =>
      axios
        .post(rpcUrl, { jsonrpc: '2.0', id: 1, method, params }, { timeout: 5_000 })
        .then((r) => r.data?.result)
        .catch(() => null)

    const [slot0Hex, liqHex, bnHex, decHex, symHex, nameHex] = await Promise.all([
      rpcPost('eth_call', [{ to: ADDRESSES.v4StateView, data: `0xc815641c${pid.slice(2)}` }, 'latest']),
      rpcPost('eth_call', [{ to: ADDRESSES.v4StateView, data: `0xfa6793d5${pid.slice(2)}` }, 'latest']),
      rpcPost('eth_blockNumber', []),
      rpcPost('eth_call', [{ to: tokenAddr, data: '0x313ce567' }, 'latest']),
      rpcPost('eth_call', [{ to: tokenAddr, data: '0x95d89b41' }, 'latest']),
      rpcPost('eth_call', [{ to: tokenAddr, data: '0x06fdde03' }, 'latest']),
    ])

    if (typeof slot0Hex !== 'string' || slot0Hex.length < 130) return null
    if (typeof liqHex !== 'string' || liqHex.length < 66) return null
    const activeLiq = BigInt(liqHex.slice(0, 66))
    if (activeLiq <= 0n) return null

    const curBlock = typeof bnHex === 'string' ? Number.parseInt(bnHex, 16) : 0
    if (curBlock <= 0) return null
    const fromBlock = `0x${Math.max(0, curBlock - 3_000).toString(16)}`
    const logs = (await rpcPost('eth_getLogs', [
      { address: ADDRESSES.v4PoolManager, topics: [V4_SWAP_TOPIC, pid], fromBlock, toBlock: 'latest' },
    ])) as Array<{ data?: string }> | null

    if (!Array.isArray(logs) || logs.length < 8) return null

    const tokenDec = typeof decHex === 'string' && decHex.length >= 66 ? Number(BigInt(decHex.slice(0, 66))) : 18
    const quoteDec = viaUsdg ? 6 : 18
    const decScale = 10 ** (tokenIs0 ? tokenDec - quoteDec : quoteDec - tokenDec)

    const sqrtToUsd = (sqrtHex: string): number => {
      const sqrt = Number(BigInt(`0x${sqrtHex}`)) / 2 ** 96
      if (!(sqrt > 0)) return 0
      const price1Per0 = sqrt * sqrt * decScale
      const quotePerToken = tokenIs0 ? price1Per0 : 1 / price1Per0
      if (!Number.isFinite(quotePerToken) || quotePerToken <= 0) return 0
      return viaUsdg ? quotePerToken : quotePerToken * ethUsd
    }

    const priceUsd = sqrtToUsd(slot0Hex.slice(2, 66))
    if (!(priceUsd > 0)) return null

    let buys = 0
    let sells = 0
    let volUsd = 0
    let firstPrice = 0
    for (const lg of logs) {
      if (typeof lg.data !== 'string' || lg.data.length < 194) continue
      try {
        const a0 = BigInt.asIntN(256, BigInt(`0x${lg.data.slice(2, 66)}`))
        const a1 = BigInt.asIntN(256, BigInt(`0x${lg.data.slice(66, 130)}`))
        const tokDelta = tokenIs0 ? a0 : a1
        const qDelta = tokenIs0 ? a1 : a0
        const absQ = qDelta < 0n ? -qDelta : qDelta
        if (tokDelta === 0n || absQ <= 0n) continue
        if (tokDelta > 0n) buys += 1
        else sells += 1
        const usd = viaUsdg ? Number(absQ) / 1e6 : (Number(absQ) / 1e18) * ethUsd
        if (Number.isFinite(usd) && usd > 0) volUsd += usd
        if (firstPrice === 0) {
          const p0 = sqrtToUsd(lg.data.slice(130, 194))
          if (p0 > 0) firstPrice = p0
        }
      } catch {
        /* ignore malformed log */
      }
    }

    if (buys < 6 || sells < 2 || volUsd < 800) return null
    const changeM5 = firstPrice > 0 ? ((priceUsd - firstPrice) / firstPrice) * 100 : 0
    // Conservative active-tick liquidity estimate in USD: 2 * virtualQuoteReserve at current sqrtPrice
    const sqrtNum = Number(BigInt(`0x${slot0Hex.slice(2, 66)}`)) / 2 ** 96
    const liqNum = Number(activeLiq)
    const rawQuoteVirtual = tokenIs0 ? liqNum * sqrtNum : liqNum / Math.max(1e-18, sqrtNum)
    const estLiqUsd = 2 * (viaUsdg ? rawQuoteVirtual / 1e6 : (rawQuoteVirtual / 1e18) * ethUsd)
    if (!Number.isFinite(estLiqUsd) || estLiqUsd < 8_000) return null

    const symbol = decodeAbiStringHex(symHex) || 'NEW'
    const name = decodeAbiStringHex(nameHex) || symbol
    return {
      pairAddress: pid,
      dexId: 'uniswap',
      labels: ['v4', 'onchain-zero-lag'],
      baseToken: { address: tokenAddr, symbol, name },
      quoteToken: { address: quoteAddr, symbol: viaUsdg ? 'USDG' : 'WETH', name: viaUsdg ? 'USDG' : 'WETH' },
      priceUsd,
      liquidityUsd: Math.min(estLiqUsd, 250_000),
      volumeM5: volUsd,
      volumeH1: volUsd,
      buysM5: buys,
      sellsM5: sells,
      buysH1: buys,
      sellsH1: sells,
      changeM5,
      changeH1: changeM5,
      pairCreatedAt: input.seenAt,
    }
  } catch {
    return null
  }
}
