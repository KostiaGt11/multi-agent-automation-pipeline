import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { blankBook, hydrateBook, markEquity, resetDailyBaseline, resetTradeCounters, syncDailyUtc } from './agents/equity'
import { defaultRegimeState } from './agents/regime'
import { exportMemory, importMemory, type ScannerMemory } from './agents/scanner'
import { DEFAULT_KOLS, normalizeHandle } from './agents/sentiment'
import { getConfig } from './config'
import { fmtCompactUsd, fmtUsd, signedPct, trimNum } from './format'
import type {
  AgentId,
  AgentView,
  DiscoveredKol,
  EquityBook,
  FlowState,
  LogEntry,
  Position,
  SentimentRecord,
  SentimentState,
  TerminalState,
} from './types'

const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

export const PATHS = {
  root: backendRoot,
  dataDir: path.join(backendRoot, 'data'),
  state: path.join(backendRoot, 'data', 'state.json'),
  scanner: path.join(backendRoot, 'data', 'scanner.json'),
  sentiment: path.join(backendRoot, 'data', 'sentiment.json'),
  trades: path.join(backendRoot, 'data', 'trades.jsonl'),
  log: path.join(backendRoot, 'night.log'),
}

interface PersistedState {
  paused: boolean
  startedAt: number
  equity: EquityBook
  position: Position | null
  positions?: Position[]
  flow: FlowState
  events: LogEntry[]
}

export const TRACK_B_SLOTS = 1

let state: TerminalState | null = null
let broadcaster: ((snapshot: TerminalState) => void) | null = null

function defaultAgents(): Record<AgentId, AgentView> {
  const cfg = getConfig()
  const now = Date.now()
  const sizeUsd = cfg.initialPaperBalance * (cfg.positionSizePct / 100)
  return {
    scanner: {
      id: 'scanner',
      name: 'SCANNER',
      pill: 'SCAN',
      rule: `WSS V3+V4 launches · Uniswap V3 + V4 (ETH/WETH/USDG) · adaptive vol (>=2% liq, >=2 conf) · Smart-Money`,
      metric: 'polling robinhood pairs...',
      updatedAt: now,
    },
    rugCheck: {
      id: 'rugCheck',
      name: 'RUG CHECK',
      pill: 'IDLE',
      rule: `parallel ~500ms · LP lock + deployer blacklist + bundle/wash-trade check · no 0.01% fee · tax <=${trimNum(cfg.maxTaxPct)}%`,
      metric: '0 pass · 0 filtered',
      updatedAt: now,
    },
    sentiment: {
      id: 'sentiment',
      name: 'X SENTIMENT',
      pill: cfg.xaiApiKey && cfg.xSentimentEnabled ? 'READY' : 'IDLE',
      rule: `Grok X Search (${cfg.xaiModel}) · CA + KOL whitelist · blocks RED_FLAG · ${cfg.xSentimentCacheMin}m cache`,
      metric:
        cfg.xaiApiKey && cfg.xSentimentEnabled
          ? `active · ${DEFAULT_KOLS.length} KOLs tracked`
          : 'set XAI_API_KEY in backend/.env',
      updatedAt: now,
    },
    sizer: {
      id: 'sizer',
      name: 'SIZER',
      pill: 'READY',
      rule: `${trimNum(cfg.positionSizePct)}% base equity (${trimNum(cfg.tpReentrySizePct)}% on quick post-TP re-entry)`,
      metric: `${trimNum(cfg.positionSizePct)}% = ${fmtUsd(sizeUsd)}`,
      updatedAt: now,
    },
    executor: {
      id: 'executor',
      name: 'EXECUTOR',
      pill: cfg.paperMode ? 'PAPER' : 'LIVE',
      rule: `${cfg.maxOpenPositions}A+${TRACK_B_SLOTS}B slots (FIFO lock) · trail -${trimNum(cfg.trailingStopPct)}% (BE @+${trimNum(cfg.breakevenTriggerPct)}%, stale ${cfg.staleTradeMin}m) · TP +${trimNum(cfg.takeProfitPct)}%`,
      metric: `flat · 0/${cfg.maxOpenPositions}A + 0/${TRACK_B_SLOTS}B slots`,
      updatedAt: now,
    },
    logger: {
      id: 'logger',
      name: 'LOGGER',
      pill: 'LIVE',
      rule: `every SKIP/FILTERED/ENTER/EXIT/CIRCUIT_BREAKER logged -> night.log + WS${cfg.webhookUrl ? ' + webhook' : ''}`,
      metric: '0 decisions logged',
      updatedAt: now,
    },
    equity: {
      id: 'equity',
      name: 'EQUITY',
      pill: 'LIVE',
      rule: `start ${fmtUsd(cfg.initialPaperBalance)} · max daily DD -${trimNum(cfg.maxDailyDrawdownPct)}% (00:00 UTC reset)`,
      metric: `${fmtUsd(cfg.initialPaperBalance)} · day +0.0% (DD 0.0%/${trimNum(cfg.maxDailyDrawdownPct)}%)`,
      updatedAt: now,
    },
  }
}

