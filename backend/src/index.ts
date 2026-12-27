import { writeFileSync } from 'node:fs'
import http from 'node:http'
import express from 'express'
import { WebSocket, WebSocketServer } from 'ws'
import { bookPartialExit, enterTrade, exitTrade, markEquity, syncDailyUtc } from './agents/equity'
import { computeAutoCloseTimer, markPosition, openPosition, settlePartialPosition, settlePosition } from './agents/executor'
import { commitLog, makeEntry } from './agents/logger'
import { evaluateMarketRegime } from './agents/regime'
import { prewarmRugCheck, rugCheck } from './agents/rugCheck'
import {
  banDeployer,
  banSymbol,
  banTokenAddress,
  commitLaunchSnipeEmitted,
  consumeStopReclaim,
  consumeTpReentry,
  getLaunchBreakerStatus,
  getSmartWallets,
  getStopCooldownRemainingMs,
  mutateSmartWallet,
  notePool,
  noteSmartMoneyBuy,
  noteStopLossExit,
  noteSymbolAnomaly,
  noteTakeProfitExit,
  recordLaunchTradeOutcome,
  scan,
  trackToken,
  watchChain,
} from './agents/scanner'
import {
  checkTokenSentiment,
  discoverRobinhoodKols,
  getCachedTokenSentiment,
  scanKolRadar,
} from './agents/sentiment'
import { sizePosition } from './agents/sizer'
import {
  ADDRESSES,
  ZERO_ADDRESS,
  backfillRecentPools,
  getOnChainTokenPriceUsd,
  getPoolOnChainLiquidity,
  getRpcStatus,
  getV4PoolLiquidity,
  getWalletLiquidUsd,
  isHftWsConnected,
  pollOpenPositionPoolEvents,
  pollRecentPoolsIncremental,
  pollSmartMoneyTransfers,
  pollV4OrderflowAndLaunchesHttp,
  probeRpc,
  startHftWsStream,
  syncWatchedPositionPools,
} from './chain'
import { getConfig } from './config'
import { getEthUsd, getPair, getTokenPairs } from './dex'
import { loadEnv } from './env'
import { fmtUsd, signedPct, shortError, trimNum } from './format'
import {
  PATHS,
  TRACK_B_SLOTS,
  broadcast,
  getState,
  mutateSentimentKol,
  recordRadarResult,
  recordSentimentReport,
  resetDailyLimit,
  resetPaperBook,
  resetTrades,
  saveState,
  setBroadcaster,
  setDiscoveredKols,
  setPaused,
  syncLiveWalletBalance,
  updateAgent,
} from './store'
import type { Position, RugTick } from './types'

loadEnv()
const config = getConfig()

// Ensure night.log exists immediately for `tail -f`
writeFileSync(PATHS.log, '', { flag: 'a' })

const app = express()
app.use(express.json())

const ALLOWED_LOCAL_ORIGINS = new Set([
  'http://127.0.0.1:5173',
  'http://localhost:5173',
  `http://127.0.0.1:${config.port}`,
  `http://localhost:${config.port}`,
])

function isLoopbackAddress(addr: string | undefined): boolean {
  if (!addr) return false
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1'
}

function calcPositionsValue(positions: Position[]): number {
  return positions.reduce((sum, p) => sum + p.tokenAmount * p.lastPrice, 0)
}

function isTransientRugRejection(reason: string): boolean {
  return (
    reason.startsWith('whale distribution (') ||
    reason.startsWith('early insider dump (') ||
    reason.startsWith('launch snipe guard (') ||
    reason.startsWith('launch round-trip fee/loss ') ||
    reason.startsWith('track A round-trip fee/loss ') ||
    reason.startsWith('single-actor ') ||
    reason.startsWith('launch tax ') ||
    reason.startsWith('pair age ') ||
    reason.startsWith('unverified LP on fresh live pair') ||
    reason === 'safety sim unavailable' ||
    reason === 'v4 pool key unavailable' ||
    reason.startsWith('liq ') ||
    reason.startsWith('total token liq ')
  )
}

function handleTrackBExit(pos: Position, totalPnlUsd: number, equityUsd: number): void {
  if (!pos.isLaunchSnipe) return
  const res = recordLaunchTradeOutcome(totalPnlUsd, equityUsd)
  if (res.tripped && res.reason) {
    commitLog(
      makeEntry({
        kind: 'SKIP',
        token: pos.symbol,
        tokenAddress: pos.token,
        reason: `Track B circuit breaker tripped (${res.reason}) — Track B paused ${config.launchBreakerPauseMin}m, Track A remains active`,
      }),
    )
  }
}

// Strict localhost-only guard & CORS middleware
app.use((req, res, next) => {
  if (!isLoopbackAddress(req.socket.remoteAddress)) {
    res.status(403).json({ error: 'Forbidden: local loopback access only' })
    return
  }
  const origin = req.headers.origin
  if (origin && ALLOWED_LOCAL_ORIGINS.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin)
    res.setHeader('Vary', 'Origin')
  }
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS')
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type')
  if (req.method === 'OPTIONS') {
    res.status(204).end()
    return
  }
  next()
})

/**
 * Checks if daily drawdown has reached MAX_DAILY_DRAWDOWN_PCT when no position is open.
 * Automatically pauses the bot, locks SCANNER & EXECUTOR, logs CIRCUIT_BREAKER to night.log,
 * and fires the webhook alert if configured.
 */
function checkAndTripCircuitBreaker(): boolean {
  const s = getState()
  s.equity = syncDailyUtc(s.equity, config.maxDailyDrawdownPct, Date.now())
  if (s.positions.length > 0) return false

  if (s.equity.dailyDrawdownPct >= config.maxDailyDrawdownPct) {
    const reason = `daily drawdown limit reached (-${s.equity.dailyDrawdownPct.toFixed(1)}%)`
    const alreadyTripped = s.equity.circuitBreakerTripped
    s.equity.circuitBreakerTripped = true
    s.equity.circuitBreakerReason = reason
    s.paused = true
    s.flow.stage = 'IDLE'
    updateAgent('scanner', {
      pill: 'HALT',
      metric: `circuit breaker: -${s.equity.dailyDrawdownPct.toFixed(1)}% daily DD`,
    })
    updateAgent('executor', {
      pill: 'HALT',
      metric: 'halted · daily drawdown limit reached',
    })
    if (!alreadyTripped) {
      commitLog(
        makeEntry({
          kind: 'CIRCUIT_BREAKER',
          reason,
        }),
      )
    } else {
      saveState()
      broadcast()
    }
    return true
  }
  return false
}

app.get('/api/health', (_req, res) => {
  const s = getState()
  const trackACount = s.positions.filter((p) => !p.isLaunchSnipe).length
  const trackBCount = s.positions.filter((p) => Boolean(p.isLaunchSnipe)).length
  res.json({
    ok: true,
    chainId: s.chainId,
    paperMode: s.paperMode,
    paused: s.paused,
    rpcOk: s.rpcOk,
    blockNumber: s.blockNumber,
    hasOpenPosition: s.positions.length > 0,
    openCount: s.positions.length,
    maxOpenPositions: s.regime.maxOpenPositions + TRACK_B_SLOTS,
    trackASlots: `${trackACount}/${s.regime.maxOpenPositions}`,
    trackBSlots: `${trackBCount}/${TRACK_B_SLOTS}`,
    trackBBreaker: getLaunchBreakerStatus(),
    regime: s.regime.regime,
    openSymbol: s.positions.map((p) => p.symbol).join(', ') || null,
  })
})

app.get('/api/state', (_req, res) => {
  res.json(getState())
})

app.get('/api/logs', (_req, res) => {
  res.json({ events: getState().events })
})

app.post('/api/pause', (req, res) => {
  const current = getState()
  const nextPaused =
    typeof req.body?.paused === 'boolean' ? Boolean(req.body.paused) : !current.paused
  const next = setPaused(nextPaused)
  res.json(next)
})

app.post('/api/resume', (_req, res) => {
  const next = setPaused(false)
  res.json(next)
})

app.post('/api/reset-daily', (_req, res) => {
  res.json(resetDailyLimit())
})

app.post('/api/reset-trades', (_req, res) => {
  res.json(resetTrades())
})

app.post('/api/reset', (_req, res) => {
  if (!config.paperMode) {
    res.status(400).json({ error: 'Reset is only available in PAPER_MODE' })
    return
  }
  res.json(resetPaperBook())
})

app.post('/api/sentiment/kols', (req, res) => {
  const action = req.body?.action === 'remove' ? 'remove' : 'add'
  const handle = typeof req.body?.handle === 'string' ? req.body.handle : ''
  res.json(mutateSentimentKol(action, handle))
})

app.get('/api/smart-wallets', (_req, res) => {
  res.json({ smartWallets: getSmartWallets() })
})

app.post('/api/smart-wallets', (req, res) => {
  const action = req.body?.action === 'remove' ? 'remove' : 'add'
  const address = typeof req.body?.address === 'string' ? req.body.address : ''
  const smartWallets = mutateSmartWallet(action, address)
  saveState()
  res.json({ smartWallets })
})

app.post('/api/sentiment/check', async (req, res) => {
  try {
    const s = getState()
    const token = typeof req.body?.token === 'string' ? req.body.token : ''
    const symbol = typeof req.body?.symbol === 'string' ? req.body.symbol : ''
    const name = typeof req.body?.name === 'string' ? req.body.name : symbol
    const force = Boolean(req.body?.force)
    if (!token || !symbol) {
      res.status(400).json({ error: 'token and symbol are required' })
      return
    }
    updateAgent('sentiment', { pill: 'CHECK', metric: `checking X.com for $${symbol}...` })
    broadcast()
    const report = await checkTokenSentiment({ token, symbol, name }, s.sentiment.kols, { force })
    res.json(recordSentimentReport(report))
  } catch (error) {
    res.status(500).json({ error: shortError(error) })
  }
})

