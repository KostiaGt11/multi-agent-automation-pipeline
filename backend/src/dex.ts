import axios from 'axios'
import { ADDRESSES, getOnChainEthUsd } from './chain'

export interface DexPair {
  chainId: string
  dexId: string
  pairAddress: string
  baseToken: { address: string; name: string; symbol: string }
  quoteToken: { address: string; name: string; symbol: string }
  priceUsd: number
  priceNative: number
  liquidityUsd: number
  volumeM5: number
  volumeH1: number
  changeM5: number
  changeH1: number
  changeH24?: number
  buysM5: number
  sellsM5: number
  buysH1: number
  sellsH1: number
  pairCreatedAt: number | null
  labels: string[]
}

let backoffUntil = 0
let ethCache: { at: number; price: number | null } = { at: 0, price: null }

export function dexCoolingDown(): boolean {
  return Date.now() < backoffUntil
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function num(value: unknown): number {
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : Number.NaN
  return Number.isFinite(parsed) ? parsed : 0
}

function token(value: unknown): { address: string; name: string; symbol: string } | null {
  if (!isRecord(value)) return null
  const address = typeof value.address === 'string' ? value.address : ''
  if (!address) return null
  return {
    address,
    name: typeof value.name === 'string' ? value.name : '',
    symbol: typeof value.symbol === 'string' ? value.symbol : '',
  }
}

export function feeFromLabels(labels: string[]): number | null {
  for (const label of labels) {
    const text = label.toLowerCase().replace(/\s/g, '')
    if (text.includes('0.01')) return 100
    if (text.includes('0.05')) return 500
    if (text.includes('0.3')) return 3000
    if (text === '1%' || text.includes('1%')) return 10000
  }
  return null
}

export function normalizePair(raw: unknown): DexPair | null {
  if (!isRecord(raw)) return null
  const baseToken = token(raw.baseToken)
  const quoteToken = token(raw.quoteToken)
  const pairAddress = typeof raw.pairAddress === 'string' ? raw.pairAddress : ''
  if (!baseToken || !quoteToken || !pairAddress) return null
  const txns = isRecord(raw.txns) ? raw.txns : {}
  const m5 = isRecord(txns.m5) ? txns.m5 : {}
  const h1 = isRecord(txns.h1) ? txns.h1 : {}
  const volume = isRecord(raw.volume) ? raw.volume : {}
  const priceChange = isRecord(raw.priceChange) ? raw.priceChange : {}
  const liquidity = isRecord(raw.liquidity) ? raw.liquidity : {}
  const labels = Array.isArray(raw.labels) ? raw.labels.filter((item): item is string => typeof item === 'string') : []
  const created = raw.pairCreatedAt
  return {
    chainId: typeof raw.chainId === 'string' ? raw.chainId : '',
    dexId: typeof raw.dexId === 'string' ? raw.dexId : '',
    pairAddress,
    baseToken,
    quoteToken,
    priceUsd: num(raw.priceUsd),
    priceNative: num(raw.priceNative),
    liquidityUsd: num(liquidity.usd),
    volumeM5: num(volume.m5),
    volumeH1: num(volume.h1),
    changeM5: num(priceChange.m5),
    changeH1: num(priceChange.h1),
    changeH24: num(priceChange.h24),
    buysM5: num(m5.buys),
    sellsM5: num(m5.sells),
    buysH1: num(h1.buys),
    sellsH1: num(h1.sells),
    pairCreatedAt: typeof created === 'number' && created > 0 ? created : null,
    labels,
  }
}

function noteRateLimit(error: unknown): void {
  if (axios.isAxiosError(error) && error.response?.status === 429) {
    backoffUntil = Date.now() + 20_000
  }
}

async function getJson(url: string): Promise<unknown> {
  try {
    const response = await axios.get(url, {
      timeout: 10_000,
      headers: { accept: 'application/json' },
    })
    return response.data
  } catch (error) {
    noteRateLimit(error)
    throw error
  }
}

export async function searchPairs(query: string): Promise<DexPair[]> {
  const data = await getJson(`https://api.dexscreener.com/latest/dex/search?q=${encodeURIComponent(query)}`)
  const pairs = isRecord(data) && Array.isArray(data.pairs) ? data.pairs : []
  return pairs
    .map(normalizePair)
    .filter((pair): pair is DexPair => pair !== null && pair.chainId === 'robinhood')
}

export async function getPair(pairAddress: string): Promise<DexPair | null> {
  const data = await getJson(`https://api.dexscreener.com/latest/dex/pairs/robinhood/${pairAddress}`)
  const raw = isRecord(data) && Array.isArray(data.pairs) ? data.pairs[0] : null
  const pair = raw ? normalizePair(raw) : null
  if (!pair || pair.chainId !== 'robinhood') return null
  return pair
}

export async function getTokenPairs(token: string): Promise<DexPair[]> {
  const data = await getJson(`https://api.dexscreener.com/token-pairs/v1/robinhood/${token}`)
  const list = Array.isArray(data) ? data : isRecord(data) && Array.isArray(data.pairs) ? data.pairs : []
  return list
    .map(normalizePair)
    .filter((pair): pair is DexPair => pair !== null && pair.chainId === 'robinhood')
}

export async function getTokensBatch(tokens: string[]): Promise<DexPair[]> {
  const unique = [...new Set(tokens.map((t) => t.trim()).filter((t) => /^0x[0-9a-fA-F]{40}$/.test(t)))]
  if (unique.length === 0) return []
  const chunks: string[][] = []
  for (let i = 0; i < unique.length; i += 30) {
    chunks.push(unique.slice(i, i + 30))
  }
  const results = await Promise.all(
    chunks.map(async (chunk) => {
      try {
        const data = await getJson(`https://api.dexscreener.com/tokens/v1/robinhood/${chunk.join(',')}`)
        const list = Array.isArray(data) ? data : isRecord(data) && Array.isArray(data.pairs) ? data.pairs : []
        return list
          .map(normalizePair)
          .filter((pair): pair is DexPair => pair !== null && pair.chainId === 'robinhood')
      } catch {
        return [] as DexPair[]
      }
    }),
  )
  return results.flat()
}

let discoveryCache: { at: number; tokens: string[] } = { at: 0, tokens: [] }
let geckoRadarCache: { at: number; tokens: string[] } = { at: 0, tokens: [] }
let blockscoutCache: { at: number; tokens: string[] } = { at: 0, tokens: [] }

/**
 * GeckoTerminal Robinhood Chain Discovery Radar (45s cache, zero Cloudflare, zero RPC CU):
 * Fetches /networks/robinhood/trending_pools and /new_pools to surface awakening V4 tokens
 * that DexScreener's ETH/USDG-saturated WETH endpoint misses. Strictly discovery-only (never overrides prices).
 */
export async function getGeckoTerminalRadarTokens(): Promise<string[]> {
  if (Date.now() - geckoRadarCache.at < 45_000) return geckoRadarCache.tokens
  const urls = [
    'https://api.geckoterminal.com/api/v2/networks/robinhood/trending_pools?page=1',
    'https://api.geckoterminal.com/api/v2/networks/robinhood/new_pools?page=1',
  ]
  const found = new Set<string>()
  const wethLower = ADDRESSES.weth.toLowerCase()
  const usdgLower = ADDRESSES.usdg.toLowerCase()
  const responses = await Promise.all(
    urls.map((url) =>
      axios
        .get(url, { timeout: 4_500, headers: { accept: 'application/json' } })
        .then((r) => r.data)
        .catch(() => null),
    ),
  )
  for (const body of responses) {
    const list = isRecord(body) && Array.isArray(body.data) ? body.data : []
    for (const item of list) {
      if (!isRecord(item)) continue
      const attrs = isRecord(item.attributes) ? item.attributes : null
      const poolAddr = typeof attrs?.address === 'string' ? attrs.address.trim() : ''
      // Focus radar priority on 66-char Uniswap V4 pools (plus any active tradable-band token)
      const rels = isRecord(item.relationships) ? item.relationships : null
      for (const sideKey of ['base_token', 'quote_token'] as const) {
        const relObj = rels && isRecord(rels[sideKey]) ? rels[sideKey] : null
        const relData = relObj && isRecord(relObj.data) ? relObj.data : null
        const rawId = typeof relData?.id === 'string' ? relData.id.trim() : ''
        const addr = rawId.startsWith('robinhood_') ? rawId.slice('robinhood_'.length) : ''
        if (!/^0x[0-9a-fA-F]{40}$/.test(addr)) continue
        const low = addr.toLowerCase()
        if (low === wethLower || low === usdgLower || low === '0x0000000000000000000000000000000000000000') continue
        if (poolAddr.length === 66 || found.size < 40) {
          found.add(addr)
        }
      }
    }
  }
  const tokens = [...found]
  geckoRadarCache = { at: Date.now(), tokens }
  return tokens
}

let geckoFallbackPairsCache: { at: number; pairs: DexPair[] } = { at: 0, pairs: [] }

/**
 * GeckoTerminal Robinhood Chain Outage Fallback (20s cache):
 * Invoked ONLY when DexScreener returns 0 pairs across all queries (e.g. 2h39m outage window).
 * Strictly filters to supported Uniswap V4 / V3 DEXes and drops $0/null-liquidity pools.
 */
export async function getGeckoTerminalFallbackPairs(): Promise<DexPair[]> {
  if (Date.now() - geckoFallbackPairsCache.at < 20_000) return geckoFallbackPairsCache.pairs
  const urls = [
    'https://api.geckoterminal.com/api/v2/networks/robinhood/trending_pools?page=1&include=base_token,quote_token',
    'https://api.geckoterminal.com/api/v2/networks/robinhood/new_pools?page=1&include=base_token,quote_token',
  ]
  const allowedDexes = new Set(['uniswap-v4-robinhood', 'pons-v3', 'uniswap-v3-robinhood'])
  const responses = await Promise.all(
    urls.map((url) =>
      axios
        .get(url, { timeout: 5_000, headers: { accept: 'application/json' } })
        .then((r) => r.data)
        .catch(() => null),
    ),
  )
  const byPair = new Map<string, DexPair>()
  for (const body of responses) {
    if (!isRecord(body)) continue
    const tokenMap = new Map<string, { address: string; name: string; symbol: string }>()
    const included = Array.isArray(body.included) ? body.included : []
    for (const inc of included) {
      if (!isRecord(inc) || inc.type !== 'token') continue
      const id = typeof inc.id === 'string' ? inc.id : ''
      const attrs = isRecord(inc.attributes) ? inc.attributes : null
      const address = typeof attrs?.address === 'string' ? attrs.address.trim() : ''
      if (!id || !/^0x[0-9a-fA-F]{40}$/.test(address)) continue
      tokenMap.set(id, {
        address,
        name: typeof attrs?.name === 'string' ? attrs.name : '',
        symbol: typeof attrs?.symbol === 'string' ? attrs.symbol : '',
      })
    }
    const list = Array.isArray(body.data) ? body.data : []
    for (const item of list) {
      if (!isRecord(item)) continue
      const attrs = isRecord(item.attributes) ? item.attributes : null
      const rels = isRecord(item.relationships) ? item.relationships : null
      if (!attrs || !rels) continue
      const dexObj = isRecord(rels.dex) && isRecord(rels.dex.data) ? rels.dex.data : null
      const dexIdRaw = typeof dexObj?.id === 'string' ? dexObj.id : ''
      if (!allowedDexes.has(dexIdRaw)) continue
      const poolAddr = typeof attrs.address === 'string' ? attrs.address.trim() : ''
      if (poolAddr.length !== 42 && poolAddr.length !== 66) continue
      const priceUsd = num(attrs.base_token_price_usd)
      const liquidityUsd = num(attrs.reserve_in_usd)
      if (!(priceUsd > 0) || !(liquidityUsd > 0)) continue
      const baseRef = isRecord(rels.base_token) && isRecord(rels.base_token.data) ? rels.base_token.data : null
      const quoteRef = isRecord(rels.quote_token) && isRecord(rels.quote_token.data) ? rels.quote_token.data : null
      const baseTok = typeof baseRef?.id === 'string' ? tokenMap.get(baseRef.id) : undefined
      const quoteTok = typeof quoteRef?.id === 'string' ? tokenMap.get(quoteRef.id) : undefined
      if (!baseTok || !quoteTok) continue
      const vol = isRecord(attrs.volume_usd) ? attrs.volume_usd : {}
      const chg = isRecord(attrs.price_change_percentage) ? attrs.price_change_percentage : {}
      const txns = isRecord(attrs.transactions) ? attrs.transactions : {}
      const txM5 = isRecord(txns.m5) ? txns.m5 : {}
      const txH1 = isRecord(txns.h1) ? txns.h1 : {}
      const createdStr = typeof attrs.pool_created_at === 'string' ? attrs.pool_created_at : ''
      const createdMs = createdStr ? Date.parse(createdStr) : Number.NaN
      const labels: string[] = [poolAddr.length === 66 ? 'v4' : 'v3']
      const poolName = typeof attrs.name === 'string' ? attrs.name : ''
      const feeMatch = poolName.match(/\b(0\.01|0\.05|0\.3|1)%\s*$/)
      if (feeMatch) labels.push(`${feeMatch[1]}%`)
      const key = poolAddr.toLowerCase()
      const pair: DexPair = {
        chainId: 'robinhood',
        dexId: 'uniswap',
        pairAddress: poolAddr,
        baseToken: baseTok,
        quoteToken: quoteTok,
        priceUsd,
        priceNative: num(attrs.base_token_price_native_currency),
        liquidityUsd,
        volumeM5: num(vol.m5),
        volumeH1: num(vol.h1),
        changeM5: num(chg.m5),
        changeH1: num(chg.h1),
        changeH24: num(chg.h24),
        buysM5: num(txM5.buys),
        sellsM5: num(txM5.sells),
        buysH1: num(txH1.buys),
        sellsH1: num(txH1.sells),
        pairCreatedAt: Number.isFinite(createdMs) && createdMs > 0 ? createdMs : null,
        labels,
      }
      const prev = byPair.get(key)
      if (!prev || pair.liquidityUsd >= prev.liquidityUsd) byPair.set(key, pair)
    }
  }
  const pairs = [...byPair.values()]
  geckoFallbackPairsCache = { at: Date.now(), pairs }
  return pairs
}

export async function getChainBoostsAndProfiles(): Promise<string[]> {
  if (Date.now() - discoveryCache.at < 45_000) return discoveryCache.tokens
  const urls = [
    'https://api.dexscreener.com/token-profiles/latest/v1',
    'https://api.dexscreener.com/token-boosts/latest/v1',
    'https://api.dexscreener.com/token-boosts/top/v1',
  ]
  const found = new Set<string>()
  const responses = await Promise.all(urls.map((url) => getJson(url).catch(() => null)))
  for (const data of responses) {
    if (!Array.isArray(data)) continue
    for (const item of data) {
      if (!isRecord(item)) continue
      if (item.chainId !== 'robinhood') continue
      const addr = typeof item.tokenAddress === 'string' ? item.tokenAddress.trim() : ''
      if (/^0x[0-9a-fA-F]{40}$/.test(addr)) found.add(addr)
    }
  }
  const tokens = [...found]
  discoveryCache = { at: Date.now(), tokens }
  return tokens
}

export async function getBlockscoutTopTokens(): Promise<string[]> {
  // Blockscout API is gated behind Cloudflare JS challenge; return empty immediately to avoid wasted latency
  return []
}

export function ethUsdFromPair(pair: DexPair): number | null {
  const weth = ADDRESSES.weth.toLowerCase()
  if (pair.baseToken.address.toLowerCase() === weth && pair.priceUsd > 0) return pair.priceUsd
  if (pair.quoteToken.address.toLowerCase() === weth && pair.priceUsd > 0 && pair.priceNative > 0) {
    return pair.priceUsd / pair.priceNative
  }
  return null
}

export async function getEthUsd(): Promise<number | null> {
  if (Date.now() - ethCache.at < 30_000 && ethCache.price) return ethCache.price
  // 1. Primary: real-time on-chain WETH/USDG spot quote via Alchemy RPC QuoterV2
  const onChain = await getOnChainEthUsd().catch(() => null)
  if (onChain && onChain > 0) {
    ethCache = { at: Date.now(), price: onChain }
    return onChain
  }
  // 2. Fallback: DexScreener WETH pairs
  try {
    const pairs = await getTokenPairs(ADDRESSES.weth)
    let best: number | null = null
    let bestLiq = -1
    for (const pair of pairs) {
      const price = ethUsdFromPair(pair)
      if (price && pair.liquidityUsd > bestLiq) {
        best = price
        bestLiq = pair.liquidityUsd
      }
    }
    ethCache = { at: Date.now(), price: best }
    return best
  } catch {
    ethCache = { at: Date.now(), price: ethCache.price }
    return ethCache.price
  }
}