function defaultFlow(): FlowState {
  const cfg = getConfig()
  const now = Date.now()
  return {
    scanned: [],
    rugPass: 0,
    rugFiltered: 0,
    lastRugReason: 'awaiting first candidate',
    lastCycle: [],
    sizePct: cfg.positionSizePct,
    sizeUsd: cfg.initialPaperBalance * (cfg.positionSizePct / 100),
    stage: 'SCAN',
    updatedAt: now,
  }
}

function defaultSentiment(): SentimentState {
  const cfg = getConfig()
  return {
    configured: Boolean(cfg.xaiApiKey && cfg.xSentimentEnabled),
    model: cfg.xaiModel,
    kols: [...DEFAULT_KOLS],
    reports: [],
    discoveredKols: [],
    lastRadarAt: null,
    lastRadarSummary: null,
    checksTotal: 0,
    blockedCount: 0,
    bullishCount: 0,
  }
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  try {
    mkdirSync(path.dirname(filePath), { recursive: true })
    const tmp = `${filePath}.tmp`
    writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8')
    renameSync(tmp, filePath)
  } catch (error) {
    console.error(`failed saving ${path.basename(filePath)}:`, error)
  }
}

export function saveState(): void {
  if (!state) return
  state.position = state.positions[0] ?? null
  const persisted: PersistedState = {
    paused: state.paused,
    startedAt: state.startedAt,
    equity: state.equity,
    position: state.position,
    positions: state.positions,
    flow: state.flow,
    events: state.events.slice(-250),
  }
  writeJsonAtomic(PATHS.state, persisted)
  writeJsonAtomic(PATHS.scanner, exportMemory())
  writeJsonAtomic(PATHS.sentiment, {
    kols: state.sentiment.kols,
    reports: state.sentiment.reports.slice(0, 25),
    discoveredKols: state.sentiment.discoveredKols.slice(0, 12),
    lastRadarAt: state.sentiment.lastRadarAt,
    lastRadarSummary: state.sentiment.lastRadarSummary,
    checksTotal: state.sentiment.checksTotal,
    blockedCount: state.sentiment.blockedCount,
    bullishCount: state.sentiment.bullishCount,
  })
}

export function setBroadcaster(fn: (snapshot: TerminalState) => void): void {
  broadcaster = fn
}

export function broadcast(): void {
  if (!state) return
  state.updatedAt = Date.now()
  syncDerivedAgents()
  if (broadcaster) broadcaster(state)
}