app.post('/api/sentiment/discover-kols', async (_req, res) => {
  try {
    const s = getState()
    if (!config.xaiApiKey) {
      res.status(400).json({ error: 'Set XAI_API_KEY in backend/.env first' })
      return
    }
    updateAgent('sentiment', { pill: 'SCAN', metric: 'discovering Robinhood Chain KOLs on X...' })
    broadcast()
    const activeSymbols = s.flow.scanned.slice(0, 8).map((r) => r.symbol)
    const found = await discoverRobinhoodKols(activeSymbols, s.sentiment.kols)
    updateAgent('sentiment', {
      pill: found.length > 0 ? 'SIGNAL' : 'READY',
      metric: `discovered ${found.length} new KOLs · ${s.sentiment.kols.length} saved`,
    })
    res.json(setDiscoveredKols(found))
  } catch (error) {
    updateAgent('sentiment', { pill: 'WARN', metric: `discover err: ${shortError(error)}` })
    broadcast()
    res.status(500).json({ error: shortError(error) })
  }
})

app.post('/api/sentiment/radar', async (_req, res) => {
  try {
    const s = getState()
    if (!config.xaiApiKey) {
      res.status(400).json({ error: 'Set XAI_API_KEY in backend/.env first' })
      return
    }
    updateAgent('sentiment', { pill: 'SCAN', metric: `scanning ${Math.min(10, s.sentiment.kols.length)} KOLs on X...` })
    broadcast()
    const result = await scanKolRadar(s.sentiment.kols)
    for (const addr of result.foundTokens) {
      trackToken(addr)
    }
    res.json(recordRadarResult(result.summary, result.foundTokens.length))
  } catch (error) {
    updateAgent('sentiment', { pill: 'WARN', metric: `radar err: ${shortError(error)}` })
    broadcast()
    res.status(500).json({ error: shortError(error) })
  }
})

const SIM_TOKENS = [
  {
    symbol: 'SHERW',
    name: 'Sherwood L2',
    token: '0x0000000000000000000000000000000000004663',
    pair: '0x0000000000000000000000000000000000004663',
    priceUsd: 0.0425,
    liquidityUsd: 24500,
    changeH1: 14.8,
    volumeH1: 68400,
    trigger: 'breakout over 1h high + buy flow 74%',
  },
  {
    symbol: 'ARRW',
    name: 'Arrow DEX',
    token: '0x0000000000000000000000000000000000004664',
    pair: '0x0000000000000000000000000000000000004664',
    priceUsd: 0.189,
    liquidityUsd: 31200,
    changeH1: 19.2,
    volumeH1: 92100,
    trigger: 'volume spike 4.2x + breakout over 1h high',
  },
  {
    symbol: 'LOXLEY',
    name: 'Loxley Protocol',
    token: '0x0000000000000000000000000000000000004665',
    pair: '0x0000000000000000000000000000000000004665',
    priceUsd: 1.14,
    liquidityUsd: 48900,
    changeH1: 11.6,
    volumeH1: 115000,
    trigger: 'buy flow 71% + volume spike 3.5x',
  },
  {
    symbol: 'NOTT',
    name: 'Nottingham Finance',
    token: '0x0000000000000000000000000000000000004666',
    pair: '0x0000000000000000000000000000000000004666',
    priceUsd: 0.315,
    liquidityUsd: 39400,
    changeH1: 16.4,
    volumeH1: 84200,
    trigger: 'breakout over 1h high + volume spike 3.8x',
  },
]
let simIndex = 0

app.post('/api/simulate', async (_req, res) => {
  try {
    if (!config.paperMode) {
      res.status(400).json({ error: 'Simulation is only available in PAPER_MODE' })
      return
    }
    const s = getState()
    if (checkAndTripCircuitBreaker()) {
      res.status(400).json({ error: 'Daily drawdown circuit breaker is active' })
      return
    }
    if (s.paused || s.equity.circuitBreakerTripped) {
      res.status(400).json({ error: 'Bot is paused; resume first' })
      return
    }

    // Pick a sim token not currently held if possible
    const openAddrs = new Set(s.positions.map((p) => p.token.toLowerCase()))
    let pick = SIM_TOKENS[simIndex % SIM_TOKENS.length]
    for (let i = 0; i < SIM_TOKENS.length; i += 1) {
      const candidatePick = SIM_TOKENS[(simIndex + i) % SIM_TOKENS.length]
      if (!openAddrs.has(candidatePick.token.toLowerCase())) {
        pick = candidatePick
        simIndex = simIndex + i + 1
        break
      }
    }

    const rugCandidate = {
      symbol: 'HONEY',
      name: 'Fake Yield Token',
      token: '0x000000000000000000000000000000000000dead',
      pair: '0x000000000000000000000000000000000000beef',
      priceUsd: 0.0012,
      liquidityUsd: 1800,
      changeH1: 42.0,
      volumeH1: 9400,
      trigger: 'volume spike 5.1x',
      reason: 'volume spike 5.1x',
      score: 10,
      pairCreatedAt: Date.now() - 45_000,
      fee: 3000,
    }

    s.flow.scanned = [
      {
        symbol: pick.symbol,
        name: pick.name,
        token: pick.token,
        pair: pick.pair,
        priceUsd: pick.priceUsd,
        liquidityUsd: pick.liquidityUsd,
        changeH1: pick.changeH1,
        volumeH1: pick.volumeH1,
        trigger: pick.trigger,
      },
      {
        symbol: rugCandidate.symbol,
        name: rugCandidate.name,
        token: rugCandidate.token,
        pair: rugCandidate.pair,
        priceUsd: rugCandidate.priceUsd,
        liquidityUsd: rugCandidate.liquidityUsd,
        changeH1: rugCandidate.changeH1,
        volumeH1: rugCandidate.volumeH1,
        trigger: rugCandidate.trigger,
      },
      ...s.flow.scanned.filter((r) => r.symbol !== pick.symbol && r.symbol !== 'HONEY').slice(0, 13),
    ]

    // 1. Evaluate low-liquidity candidate through real rugCheck
    const badRug = await rugCheck(rugCandidate)
    s.flow.rugFiltered += 1
    s.flow.lastRugReason = `$${rugCandidate.symbol}: ${badRug.reason}`
    commitLog(
      makeEntry({
        kind: 'FILTERED',
        token: rugCandidate.symbol,
        tokenAddress: rugCandidate.token,
        price: rugCandidate.priceUsd,
        reason: badRug.reason,
      }),
    )

    // 2. Check max concurrent Track A open positions (regime-adapted; Track B has its own dedicated slot)
    const simTrackACount = s.positions.filter((p) => !p.isLaunchSnipe).length
    if (simTrackACount >= s.regime.maxOpenPositions) {
      const activeSyms = s.positions
        .filter((p) => !p.isLaunchSnipe)
        .map((p) => `$${p.symbol}`)
        .join(', ')
      commitLog(
        makeEntry({
          kind: 'SKIP',
          token: pick.symbol,
          tokenAddress: pick.token,
          price: pick.priceUsd,
          reason: `max ${s.regime.maxOpenPositions} Track A positions active in ${s.regime.regime} (${activeSyms})`,
        }),
      )
      res.json(getState())
      return
    }

    const passReason = `LP verified, liq $${Math.round(pick.liquidityUsd / 1000)}k, tax 0.0%`
    s.flow.rugPass += 1
    s.flow.lastRugReason = `$${pick.symbol}: ${passReason}`
    updateAgent('rugCheck', {
      pill: 'PASS',
      metric: `${s.flow.rugPass} pass · ${s.flow.rugFiltered} filtered (${passReason})`,
    })

    const sized = sizePosition(s.equity.equity, s.regime.baseSizePct)
    if (!sized.ok) {
      commitLog(
        makeEntry({
          kind: 'SKIP',
          token: pick.symbol,
          tokenAddress: pick.token,
          price: pick.priceUsd,
          reason: sized.reason,
        }),
      )
      res.json(getState())
      return
    }

    const alreadyHolding = s.positions.some(
      (p) => p.token.toLowerCase() === pick.token.toLowerCase(),
    )

    const opened = await openPosition({
      candidate: {
        ...pick,
        reason: pick.trigger,
        score: 15,
        pairCreatedAt: Date.now() - 600_000,
        fee: 3000,
      },
      notionalUsd: sized.notionalUsd,
      sizePct: sized.pct,
      fee: 3000,
      openCount: s.positions.length,
      maxOpenPositions: s.regime.maxOpenPositions + TRACK_B_SLOTS,
      alreadyHoldingToken: alreadyHolding,
      availableCashUsd: s.equity.cash,
      circuitBreakerTripped: s.equity.circuitBreakerTripped,
      takeProfitPct: s.regime.takeProfitPct,
      partialTpPct: s.regime.partialTpPct,
    })

    if (!opened.ok) {
      commitLog(
        makeEntry({
          kind: 'SKIP',
          token: pick.symbol,
          tokenAddress: pick.token,
          price: pick.priceUsd,
          reason: opened.reason,
        }),
      )
      res.json(getState())
      return
    }

    s.positions = [...s.positions, opened.position]
    s.position = s.positions[0] ?? null
    s.equity = enterTrade(
      s.equity,
      opened.notionalUsd,
      opened.gasUsd,
      calcPositionsValue(s.positions),
    )
    s.flow.stage = 'EXEC'

    commitLog(
      makeEntry({
        kind: 'ENTER',
        token: pick.symbol,
        tokenAddress: pick.token,
        sizePct: sized.pct,
        price: opened.position.entryPrice,
        reason: `${pick.trigger} | ${passReason}`,
      }),
      { position: opened.position, trackLabel: 'MANUAL ENTRY' },
    )

    res.json(getState())
  } catch (error) {
    res.status(500).json({ error: shortError(error) })
  }
})

