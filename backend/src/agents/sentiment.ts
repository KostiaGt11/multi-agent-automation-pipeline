import axios from 'axios'
import { getConfig } from '../config'
import { shortError } from '../format'
import type { DiscoveredKol, SentimentRecord, SentimentVerdict } from '../types'

export const DEFAULT_KOLS: string[] = [
  'hooddotfun',
  'RobinhoodApp',
  'dexscreener',
  'DefiLlama',
  'bubblemaps',
  'ZachXBT',
  'PeckShieldAlert',
  'CertiKAlert',
  'ScamSniffer',
  'SlowMist_Team',
  'lookonchain',
  'Arkham',
  'SpotOnChain',
  'nansen_ai',
]

const sentimentCache = new Map<string, SentimentRecord>()
const MAX_DAILY_XAI_CALLS = 30
let xaiDailyDay = ''
let xaiDailyCount = 0

function consumeXaiBudget(force = false): boolean {
  const today = new Date().toISOString().slice(0, 10)
  if (xaiDailyDay !== today) {
    xaiDailyDay = today
    xaiDailyCount = 0
  }
  if (!force && xaiDailyCount >= MAX_DAILY_XAI_CALLS) return false
  xaiDailyCount += 1
  return true
}

/** Zero-latency (<1ms) cached X.com sentiment lookup for HFT entry pipeline. */
export function getCachedTokenSentiment(token: string): SentimentRecord | null {
  const cfg = getConfig()
  const ttlMs = cfg.xSentimentCacheMin * 60 * 1000
  const cached = sentimentCache.get(token.toLowerCase())
  if (cached && Date.now() - cached.checkedAt < ttlMs) {
    return { ...cached, cached: true }
  }
  return null
}

export function normalizeHandle(raw: string): string | null {
  const cleaned = raw.trim().replace(/^@+/, '').replace(/[^A-Za-z0-9_]/g, '')
  if (cleaned.length < 1 || cleaned.length > 20) return null
  return cleaned
}

function isoDaysAgo(days: number): string {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)
}