function syncDerivedAgents(): void {
  if (!state) return
  const cfg = getConfig()
  const now = Date.now()
  const reg = state.regime ?? defaultRegimeState()
  state.regime = reg
  state.position = state.positions[0] ?? null
  const totalMaxSlots = reg.maxOpenPositions + TRACK_B_SLOTS
  state.maxOpenPositions = totalMaxSlots
  state.equity = syncDailyUtc(state.equity, cfg.maxDailyDrawdownPct, now)

  const sizeUsd = state.equity.equity * (reg.baseSizePct / 100)
  state.flow.sizePct = reg.baseSizePct
  state.flow.sizeUsd = sizeUsd

  const reEntryPct = Math.min(cfg.tpReentrySizePct, reg.baseSizePct)
  state.agents.sizer = {
    ...state.agents.sizer,
    pill: state.paused ? 'IDLE' : 'READY',
    rule: `${reg.regime}: ${trimNum(reg.baseSizePct)}% base equity (${trimNum(reEntryPct)}% re-entry) · ${reg.maxOpenPositions}A+${TRACK_B_SLOTS}B slots`,
    metric: `${trimNum(reg.baseSizePct)}% = ${fmtUsd(sizeUsd)} (${reg.regime})`,
    updatedAt: now,
  }

  const openList = state.positions
  const trackACount = openList.filter((p) => !p.isLaunchSnipe).length
  const trackBCount = openList.filter((p) => Boolean(p.isLaunchSnipe)).length
  const execRule = `${reg.maxOpenPositions}A+${TRACK_B_SLOTS}B slots (${totalMaxSlots} max) · V3+V4 Pre-Approve + Priority Gas + WSS · stepped trail · 50% TP @+${trimNum(reg.partialTpPct)}% · full TP +${trimNum(reg.takeProfitPct)}%`
  if (openList.length > 0) {
    const totalPnlUsd = openList.reduce((sum, p) => sum + p.pnlUsd, 0)
    const totalNotional = openList.reduce((sum, p) => sum + p.notionalUsd, 0)
    const aggPnlPct = totalNotional > 0 ? (totalPnlUsd / totalNotional) * 100 : 0
    const symbols = openList.map((p) => `$${p.symbol}`).join(', ')
    state.agents.executor = {
      ...state.agents.executor,
      pill: openList[0].mode === 'paper' ? 'PAPER' : 'LIVE',
      rule: execRule,
      metric: `${trackACount}/${reg.maxOpenPositions}A + ${trackBCount}/${TRACK_B_SLOTS}B (${symbols}) · ${signedPct(aggPnlPct)}% (${fmtUsd(totalPnlUsd)})`,
      updatedAt: now,
    }
  } else if (state.equity.circuitBreakerTripped) {
    state.agents.executor = {
      ...state.agents.executor,
      pill: 'HALT',
      rule: execRule,
      metric: 'halted · daily drawdown limit reached',
      updatedAt: now,
    }
  } else {
    state.agents.executor = {
      ...state.agents.executor,
      pill: state.paused ? 'IDLE' : cfg.paperMode ? 'PAPER' : 'LIVE',
      rule: execRule,
      metric: state.paused ? 'paused · flat' : `flat · 0/${reg.maxOpenPositions}A + 0/${TRACK_B_SLOTS}B slots`,
      updatedAt: now,
    }
  }

  const ddText = `DD ${state.equity.dailyDrawdownPct.toFixed(1)}%/${trimNum(cfg.maxDailyDrawdownPct)}%`
  state.agents.equity = {
    ...state.agents.equity,
    pill: state.equity.circuitBreakerTripped ? 'HALT' : 'LIVE',
    rule: `ETH-indexed DD · start ${fmtUsd(state.equity.starting)} · daily base ${fmtUsd(state.equity.dailyStartEquity)} · max DD -${trimNum(cfg.maxDailyDrawdownPct)}%`,
    metric: `${fmtUsd(state.equity.equity)} · day ${signedPct(state.equity.dailyPnlPct)}% (${ddText})`,
    updatedAt: now,
  }
}