app.post('/api/position/timer', (req, res) => {
  const s = getState()
  const targetId = typeof req.body?.id === 'string' ? req.body.id : null
  const pos = targetId ? s.positions.find((p) => p.id === targetId) : s.positions[0]
  if (!pos) {
    res.status(404).json({ error: 'Position not found' })
    return
  }
  const nextDisabled = typeof req.body?.disabled === 'boolean' ? req.body.disabled : !pos.disableTimeExit
  pos.disableTimeExit = nextDisabled
  const timerInfo = computeAutoCloseTimer(pos)
  pos.autoCloseAt = timerInfo.autoCloseAt
  pos.autoCloseLabel = timerInfo.autoCloseLabel
  commitLog(
    makeEntry({
      kind: 'SKIP',
      token: pos.symbol,
      tokenAddress: pos.token,
      price: pos.lastPrice,
      reason: nextDisabled
        ? `manual override: auto-close timer CANCELLED for $${pos.symbol} (SL/TP remain active)`
        : `manual override: auto-close timer RE-ENABLED for $${pos.symbol}`,
    }),
  )
  saveState()
  broadcast()
  res.json(getState())
})

app.post('/api/close', async (req, res) => {
  try {
    const s = getState()
    if (s.positions.length === 0) {
      res.status(400).json({ error: 'No active position to close' })
      return
    }

    const closeAll = Boolean(req.body?.all)
    const targetId = typeof req.body?.id === 'string' ? req.body.id : null
    const targetToken = typeof req.body?.token === 'string' ? req.body.token.toLowerCase() : null

    const targets = closeAll
      ? [...s.positions]
      : [
          s.positions.find(
            (p) =>
              (targetId && p.id === targetId) ||
              (targetToken && p.token.toLowerCase() === targetToken),
          ) ?? s.positions[0],
        ]

    for (const pos of targets) {
      if (!pos) continue
      const closed = await settlePosition(pos, pos.lastPrice)
      let proceeds = 0
      let exitGas = 0
      let exitPrice = pos.lastPrice
      let closeReason = 'manual emergency close'

      if (!closed.ok) {
        const probe = await resolvePositionPrice(pos)
        const isDeadPool =
          probe.rugged ||
          closed.reason.includes('no tokens in wallet') ||
          closed.reason.includes('exit quote failed')
        if (!isDeadPool) {
          commitLog(
            makeEntry({
              kind: 'SKIP',
              token: pos.symbol,
              tokenAddress: pos.token,
              price: pos.lastPrice,
              reason: closed.reason,
            }),
          )
          res.status(500).json({ error: closed.reason })
          return
        }
        // Pool liquidity pulled ($0) or wallet balance empty — write off rugged position to free slot
        proceeds = 0
        exitGas = 0
        exitPrice = 0
        closeReason = `manual write-off: RUGGED (${probe.rugged ? 'LP pulled $0 liq' : closed.reason})`
        banSymbol(pos.symbol)
        banDeployer(pos.deployer)
        noteStopLossExit(pos.token, pos.entryPrice, Date.now(), Boolean(pos.isLaunchSnipe))
      } else {
        proceeds = closed.proceeds
        exitGas = closed.exitGas
        exitPrice = closed.exitPrice
      }

      s.positions = s.positions.filter((p) => p.id !== pos.id)
      s.position = s.positions[0] ?? null
      const remainingVal = calcPositionsValue(s.positions)
      const exited = exitTrade(
        s.equity,
        proceeds,
        exitGas,
        pos.notionalUsd,
        pos.gasUsd,
        remainingVal,
        pos.realizedPartialUsd ?? 0,
      )
      s.equity = exited.book
      s.flow.stage = s.positions.length > 0 ? 'EXEC' : 'SCAN'
      handleTrackBExit(pos, exited.totalPnlUsd, s.equity.equity)
      commitLog(
        makeEntry({
          kind: 'EXIT',
          token: pos.symbol,
          tokenAddress: pos.token,
          pnlPct: exited.pnlPct,
          pnlUsd: exited.pnlUsd,
          price: exitPrice,
          reason: closeReason,
        }),
        { position: pos },
      )
    }

    if (!config.paperMode) {
      await syncLiveWallet(false)
    }
    syncWatchedPositionPools(s.positions.map((p) => p.pair))
    checkAndTripCircuitBreaker()
    res.json(getState())
  } catch (error) {
    res.status(500).json({ error: shortError(error) })
  }
})

const server = http.createServer(app)
const wss = new WebSocketServer({
  server,
  verifyClient: ({ origin, req }: { origin: string; req: http.IncomingMessage }) => {
    if (!isLoopbackAddress(req.socket.remoteAddress)) return false
    if (origin && !ALLOWED_LOCAL_ORIGINS.has(origin)) return false
    return true
  },
})

setBroadcaster((snapshot) => {
  const payload = JSON.stringify({ type: 'state', data: snapshot })
  for (const client of wss.clients) {
    if (client.readyState === WebSocket.OPEN) {
      client.send(payload)
    }
  }
})

wss.on('connection', (ws) => {
  const s = getState()
  s.clients = wss.clients.size
  ws.send(JSON.stringify({ type: 'state', data: s }))
  broadcast()

  ws.on('message', (raw) => {
    try {
      const msg = JSON.parse(String(raw)) as { type?: string; paused?: boolean }
      if (msg.type === 'togglePause') {
        setPaused(!getState().paused)
      } else if (msg.type === 'pause' && typeof msg.paused === 'boolean') {
        setPaused(msg.paused)
      }
    } catch {
      /* ignore malformed ws frame */
    }
  })

  ws.on('close', () => {
    const current = getState()
    current.clients = wss.clients.size
    broadcast()
  })
})

let scanning = false
let monitoring = false
let lastQuietSkipAt = 0
let lastWalletSyncAt = 0
let lastHeartbeatAt = Date.now()
let wakeCooldownUntil = 0

async function syncLiveWallet(forceLog = false): Promise<void> {
  if (config.paperMode) return
  const s = getState()
  const ethUsd = s.ethUsd ?? (await getEthUsd().catch(() => null))
  if (ethUsd && ethUsd > 0) s.ethUsd = ethUsd
  const walletInfo = await getWalletLiquidUsd(ethUsd).catch(() => null)
  if (!walletInfo) return
  lastWalletSyncAt = Date.now()
  syncLiveWalletBalance(walletInfo.totalUsd, calcPositionsValue(s.positions), ethUsd)
  if (forceLog) {
    const shortAddr = `${walletInfo.address.slice(0, 6)}...${walletInfo.address.slice(-4)}`
    console.log(
      `[robinhood-terminal] LIVE wallet ${shortAddr} synced: ${walletInfo.totalEth.toFixed(5)} ETH/WETH (~${fmtUsd(walletInfo.totalUsd)})`,
    )
  }
}

function checkSleepWakeJump(now = Date.now()): boolean {
  const gapMs = now - lastHeartbeatAt
  lastHeartbeatAt = now
  if (gapMs > 30_000) {
    wakeCooldownUntil = Math.max(wakeCooldownUntil, now + 60_000)
    const gapMin = (gapMs / 60_000).toFixed(1)
    console.warn(
      `[robinhood-terminal] OS sleep/DarkWake gap detected (${gapMin}m) — pausing new entries for 60s while protecting open positions`,
    )
    return true
  }
  return now < wakeCooldownUntil
}

function syncRpcHeader(s: ReturnType<typeof getState>): void {
  const rpc = getRpcStatus()
  const changed = s.rpcOk !== rpc.rpcOk || s.blockNumber !== rpc.blockNumber
  s.rpcOk = rpc.rpcOk
  s.blockNumber = rpc.blockNumber
  if (changed) broadcast()
}