function extractResponseTextAndUrls(data: unknown): { text: string; urls: string[] } {
  const urls = new Set<string>()
  const chunks: string[] = []
  if (!data || typeof data !== 'object') return { text: '', urls: [] }
  const obj = data as Record<string, unknown>

  if (typeof obj.output_text === 'string' && obj.output_text.trim()) {
    chunks.push(obj.output_text)
  }

  if (Array.isArray(obj.output)) {
    for (const item of obj.output) {
      if (!item || typeof item !== 'object') continue
      const rec = item as Record<string, unknown>
      if (rec.type === 'message' && Array.isArray(rec.content)) {
        for (const block of rec.content) {
          if (!block || typeof block !== 'object') continue
          const b = block as Record<string, unknown>
          if (typeof b.text === 'string' && b.text.trim()) {
            chunks.push(b.text)
          }
          if (Array.isArray(b.annotations)) {
            for (const ann of b.annotations) {
              if (!ann || typeof ann !== 'object') continue
              const u = (ann as Record<string, unknown>).url
              if (typeof u === 'string' && /^https?:\/\/(x|twitter)\.com\//i.test(u)) {
                urls.add(u)
              }
            }
          }
        }
      }
    }
  }

  const text = chunks.join('\n').trim()
  const inlineUrls = text.match(/https?:\/\/(?:x|twitter)\.com\/[^\s)"'\]]+/gi) ?? []
  for (const u of inlineUrls) urls.add(u)

  return { text, urls: [...urls].slice(0, 6) }
}

function parseJsonObject<T>(raw: string): T | null {
  const cleaned = raw.replace(/```json\s*/gi, '').replace(/```\s*/g, '').trim()
  const start = cleaned.indexOf('{')
  const end = cleaned.lastIndexOf('}')
  if (start === -1 || end <= start) return null
  try {
    return JSON.parse(cleaned.slice(start, end + 1)) as T
  } catch {
    return null
  }
}

async function callXaiXSearch(params: {
  system: string
  prompt: string
  fromDate: string
  allowedHandles?: string[]
}): Promise<{ text: string; urls: string[] }> {
  const cfg = getConfig()
  if (!cfg.xaiApiKey) throw new Error('XAI_API_KEY is not configured')

  const xSearchTool: Record<string, unknown> = {
    type: 'x_search',
    from_date: params.fromDate,
  }
  if (params.allowedHandles && params.allowedHandles.length > 0) {
    xSearchTool.allowed_x_handles = params.allowedHandles.slice(0, 10)
  }

  const response = await axios.post(
    'https://api.x.ai/v1/responses',
    {
      model: cfg.xaiModel || 'grok-4-fast',
      input: [
        { role: 'system', content: params.system },
        { role: 'user', content: params.prompt },
      ],
      tools: [xSearchTool],
      store: false,
    },
    {
      timeout: 28_000,
      headers: {
        Authorization: `Bearer ${cfg.xaiApiKey}`,
        'Content-Type': 'application/json',
      },
    },
  )

  return extractResponseTextAndUrls(response.data)
}

function clampScore(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(v)
  if (!Number.isFinite(n)) return 0
  return Math.max(-100, Math.min(100, Math.round(n)))
}

function sanitizeVerdict(v: unknown): SentimentVerdict {
  const upper = String(v ?? '').toUpperCase().trim()
  if (
    upper === 'BULLISH' ||
    upper === 'NEUTRAL' ||
    upper === 'BEARISH' ||
    upper === 'RED_FLAG' ||
    upper === 'SILENT'
  ) {
    return upper
  }
  return 'NEUTRAL'
}

/**
 * Evaluates live X.com (Twitter) sentiment for a candidate token by exact contract address (CA)
 * and Robinhood Chain ticker context. Cached for `xSentimentCacheMin` minutes to keep API spend minimal.
 */
export async function checkTokenSentiment(
  input: { token: string; symbol: string; name?: string },
  kols: string[],
  options?: { force?: boolean },
): Promise<SentimentRecord> {
  const cfg = getConfig()
  const now = Date.now()
  const key = input.token.toLowerCase()

  if (!cfg.xaiApiKey || !cfg.xSentimentEnabled) {
    return {
      token: input.token,
      symbol: input.symbol,
      verdict: 'DISABLED',
      score: 0,
      kolMentions: [],
      redFlags: [],
      summary: 'Add XAI_API_KEY in backend/.env to enable live X.com sentiment',
      postUrls: [],
      checkedAt: now,
    }
  }

  const ttlMs = cfg.xSentimentCacheMin * 60 * 1000
  const cached = sentimentCache.get(key)
  if (!options?.force && cached && now - cached.checkedAt < ttlMs) {
    return { ...cached, cached: true }
  }
  if (!consumeXaiBudget(Boolean(options?.force))) {
    return {
      token: input.token,
      symbol: input.symbol,
      verdict: 'SILENT',
      score: 0,
      kolMentions: [],
      redFlags: [],
      summary: `Дневной лимит x.ai (${MAX_DAILY_XAI_CALLS} запросов/день) достигнут — торговля без X-запросов`,
      postUrls: [],
      checkedAt: now,
    }
  }

  try {
    const kolSample = kols.slice(0, 25).map((h) => `@${h}`).join(', ')
    const { text, urls } = await callXaiXSearch({
      fromDate: isoDaysAgo(3),
      system:
        'You are a crypto on-chain security & X.com sentiment analyst for Robinhood Chain (EVM L2, Chain ID 4663). ' +
        'Search X.com strictly for posts matching the exact contract address OR the token ticker specifically on Robinhood Chain / hood.fun / dexscreener.com/robinhood. ' +
        'Ignore unrelated stock market or Solana/Base posts. Return ONLY valid JSON with keys: ' +
        '{"verdict":"BULLISH"|"NEUTRAL"|"BEARISH"|"RED_FLAG"|"SILENT","score":-100..100,"kolMentions":["@handle"],"redFlags":["short flag"],"summary":"concise 1-sentence summary in Russian"}. ' +
        'Use RED_FLAG ONLY when credible posts warn of rug pull, honeypot, dev dump, fake ticker, exploit, or insider bundle. Use SILENT if no relevant Robinhood Chain X posts exist.',
      prompt:
        `Analyze recent X.com posts for Robinhood Chain token $${input.symbol} (${input.name || input.symbol}), contract address: ${input.token}. ` +
        `Priority trusted KOL whitelist to highlight if mentioned: ${kolSample || 'none'}. ` +
        `Return strict JSON only.`,
    })

    const parsed = parseJsonObject<{
      verdict?: string
      score?: number
      kolMentions?: string[]
      redFlags?: string[]
      summary?: string
    }>(text)

    if (!parsed) {
      const fallback: SentimentRecord = {
        token: input.token,
        symbol: input.symbol,
        verdict: 'NEUTRAL',
        score: 0,
        kolMentions: [],
        redFlags: [],
        summary: text.slice(0, 140) || 'Нет структурированных данных из X.com',
        postUrls: urls,
        checkedAt: now,
      }
      sentimentCache.set(key, fallback)
      return fallback
    }

    const record: SentimentRecord = {
      token: input.token,
      symbol: input.symbol,
      verdict: sanitizeVerdict(parsed.verdict),
      score: clampScore(parsed.score),
      kolMentions: Array.isArray(parsed.kolMentions)
        ? parsed.kolMentions
            .map((h) => normalizeHandle(String(h)))
            .filter((h): h is string => h !== null)
            .slice(0, 8)
        : [],
      redFlags: Array.isArray(parsed.redFlags)
        ? parsed.redFlags.map((f) => String(f).trim()).filter(Boolean).slice(0, 5)
        : [],
      summary: String(parsed.summary || 'Нет значимых постов на X.com').trim().slice(0, 220),
      postUrls: urls,
      checkedAt: now,
    }

    sentimentCache.set(key, record)
    return record
  } catch (error) {
    // Fail open safely so a temporary API hiccup never stalls trading
    return {
      token: input.token,
      symbol: input.symbol,
      verdict: 'NEUTRAL',
      score: 0,
      kolMentions: [],
      redFlags: [],
      summary: `X search error: ${shortError(error)}`,
      postUrls: [],
      checkedAt: now,
    }
  }
}

/**
 * 1-click "Discover KOLs": uses Grok X Search to find real, active, high-signal non-bot accounts
 * posting early alpha and research on Robinhood Chain (4663) tokens.
 */
export async function discoverRobinhoodKols(
  activeSymbols: string[],
  existingKols: string[],
): Promise<DiscoveredKol[]> {
  const cfg = getConfig()
  if (!cfg.xaiApiKey) throw new Error('XAI_API_KEY is not configured in backend/.env')

  const existingSet = new Set(existingKols.map((h) => h.toLowerCase()))
  const sampleTickers = activeSymbols.slice(0, 8).map((s) => `$${s}`).join(', ')

  const { text } = await callXaiXSearch({
    fromDate: isoDaysAgo(14),
    system:
      'You are a Crypto Twitter researcher specializing in Robinhood Chain (EVM L2, Chain ID 4663) DEX tokens and hood.fun launches. ' +
      'Search X.com for #RobinhoodChain, hood.fun, dexscreener.com/robinhood, and early callers of Robinhood Chain memecoins/DeFi tokens. ' +
      'Exclude obvious spam bots and paid reply-guys. Return ONLY valid JSON: ' +
      '{"kols":[{"handle":"username_without_at","category":"ALPHA"|"ECOSYSTEM"|"SECURITY"|"WHALE","reason":"short 1-line reason in Russian"}]} with 6 to 10 real active accounts.',
    prompt:
      `Find 6-10 real active X.com accounts who post early token alpha, contract addresses (0x...), or on-chain analysis for Robinhood Chain (4663) tokens ` +
      `(recent active tickers: ${sampleTickers || '$AMC, $PONS, $TRLS'}). ` +
      `Skip these already-saved handles: ${existingKols.slice(0, 25).join(', ')}. Return strict JSON only.`,
  })

  const parsed = parseJsonObject<{ kols?: Array<{ handle?: string; category?: string; reason?: string }> }>(text)
  const list = Array.isArray(parsed?.kols) ? parsed.kols : []
  const seen = new Set<string>()
  const out: DiscoveredKol[] = []
  for (const item of list) {
    const handle = normalizeHandle(String(item?.handle ?? ''))
    if (!handle) continue
    const lower = handle.toLowerCase()
    if (seen.has(lower) || existingSet.has(lower)) continue
    seen.add(lower)
    out.push({
      handle,
      category: String(item?.category || 'ALPHA').toUpperCase().slice(0, 14),
      reason: String(item?.reason || 'Активный аккаунт по экосистеме Robinhood Chain').trim().slice(0, 140),
    })
  }
  return out.slice(0, 10)
}

/**
 * On-demand "KOL Radar": scans recent posts from the curated KOL whitelist for Robinhood Chain
 * 0x... contract addresses so the scanner can start tracking them immediately.
 */
export async function scanKolRadar(
  kols: string[],
): Promise<{ foundTokens: string[]; summary: string; postUrls: string[] }> {
  const cfg = getConfig()
  if (!cfg.xaiApiKey) throw new Error('XAI_API_KEY is not configured in backend/.env')
  if (kols.length === 0) {
    return { foundTokens: [], summary: 'Белый список KOLs пуст — добавь аккаунты или нажми Discover KOLs', postUrls: [] }
  }

  const targetHandles = kols.slice(0, 10)
  const { text, urls } = await callXaiXSearch({
    fromDate: isoDaysAgo(2),
    allowedHandles: targetHandles,
    system:
      'You monitor trusted Crypto Twitter KOLs for new Robinhood Chain (Chain ID 4663) token launches, contract addresses (0x...), and security warnings. ' +
      'Return ONLY valid JSON: {"contracts":["0x..."],"summary":"brief 1-2 sentence digest in Russian of what these KOLs posted about Robinhood Chain or DEX tokens recently"}.',
    prompt:
      `Check the latest posts from these accounts (${targetHandles.map((h) => `@${h}`).join(', ')}) for any EVM contract addresses (0x...) or notable Robinhood Chain token mentions/alerts. Return strict JSON only.`,
  })

  const parsed = parseJsonObject<{ contracts?: string[]; summary?: string }>(text)
  const contracts = new Set<string>()
  if (Array.isArray(parsed?.contracts)) {
    for (const c of parsed.contracts) {
      if (typeof c === 'string' && /^0x[0-9a-fA-F]{40}$/.test(c.trim())) {
        contracts.add(c.trim().toLowerCase())
      }
    }
  }
  const inlineMatches = text.match(/\b0x[0-9a-fA-F]{40}\b/g) ?? []
  for (const m of inlineMatches) contracts.add(m.toLowerCase())

  return {
    foundTokens: [...contracts].slice(0, 15),
    summary: String(parsed?.summary || text.slice(0, 180) || 'Новых контрактов в ленте KOLs не найдено').trim().slice(0, 220),
    postUrls: urls,
  }
}