export function getState(): TerminalState {
  if (state) return state
  const cfg = getConfig()
  const now = Date.now()
  mkdirSync(PATHS.dataDir, { recursive: true })

  let loaded: Partial<PersistedState> | null = null
  if (existsSync(PATHS.state)) {
    try {
      loaded = JSON.parse(readFileSync(PATHS.state, 'utf8')) as Partial<PersistedState>
    } catch {
      loaded = null
    }
  }

  if (existsSync(PATHS.scanner)) {
    try {
      const mem = JSON.parse(readFileSync(PATHS.scanner, 'utf8')) as ScannerMemory
      importMemory(mem)
    } catch {
      /* ignore corrupt scanner memory */
    }
  }

  let loadedSentiment: Partial<SentimentState> | null = null
  if (existsSync(PATHS.sentiment)) {
    try {
      loadedSentiment = JSON.parse(readFileSync(PATHS.sentiment, 'utf8')) as Partial<SentimentState>
    } catch {
      loadedSentiment = null
    }
  }

  const agents = defaultAgents()
  const equity = hydrateBook(loaded?.equity, cfg.initialPaperBalance, cfg.maxDailyDrawdownPct, now)
  const events = Array.isArray(loaded?.events) ? loaded.events.slice(-250) : []
  const flow = loaded?.flow ? { ...defaultFlow(), ...loaded.flow } : defaultFlow()
  const baseSentiment = defaultSentiment()
  const sentiment: SentimentState = {
    ...baseSentiment,
    kols:
      Array.isArray(loadedSentiment?.kols) && loadedSentiment.kols.length > 0
        ? loadedSentiment.kols
        : baseSentiment.kols,
    reports: Array.isArray(loadedSentiment?.reports) ? loadedSentiment.reports.slice(0, 25) : [],
    discoveredKols: Array.isArray(loadedSentiment?.discoveredKols)
      ? loadedSentiment.discoveredKols.slice(0, 12)
      : [],
    lastRadarAt: typeof loadedSentiment?.lastRadarAt === 'number' ? loadedSentiment.lastRadarAt : null,
    lastRadarSummary:
      typeof loadedSentiment?.lastRadarSummary === 'string' ? loadedSentiment.lastRadarSummary : null,
    checksTotal: typeof loadedSentiment?.checksTotal === 'number' ? loadedSentiment.checksTotal : 0,
    blockedCount: typeof loadedSentiment?.blockedCount === 'number' ? loadedSentiment.blockedCount : 0,
    bullishCount: typeof loadedSentiment?.bullishCount === 'number' ? loadedSentiment.bullishCount : 0,
    configured: Boolean(cfg.xaiApiKey && cfg.xSentimentEnabled),
    model: cfg.xaiModel,
  }

  const loadedPositions: Position[] = Array.isArray(loaded?.positions)
    ? loaded.positions
    : loaded?.position
      ? [loaded.position]
      : []

  if (events.length > 0) {
    const last = events[events.length - 1]
    agents.logger.metric = `${events.length} events · last ${last.kind}${last.token ? ` $${last.token}` : ''}`
  }
  agents.rugCheck.metric = `${flow.rugPass} pass · ${flow.rugFiltered} filtered`
  agents.sentiment.metric = sentiment.configured
    ? `${sentiment.kols.length} KOLs · ${sentiment.bullishCount} bull · ${sentiment.blockedCount} blocked`
    : `set XAI_API_KEY (${sentiment.kols.length} KOLs ready)`

  state = {
    paused: Boolean(loaded?.paused) || equity.circuitBreakerTripped,
    paperMode: cfg.paperMode,
    chainId: cfg.chainId,
    rpcOk: false,
    blockNumber: null,
    ethUsd: null,
    clients: 0,
    startedAt: typeof loaded?.startedAt === 'number' ? loaded.startedAt : now,
    equity,
    position: loadedPositions[0] ?? null,
    positions: loadedPositions,
    maxOpenPositions: cfg.maxOpenPositions + TRACK_B_SLOTS,
    regime: defaultRegimeState(),
    agents,
    flow,
    sentiment,
    events,
    updatedAt: now,
  }
  syncDerivedAgents()
  return state
}

export function updateAgent(id: AgentId, patch: Partial<Pick<AgentView, 'pill' | 'metric' | 'rule'>>): void {
  const s = getState()
  s.agents[id] = {
    ...s.agents[id],
    ...patch,
    updatedAt: Date.now(),
  }
}

export function pushEvent(entry: LogEntry): void {
  const s = getState()
  s.events = [...s.events, entry].slice(-250)
  updateAgent('logger', {
    pill: 'LIVE',
    metric: `${s.events.length} logged · last ${entry.kind}${entry.token ? ` $${entry.token}` : ''}`,
  })
  saveState()
  broadcast()
}

export function setPaused(paused: boolean): TerminalState {
  const s = getState()
  s.paused = paused
  if (paused) {
    updateAgent('scanner', { pill: 'IDLE', metric: 'scanner paused by operator' })
    s.flow.stage = 'IDLE'
  } else {
    if (s.equity.circuitBreakerTripped) {
      s.equity.circuitBreakerTripped = false
      s.equity.circuitBreakerReason = null
    }
    updateAgent('scanner', { pill: 'SCAN', metric: 'resuming scan cycle...' })
    s.flow.stage = s.positions.length > 0 ? 'EXEC' : 'SCAN'
  }
  saveState()
  broadcast()
  return s
}

export function resetDailyLimit(): TerminalState {
  const s = getState()
  const cfg = getConfig()
  s.equity = resetDailyBaseline(s.equity, cfg.maxDailyDrawdownPct, Date.now())
  saveState()
  broadcast()
  return s
}

export function resetTrades(): TerminalState {
  const s = getState()
  s.equity = resetTradeCounters(s.equity)
  saveState()
  broadcast()
  return s
}

export function resetPaperBook(): TerminalState {
  const s = getState()
  const cfg = getConfig()
  const now = Date.now()
  s.equity = blankBook(cfg.initialPaperBalance, now, cfg.maxDailyDrawdownPct)
  s.position = null
  s.positions = []
  s.flow = defaultFlow()
  saveState()
  broadcast()
  return s
}

/**
 * Synchronizes cash/equity in LIVE MODE with actual on-chain ETH + WETH wallet balance.
 * Scales dailyStartEquity by ETH/USD price drift so ETH market drops never trigger false
 * CIRCUIT_BREAKER halts when 0 losing trades occurred (ETH-denominated drawdown accounting).
 */