async function runScanCycle(): Promise<void> {
  if (scanning) return
  const s = getState()
  if (checkSleepWakeJump()) {
    updateAgent('scanner', { pill: 'IDLE', metric: 'wake cooldown (60s after OS sleep)' })
    broadcast()
    return
  }
  if (checkAndTripCircuitBreaker()) {
    await probeRpc().catch(() => undefined)
    syncRpcHeader(s)
    return
  }
  if (s.paused || s.equity.circuitBreakerTripped) {
    await probeRpc().catch(() => undefined)
    syncRpcHeader(s)
    return
  }
  scanning = true
  try {
    await probeRpc().catch(() => undefined)
    if (!config.paperMode && Date.now() - lastWalletSyncAt >= 30_000) {
      await syncLiveWallet(false)
    }
    const out = await scan({
      circuitBreakerTripped: s.equity.circuitBreakerTripped,
      regime: s.regime,
    })
    s.regime = await evaluateMarketRegime({
      chainVolH1: out.chainVolH1,
      greenRatioPct: out.greenRatioPct,
    })
    s.maxOpenPositions = s.regime.maxOpenPositions + TRACK_B_SLOTS
    s.rpcOk = out.rpcOk
    s.blockNumber = out.blockNumber
    if (out.ethUsd) s.ethUsd = out.ethUsd
    s.flow.scanned = out.scanned
    s.flow.updatedAt = Date.now()

    updateAgent('scanner', {
      pill: out.candidates.length > 0 ? 'SIGNAL' : 'SCAN',
      metric: `${out.metric} · ${s.regime.regime}`,
    })
    prewarmRugCheck(out.scanned)

    if (out.candidates.length === 0) {
      s.flow.stage = s.positions.length > 0 ? 'EXEC' : 'SCAN'
      const now = Date.now()
      if (now - lastQuietSkipAt >= 120_000) {
        lastQuietSkipAt = now
        const totalCount = out.totalPairs ?? out.scanned.length
        const preview = out.scanned
          .slice(0, 5)
          .map((r) => `$${r.symbol}`)
          .join(', ')
        commitLog(
          makeEntry({
            kind: 'SKIP',
            token: null,
            tokenAddress: null,
            price: null,
            reason:
              totalCount > 0
                ? `scanned ${totalCount} pairs (${preview}), no breakout/volume/flow trigger`
                : 'no robinhood pairs matched scan query',
          }),
        )
      } else {
        saveState()
        broadcast()
      }
      return
    }

    const cycleTicks: RugTick[] = []
    for (const candidate of out.candidates) {
      if (s.paused || checkAndTripCircuitBreaker()) break

      const isCandidateLaunch = Boolean(candidate.isLaunchSnipe)
      const trackACount = s.positions.filter((p) => !p.isLaunchSnipe).length
      const trackBCount = s.positions.filter((p) => Boolean(p.isLaunchSnipe)).length
      if (isCandidateLaunch) {
        const lb = getLaunchBreakerStatus()
        if (lb.active) {
          commitLog(
            makeEntry({
              kind: 'SKIP',
              token: candidate.symbol,
              tokenAddress: candidate.token,
              price: candidate.priceUsd,
              reason: `Track B circuit breaker active (${lb.remainingMin}m left: ${lb.reason})`,
            }),
          )
          continue
        }
      }
      if (isCandidateLaunch && trackBCount >= TRACK_B_SLOTS) {
        const activeLaunch = s.positions
          .filter((p) => Boolean(p.isLaunchSnipe))
          .map((p) => `$${p.symbol}`)
          .join(', ')
        commitLog(
          makeEntry({
            kind: 'SKIP',
            token: candidate.symbol,
            tokenAddress: candidate.token,
            price: candidate.priceUsd,
            reason: `dedicated Track B launch slot active (${trackBCount}/${TRACK_B_SLOTS}: ${activeLaunch})`,
          }),
        )
        continue
      }
      if (!isCandidateLaunch && trackACount >= s.regime.maxOpenPositions) {
        const activeMature = s.positions
          .filter((p) => !p.isLaunchSnipe)
          .map((p) => `$${p.symbol}`)
          .join(', ')
        commitLog(
          makeEntry({
            kind: 'SKIP',
            token: candidate.symbol,
            tokenAddress: candidate.token,
            price: candidate.priceUsd,
            reason: `max ${s.regime.maxOpenPositions} Track A positions active in ${s.regime.regime} (${activeMature})`,
          }),
        )
        continue
      }

      const alreadyHolding = s.positions.some(
        (p) => p.token.toLowerCase() === candidate.token.toLowerCase(),
      )
      if (alreadyHolding) {
        commitLog(
          makeEntry({
            kind: 'SKIP',
            token: candidate.symbol,
            tokenAddress: candidate.token,
            price: candidate.priceUsd,
            reason: `position in $${candidate.symbol} is already open`,
          }),
        )
        continue
      }

      const cooldownMs = getStopCooldownRemainingMs(
        candidate.token,
        Date.now(),
        candidate.priceUsd,
        Boolean(candidate.isPullback),
      )
      if (cooldownMs > 0) {
        const mins = Math.max(1, Math.ceil(cooldownMs / 60_000))
        commitLog(
          makeEntry({
            kind: 'SKIP',
            token: candidate.symbol,
            tokenAddress: candidate.token,
            price: candidate.priceUsd,
            reason: `post-stop cooldown (${mins}m remaining)`,
          }),
        )
        continue
      }

      // Stage 2: RUG CHECK
      const entrySignalAt = Date.now()
      s.flow.stage = 'CHECK'
      updateAgent('rugCheck', {
        pill: 'CHECK',
        metric: `checking $${candidate.symbol}...`,
      })
      broadcast()

      const rug = await rugCheck(candidate, { regime: s.regime.regime })
      cycleTicks.push({
        symbol: candidate.symbol,
        verdict: rug.verdict,
        reason: rug.reason,
      })
      s.flow.lastCycle = cycleTicks.slice(-6)
      s.flow.lastRugReason = `$${candidate.symbol}: ${rug.reason}`

      if (rug.verdict === 'FILTERED') {
        s.flow.rugFiltered += 1
        const bannedNow = isTransientRugRejection(rug.reason)
          ? false
          : noteSymbolAnomaly(candidate.symbol, candidate.token)
        const extraBan = bannedNow ? ' [ticker banned 12h: clone farm]' : ''
        updateAgent('rugCheck', {
          pill: 'FILTER',
          metric: `${s.flow.rugPass} pass · ${s.flow.rugFiltered} filtered (${rug.reason})`,
        })
        commitLog(
          makeEntry({
            kind: 'FILTERED',
            token: candidate.symbol,
            tokenAddress: candidate.token,
            price: candidate.priceUsd,
            reason: `${rug.reason}${extraBan}`,
          }),
        )
        continue
      }

      s.flow.rugPass += 1
      if (candidate.isLaunchSnipe) {
        commitLaunchSnipeEmitted(candidate.token)
      }
      updateAgent('rugCheck', {
        pill: 'PASS',
        metric: `${s.flow.rugPass} pass · ${s.flow.rugFiltered} filtered (${rug.reason})`,
      })

      // Stage 2.5: ZERO-LATENCY X.COM SENTIMENT & RED-FLAG GATE (0ms blocking on ALL entries!)
      // Reads pre-warmed cache in 0ms; if uncached, triggers background refresh without delaying HFT execution.
      let sentimentTag = ''
      if (candidate.isLaunchSnipe) {
        sentimentTag = ' [FAST LAUNCH · 0s X-WAIT]'
      } else if (config.xaiApiKey && config.xSentimentEnabled) {
        const report = getCachedTokenSentiment(candidate.token)
        if (!report) {
          updateAgent('sentiment', {
            pill: 'WARM',
            metric: `bg X check (0ms wait) for $${candidate.symbol}`,
          })
          void checkTokenSentiment(
            { token: candidate.token, symbol: candidate.symbol, name: candidate.name },
            s.sentiment.kols,
          )
            .then((r) => {
              recordSentimentReport(r)
            })
            .catch(() => undefined)
          sentimentTag = ' [X BG-WARM 0ms]'
        } else {
          recordSentimentReport(report)
          if (report.verdict === 'RED_FLAG' || (report.redFlags.length > 0 && report.score <= -40)) {
            const flagReason = report.redFlags.join(', ') || report.summary
            commitLog(
              makeEntry({
                kind: 'FILTERED',
                token: candidate.symbol,
                tokenAddress: candidate.token,
                price: candidate.priceUsd,
                reason: `X red flag (${report.score}): ${flagReason}`,
              }),
            )
            continue
          }
          if (report.verdict === 'BULLISH') {
            const kolsTxt = report.kolMentions.length > 0 ? ` via @${report.kolMentions[0]}` : ''
            sentimentTag = ` [X BULLISH +${report.score}${kolsTxt}]`
          }
        }
      }

      // Stage 3: SIZER (Track A: 15% base / 20% strong / 25% A+ in RISK_ON; Track B: 10%/8% direct snipe vs 12%/10%/8% pullback)
      s.flow.stage = 'SIZE'
      const isLaunchSnipe = Boolean(candidate.isLaunchSnipe)
      const isReducedReentry = Boolean(candidate.isTpReentry || candidate.isReclaimReentry)
      const baseSizePct = s.regime.baseSizePct
      const launchSizePct = candidate.isPullback
        ? s.regime.regime === 'RISK_OFF'
          ? Math.min(8, config.launchPullbackSizePct)
          : s.regime.regime === 'NEUTRAL'
            ? Math.min(10, config.launchPullbackSizePct)
            : config.launchPullbackSizePct
        : s.regime.regime === 'RISK_OFF'
          ? Math.min(6, config.launchSnipeSizePct)
          : s.regime.regime === 'NEUTRAL'
            ? Math.min(8, config.launchSnipeSizePct)
            : config.launchSnipeSizePct
      const reentrySizePct = Math.min(10, config.tpReentrySizePct, baseSizePct)
      const isAPlusSetup =
        !isLaunchSnipe &&
        !isReducedReentry &&
        s.regime.regime === 'RISK_ON' &&
        (candidate.conviction === 'a_plus' ||
          ((candidate.triggerCount ?? 0) >= 3 && sentimentTag.includes('X BULLISH')))
      const convictionSizePct = isAPlusSetup
        ? Math.min(25, baseSizePct + 5)
        : candidate.conviction === 'strong'
          ? baseSizePct
          : Math.min(15, baseSizePct)
      const isThinTrackAPool = !isLaunchSnipe && candidate.liquidityUsd < 40_000
      const isTrackAPullback = !isLaunchSnipe && Boolean(candidate.isPullback)
      const rawTargetSizePct = isLaunchSnipe
        ? launchSizePct
        : isReducedReentry
          ? reentrySizePct
          : isTrackAPullback
            ? Math.min(10, convictionSizePct)
            : convictionSizePct
      const targetSizePct = isThinTrackAPool ? Math.min(rawTargetSizePct, 15) : rawTargetSizePct
      const sized = sizePosition(s.equity.equity, targetSizePct)
      if (!sized.ok) {
        updateAgent('sizer', {
          pill: 'SKIP',
          metric: sized.reason,
        })
        commitLog(
          makeEntry({
            kind: 'SKIP',
            token: candidate.symbol,
            tokenAddress: candidate.token,
            price: candidate.priceUsd,
            reason: sized.reason,
          }),
        )
        continue
      }

      s.flow.sizePct = sized.pct
      s.flow.sizeUsd = sized.notionalUsd
      const reentryLabel = isLaunchSnipe
        ? candidate.isPullback
          ? ' (launch pullback)'
          : ' (launch snipe)'
        : candidate.isTpReentry
          ? ' (TP re-entry)'
          : candidate.isReclaimReentry
            ? ' (reclaim re-entry)'
            : isAPlusSetup
              ? ' (A+ conviction)'
              : candidate.isPullback
                ? ' (trend pullback)'
                : ''
      updateAgent('sizer', {
        pill: isLaunchSnipe ? 'SNIPE' : isAPlusSetup ? 'A+ SIZE' : isReducedReentry ? 'RE-SIZE' : 'SIZE',
        metric: `${trimNum(sized.pct)}% = ${fmtUsd(sized.notionalUsd)}${reentryLabel}`,
      })

      // Stage 4: EXECUTOR (Calibrated Track A R:R: thin pools -10% SL / +12% TP1 / +24% TP2; deeper pools -8% SL / +10% TP1 / +22% TP2)
      s.flow.stage = 'EXEC'
      const targetTpPct = isLaunchSnipe
        ? s.regime.regime === 'RISK_OFF'
          ? Math.min(38, config.launchTakeProfitPct)
          : config.launchTakeProfitPct
        : isThinTrackAPool
          ? Math.max(24, s.regime.takeProfitPct + 4)
          : isAPlusSetup
            ? Math.min(28, s.regime.takeProfitPct + 6)
            : Math.max(22, s.regime.takeProfitPct + 2)
      const targetPartialTpPct = isLaunchSnipe
        ? s.regime.regime === 'RISK_OFF'
          ? Math.min(14, config.launchPartialTpPct)
          : config.launchPartialTpPct
        : isThinTrackAPool
          ? s.regime.regime === 'RISK_OFF'
            ? 7
            : 8
          : isAPlusSetup
            ? Math.min(15, s.regime.partialTpPct + 4)
            : s.regime.regime === 'RISK_OFF'
              ? 9
              : Math.max(10, s.regime.partialTpPct + 2)
      const targetTrailPct = isLaunchSnipe
        ? candidate.isPullback
          ? config.launchPullbackStopPct
          : config.launchSnipeStopPct
        : isThinTrackAPool
          ? candidate.isPullback
            ? 8
            : 10
          : candidate.isPullback
            ? 6
            : undefined
      const opened = await openPosition({
        candidate,
        notionalUsd: sized.notionalUsd,
        sizePct: sized.pct,
        fee: rug.fee,
        openCount: s.positions.length,
        maxOpenPositions: s.regime.maxOpenPositions + TRACK_B_SLOTS,
        alreadyHoldingToken: false,
        availableCashUsd: s.equity.cash,
        circuitBreakerTripped: s.equity.circuitBreakerTripped,
        takeProfitPct: targetTpPct,
        partialTpPct: targetPartialTpPct,
        trailPct: targetTrailPct,
        isLaunchSnipe,
        viaUsdg: rug.viaUsdg ?? candidate.viaUsdg ?? false,
        isV4: rug.isV4 ?? candidate.isV4 ?? false,
        v4PoolKey: rug.v4PoolKey ?? candidate.v4PoolKey ?? null,
        roundtripLossPct: rug.roundtripLossPct ?? null,
        deployer: rug.deployer ?? null,
        entryLatencyMs: Date.now() - entrySignalAt,
        entryRegime: s.regime.regime,
      })

      if (!opened.ok) {
        // Never ban a ticker as a "clone farm" on normal live price drift / dump-guard aborts (post-$BEAT fix)
        const isSuspiciousAbort = opened.reason.includes('quote failed')
        const bannedNow = isSuspiciousAbort
          ? noteSymbolAnomaly(candidate.symbol, candidate.token)
          : false
        const extraBan = bannedNow ? ' [ticker banned 12h: clone farm]' : ''
        updateAgent('executor', {
          pill: 'SKIP',
          metric: opened.reason,
        })
        commitLog(
          makeEntry({
            kind: 'SKIP',
            token: candidate.symbol,
            tokenAddress: candidate.token,
            price: candidate.priceUsd,
            reason: `${opened.reason}${extraBan}`,
          }),
        )
        continue
      }

      if (candidate.isTpReentry) {
        consumeTpReentry(candidate.token)
      }
      if (candidate.isReclaimReentry) {
        consumeStopReclaim(candidate.token)
      }

      s.positions = [...s.positions, opened.position]
      s.position = s.positions[0] ?? null
      syncWatchedPositionPools(s.positions.map((p) => p.pair))
      // Snapshot entry on-chain liquidity asynchronously (0ms entry latency) for real-time HFT LP-pull front-run defense
      const snapPosId = opened.position.id
      const snapPair = opened.position.pair
      const snapV4 = Boolean(opened.position.isV4)
      void getPoolOnChainLiquidity(snapPair, snapV4)
        .then((liq) => {
          if (liq !== null && liq > 0n) {
            const p = getState().positions.find((x) => x.id === snapPosId)
            if (p) p.entryLiquidityRaw = liq.toString()
          }
        })
        .catch(() => undefined)
      s.equity = enterTrade(
        s.equity,
        opened.notionalUsd,
        opened.gasUsd,
        calcPositionsValue(s.positions),
      )

      // Stage 5: LOGGER
      s.flow.stage = 'LOG'
      const sizeTag = candidate.isTpReentry
        ? ` [TP re-entry ${trimNum(sized.pct)}%]`
        : candidate.isReclaimReentry
          ? ` [reclaim re-entry ${trimNum(sized.pct)}%]`
          : ''
      const trackLabel = isLaunchSnipe
        ? candidate.isPullback
          ? 'LAUNCH PULLBACK'
          : 'LAUNCH SNIPE'
        : isAPlusSetup
          ? 'A+ CONVICTION'
          : candidate.isPullback
            ? 'TREND PULLBACK'
            : candidate.isTpReentry
              ? 'TP RE-ENTRY'
              : candidate.isReclaimReentry
                ? 'RECLAIM'
                : 'TRACK A'
      commitLog(
        makeEntry({
          kind: 'ENTER',
          token: candidate.symbol,
          tokenAddress: candidate.token,
          sizePct: sized.pct,
          price: opened.position.entryPrice,
          reason: `[${s.regime.regime}] ${candidate.reason}${sizeTag}${sentimentTag} | ${rug.reason}`,
        }),
        { position: opened.position, trackLabel },
      )
    }

    s.flow.stage = s.positions.length > 0 ? 'EXEC' : 'SCAN'
    saveState()
    broadcast()
  } catch (error) {
    updateAgent('scanner', {
      pill: 'WARN',
      metric: `scan error: ${shortError(error)}`,
    })
    broadcast()
  } finally {
    scanning = false
  }
}

