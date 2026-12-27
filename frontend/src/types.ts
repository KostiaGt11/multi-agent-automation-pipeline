export type DecisionKind = 'SKIP' | 'FILTERED' | 'ENTER' | 'EXIT' | 'CIRCUIT_BREAKER'

export type AgentId = 'scanner' | 'rugCheck' | 'sentiment' | 'sizer' | 'executor' | 'logger' | 'equity'

export type SentimentVerdict = 'BULLISH' | 'NEUTRAL' | 'BEARISH' | 'RED_FLAG' | 'SILENT' | 'DISABLED'

export interface SentimentRecord {
  token: string
  symbol: string
  verdict: SentimentVerdict
  score: number
  kolMentions: string[]
  redFlags: string[]
  summary: string
  postUrls: string[]
  checkedAt: number
  cached?: boolean
}

export interface DiscoveredKol {
  handle: string
  category: string
  reason: string
}

export interface SentimentState {
  configured: boolean
  model: string
  kols: string[]
  reports: SentimentRecord[]
  discoveredKols: DiscoveredKol[]
  lastRadarAt: number | null
  lastRadarSummary: string | null
  checksTotal: number
  blockedCount: number
  bullishCount: number
}

export interface AgentView {
  id: AgentId
  name: string
  pill: string
  rule: string
  metric: string
  updatedAt: number
}

export interface FlowToken {
  symbol: string
  name: string
  token: string
  pair: string
  priceUsd: number
  liquidityUsd: number
  changeH1: number
  volumeH1: number
  trigger: string | null
}

export interface RugTick {
  symbol: string
  verdict: 'PASS' | 'FILTERED'
  reason: string
}

export interface FlowState {
  scanned: FlowToken[]
  rugPass: number
  rugFiltered: number
  lastRugReason: string
  lastCycle: RugTick[]
  sizePct: number
  sizeUsd: number
  stage: string
  updatedAt: number
}

export interface Mark {
  t: number
  price: number
  pnlPct: number
}

export interface Position {
  id: string
  mode: 'paper' | 'live'
  symbol: string
  name: string
  token: string
  pair: string
  fee: number
  decimals: number
  entryPrice: number
  marketAtEntry: number
  peakPrice: number
  lastPrice: number
  stopPrice: number
  takeProfitPrice: number
  trailPct: number
  takeProfitPct: number
  sizePct: number
  notionalUsd: number
  tokenAmount: number
  tokenAmountRaw: string
  gasUsd: number
  slippagePct: number
  reason: string
  openedAt: number
  pnlPct: number
  pnlUsd: number
  partialTpPct?: number
  partialTpPrice?: number
  partialTpTaken?: boolean
  realizedPartialUsd?: number
  isLaunchSnipe?: boolean
  disableTimeExit?: boolean
  autoCloseAt?: number | null
  autoCloseLabel?: string | null
  marks: Mark[]
}

export type MarketRegimeKind = 'RISK_ON' | 'NEUTRAL' | 'RISK_OFF'

export interface MarketRegimeState {
  regime: MarketRegimeKind
  score: number
  reason: string
  btcChangeH1: number | null
  btcChangeH24: number | null
  ethChangeH1: number | null
  ethChangeH24: number | null
  chainVolH1: number
  greenRatioPct: number
  maxOpenPositions: number
  baseSizePct: number
  takeProfitPct: number
  partialTpPct: number
  minConfluence: number
  minVolM5: number
  minBuysM5: number
  updatedAt: number
}

export interface EquityPoint {
  t: number
  equity: number
}

export interface EquityBook {
  starting: number
  cash: number
  equity: number
  trades: number
  wins: number
  losses: number
  history: EquityPoint[]
  dailyStartEquity?: number
  dailyDayUtc?: string
  dailyDrawdownPct?: number
  dailyPnlPct?: number
  maxDailyDrawdownPct?: number
  circuitBreakerTripped?: boolean
  circuitBreakerReason?: string | null
}

export interface LogEntry {
  id: string
  ts: number
  time: string
  kind: DecisionKind
  token: string | null
  tokenAddress: string | null
  sizePct: number | null
  pnlPct: number | null
  pnlUsd: number | null
  price: number | null
  reason: string
  line: string
}

export interface TerminalState {
  paused: boolean
  paperMode: boolean
  chainId: number
  rpcOk: boolean
  blockNumber: string | null
  ethUsd: number | null
  clients: number
  startedAt: number
  equity: EquityBook
  position: Position | null
  positions?: Position[]
  maxOpenPositions?: number
  agents: Record<AgentId, AgentView>
  flow: FlowState
  sentiment?: SentimentState
  regime?: MarketRegimeState
  events: LogEntry[]
  updatedAt: number
}