export function syncLiveWalletBalance(
  walletCashUsd: number,
  positionsValueUsd: number,
  ethUsd?: number | null,
): TerminalState {
  const s = getState()
  const cfg = getConfig()
  if (cfg.paperMode || !Number.isFinite(walletCashUsd) || walletCashUsd < 0) return s
  const now = Date.now()
  const isFreshLiveBook =
    s.equity.trades === 0 && s.positions.length === 0 && s.equity.history.length <= 2
  if (isFreshLiveBook) {
    s.equity = { ...blankBook(walletCashUsd, now, cfg.maxDailyDrawdownPct), lastEthUsd: ethUsd ?? null }
  } else {
    const prevEth = s.equity.lastEthUsd
    let dailyStart = s.equity.dailyStartEquity
    let starting = s.equity.starting
    if (prevEth && prevEth > 0 && ethUsd && ethUsd > 0 && Math.abs(ethUsd - prevEth) / prevEth > 0.0005) {
      const ratio = ethUsd / prevEth
      dailyStart = dailyStart * ratio
      starting = starting * ratio
    }
    const nextBook = markEquity(
      {
        ...s.equity,
        starting,
        dailyStartEquity: dailyStart,
        cash: walletCashUsd,
        lastEthUsd: ethUsd ?? prevEth ?? null,
      },
      positionsValueUsd,
      now,
    )
    s.equity = nextBook
  }
  saveState()
  broadcast()
  return s
}

export function recordSentimentReport(report: SentimentRecord): TerminalState {
  const s = getState()
  const next = [
    report,
    ...s.sentiment.reports.filter((r) => r.token.toLowerCase() !== report.token.toLowerCase()),
  ].slice(0, 20)
  s.sentiment.reports = next
  if (!report.cached && report.verdict !== 'DISABLED') {
    s.sentiment.checksTotal += 1
    if (report.verdict === 'BULLISH') s.sentiment.bullishCount += 1
    if (report.verdict === 'RED_FLAG') s.sentiment.blockedCount += 1
  }
  const pill =
    report.verdict === 'RED_FLAG'
      ? 'FILTER'
      : report.verdict === 'BULLISH'
        ? 'PASS'
        : report.verdict === 'DISABLED'
          ? 'IDLE'
          : 'READY'
  updateAgent('sentiment', {
    pill,
    metric: `$${report.symbol} ${report.verdict} (${report.score >= 0 ? '+' : ''}${report.score}) · ${s.sentiment.kols.length} KOLs`,
  })
  saveState()
  broadcast()
  return s
}

export function mutateSentimentKol(action: 'add' | 'remove', rawHandle: string): TerminalState {
  const s = getState()
  const clean = normalizeHandle(rawHandle)
  if (!clean) return s
  const lower = clean.toLowerCase()
  if (action === 'add') {
    if (!s.sentiment.kols.some((h) => h.toLowerCase() === lower)) {
      s.sentiment.kols = [clean, ...s.sentiment.kols].slice(0, 60)
    }
    s.sentiment.discoveredKols = s.sentiment.discoveredKols.filter(
      (k) => k.handle.toLowerCase() !== lower,
    )
  } else {
    s.sentiment.kols = s.sentiment.kols.filter((h) => h.toLowerCase() !== lower)
  }
  updateAgent('sentiment', {
    metric: s.sentiment.configured
      ? `${s.sentiment.kols.length} KOLs · ${s.sentiment.bullishCount} bull · ${s.sentiment.blockedCount} blocked`
      : `set XAI_API_KEY (${s.sentiment.kols.length} KOLs ready)`,
  })
  saveState()
  broadcast()
  return s
}

export function setDiscoveredKols(list: DiscoveredKol[]): TerminalState {
  const s = getState()
  const existing = new Set(s.sentiment.kols.map((h) => h.toLowerCase()))
  s.sentiment.discoveredKols = list.filter((k) => !existing.has(k.handle.toLowerCase())).slice(0, 10)
  saveState()
  broadcast()
  return s
}

export function recordRadarResult(summary: string, foundCount: number): TerminalState {
  const s = getState()
  s.sentiment.lastRadarAt = Date.now()
  s.sentiment.lastRadarSummary = summary
  updateAgent('sentiment', {
    pill: foundCount > 0 ? 'SIGNAL' : 'READY',
    metric: `radar: ${foundCount} CAs found · ${s.sentiment.kols.length} KOLs`,
  })
  saveState()
  broadcast()
  return s
}