const rugStrikeMap = new Map<string, number>()

async function resolvePositionPrice(
  pos: Position,
): Promise<{ price: number; rugged: boolean; liquidityUsd: number | null }> {
  const { pair: pairAddress, token: tokenAddress, lastPrice: fallback } = pos
  if (pairAddress.toLowerCase().startsWith('0x000000000000000000000000000000000000466')) {
    const step = (Math.random() - 0.44) * 0.038
    return { price: Math.max(fallback * 0.1, fallback * (1 + step)), rugged: false, liquidityUsd: null }
  }
  // 1. Primary: real-time on-chain V3 QuoterV2 spot price via RPC (zero DexScreener cache lag)
  try {
    const ethUsd = getState().ethUsd ?? (await getEthUsd().catch(() => null))
    const onChainUsd = await getOnChainTokenPriceUsd(
      tokenAddress,
      pos.decimals,
      pos.fee,
      fallback,
      ethUsd,
      Boolean(pos.viaUsdg),
      pos.v4PoolKey ?? null,
      pos.tokenAmountRaw || null,
    )
    if (onChainUsd && onChainUsd > 0) {
      return { price: onChainUsd, rugged: false, liquidityUsd: null }
    }
    // On-chain V4 LP-Pull detector: if V4Quoter failed, verify StateView.getLiquidity(poolId) directly (bypasses stale DexScreener cache)
    if (pos.isV4 || pairAddress.length === 66) {
      const v4Liq = await getV4PoolLiquidity(pairAddress)
      if (v4Liq === 0n) {
        return { price: 0, rugged: true, liquidityUsd: 0 }
      }
    }
  } catch {
    /* fallback to DexScreener */
  }
  const estOneWaySellDragPct =
    pos.roundtripLossPct && pos.roundtripLossPct > 0
      ? Math.min(8, pos.roundtripLossPct * 0.5)
      : pos.slippagePct > 1
        ? Math.min(6, pos.slippagePct)
        : 0.5
  const fallbackBidFactor = Math.max(0.85, 1 - estOneWaySellDragPct / 100)
  // 2. Fallback: DexScreener pair & token endpoints + LP-Pull (rugged pool) detection
  try {
    const pair = await getPair(pairAddress)
    if (pair) {
      if (pair.liquidityUsd < 100) {
        return { price: 0, rugged: true, liquidityUsd: pair.liquidityUsd }
      }
      if (pair.priceUsd > 0) {
        return { price: pair.priceUsd * fallbackBidFactor, rugged: false, liquidityUsd: pair.liquidityUsd }
      }
    }
  } catch {
    /* fallback to token pairs */
  }
  try {
    const pairs = await getTokenPairs(tokenAddress)
    const match =
      pairs.find((p) => p.pairAddress.toLowerCase() === pairAddress.toLowerCase()) ?? pairs[0]
    if (match) {
      if (match.liquidityUsd < 100) {
        return { price: 0, rugged: true, liquidityUsd: match.liquidityUsd }
      }
      if (match.priceUsd > 0) {
        return { price: match.priceUsd * fallbackBidFactor, rugged: false, liquidityUsd: match.liquidityUsd }
      }
    }
  } catch {
    /* keep last known price */
  }
  return { price: fallback, rugged: false, liquidityUsd: null }
}

// Shared Open-Position Orderflow & Emergency Exit Engine (fed by BOTH 250ms HFT-WS AND 2s HTTP eth_getLogs fallback)
const emergencyExitingPools = new Set<string>()
const positionSwapFlow = new Map<string, Array<{ t: number; isSell: boolean; eth: number; txHash?: string }>>()
const seenPositionSwapKeys = new Set<string>()
const lastHttpFlowBlock = new Map<string, number>()

function getPositionFlowStats(
  poolKey: string,
  now = Date.now(),
): { sellEth60s: number; buyEth60s: number; sellCount60s: number; maxSingleSellEth60s: number } {
  const key = poolKey.toLowerCase()
  const raw = positionSwapFlow.get(key)
  if (!raw || raw.length === 0) return { sellEth60s: 0, buyEth60s: 0, sellCount60s: 0, maxSingleSellEth60s: 0 }
  const prev = raw.filter((pt) => now - pt.t <= 60_000)
  if (prev.length !== raw.length) {
    if (prev.length === 0) positionSwapFlow.delete(key)
    else positionSwapFlow.set(key, prev)
  }
  let sellEth60s = 0
  let buyEth60s = 0
  let sellCount60s = 0
  let maxSingleSellEth60s = 0
  for (const pt of prev) {
    if (pt.isSell) {
      sellEth60s += pt.eth
      if (pt.eth >= 0.03) sellCount60s += 1
      if (pt.eth > maxSingleSellEth60s) maxSingleSellEth60s = pt.eth
    } else {
      buyEth60s += pt.eth
    }
  }
  return { sellEth60s, buyEth60s, sellCount60s, maxSingleSellEth60s }
}

async function handleEmergencyLpBurn(poolKey: string): Promise<void> {
  const key = poolKey.toLowerCase()
  if (emergencyExitingPools.has(key)) return
  const s = getState()
  const pos = s.positions.find((p) => p.pair.toLowerCase() === key)
  if (!pos) return
  emergencyExitingPools.add(key)
  try {
    const curLiq = await getPoolOnChainLiquidity(pos.pair, Boolean(pos.isV4))
    const entryLiq = pos.entryLiquidityRaw ? BigInt(pos.entryLiquidityRaw) : null
    const pulledAll = curLiq === 0n
    const dropPct =
      entryLiq && entryLiq > 0n && curLiq !== null && curLiq < entryLiq
        ? Number(((entryLiq - curLiq) * 100n) / entryLiq)
        : 0
    const severePull = pulledAll || dropPct >= 35
    if (!severePull) {
      void runMonitorCycle()
      return
    }
    console.warn(
      `[HFT-FLOW] 🚨 EMERGENCY LP PULL on $${pos.symbol} (${pulledAll ? '100% drained' : `-${dropPct}% liq`}) — executing instant panic exit!`,
    )
    if (!s.positions.some((p) => p.id === pos.id)) return
    let proceeds = 0
    let exitGas = 0
    let exitPrice = 0
    let reason = pulledAll
      ? 'RUGGED: HFT-WS instant LP drain (0 liq) — slot freed, deployer banned'
      : `HFT-WS EMERGENCY EXIT: mid-trade LP pull (-${dropPct}% liquidity removed)`
    if (!pulledAll) {
      const closed = await settlePosition(pos, pos.lastPrice)
      if (closed.ok) {
        proceeds = closed.proceeds
        exitGas = closed.exitGas
        exitPrice = closed.exitPrice
      } else {
        reason = `HFT-WS EMERGENCY WRITE-OFF: LP pull (-${dropPct}% liq, ${closed.reason})`
      }
    }
    if (!s.positions.some((p) => p.id === pos.id)) return
    s.positions = s.positions.filter((p) => p.id !== pos.id)
    s.position = s.positions[0] ?? null
    positionSwapFlow.delete(key)
    lastHttpFlowBlock.delete(key)
    const exited = exitTrade(
      s.equity,
      proceeds,
      exitGas,
      pos.notionalUsd,
      pos.gasUsd,
      calcPositionsValue(s.positions),
      pos.realizedPartialUsd ?? 0,
    )
    s.equity = exited.book
    s.flow.stage = s.positions.length > 0 ? 'EXEC' : 'SCAN'
    syncWatchedPositionPools(s.positions.map((p) => p.pair))
    banTokenAddress(pos.token)
    banSymbol(pos.symbol)
    banDeployer(pos.deployer)
    noteStopLossExit(pos.token, pos.entryPrice, Date.now(), Boolean(pos.isLaunchSnipe))
    handleTrackBExit(pos, exited.totalPnlUsd, s.equity.equity)
    commitLog(
      makeEntry({
        kind: 'EXIT',
        token: pos.symbol,
        tokenAddress: pos.token,
        pnlPct: exited.pnlPct,
        pnlUsd: exited.pnlUsd,
        price: exitPrice,
        reason,
      }),
      { position: pos },
    )
    if (!config.paperMode) {
      await syncLiveWallet(false)
    }
    checkAndTripCircuitBreaker()
    saveState()
    broadcast()
  } finally {
    emergencyExitingPools.delete(key)
  }
}

async function handleWhaleCascadeExit(
  poolKey: string,
  sellEth60s: number,
  buyEth60s: number,
  sellCount60s: number,
): Promise<void> {
  const key = poolKey.toLowerCase()
  if (emergencyExitingPools.has(key)) return
  const s = getState()
  const pos = s.positions.find((p) => p.pair.toLowerCase() === key)
  if (!pos) return
  emergencyExitingPools.add(key)
  try {
    console.warn(
      `[HFT-FLOW] 🐋 TOXIC WHALE CASCADE on $${pos.symbol} (${sellEth60s.toFixed(2)} ETH sold ${sellCount60s}x vs ${buyEth60s.toFixed(2)} ETH bought in 60s) — executing immediate exit!`,
    )
    const closed = await settlePosition(pos, pos.lastPrice)
    if (!s.positions.some((p) => p.id === pos.id)) return
    if (!closed.ok) {
      console.warn(`[HFT-FLOW] Whale cascade exit failed on $${pos.symbol}: ${closed.reason} (falling back to 2s monitor)`)
      void runMonitorCycle()
      return
    }
    s.positions = s.positions.filter((p) => p.id !== pos.id)
    s.position = s.positions[0] ?? null
    positionSwapFlow.delete(key)
    lastHttpFlowBlock.delete(key)
    const exited = exitTrade(
      s.equity,
      closed.proceeds,
      closed.exitGas,
      pos.notionalUsd,
      pos.gasUsd,
      calcPositionsValue(s.positions),
      pos.realizedPartialUsd ?? 0,
    )
    s.equity = exited.book
    s.flow.stage = s.positions.length > 0 ? 'EXEC' : 'SCAN'
    syncWatchedPositionPools(s.positions.map((p) => p.pair))
    if (exited.totalPnlUsd < 0) {
      noteStopLossExit(pos.token, pos.entryPrice, Date.now(), Boolean(pos.isLaunchSnipe))
    } else if (exited.totalPnlUsd > 0 && !pos.isLaunchSnipe && closed.exitPrice > 0) {
      noteTakeProfitExit(pos.token, closed.exitPrice)
    }
    handleTrackBExit(pos, exited.totalPnlUsd, s.equity.equity)
    commitLog(
      makeEntry({
        kind: 'EXIT',
        token: pos.symbol,
        tokenAddress: pos.token,
        pnlPct: exited.pnlPct,
        pnlUsd: exited.pnlUsd,
        price: closed.exitPrice,
        reason: `HFT-WS WHALE CASCADE EXIT: ${sellEth60s.toFixed(2)} ETH sold (${sellCount60s}x) vs ${buyEth60s.toFixed(2)} ETH bought in 60s`,
      }),
      { position: pos },
    )
    if (!config.paperMode) {
      await syncLiveWallet(false)
    }
    checkAndTripCircuitBreaker()
    saveState()
    broadcast()
  } finally {
    emergencyExitingPools.delete(key)
  }
}

function ingestPositionPoolEvent(ev: {
  pool: string
  type: 'swap' | 'burn'
  isV4?: boolean
  amount0?: bigint
  amount1?: bigint
  txKey?: string
}): boolean {
  if (ev.type === 'burn') {
    console.warn(`[HFT-FLOW] LP Burn detected on open pool ${ev.pool} — immediate LP-drop & panic-exit check`)
    void handleEmergencyLpBurn(ev.pool)
    return true
  }
  if (ev.type === 'swap' && ev.amount0 !== undefined && ev.amount1 !== undefined) {
    const poolKey = ev.pool.toLowerCase()
    const s = getState()
    const pos = s.positions.find((p) => p.pair.toLowerCase() === poolKey)
    if (!pos) return false
    if (ev.txKey) {
      if (seenPositionSwapKeys.has(ev.txKey)) return false
      seenPositionSwapKeys.add(ev.txKey)
      if (seenPositionSwapKeys.size > 300) {
        const firstKey = seenPositionSwapKeys.values().next().value
        if (firstKey) seenPositionSwapKeys.delete(firstKey)
      }
    }
    const tokAddr = pos.token.toLowerCase()
    const quoteAddr = pos.viaUsdg
      ? ADDRESSES.usdg.toLowerCase()
      : pos.isV4
        ? ZERO_ADDRESS
        : ADDRESSES.weth.toLowerCase()
    const tokenIs0 = pos.v4PoolKey
      ? pos.v4PoolKey.currency0.toLowerCase() === tokAddr
      : tokAddr < quoteAddr
    const tokDelta = tokenIs0 ? ev.amount0 : ev.amount1
    const quoteDelta = tokenIs0 ? ev.amount1 : ev.amount0
    const isV4Pool = ev.isV4 ?? Boolean(pos.isV4)
    // V4 BalanceDelta is caller-signed (tokDelta < 0 => SELL); V3 Pool Swap is pool-signed (tokDelta > 0 => SELL)
    const isSell = isV4Pool ? tokDelta < 0n : tokDelta > 0n
    const absQ = quoteDelta < 0n ? -quoteDelta : quoteDelta
    const ethUsd = s.ethUsd ?? 1500
    const ethAmt = pos.viaUsdg
      ? Number(absQ) / 1e6 / Math.max(100, ethUsd)
      : Number(absQ) / 1e18
    const now = Date.now()
    if (Number.isFinite(ethAmt) && ethAmt > 0 && ethAmt < 500 && tokDelta !== 0n) {
      const ignoreSelfBuy = !isSell && now - pos.openedAt < 2_000
      const swapTxHash = ev.txKey ? ev.txKey.split(':')[0] : undefined
      const prev = (positionSwapFlow.get(poolKey) ?? []).filter((pt) => now - pt.t <= 60_000)
      if (!ignoreSelfBuy) {
        let mergedSameTx = false
        if (swapTxHash) {
          for (let m = prev.length - 1; m >= 0 && now - prev[m]!.t <= 2_000; m -= 1) {
            if (prev[m]!.txHash === swapTxHash && prev[m]!.isSell === isSell) {
              prev[m]!.eth += ethAmt
              mergedSameTx = true
              break
            }
          }
        }
        if (!mergedSameTx) {
          prev.push({ t: now, isSell, eth: ethAmt, txHash: swapTxHash })
        }
      }
      positionSwapFlow.set(poolKey, prev.slice(-100))
      const { sellEth60s, buyEth60s, sellCount60s, maxSingleSellEth60s } = getPositionFlowStats(poolKey, now)
      const poolEthSide =
        pos.entryLiquidityUsd && pos.entryLiquidityUsd > 0 && ethUsd > 0
          ? pos.entryLiquidityUsd / 2 / ethUsd
          : 0
      const standardCascade =
        sellCount60s >= 2 && sellEth60s >= poolEthSide * 0.035 && sellEth60s >= buyEth60s * 2.2
      const oneSidedDrain =
        sellCount60s >= 3 && buyEth60s < 0.02 && sellEth60s >= poolEthSide * 0.028
      const singleWhaleShock =
        maxSingleSellEth60s >= poolEthSide * 0.05 &&
        maxSingleSellEth60s >= 0.1 &&
        sellEth60s >= buyEth60s * 3.0
      if (poolEthSide > 0 && (standardCascade || oneSidedDrain || singleWhaleShock)) {
        void handleWhaleCascadeExit(poolKey, sellEth60s, buyEth60s, Math.max(1, sellCount60s))
        return true
      }
    }
  }
  return false
}

async function runMonitorCycle(): Promise<void> {
  checkSleepWakeJump()
  if (monitoring) return
  const s = getState()
  if (s.paused || s.positions.length === 0) return
  monitoring = true
  try {
    const snapshot = [...s.positions]
    let anyClosed = false

    for (const pos of snapshot) {
      const currentIdx = s.positions.findIndex((p) => p.id === pos.id)
      if (currentIdx === -1) continue
      const poolKey = pos.pair.toLowerCase()
      if (emergencyExitingPools.has(poolKey)) continue

      // HTTP eth_getLogs orderflow fallback when WebSocket RPC is unavailable (e.g. Robinhood public RPC 400 Bad Request)
      if (!isHftWsConnected() && !emergencyExitingPools.has(poolKey)) {
        const polled = await pollOpenPositionPoolEvents(pos.pair, Boolean(pos.isV4), lastHttpFlowBlock.get(poolKey))
        if (polled.lastBlock != null) lastHttpFlowBlock.set(poolKey, polled.lastBlock)
        let triggeredEmergency = false
        for (const ev of polled.events) {
          if (ingestPositionPoolEvent(ev)) {
            triggeredEmergency = true
            break
          }
        }
        if (triggeredEmergency || emergencyExitingPools.has(poolKey) || !s.positions.some((p) => p.id === pos.id)) {
          continue
        }
      }

      const resolved = await resolvePositionPrice(pos)
      if (emergencyExitingPools.has(poolKey) || !s.positions.some((p) => p.id === pos.id)) continue
      if (resolved.rugged) {
        const strikes = (rugStrikeMap.get(pos.id) ?? 0) + 1
        rugStrikeMap.set(pos.id, strikes)
        if (strikes >= 2) {
          rugStrikeMap.delete(pos.id)
          s.positions = s.positions.filter((p) => p.id !== pos.id)
          s.position = s.positions[0] ?? null
          const remainingVal = calcPositionsValue(s.positions)
          const exited = exitTrade(
            s.equity,
            0,
            0,
            pos.notionalUsd,
            pos.gasUsd,
            remainingVal,
            pos.realizedPartialUsd ?? 0,
          )
          s.equity = exited.book
          anyClosed = true
          banTokenAddress(pos.token)
          banSymbol(pos.symbol)
          banDeployer(pos.deployer)
          noteStopLossExit(pos.token, pos.entryPrice, Date.now(), Boolean(pos.isLaunchSnipe))
          handleTrackBExit(pos, exited.totalPnlUsd, s.equity.equity)
          commitLog(
            makeEntry({
              kind: 'EXIT',
              token: pos.symbol,
              tokenAddress: pos.token,
              pnlPct: exited.pnlPct,
              pnlUsd: exited.pnlUsd,
              price: 0,
              reason: `RUGGED: LP pulled ($${Math.round(resolved.liquidityUsd ?? 0)} liq) — slot freed, ticker banned 12h`,
            }),
            { position: pos },
          )
          continue
        }
      } else {
        rugStrikeMap.delete(pos.id)
      }

      const liveIdx = s.positions.findIndex((p) => p.id === pos.id)
      if (liveIdx === -1) continue
      const freshPos = s.positions[liveIdx]
      const livePrice = resolved.price > 0 ? resolved.price : freshPos.lastPrice
      const flowStats = getPositionFlowStats(poolKey)
      const ethUsdNow = s.ethUsd ?? 1500
      const posPoolEthSide =
        freshPos.entryLiquidityUsd && freshPos.entryLiquidityUsd > 0 && ethUsdNow > 0
          ? freshPos.entryLiquidityUsd / 2 / ethUsdNow
          : 0
      const singleWhaleBreach =
        posPoolEthSide > 0 &&
        flowStats.maxSingleSellEth60s >= posPoolEthSide * 0.025 &&
        flowStats.sellEth60s > flowStats.buyEth60s * 1.5
      const sellCascadeConfirmed =
        (flowStats.sellCount60s >= 2 && flowStats.sellEth60s > flowStats.buyEth60s * 1.5) ||
        singleWhaleBreach
      const marked = markPosition(freshPos, livePrice, { skipAntiWick: sellCascadeConfirmed })

      s.positions[liveIdx] = marked.position
      s.position = s.positions[0] ?? null
      s.equity = markEquity(s.equity, calcPositionsValue(s.positions))

      if (marked.partialTakeProfit) {
        if (emergencyExitingPools.has(poolKey) || !s.positions.some((p) => p.id === marked.position.id)) continue
        const partial = await settlePartialPosition(marked.position, livePrice, 0.5)
        if (emergencyExitingPools.has(poolKey) || !s.positions.some((p) => p.id === marked.position.id)) continue
        if (!partial.ok) {
          commitLog(
            makeEntry({
              kind: 'SKIP',
              token: marked.position.symbol,
              tokenAddress: marked.position.token,
              price: livePrice,
              reason: partial.reason,
            }),
          )
          continue
        }
        const partialIdx = s.positions.findIndex((p) => p.id === marked.position.id)
        if (partialIdx !== -1) s.positions[partialIdx] = partial.remainingPosition
        s.position = s.positions[0] ?? null
        const booked = bookPartialExit(
          s.equity,
          partial.proceeds,
          partial.exitGas,
          partial.closedNotional,
          partial.closedEntryGas,
          calcPositionsValue(s.positions),
        )
        s.equity = booked.book
        commitLog(
          makeEntry({
            kind: 'EXIT',
            token: marked.position.symbol,
            tokenAddress: marked.position.token,
            pnlPct: booked.pnlPct,
            pnlUsd: booked.pnlUsd,
            price: partial.exitPrice,
            reason: `partial take profit 50% @ +${trimNum(marked.position.partialTpPct ?? 8)}% (runner stop locked ${marked.position.isLaunchSnipe ? `+${trimNum(config.launchPartialFloorPct)}%` : '+2%'}, target +${trimNum(partial.remainingPosition.takeProfitPct)}%)`,
          }),
          { position: marked.position, isPartialExit: true },
        )
        continue
      }

      if (marked.exitReason) {
        if (emergencyExitingPools.has(poolKey) || !s.positions.some((p) => p.id === marked.position.id)) continue
        const closed = await settlePosition(marked.position, livePrice)
        if (emergencyExitingPools.has(poolKey) || !s.positions.some((p) => p.id === marked.position.id)) continue
        if (!closed.ok) {
          const isBalanceWiped = closed.reason.includes('no tokens in wallet')
          const isV4DeadPool =
            !isBalanceWiped &&
            (marked.position.isV4 || marked.position.pair.length === 66) &&
            closed.reason.includes('exit quote failed') &&
            (await getV4PoolLiquidity(marked.position.pair)) === 0n
          if (emergencyExitingPools.has(poolKey) || !s.positions.some((p) => p.id === marked.position.id)) continue
          if (isBalanceWiped || isV4DeadPool) {
            rugStrikeMap.delete(marked.position.id)
            s.positions = s.positions.filter((p) => p.id !== marked.position.id)
            s.position = s.positions[0] ?? null
            positionSwapFlow.delete(poolKey)
            lastHttpFlowBlock.delete(poolKey)
            const remainingVal = calcPositionsValue(s.positions)
            const exited = exitTrade(
              s.equity,
              0,
              0,
              marked.position.notionalUsd,
              marked.position.gasUsd,
              remainingVal,
              marked.position.realizedPartialUsd ?? 0,
            )
            s.equity = exited.book
            anyClosed = true
            banTokenAddress(marked.position.token)
            banSymbol(marked.position.symbol)
            banDeployer(marked.position.deployer)
            noteStopLossExit(marked.position.token, marked.position.entryPrice, Date.now(), Boolean(marked.position.isLaunchSnipe))
            handleTrackBExit(marked.position, exited.totalPnlUsd, s.equity.equity)
            commitLog(
              makeEntry({
                kind: 'EXIT',
                token: marked.position.symbol,
                tokenAddress: marked.position.token,
                pnlPct: exited.pnlPct,
                pnlUsd: exited.pnlUsd,
                price: 0,
                reason: isBalanceWiped
                  ? 'RUGGED: token balance wiped to 0 in wallet (forced-burn / backdoor scam) — slot freed, ticker banned 12h'
                  : 'RUGGED: V4 StateView liquidity = 0 on exit — slot freed, ticker banned 12h',
              }),
              { position: marked.position },
            )
            continue
          }
          commitLog(
            makeEntry({
              kind: 'SKIP',
              token: marked.position.symbol,
              tokenAddress: marked.position.token,
              price: livePrice,
              reason: closed.reason,
            }),
          )
          continue
        }
        s.positions = s.positions.filter((p) => p.id !== marked.position.id)
        s.position = s.positions[0] ?? null
        positionSwapFlow.delete(poolKey)
        lastHttpFlowBlock.delete(poolKey)
        const remainingVal = calcPositionsValue(s.positions)
        const exited = exitTrade(
          s.equity,
          closed.proceeds,
          closed.exitGas,
          marked.position.notionalUsd,
          marked.position.gasUsd,
          remainingVal,
          marked.position.realizedPartialUsd ?? 0,
        )
        s.equity = exited.book
        anyClosed = true

        // Track post-TP quick re-entry window on ANY profitable Track A exit (>= +5% incl. trailing profit)
        // vs 4h cooldown on net-losing exits (reclaim disabled for Track B launches to avoid bull traps)
        const isProfitableTrackAExit =
          !marked.position.isLaunchSnipe &&
          (marked.exitReason.startsWith('take profit') || (exited.totalPnlUsd > 0 && exited.pnlPct >= 5))
        if (isProfitableTrackAExit) {
          noteTakeProfitExit(marked.position.token, livePrice)
        } else if (exited.totalPnlUsd < 0) {
          noteStopLossExit(marked.position.token, marked.position.entryPrice, Date.now(), Boolean(marked.position.isLaunchSnipe))
        }
        handleTrackBExit(marked.position, exited.totalPnlUsd, s.equity.equity)

        commitLog(
          makeEntry({
            kind: 'EXIT',
            token: marked.position.symbol,
            tokenAddress: marked.position.token,
            pnlPct: exited.pnlPct,
            pnlUsd: exited.pnlUsd,
            price: closed.exitPrice,
            reason: marked.exitReason,
          }),
          { position: marked.position },
        )
      }
    }

    s.flow.stage = s.positions.length > 0 ? 'EXEC' : 'SCAN'
    if (anyClosed) {
      syncWatchedPositionPools(s.positions.map((p) => p.pair))
      if (!config.paperMode) {
        await syncLiveWallet(false)
      }
      checkAndTripCircuitBreaker()
    }
    saveState()
    broadcast()
  } catch (error) {
    updateAgent('executor', {
      pill: 'WARN',
      metric: `monitor err: ${shortError(error)}`,
    })
    broadcast()
  } finally {
    monitoring = false
  }
}

// --- Open-Position Shutdown Protection (SIGINT / SIGTERM) ---
let lastShutdownWarnAt = 0

function handleShutdownSignal(signal: string): void {
  const s = getState()
  if (s.positions.length === 0) {
    saveState()
    process.exit(0)
  }

  const symbols = s.positions.map((p) => `$${p.symbol}`).join(', ')
  const now = Date.now()
  if (now - lastShutdownWarnAt < 5_000) {
    console.error(
      `\x1b[31m\x1b[1m[${signal}] Force exit confirmed while ${symbols} open. Shutting down...\x1b[0m`,
    )
    saveState()
    process.exit(0)
  }

  lastShutdownWarnAt = now
  console.error(
    `\n\x1b[31m\x1b[1m⚠️ WARNING: Active open position (${symbols})! Closing the terminal now will leave the position unmanaged without trailing stop-loss. Press Ctrl+C again within 5 seconds to force exit, or close the trade in the dashboard first.\x1b[0m\n`,
  )
}

process.on('SIGINT', () => handleShutdownSignal('SIGINT'))
process.on('SIGTERM', () => handleShutdownSignal('SIGTERM'))

async function boot(): Promise<void> {
  getState()
  checkAndTripCircuitBreaker()
  if (config.warnings.length > 0) {
    for (const warning of config.warnings) {
      console.warn(`[config] ${warning}`)
    }
  }

  server.listen(config.port, '127.0.0.1', () => {
    console.log(
      `[robinhood-terminal] backend listening on http://127.0.0.1:${config.port} (chainId=${config.chainId}, paperMode=${config.paperMode}, maxOpenPositions=${config.maxOpenPositions})`,
    )
  })

  await probeRpc().catch(() => undefined)
  syncRpcHeader(getState())
  watchChain()
  // Backfill recent Factory PoolCreated V3 pools (~2h) on boot so fresh WETH & USDG launches are indexed immediately
  void backfillRecentPools((ev) => {
    notePool({
      pool: ev.pool,
      token0: ev.token0,
      token1: ev.token1,
      fee: ev.fee,
      seenAt: Date.now(),
      nextTry: 0,
    })
  })
  const bootState = getState()
  syncWatchedPositionPools(bootState.positions.map((p) => p.pair))

  // HFT WebSocket RPC Stream (sub-second PoolCreated + instant open-position Swap/Burn + Orderflow Burst Scan)
  let wsMonitorTimer: ReturnType<typeof setTimeout> | null = null
  let wsScanTimer: ReturnType<typeof setTimeout> | null = null
  startHftWsStream({
    onPool: (ev) => {
      notePool({
        pool: ev.pool,
        token0: ev.token0,
        token1: ev.token1,
        fee: ev.fee,
        seenAt: Date.now(),
        nextTry: 0,
      })
    },
    onPositionEvent: (ev) => {
      if (ingestPositionPoolEvent(ev)) return
      if (!wsMonitorTimer) {
        wsMonitorTimer = setTimeout(() => {
          wsMonitorTimer = null
          void runMonitorCycle()
        }, 250)
      }
    },
    onOrderflowBurst: () => {
      if (!wsScanTimer && !getState().paused) {
        wsScanTimer = setTimeout(() => {
          wsScanTimer = null
          void runScanCycle()
        }, 250)
      }
    },
  })

  if (!config.paperMode) {
    await syncLiveWallet(true)
  }

  // Initial scan immediately, then every 5 seconds
  void runScanCycle()
  if (!isHftWsConnected()) {
    void pollV4OrderflowAndLaunchesHttp()
  }
  setInterval(() => {
    void runScanCycle()
  }, 5_000)

  // Public-RPC HTTP fallback for V4 orderflow/tape & new launches (runs only when WSS is disconnected)
  setInterval(() => {
    if (!isHftWsConnected() && !getState().paused) {
      void pollV4OrderflowAndLaunchesHttp()
    }
  }, 5_000)

  // High-frequency Smart-Money Wallet Radar poll every 6 seconds (3.3x faster copy-trade reaction)
  setInterval(() => {
    const wallets = getSmartWallets()
    if (wallets.length > 0 && !getState().paused) {
      void pollSmartMoneyTransfers(wallets, (tokenAddr, walletAddr) => {
        noteSmartMoneyBuy(tokenAddr, walletAddr)
      })
    }
  }, 6_000)

  // Periodic incremental on-chain V4+V3 pool discovery every 90s (zero missed pools even if WSS drops during RPC failover)
  setInterval(() => {
    void pollRecentPoolsIncremental((ev) => {
      notePool({
        pool: ev.pool,
        token0: ev.token0,
        token1: ev.token1,
        fee: ev.fee,
        seenAt: Date.now(),
        nextTry: 0,
      })
    })
  }, 90_000)

  // Monitor open positions every 2 seconds (on-chain QuoterV2 primary + DexScreener fallback)
  setInterval(() => {
    void runMonitorCycle()
  }, 2_000)
}

void boot()
