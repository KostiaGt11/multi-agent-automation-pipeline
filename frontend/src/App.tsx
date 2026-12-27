import React, { useEffect, useMemo, useRef, useState } from 'react'
import {
  Activity,
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Cpu,
  DollarSign,
  FileText,
  Filter,
  History,
  Layers,
  Moon,
  Pause,
  Play,
  Radio,
  RefreshCw,
  ShieldCheck,
  Sun,
  Terminal,
  TrendingUp,
  Zap,
} from './icons'
import type { AgentId, DecisionKind, EquityPoint, LogEntry, Mark, Position, TerminalState } from './types'

const AGENT_ORDER: AgentId[] = ['scanner', 'rugCheck', 'sentiment', 'sizer', 'executor', 'logger', 'equity']

const PIPELINE_STAGES = [
  { id: 'SCAN', label: '1. SCAN', desc: 'DexScreener 5s + Block Watch' },
  { id: 'CHECK', label: '2. CHECK', desc: 'Liq, Age & Honeypot Sim' },
  { id: 'SIZE', label: '3. SIZE', desc: '% of Live Equity' },
  { id: 'EXEC', label: '4. EXEC', desc: 'Paper / V3 Router Swap' },
  { id: 'LOG', label: '5. LOG', desc: 'night.log + WS + Webhook' },
]

function fmtUsd(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '$0.00'
  const sign = value < 0 ? '-' : ''
  return `${sign}$${Math.abs(value).toFixed(2)}`
}

function fmtCompactUsd(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '$0'
  const abs = Math.abs(value)
  const sign = value < 0 ? '-' : ''
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`
  if (abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(1)}k`
  return `${sign}$${abs.toFixed(0)}`
}

function fmtPrice(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value) || value === 0) return '—'
  const abs = Math.abs(value)
  if (abs >= 100) return `$${value.toFixed(2)}`
  if (abs >= 1) return `$${value.toFixed(4)}`
  if (abs >= 0.001) return `$${value.toFixed(6)}`
  return `$${value.toExponential(3)}`
}

function fmtSignedPct(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value)) return '0.00%'
  const sign = value > 0 ? '+' : ''
  return `${sign}${value.toFixed(2)}%`
}

function pillStyle(pill: string): string {
  const upper = pill.toUpperCase()
  if (upper === 'PASS' || upper === 'LIVE' || upper === 'READY' || upper === 'SIGNAL') {
    return 'bg-emerald-100 text-emerald-900 border-emerald-400'
  }
  if (upper === 'SCAN' || upper === 'CHECK' || upper === 'SIZE' || upper === 'PAPER') {
    return 'bg-amber-100 text-amber-900 border-amber-400'
  }
  if (upper === 'FILTER' || upper === 'FILTERED' || upper === 'WARN' || upper === 'HALT') {
    return 'bg-rose-100 text-rose-900 border-rose-500'
  }
  return 'bg-zinc-200 text-zinc-700 border-zinc-400'
}

function decisionBadge(kind: DecisionKind): string {
  switch (kind) {
    case 'ENTER':
      return 'bg-emerald-100 text-emerald-900 border-emerald-500'
    case 'EXIT':
      return 'bg-sky-100 text-sky-900 border-sky-500'
    case 'FILTERED':
      return 'bg-rose-100 text-rose-900 border-rose-500'
    case 'CIRCUIT_BREAKER':
      return 'bg-rose-600 text-white border-zinc-900'
    case 'SKIP':
    default:
      return 'bg-zinc-200 text-zinc-800 border-zinc-400'
  }
}

function agentIcon(id: AgentId) {
  switch (id) {
    case 'scanner':
      return <Radio className="w-4 h-4 text-zinc-700" />
    case 'rugCheck':
      return <ShieldCheck className="w-4 h-4 text-zinc-700" />
    case 'sentiment':
      return <Activity className="w-4 h-4 text-zinc-700" />
    case 'sizer':
      return <DollarSign className="w-4 h-4 text-zinc-700" />
    case 'executor':
      return <Cpu className="w-4 h-4 text-zinc-700" />
    case 'logger':
      return <FileText className="w-4 h-4 text-zinc-700" />
    case 'equity':
      return <TrendingUp className="w-4 h-4 text-zinc-700" />
  }
}

function fmtClock(ts: number, showSeconds = true): string {
  const d = new Date(ts)
  const p = (n: number) => String(n).padStart(2, '0')
  return showSeconds
    ? `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
    : `${p(d.getHours())}:${p(d.getMinutes())}`
}

function fmtSpan(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000))
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min}m ${sec % 60}s`
  const hr = Math.floor(min / 60)
  return `${hr}h ${min % 60}m`
}

interface ChartRefLine {
  value: number
  label: string
  color: string
  soft?: boolean
}

function RichChart({
  points,
  stroke = '#059669',
  darkMode = false,
  formatVal = fmtUsd,
  baseline = null,
  entryPoint = null,
  refLines = [],
  extraMeta = null,
  chartId = 'main',
}: {
  points: { t: number; v: number }[]
  stroke?: string
  darkMode?: boolean
  formatVal?: (v: number) => string
  baseline?: number | null
  entryPoint?: { t: number; v: number } | null
  refLines?: ChartRefLine[]
  extraMeta?: string | null
  chartId?: string
}) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null)

  if (points.length < 2) {
    return (
      <div className="h-[132px] flex items-center justify-center text-xs font-mono text-zinc-400 border border-dashed border-zinc-300 bg-zinc-50/60">
        Collecting time-series marks...
      </div>
    )
  }

  const W = 520
  const H = 122
  const padL = 8
  const padR = 72
  const padT = 12
  const padB = 20
  const plotW = W - padL - padR
  const plotH = H - padT - padB

  const values = points.map((p) => p.v)
  const dataMin = Math.min(...values)
  const dataMax = Math.max(...values)
  const dataSpan = Math.max(dataMax - dataMin, Math.abs(dataMax) * 0.002 || 0.01)

  let minV = dataMin
  let maxV = dataMax
  if (entryPoint && Number.isFinite(entryPoint.v)) {
    minV = Math.min(minV, entryPoint.v)
    maxV = Math.max(maxV, entryPoint.v)
  }

  const hiddenTopNotes: string[] = []
  for (const rl of refLines) {
    if (!Number.isFinite(rl.value)) continue
    if (rl.soft) {
      const nextMin = Math.min(minV, rl.value)
      const nextMax = Math.max(maxV, rl.value)
      if (nextMax - nextMin <= dataSpan * 4.5) {
        minV = nextMin
        maxV = nextMax
      } else {
        hiddenTopNotes.push(`${rl.label} ${formatVal(rl.value)}`)
      }
    } else {
      minV = Math.min(minV, rl.value)
      maxV = Math.max(maxV, rl.value)
    }
  }

  const rawSpan = maxV - minV || Math.abs(maxV) * 0.01 || 1
  minV -= rawSpan * 0.08
  maxV += rawSpan * 0.08
  const span = maxV - minV || 1
  const midV = (minV + maxV) / 2

  const xOf = (i: number) => padL + (i / (points.length - 1)) * plotW
  const yOf = (v: number) => padT + plotH - ((v - minV) / span) * plotH

  const polyPoints = points.map((p, i) => `${xOf(i).toFixed(1)},${yOf(p.v).toFixed(1)}`)
  const areaPoints = [
    `${padL},${(padT + plotH).toFixed(1)}`,
    ...polyPoints,
    `${(padL + plotW).toFixed(1)},${(padT + plotH).toFixed(1)}`,
  ].join(' ')

  let peakIdx = 0
  let lowIdx = 0
  for (let i = 1; i < points.length; i += 1) {
    if (points[i].v > points[peakIdx].v) peakIdx = i
    if (points[i].v < points[lowIdx].v) lowIdx = i
  }

  const firstPt = points[0]
  const midPt = points[Math.floor((points.length - 1) / 2)]
  const lastPt = points[points.length - 1]
  const spanMs = Math.max(0, lastPt.t - firstPt.t)
  const showSec = spanMs < 2 * 60 * 60 * 1000

  const refBase = baseline != null && baseline > 0 ? baseline : firstPt.v
  const activePt = hoverIdx != null && points[hoverIdx] ? points[hoverIdx] : lastPt
  const activeDeltaPct = refBase > 0 ? ((activePt.v - refBase) / refBase) * 100 : 0
  const activeDeltaAbs = activePt.v - refBase

  const gridStroke = darkMode ? '#1e293b' : '#e4e4e7'
  const axisFill = darkMode ? '#8494ab' : '#71717a'
  const badgeBg = darkMode ? '#0f172a' : '#ffffff'
  const gradId = `grad-${chartId}-${stroke.replace('#', '')}`

  const handleMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect()
    if (!rect.width) return
    const relX = ((e.clientX - rect.left) / rect.width) * W
    const frac = Math.min(1, Math.max(0, (relX - padL) / plotW))
    setHoverIdx(Math.round(frac * (points.length - 1)))
  }

  return (
    <div className="rich-chart-wrap font-mono">
      {/* Compact single-line telemetry / hover readout */}
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5 text-[10px] mb-1 px-0.5">
        {hoverIdx != null && points[hoverIdx] ? (
          <div className="flex items-center gap-2 text-zinc-800">
            <span className="font-bold text-zinc-500">{fmtClock(activePt.t, true)}</span>
            <span className="font-bold text-zinc-900">{formatVal(activePt.v)}</span>
            <span
              className={`font-bold ${
                activeDeltaPct >= 0 ? 'text-emerald-700' : 'text-rose-700'
              }`}
            >
              ({fmtSignedPct(activeDeltaPct)})
            </span>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-zinc-500">
            <span>
              H <strong className="text-zinc-800">{formatVal(dataMax)}</strong>
            </span>
            <span>
              L <strong className="text-zinc-800">{formatVal(dataMin)}</strong>
            </span>
            <span>
              Δ{' '}
              <strong className={activeDeltaPct >= 0 ? 'text-emerald-700' : 'text-rose-700'}>
                {fmtSignedPct(activeDeltaPct)}
                {formatVal === fmtUsd ? ` (${fmtUsd(activeDeltaAbs)})` : ''}
              </strong>
            </span>
            <span>
              SPAN <strong className="text-zinc-700">{fmtSpan(spanMs)}</strong>
            </span>
          </div>
        )}
        <div className="flex items-center gap-2 text-[10px]">
          {hiddenTopNotes.map((note) => (
            <span
              key={note}
              className="px-1 py-0 bg-emerald-50 border border-emerald-300 text-emerald-700 font-bold"
            >
              ↑ {note}
            </span>
          ))}
          {extraMeta && <span className="text-zinc-500">{extraMeta}</span>}
        </div>
      </div>

      {/* Annotated interactive SVG */}
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="w-full h-[126px] block cursor-crosshair"
        onMouseMove={handleMove}
        onMouseLeave={() => setHoverIdx(null)}
      >
        <defs>
          <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stopColor={stroke} stopOpacity={darkMode ? 0.28 : 0.18} />
            <stop offset="100%" stopColor={stroke} stopOpacity="0.01" />
          </linearGradient>
        </defs>

        {/* Horizontal gridlines + Right Y-axis values */}
        {[
          { y: padT, v: maxV },
          { y: padT + plotH / 2, v: midV },
          { y: padT + plotH, v: minV },
        ].map((g, idx) => (
          <g key={idx}>
            <line
              x1={padL}
              y1={g.y}
              x2={padL + plotW}
              y2={g.y}
              stroke={gridStroke}
              strokeWidth="1"
              strokeDasharray="2 3"
            />
            <text
              x={padL + plotW + 5}
              y={g.y + 3}
              fill={axisFill}
              fontSize="9"
              fontFamily="IBM Plex Mono, monospace"
            >
              {formatVal(g.v)}
            </text>
          </g>
        ))}

        {/* Reference levels (ENTRY, STOP, TP, START, DAY BASE) */}
        {refLines.map((rl, idx) => {
          if (!Number.isFinite(rl.value) || rl.value < minV || rl.value > maxV) return null
          const y = yOf(rl.value)
          return (
            <g key={`${rl.label}-${idx}`}>
              <line
                x1={padL}
                y1={y}
                x2={padL + plotW}
                y2={y}
                stroke={rl.color}
                strokeWidth="1"
                strokeDasharray="4 3"
                strokeOpacity="0.85"
              />
              <rect
                x={padL + 2}
                y={Math.max(padT - 8, y - 9)}
                width={rl.label.length * 5.4 + 8}
                height="11"
                rx="1.5"
                fill={badgeBg}
                stroke={rl.color}
                strokeWidth="0.75"
              />
              <text
                x={padL + 6}
                y={Math.max(padT, y - 1)}
                fill={rl.color}
                fontSize="8"
                fontWeight="700"
                fontFamily="IBM Plex Mono, monospace"
              >
                {rl.label}
              </text>
            </g>
          )
        })}

        {/* Area & Price/Equity Line */}
        <polygon points={areaPoints} fill={`url(#${gradId})`} />
        <polyline
          fill="none"
          stroke={stroke}
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          points={polyPoints.join(' ')}
        />

        {/* Entry Point Marker */}
        {entryPoint && Number.isFinite(entryPoint.v) && (
          <g>
            <circle
              cx={xOf(0)}
              cy={yOf(entryPoint.v)}
              r="4"
              fill={badgeBg}
              stroke="#f59e0b"
              strokeWidth="2"
            />
          </g>
        )}

        {/* Peak & Low Markers */}
        {peakIdx > 0 && peakIdx < points.length - 1 && (
          <circle cx={xOf(peakIdx)} cy={yOf(points[peakIdx].v)} r="2.5" fill="#10b981" />
        )}
        {lowIdx > 0 && lowIdx < points.length - 1 && lowIdx !== peakIdx && (
          <circle cx={xOf(lowIdx)} cy={yOf(points[lowIdx].v)} r="2.5" fill="#f43f5e" />
        )}

        {/* Live End Dot + Current Value Pill on Y-Axis */}
        <circle
          cx={xOf(points.length - 1)}
          cy={yOf(lastPt.v)}
          r="5"
          fill={stroke}
          fillOpacity="0.22"
        />
        <circle cx={xOf(points.length - 1)} cy={yOf(lastPt.v)} r="2.7" fill={stroke} />
        <g>
          <rect
            x={padL + plotW + 2}
            y={Math.min(padT + plotH - 7, Math.max(padT - 6, yOf(lastPt.v) - 6.5))}
            width="67"
            height="13"
            rx="2"
            fill={stroke}
          />
          <text
            x={padL + plotW + 5}
            y={Math.min(padT + plotH + 2.5, Math.max(padT + 3.5, yOf(lastPt.v) + 3))}
            fill="#ffffff"
            fontSize="8.5"
            fontWeight="700"
            fontFamily="IBM Plex Mono, monospace"
          >
            {formatVal(lastPt.v)}
          </text>
        </g>

        {/* Interactive Hover Crosshair */}
        {hoverIdx != null && points[hoverIdx] && (
          <g>
            <line
              x1={xOf(hoverIdx)}
              y1={padT}
              x2={xOf(hoverIdx)}
              y2={padT + plotH}
              stroke={darkMode ? '#94a3b8' : '#52525b'}
              strokeWidth="1"
              strokeDasharray="2 2"
            />
            <circle
              cx={xOf(hoverIdx)}
              cy={yOf(points[hoverIdx].v)}
              r="4"
              fill={badgeBg}
              stroke={stroke}
              strokeWidth="2"
            />
          </g>
        )}

        {/* Bottom X-axis Period Timestamps */}
        <text
          x={padL}
          y={H - 4}
          fill={axisFill}
          fontSize="9"
          fontFamily="IBM Plex Mono, monospace"
        >
          {fmtClock(firstPt.t, showSec)}
        </text>
        <text
          x={padL + plotW / 2}
          y={H - 4}
          textAnchor="middle"
          fill={axisFill}
          fontSize="9"
          fontFamily="IBM Plex Mono, monospace"
        >
          {fmtClock(midPt.t, showSec)}
        </text>
        <text
          x={padL + plotW}
          y={H - 4}
          textAnchor="end"
          fill={axisFill}
          fontSize="9"
          fontFamily="IBM Plex Mono, monospace"
        >
          {fmtClock(lastPt.t, showSec)}
        </text>
      </svg>
    </div>
  )
}

export default function App() {
  const [state, setState] = useState<TerminalState | null>(null)
  const [wsConnected, setWsConnected] = useState(false)
  const [busyAction, setBusyAction] = useState(false)
  const [historyFilter, setHistoryFilter] = useState<'ALL' | DecisionKind>('ALL')
  const [autoScroll, setAutoScroll] = useState(true)
  const [selectedPosId, setSelectedPosId] = useState<string | null>(null)
  const [darkMode, setDarkMode] = useState<boolean>(() => {
    try {
      return document.documentElement.classList.contains('dark') || localStorage.getItem('rh_terminal_theme') === 'dark'
    } catch {
      return false
    }
  })
  const [chartTab, setChartTab] = useState<'AUTO' | 'TRADE' | 'EQUITY'>('AUTO')
  const [equityRange, setEquityRange] = useState<'15M' | '1H' | '6H' | 'ALL'>('ALL')
  const [sentimentBusy, setSentimentBusy] = useState(false)
  const [sentimentErr, setSentimentErr] = useState<string | null>(null)
  const [kolInput, setKolInput] = useState('')
  const logContainerRef = useRef<HTMLDivElement | null>(null)

  useEffect(() => {
    document.documentElement.classList.toggle('dark', darkMode)
    try {
      localStorage.setItem('rh_terminal_theme', darkMode ? 'dark' : 'light')
    } catch {
      /* ignore storage errors */
    }
  }, [darkMode])

  const apiBase = ''
  const [timerNow, setTimerNow] = useState<number>(() => Date.now())

  useEffect(() => {
    const t = setInterval(() => setTimerNow(Date.now()), 1000)
    return () => clearInterval(t)
  }, [])

  const openPositions: Position[] = useMemo(() => {
    if (!state) return []
    if (Array.isArray(state.positions)) return state.positions
    return state.position ? [state.position] : []
  }, [state])

  const maxSlots = state?.maxOpenPositions ?? 3

  const activePosition: Position | null = useMemo(() => {
    if (openPositions.length === 0) return null
    if (selectedPosId) {
      const found = openPositions.find((p) => p.id === selectedPosId)
      if (found) return found
    }
    return openPositions[0]
  }, [openPositions, selectedPosId])

  // Open-Position Shutdown Protection: warn before closing browser tab if any position is open
  useEffect(() => {
    if (openPositions.length === 0) {
      window.onbeforeunload = null
      return
    }
    const syms = openPositions.map((p) => `$${p.symbol}`).join(', ')
    const handleBeforeUnload = (e: BeforeUnloadEvent) => {
      const msg = `Active open position(s) (${syms})! Closing this tab may leave your trades unmonitored.`
      e.preventDefault()
      e.returnValue = msg
      return msg
    }
    window.addEventListener('beforeunload', handleBeforeUnload)
    return () => {
      window.removeEventListener('beforeunload', handleBeforeUnload)
    }
  }, [openPositions])

  useEffect(() => {
    let active = true
    let ws: WebSocket | null = null
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null

    const fetchInitial = async () => {
      try {
        const res = await fetch(`${apiBase}/api/state`)
        if (res.ok && active) {
          const data = (await res.json()) as TerminalState
          setState(data)
          return
        }
      } catch {
        /* fallback to direct port 8787 */
      }
      try {
        const res = await fetch('http://127.0.0.1:8787/api/state')
        if (res.ok && active) {
          const data = (await res.json()) as TerminalState
          setState(data)
        }
      } catch {
        /* retry via WS or poll */
      }
    }

    const connectWs = () => {
      if (!active) return
      const wsUrl = `${window.location.protocol === 'https:' ? 'wss:' : 'ws:'}//${window.location.host}/ws`

      ws = new WebSocket(wsUrl)
      ws.onopen = () => {
        if (active) setWsConnected(true)
      }
      ws.onmessage = (event) => {
        try {
          const parsed = JSON.parse(String(event.data)) as { type?: string; data?: TerminalState }
          if (parsed.type === 'state' && parsed.data && active) {
            setState(parsed.data)
          }
        } catch {
          /* ignore malformed message */
        }
      }
      ws.onclose = () => {
        if (!active) return
        setWsConnected(false)
        reconnectTimer = setTimeout(connectWs, 2500)
      }
      ws.onerror = () => {
        ws?.close()
      }
    }

    void fetchInitial()
    connectWs()

    const pollInterval = setInterval(() => {
      void fetchInitial()
    }, 5000)

    return () => {
      active = false
      clearInterval(pollInterval)
      if (reconnectTimer) clearTimeout(reconnectTimer)
      ws?.close()
    }
  }, [apiBase])

  useEffect(() => {
    if (!autoScroll || !logContainerRef.current) return
    const el = logContainerRef.current
    el.scrollTop = el.scrollHeight
  }, [state?.events.length, autoScroll])

  const handleTogglePause = async () => {
    if (!state || busyAction) return
    setBusyAction(true)
    try {
      const res = await fetch(`${apiBase}/api/pause`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ paused: !state.paused }),
      })
      if (res.ok) {
        setState((await res.json()) as TerminalState)
      }
    } finally {
      setBusyAction(false)
    }
  }

  const handleResetDailyLimit = async (alsoResume = false) => {
    if (busyAction) return
    setBusyAction(true)
    try {
      const res = await fetch(`${apiBase}/api/reset-daily`, { method: 'POST' })
      if (res.ok) {
        setState((await res.json()) as TerminalState)
      }
      if (alsoResume) {
        const res2 = await fetch(`${apiBase}/api/resume`, { method: 'POST' })
        if (res2.ok) {
          setState((await res2.json()) as TerminalState)
        }
      }
    } finally {
      setBusyAction(false)
    }
  }

  const handleResetTradeCounters = async () => {
    if (busyAction) return
    setBusyAction(true)
    try {
      const res = await fetch(`${apiBase}/api/reset-trades`, { method: 'POST' })
      if (res.ok) {
        setState((await res.json()) as TerminalState)
      }
    } finally {
      setBusyAction(false)
    }
  }

  const handleClosePosition = async (id?: string, all = false) => {
    if (openPositions.length === 0 || busyAction) return
    setBusyAction(true)
    try {
      const res = await fetch(`${apiBase}/api/close`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, all }),
      })
      if (res.ok) {
        setState((await res.json()) as TerminalState)
      }
    } finally {
      setBusyAction(false)
    }
  }

  const handleTogglePositionTimer = async (id: string, disabled: boolean) => {
    if (busyAction) return
    setBusyAction(true)
    try {
      const res = await fetch(`${apiBase}/api/position/timer`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, disabled }),
      })
      if (res.ok) {
        setState((await res.json()) as TerminalState)
      }
    } finally {
      setBusyAction(false)
    }
  }

  const handleSimulateSignal = async () => {
    if (busyAction) return
    setBusyAction(true)
    try {
      const res = await fetch(`${apiBase}/api/simulate`, { method: 'POST' })
      if (res.ok) {
        setState((await res.json()) as TerminalState)
      }
    } finally {
      setBusyAction(false)
    }
  }

  const handleMutateKol = async (action: 'add' | 'remove', handle: string) => {
    const clean = handle.trim().replace(/^@+/, '')
    if (!clean || sentimentBusy) return
    setSentimentBusy(true)
    setSentimentErr(null)
    try {
      const res = await fetch(`${apiBase}/api/sentiment/kols`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action, handle: clean }),
      })
      if (res.ok) {
        setState((await res.json()) as TerminalState)
        if (action === 'add') setKolInput('')
      }
    } finally {
      setSentimentBusy(false)
    }
  }

  const handleCheckTokenSentiment = async (token: string, symbol: string, name: string) => {
    if (sentimentBusy) return
    setSentimentBusy(true)
    setSentimentErr(null)
    try {
      const res = await fetch(`${apiBase}/api/sentiment/check`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, symbol, name, force: true }),
      })
      const body = await res.json()
      if (res.ok) {
        setState(body as TerminalState)
      } else {
        setSentimentErr(body?.error || 'X check failed')
      }
    } catch {
      setSentimentErr('Network error checking X.com')
    } finally {
      setSentimentBusy(false)
    }
  }

  const handleDiscoverKols = async () => {
    if (sentimentBusy) return
    setSentimentBusy(true)
    setSentimentErr(null)
    try {
      const res = await fetch(`${apiBase}/api/sentiment/discover-kols`, { method: 'POST' })
      const body = await res.json()
      if (res.ok) {
        setState(body as TerminalState)
      } else {
        setSentimentErr(body?.error || 'Discover KOLs failed')
      }
    } catch {
      setSentimentErr('Network error discovering KOLs')
    } finally {
      setSentimentBusy(false)
    }
  }

  const handleScanKolRadar = async () => {
    if (sentimentBusy) return
    setSentimentBusy(true)
    setSentimentErr(null)
    try {
      const res = await fetch(`${apiBase}/api/sentiment/radar`, { method: 'POST' })
      const body = await res.json()
      if (res.ok) {
        setState(body as TerminalState)
      } else {
        setSentimentErr(body?.error || 'KOL Radar scan failed')
      }
    } catch {
      setSentimentErr('Network error running KOL Radar')
    } finally {
      setSentimentBusy(false)
    }
  }

  const filteredHistory = useMemo(() => {
    if (!state) return []
    const reversed = [...state.events].reverse()
    if (historyFilter === 'ALL') return reversed
    return reversed.filter((e) => e.kind === historyFilter)
  }, [state, historyFilter])

  const showTradeChart = Boolean(
    activePosition && activePosition.marks.length >= 2 && chartTab !== 'EQUITY',
  )

  const chartSeries = useMemo(() => {
    if (!state) {
      return {
        mode: 'EQUITY' as const,
        points: [] as { t: number; v: number }[],
        positive: true,
        label: 'EQUITY CURVE',
        formatVal: fmtUsd,
        baseline: null as number | null,
        entryPoint: null as { t: number; v: number } | null,
        refLines: [] as ChartRefLine[],
        extraMeta: null as string | null,
      }
    }
    if (showTradeChart && activePosition) {
      const pts = activePosition.marks.map((m: Mark) => ({ t: m.t, v: m.price }))
      const distTpPct =
        activePosition.lastPrice > 0
          ? ((activePosition.takeProfitPrice - activePosition.lastPrice) / activePosition.lastPrice) * 100
          : 0
      const distSlPct =
        activePosition.lastPrice > 0
          ? ((activePosition.stopPrice - activePosition.lastPrice) / activePosition.lastPrice) * 100
          : 0
      const beProtected = activePosition.stopPrice >= activePosition.entryPrice
      const refLines: ChartRefLine[] = [
        { value: activePosition.entryPrice, label: 'ENTRY', color: '#f59e0b' },
        {
          value: activePosition.stopPrice,
          label: activePosition.partialTpTaken ? 'LOCK +1%' : beProtected ? 'BE STOP' : 'STOP',
          color: beProtected ? '#10b981' : '#f43f5e',
        },
        ...(!activePosition.partialTpTaken && activePosition.partialTpPrice
          ? [{ value: activePosition.partialTpPrice, label: 'TP 50%', color: '#0ea5e9', soft: true }]
          : []),
        { value: activePosition.takeProfitPrice, label: 'TP', color: '#10b981', soft: true },
      ]
      return {
        mode: 'TRADE' as const,
        points: pts,
        positive: activePosition.pnlPct >= 0,
        label: `TRADE PRICE ($${activePosition.symbol})`,
        formatVal: fmtPrice,
        baseline: activePosition.entryPrice,
        entryPoint: { t: activePosition.openedAt, v: activePosition.entryPrice },
        refLines,
        extraMeta: `TP ${fmtSignedPct(distTpPct)} · SL ${fmtSignedPct(distSlPct)}`,
      }
    }

    const allHistory = state.equity.history
    const latestTs = allHistory.length > 0 ? allHistory[allHistory.length - 1].t : Date.now()
    const cutoffMs =
      equityRange === '15M'
        ? 15 * 60 * 1000
        : equityRange === '1H'
          ? 60 * 60 * 1000
          : equityRange === '6H'
            ? 6 * 60 * 60 * 1000
            : 0
    const filtered =
      cutoffMs > 0 ? allHistory.filter((h: EquityPoint) => h.t >= latestTs - cutoffMs) : allHistory
    const source = filtered.length >= 2 ? filtered : allHistory
    const pts = source.map((h: EquityPoint) => ({ t: h.t, v: h.equity }))
    const positive = state.equity.equity >= state.equity.starting
    const refLines: ChartRefLine[] = [
      { value: state.equity.starting, label: 'START', color: '#64748b' },
    ]
    if (
      state.equity.dailyStartEquity &&
      Math.abs(state.equity.dailyStartEquity - state.equity.starting) > 0.05
    ) {
      refLines.push({ value: state.equity.dailyStartEquity, label: 'DAY', color: '#38bdf8' })
    }
    return {
      mode: 'EQUITY' as const,
      points: pts,
      positive,
      label: 'ACCOUNT EQUITY CURVE (USD)',
      formatVal: fmtUsd,
      baseline: state.equity.starting,
      entryPoint: null,
      refLines,
      extraMeta: `${pts.length} pts · Cash ${fmtUsd(state.equity.cash)}`,
    }
  }, [state, activePosition, showTradeChart, equityRange])

  if (!state) {
    return (
      <div className="min-h-screen bg-[#F6F5F0] text-zinc-900 flex items-center justify-center p-6">
        <div className="border-2 border-zinc-900 bg-white px-8 py-6 shadow-[4px_4px_0px_0px_rgba(24,24,27,1)] flex items-center gap-4">
          <RefreshCw className="w-5 h-5 animate-spin text-zinc-900" />
          <div className="font-mono text-sm">
            <div className="font-bold uppercase tracking-wider">ROBINHOOD CHAIN // GROK BOT TERMINAL</div>
            <div className="text-zinc-500 text-xs mt-0.5">
              Connecting to multi-agent engine on port 8787 (Chain ID 4663)...
            </div>
          </div>
        </div>
      </div>
    )
  }

  const equityDeltaPct =
    state.equity.starting > 0
      ? ((state.equity.equity - state.equity.starting) / state.equity.starting) * 100
      : 0

  const dailyStart = state.equity.dailyStartEquity ?? state.equity.starting
  const dailyDrawdownPct =
    state.equity.dailyDrawdownPct ??
    (dailyStart > 0 ? Math.max(0, ((dailyStart - state.equity.equity) / dailyStart) * 100) : 0)
  const dailyPnlPct =
    state.equity.dailyPnlPct ??
    (dailyStart > 0 ? ((state.equity.equity - dailyStart) / dailyStart) * 100 : 0)
  const maxDailyDrawdownPct = state.equity.maxDailyDrawdownPct ?? 15
  const circuitBreakerTripped = Boolean(state.equity.circuitBreakerTripped)

  return (
    <div className="min-h-screen bg-[#F6F5F0] text-zinc-900 flex flex-col">
      {/* CIRCUIT BREAKER WARNING BANNER */}
      {circuitBreakerTripped && (
        <div className="bg-rose-600 text-white border-b-2 border-zinc-900 px-4 py-2.5">
          <div className="max-w-[1600px] mx-auto flex flex-wrap items-center justify-between gap-3 font-mono text-xs">
            <div className="flex items-center gap-2.5">
              <AlertTriangle className="w-4 h-4 text-amber-300 shrink-0" />
              <span className="font-bold uppercase tracking-wider">
                CIRCUIT BREAKER ACTIVE — BOT PAUSED:
              </span>
              <span>
                {state.equity.circuitBreakerReason ||
                  `daily drawdown limit reached (-${dailyDrawdownPct.toFixed(1)}% / -${maxDailyDrawdownPct}%)`}
              </span>
            </div>
            <div className="flex items-center gap-2">
              <button
                onClick={() => handleResetDailyLimit(true)}
                disabled={busyAction}
                className="px-3 py-1 bg-white text-zinc-900 hover:bg-amber-100 border border-zinc-900 font-bold uppercase tracking-wider transition-colors"
              >
                Reset Daily Limit &amp; Resume
              </button>
            </div>
          </div>
        </div>
      )}

      {/* TOP HEADER */}
      <header className="sticky top-0 z-30 bg-white border-b-2 border-zinc-900 px-4 py-2.5">
        <div className="w-full max-w-[1600px] mx-auto flex flex-wrap items-center justify-between gap-2 font-mono text-xs">
          {/* 1. Brand & Chain Info */}
          <div className="flex items-center gap-2 bg-zinc-900 text-white px-3 py-1.5 font-bold tracking-wider uppercase whitespace-nowrap">
            <Terminal className="w-3.5 h-3.5 text-emerald-400 shrink-0" />
            <span>GROK BOT TERMINAL</span>
            <span className="text-zinc-400">//</span>
            <span className="text-emerald-300">RH-4663</span>
          </div>

          {/* 2. Bot Status Indicator + Pause/Resume button */}
          <div className="flex items-center border border-zinc-900 bg-[#F6F5F0] whitespace-nowrap">
            <div className="flex items-center gap-2 px-2.5 py-1 font-semibold">
              <span
                className={`w-2.5 h-2.5 rounded-full shrink-0 ${
                  circuitBreakerTripped
                    ? 'bg-rose-600'
                    : state.paused
                      ? 'bg-amber-500'
                      : 'bg-emerald-600 animate-pulse'
                }`}
              />
              <span className="uppercase tracking-wider">
                STATUS:{' '}
                {circuitBreakerTripped
                  ? 'PAUSED (BREAKER)'
                  : state.paused
                    ? 'PAUSED'
                    : 'RUNNING'}
              </span>
            </div>
            <button
              onClick={handleTogglePause}
              disabled={busyAction}
              className={`flex items-center gap-1.5 px-2.5 py-1 border-l border-zinc-900 font-bold uppercase transition-colors ${
                state.paused
                  ? 'bg-emerald-600 text-white hover:bg-emerald-700'
                  : 'bg-zinc-900 text-white hover:bg-zinc-800'
              }`}
            >
              {state.paused ? (
                <>
                  <Play className="w-3 h-3 fill-current" />
                  Resume
                </>
              ) : (
                <>
                  <Pause className="w-3 h-3 fill-current" />
                  Pause
                </>
              )}
            </button>
          </div>

          {/* 3. Sim Signal Button (Paper Mode) */}
          {state.paperMode && (
            <button
              onClick={handleSimulateSignal}
              disabled={busyAction || state.paused || circuitBreakerTripped}
              title="Inject a realistic Robinhood Chain DEX breakout candidate into SCAN -> CHECK -> SIZE -> EXEC -> LOG (up to 3 concurrent slots)"
              className="flex items-center gap-1.5 px-2.5 py-1 border border-zinc-900 bg-amber-50 hover:bg-amber-100 text-zinc-900 font-semibold transition-colors disabled:opacity-50 whitespace-nowrap"
            >
              <Zap className="w-3.5 h-3.5 text-amber-600 shrink-0" />
              <span>Sim Signal ({openPositions.length}/{maxSlots})</span>
            </button>
          )}

          {/* 4. Balance */}
          <div className="flex items-center gap-2 border border-zinc-900 bg-[#F6F5F0] px-2.5 py-1 whitespace-nowrap">
            <span className="text-zinc-500 uppercase">Balance</span>
            <span className="text-sm font-bold text-zinc-900">{fmtUsd(state.equity.equity)}</span>
            <span
              className={`text-[11px] font-semibold ${
                equityDeltaPct >= 0 ? 'text-emerald-700' : 'text-rose-700'
              }`}
            >
              ({fmtSignedPct(equityDeltaPct)})
            </span>
          </div>

          {/* 5. Trades / Wins / Losses */}
          <div className="flex items-center divide-x divide-zinc-300 border border-zinc-900 bg-white whitespace-nowrap">
            <div className="px-2.5 py-1">
              <span className="text-zinc-500 mr-1.5">TRADES</span>
              <span className="font-bold text-zinc-900">{state.equity.trades}</span>
            </div>
            <div className="px-2.5 py-1 bg-emerald-50/70">
              <span className="text-emerald-800 mr-1.5">WINS</span>
              <span className="font-bold text-emerald-700">{state.equity.wins}</span>
            </div>
            <div className="px-2.5 py-1 bg-rose-50/70">
              <span className="text-rose-800 mr-1.5">LOSSES</span>
              <span className="font-bold text-rose-700">{state.equity.losses}</span>
            </div>
            <button
              onClick={handleResetTradeCounters}
              disabled={busyAction || (state.equity.trades === 0 && state.equity.wins === 0 && state.equity.losses === 0)}
              title="Reset TRADES / WINS / LOSSES counters to 0 (keeps balance & open positions)"
              className="flex items-center gap-1 px-2 py-1 bg-zinc-50 hover:bg-zinc-100 text-zinc-700 font-bold uppercase transition-colors disabled:opacity-50"
            >
              <RefreshCw className="w-3 h-3 shrink-0" />
              <span>Reset</span>
            </button>
          </div>

          {/* 6. Market Regime + RPC / Block status */}
          {state.regime && (
            <div
              title={`${state.regime.reason} · Slots: ${state.regime.maxOpenPositions} · Size: ${state.regime.baseSizePct}% · TP: +${state.regime.takeProfitPct}% · 50% Partial: +${state.regime.partialTpPct}% · Min 5m vol: $${state.regime.minVolM5}`}
              className={`regime-pill ${
                state.regime.regime === 'RISK_ON'
                  ? 'regime-pill-on'
                  : state.regime.regime === 'RISK_OFF'
                    ? 'regime-pill-off'
                    : 'regime-pill-neutral'
              }`}
            >
              <span
                className={`w-2 h-2 rounded-full shrink-0 ${
                  state.regime.regime === 'RISK_ON'
                    ? 'bg-emerald-600'
                    : state.regime.regime === 'RISK_OFF'
                      ? 'bg-rose-600'
                      : 'bg-amber-500'
                }`}
              />
              <span>{state.regime.regime.replace('_', '-')}</span>
              <span>|</span>
              <span>
                {state.regime.maxOpenPositions}x · {state.regime.baseSizePct}%
              </span>
            </div>
          )}

          <div className="flex items-center gap-1.5 border border-zinc-300 bg-zinc-100 px-2.5 py-1 text-[11px] whitespace-nowrap">
            <span
              className={`w-2 h-2 rounded-full shrink-0 ${
                state.rpcOk ? 'bg-emerald-600' : 'bg-amber-500'
              }`}
            />
            <span className="text-zinc-600">
              BLK {state.blockNumber ? Number(state.blockNumber).toLocaleString() : 'SYNC'}
            </span>
            <span className="text-zinc-400">|</span>
            <span className={wsConnected ? 'text-emerald-700 font-semibold' : 'text-amber-700'}>
              {wsConnected ? 'WS LIVE' : 'HTTP POLL'}
            </span>
          </div>

          {/* 7. Theme Toggle + PAPER ON / LIVE Badge */}
          <div className="flex items-center gap-2 whitespace-nowrap">
            <button
              onClick={() => setDarkMode((prev) => !prev)}
              title={darkMode ? 'Switch to Light Mode' : 'Switch to Dark Mode'}
              className="flex items-center gap-1.5 px-2.5 py-1 border border-zinc-900 bg-white hover:bg-zinc-100 text-zinc-900 font-bold uppercase transition-colors"
            >
              {darkMode ? (
                <>
                  <Sun className="w-3.5 h-3.5 text-amber-600 shrink-0" />
                  <span>Light</span>
                </>
              ) : (
                <>
                  <Moon className="w-3.5 h-3.5 text-zinc-700 shrink-0" />
                  <span>Dark</span>
                </>
              )}
            </button>
            <div
              className={`px-3 py-1 font-bold uppercase tracking-wider border-2 border-zinc-900 shadow-[2px_2px_0px_0px_rgba(24,24,27,1)] whitespace-nowrap ${
                state.paperMode
                  ? 'bg-emerald-300 text-zinc-900'
                  : 'bg-rose-600 text-white'
              }`}
            >
              {state.paperMode ? 'PAPER ON' : 'LIVE MODE'}
            </div>
          </div>
        </div>
      </header>

      {/* MAIN TERMINAL GRID */}
      <main className="flex-1 max-w-[1600px] w-full mx-auto p-4 grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* LEFT SIDEBAR: 6 AGENTS */}
        <aside className="lg:col-span-3 flex flex-col gap-2.5">
          <div className="flex items-center justify-between border-b-2 border-zinc-900 pb-1.5">
            <div className="flex items-center gap-2 font-mono text-xs font-bold uppercase tracking-wider">
              <Layers className="w-4 h-4 text-zinc-900" />
              <span>AGENTS PIPELINE (7)</span>
            </div>
            <span className="font-mono text-[11px] text-zinc-600">
              STAGE: <strong className="text-zinc-900">{state.flow.stage}</strong>
            </span>
          </div>

          {AGENT_ORDER.map((id, idx) => {
            const agent = state.agents[id]
            if (!agent) return null
            const isEquityCard = id === 'equity'
            const ddRatio = Math.min(100, Math.max(0, (dailyDrawdownPct / maxDailyDrawdownPct) * 100))

            return (
              <div
                key={id}
                className={`bg-white border-2 p-3 shadow-[3px_3px_0px_0px_rgba(24,24,27,1)] flex flex-col gap-1.5 ${
                  isEquityCard && circuitBreakerTripped ? 'border-rose-600' : 'border-zinc-900'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="font-mono text-[11px] font-bold text-zinc-400">
                      0{idx + 1}
                    </span>
                    {agentIcon(id)}
                    <span className="font-mono text-xs font-bold tracking-wider uppercase text-zinc-900">
                      {agent.name}
                    </span>
                  </div>
                  <span
                    className={`px-2 py-0.5 text-[10px] font-mono font-bold uppercase border ${pillStyle(
                      agent.pill,
                    )}`}
                  >
                    {agent.pill}
                  </span>
                </div>

                <div className="text-[11px] text-zinc-600 leading-snug border-t border-zinc-200 pt-1.5">
                  <span className="font-mono uppercase text-[10px] text-zinc-400 mr-1">RULE:</span>
                  {agent.rule}
                </div>

                <div className="bg-[#F6F5F0] border border-zinc-300 px-2 py-1 font-mono text-[11px] font-semibold text-zinc-900 truncate">
                  {agent.metric}
                </div>

                {isEquityCard && (
                  <div className="mt-1 pt-2 border-t border-zinc-200 flex flex-col gap-1.5 font-mono text-[11px]">
                    <div className="flex items-center justify-between">
                      <span className="text-zinc-500">DAILY PnL (UTC):</span>
                      <span
                        className={`font-bold ${
                          dailyPnlPct >= 0 ? 'text-emerald-700' : 'text-rose-700'
                        }`}
                      >
                        {fmtSignedPct(dailyPnlPct)} (Base {fmtUsd(dailyStart)})
                      </span>
                    </div>

                    <div className="flex items-center justify-between">
                      <span className="text-zinc-500">DRAWDOWN LIMIT:</span>
                      <span
                        className={`font-bold ${
                          circuitBreakerTripped
                            ? 'text-rose-700'
                            : dailyDrawdownPct >= maxDailyDrawdownPct * 0.75
                              ? 'text-amber-700'
                              : 'text-zinc-800'
                        }`}
                      >
                        -{dailyDrawdownPct.toFixed(1)}% / -{maxDailyDrawdownPct}%
                      </span>
                    </div>

                    <div className="w-full h-1.5 bg-zinc-200 border border-zinc-300 overflow-hidden">
                      <div
                        className={`h-full transition-all ${
                          circuitBreakerTripped
                            ? 'bg-rose-600'
                            : ddRatio > 75
                              ? 'bg-amber-500'
                              : 'bg-emerald-600'
                        }`}
                        style={{ width: `${ddRatio}%` }}
                      />
                    </div>

                    <div className="flex items-center justify-between pt-0.5">
                      <span className="text-[10px] text-zinc-500">
                        {circuitBreakerTripped ? 'LIMIT BREACHED (PAUSED)' : '00:00 UTC auto-reset'}
                      </span>
                      <button
                        onClick={() => handleResetDailyLimit(false)}
                        disabled={busyAction}
                        className="px-2 py-0.5 bg-white hover:bg-zinc-100 text-zinc-900 border border-zinc-900 text-[10px] font-bold uppercase transition-colors"
                      >
                        Reset Daily Limit
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )
          })}
        </aside>

        {/* CENTER / RIGHT AREA */}
        <section className="lg:col-span-9 flex flex-col gap-4">
          {/* TOP ROW: LIVE FLOW + ACTIVE TRADE CARD */}
          <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
            {/* LIVE FLOW CARD (7 cols) */}
            <div className="xl:col-span-7 bg-white border-2 border-zinc-900 shadow-[4px_4px_0px_0px_rgba(24,24,27,1)] flex flex-col">
              <div className="flex items-center justify-between px-4 py-2.5 border-b-2 border-zinc-900 bg-[#EFECE4]">
                <div className="flex items-center gap-2 font-mono text-xs font-bold uppercase tracking-wider">
                  <Activity className="w-4 h-4 text-zinc-900" />
                  <span>LIVE FLOW // PIPELINE TELEMETRY</span>
                </div>
                <div className="flex items-center gap-3 font-mono text-[11px]">
                  <span className="text-emerald-800 font-semibold">
                    PASS: {state.flow.rugPass}
                  </span>
                  <span className="text-rose-800 font-semibold">
                    FILTERED: {state.flow.rugFiltered}
                  </span>
                  <span className="text-zinc-900 font-bold">
                    SIZER: {state.flow.sizePct}% ({fmtUsd(state.flow.sizeUsd)})
                  </span>
                </div>
              </div>

              <div className="p-4 flex flex-col gap-4 flex-1">
                {/* Pipeline Stage Stepper */}
                <div className="grid grid-cols-5 gap-1.5">
                  {PIPELINE_STAGES.map((st, idx) => {
                    const isCurrent = state.flow.stage === st.id
                    return (
                      <div
                        key={st.id}
                        className={`border px-2.5 py-2 flex flex-col justify-between transition-colors ${
                          isCurrent
                            ? 'border-zinc-900 bg-zinc-900 text-white'
                            : 'border-zinc-300 bg-[#F6F5F0] text-zinc-800'
                        }`}
                      >
                        <div className="flex items-center justify-between font-mono text-[11px] font-bold">
                          <span>{st.label}</span>
                          {idx < PIPELINE_STAGES.length - 1 && (
                            <ArrowRight
                              className={`w-3 h-3 ${
                                isCurrent ? 'text-emerald-400' : 'text-zinc-400'
                              }`}
                            />
                          )}
                        </div>
                        <div
                          className={`text-[10px] mt-1 truncate ${
                            isCurrent ? 'text-zinc-300' : 'text-zinc-500'
                          }`}
                        >
                          {st.desc}
                        </div>
                      </div>
                    )
                  })}
                </div>

                {/* Scanned Tokens Table */}
                <div>
                  <div className="flex items-center justify-between mb-1.5 font-mono text-[11px]">
                    <span className="font-bold uppercase text-zinc-700">
                      LATEST SCANNED ROBINHOOD PAIRS ({state.flow.scanned.length})
                    </span>
                    <span className="text-zinc-500 truncate max-w-[280px]">
                      Last Rug Verdict: {state.flow.lastRugReason}
                    </span>
                  </div>

                  <div className="border border-zinc-300 pairs-scroll-box">
                    <table className="w-full text-left border-collapse font-mono text-xs">
                      <thead className="sticky top-0 z-10">
                        <tr className="bg-[#EFECE4] border-b border-zinc-300 text-[10px] uppercase text-zinc-600">
                          <th className="py-1.5 px-2.5">Token</th>
                          <th className="py-1.5 px-2.5 text-right">Price</th>
                          <th className="py-1.5 px-2.5 text-right">Liq USD</th>
                          <th className="py-1.5 px-2.5 text-right">1h Chg</th>
                          <th className="py-1.5 px-2.5 text-right">1h Vol</th>
                          <th className="py-1.5 px-2.5">Trigger Signal</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-zinc-200">
                        {state.flow.scanned.length === 0 ? (
                          <tr>
                            <td
                              colSpan={6}
                              className="py-4 px-3 text-center text-zinc-500 text-xs"
                            >
                              Polling DexScreener Robinhood Chain pairs & RPC PoolCreated logs...
                            </td>
                          </tr>
                        ) : (
                          state.flow.scanned.map((row) => (
                            <tr
                              key={row.pair}
                              className="hover:bg-zinc-50 transition-colors"
                            >
                              <td className="py-1.5 px-2.5 font-bold text-zinc-900">
                                ${row.symbol}
                              </td>
                              <td className="py-1.5 px-2.5 text-right text-zinc-800">
                                {fmtPrice(row.priceUsd)}
                              </td>
                              <td className="py-1.5 px-2.5 text-right text-zinc-700">
                                {fmtCompactUsd(row.liquidityUsd)}
                              </td>
                              <td
                                className={`py-1.5 px-2.5 text-right font-semibold ${
                                  row.changeH1 >= 0 ? 'text-emerald-700' : 'text-rose-700'
                                }`}
                              >
                                {fmtSignedPct(row.changeH1)}
                              </td>
                              <td className="py-1.5 px-2.5 text-right text-zinc-700">
                                {fmtCompactUsd(row.volumeH1)}
                              </td>
                              <td className="py-1.5 px-2.5">
                                {row.trigger ? (
                                  <span className="inline-block bg-amber-100 text-amber-900 border border-amber-400 px-1.5 py-0.5 text-[10px] font-bold">
                                    {row.trigger}
                                  </span>
                                ) : (
                                  <span className="text-zinc-400 text-[11px]">watching</span>
                                )}
                              </td>
                            </tr>
                          ))
                        )}
                      </tbody>
                    </table>
                  </div>
                </div>

                {/* Live Equity / Trade Chart */}
                <div className="mt-auto pt-1">
                  <div className="flex flex-wrap items-center justify-between gap-2 font-mono text-[11px] mb-1.5">
                    <div className="flex items-center gap-1.5">
                      <span className="font-bold uppercase text-zinc-700">{chartSeries.label}</span>
                      {activePosition && (
                        <div className="flex items-center gap-1 ml-1">
                          <button
                            onClick={() => setChartTab('TRADE')}
                            className={`chart-tab-btn ${showTradeChart ? 'active' : ''}`}
                          >
                            Trade
                          </button>
                          <button
                            onClick={() => setChartTab('EQUITY')}
                            className={`chart-tab-btn ${!showTradeChart ? 'active' : ''}`}
                          >
                            Equity
                          </button>
                        </div>
                      )}
                    </div>
                    <div className="flex items-center gap-1">
                      {!showTradeChart &&
                        (['15M', '1H', '6H', 'ALL'] as const).map((tf) => (
                          <button
                            key={tf}
                            onClick={() => setEquityRange(tf)}
                            className={`chart-period-btn ${equityRange === tf ? 'active' : ''}`}
                          >
                            {tf}
                          </button>
                        ))}
                    </div>
                  </div>
                  <div className="border border-zinc-300 bg-[#FBFBF9] p-2">
                    <RichChart
                      points={chartSeries.points}
                      stroke={chartSeries.positive ? '#059669' : '#e11d48'}
                      darkMode={darkMode}
                      formatVal={chartSeries.formatVal}
                      baseline={chartSeries.baseline}
                      entryPoint={chartSeries.entryPoint}
                      refLines={chartSeries.refLines}
                      extraMeta={chartSeries.extraMeta}
                      chartId={chartSeries.mode}
                    />
                  </div>
                </div>
              </div>
            </div>

            {/* ACTIVE TRADE CARD (5 cols) — Supports up to 3 concurrent open positions */}
            <div className="xl:col-span-5 bg-white border-2 border-zinc-900 shadow-[4px_4px_0px_0px_rgba(24,24,27,1)] flex flex-col">
              <div className="flex items-center justify-between px-4 py-2.5 border-b-2 border-zinc-900 bg-[#EFECE4]">
                <div className="flex items-center gap-2 font-mono text-xs font-bold uppercase tracking-wider">
                  <TrendingUp className="w-4 h-4 text-zinc-900" />
                  <span>ACTIVE TRADES // EXECUTOR</span>
                </div>
                <div className="flex items-center gap-1.5">
                  {openPositions.length > 0 ? (
                    <span className="px-2 py-0.5 text-[10px] font-mono font-bold uppercase bg-emerald-200 text-emerald-950 border border-emerald-600">
                      {openPositions.length} / {maxSlots} SLOTS ACTIVE
                    </span>
                  ) : (
                    <span className="px-2 py-0.5 text-[10px] font-mono font-bold uppercase bg-zinc-200 text-zinc-700 border border-zinc-400">
                      0 / {maxSlots} SLOTS (FLAT)
                    </span>
                  )}
                  {openPositions.length > 1 && (
                    <button
                      onClick={() => handleClosePosition(undefined, true)}
                      disabled={busyAction}
                      className="px-2 py-0.5 text-[10px] font-mono font-bold uppercase bg-rose-600 hover:bg-rose-700 text-white border border-zinc-900 transition-colors"
                    >
                      Close All ({openPositions.length})
                    </button>
                  )}
                </div>
              </div>

              {activePosition ? (
                <div className="p-4 flex flex-col gap-3 flex-1 justify-between font-mono">
                  {/* Slot Switcher Tabs (up to 3 slots) */}
                  <div className="grid grid-cols-3 gap-1.5">
                    {Array.from({ length: maxSlots }).map((_, slotIdx) => {
                      const pos = openPositions[slotIdx]
                      if (!pos) {
                        return (
                          <div
                            key={`empty-${slotIdx}`}
                            className="border border-dashed border-zinc-300 bg-zinc-50 px-2 py-1.5 text-[10px] text-zinc-400 text-center"
                          >
                            SLOT #{slotIdx + 1} · FREE
                          </div>
                        )
                      }
                      const isSelected = pos.id === activePosition.id
                      return (
                        <button
                          key={pos.id}
                          onClick={() => setSelectedPosId(pos.id)}
                          className={`border px-2 py-1.5 text-left transition-colors ${
                            isSelected
                              ? 'border-zinc-900 bg-zinc-900 text-white'
                              : 'border-zinc-400 bg-[#F6F5F0] text-zinc-900 hover:bg-zinc-200'
                          }`}
                        >
                          <div className="flex items-center justify-between text-[10px] font-bold">
                            <span>
                              #{slotIdx + 1} ${pos.symbol}
                            </span>
                            <span
                              className={
                                pos.pnlPct >= 0
                                  ? isSelected
                                    ? 'text-emerald-300'
                                    : 'text-emerald-700'
                                  : isSelected
                                    ? 'text-rose-300'
                                    : 'text-rose-700'
                              }
                            >
                              {fmtSignedPct(pos.pnlPct)}
                            </span>
                          </div>
                        </button>
                      )
                    })}
                  </div>

                  <div className="flex items-start justify-between border-b border-zinc-200 pb-3">
                    <div>
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-lg font-bold text-zinc-900">
                          ${activePosition.symbol}
                        </span>
                        <span className="text-xs text-zinc-500">{activePosition.name}</span>
                        {activePosition.isLaunchSnipe && (
                          <span className="px-1.5 py-0.5 text-[10px] font-bold uppercase bg-amber-100 text-amber-900 border border-amber-400">
                            LAUNCH SNIPE · 20s STOP
                          </span>
                        )}
                        {activePosition.partialTpTaken && (
                          <span className="px-1.5 py-0.5 text-[10px] font-bold uppercase bg-emerald-200 text-emerald-950 border border-emerald-600">
                            50% TP LOCKED
                          </span>
                        )}
                      </div>
                      <div className="text-[11px] text-zinc-500 mt-0.5">
                        Notional: {fmtUsd(activePosition.notionalUsd)} · Gas:{' '}
                        {fmtUsd(activePosition.gasUsd)}
                      </div>
                    </div>

                    <div className="text-right">
                      <div
                        className={`text-xl font-bold ${
                          activePosition.pnlPct >= 0 ? 'text-emerald-700' : 'text-rose-700'
                        }`}
                      >
                        {fmtSignedPct(activePosition.pnlPct)}
                      </div>
                      <div
                        className={`text-xs font-semibold ${
                          activePosition.pnlUsd >= 0 ? 'text-emerald-700' : 'text-rose-700'
                        }`}
                      >
                        {fmtUsd(activePosition.pnlUsd)}
                      </div>
                    </div>
                  </div>

                  {/* Key Metrics Grid */}
                  <div className="grid grid-cols-2 gap-2 text-xs">
                    <div className="bg-[#F6F5F0] border border-zinc-300 p-2">
                      <div className="text-[10px] text-zinc-500 uppercase">Entry Price</div>
                      <div className="font-bold text-zinc-900 mt-0.5">
                        {fmtPrice(activePosition.entryPrice)}
                      </div>
                    </div>
                    <div className="bg-[#F6F5F0] border border-zinc-300 p-2">
                      <div className="text-[10px] text-zinc-500 uppercase">Live Price (2s)</div>
                      <div className="font-bold text-zinc-900 mt-0.5">
                        {fmtPrice(activePosition.lastPrice)}
                      </div>
                    </div>
                    <div className="bg-[#F6F5F0] border border-zinc-300 p-2">
                      <div className="text-[10px] text-zinc-500 uppercase">Position Size %</div>
                      <div className="font-bold text-zinc-900 mt-0.5">
                        {activePosition.sizePct.toFixed(1)}% ({fmtUsd(activePosition.notionalUsd)})
                      </div>
                    </div>
                    <div className="bg-[#F6F5F0] border border-zinc-300 p-2">
                      <div className="text-[10px] text-zinc-500 uppercase">Entry Slippage %</div>
                      <div className="font-bold text-zinc-900 mt-0.5">
                        {activePosition.slippagePct.toFixed(2)}%
                      </div>
                    </div>
                    <div className="bg-rose-50 border border-rose-300 p-2">
                      <div className="text-[10px] text-rose-700 uppercase">
                        Trailing Stop (-{activePosition.trailPct}%)
                      </div>
                      <div className="font-bold text-rose-900 mt-0.5">
                        {fmtPrice(activePosition.stopPrice)}
                      </div>
                    </div>
                    <div className="bg-emerald-50 border border-emerald-300 p-2">
                      <div className="text-[10px] text-emerald-700 uppercase">
                        Take Profit (+{activePosition.takeProfitPct}%)
                      </div>
                      <div className="font-bold text-emerald-900 mt-0.5">
                        {fmtPrice(activePosition.takeProfitPrice)}
                      </div>
                      {activePosition.partialTpTaken ? (
                        <div className="text-[10px] text-emerald-700 mt-0.5">
                          50% banked ({fmtUsd(activePosition.realizedPartialUsd ?? 0)})
                        </div>
                      ) : activePosition.partialTpPrice ? (
                        <div className="text-[10px] text-emerald-700 mt-0.5">
                          50% @ +{activePosition.partialTpPct ?? 12}% ({fmtPrice(activePosition.partialTpPrice)})
                        </div>
                      ) : null}
                    </div>
                  </div>

                  {/* Auto-Close Timer & Manual Cancel Control */}
                  {(() => {
                    if (activePosition.partialTpTaken) {
                      return (
                        <div className="bg-emerald-50 border border-emerald-300 p-2 text-xs flex items-center justify-between gap-2">
                          <div>
                            <div className="text-[10px] font-bold uppercase text-emerald-800">
                              AUTO-CLOSE TIMER
                            </div>
                            <div className="text-[11px] font-semibold text-emerald-900 mt-0.5">
                              OFF · 50% TP BANKED (RUNNER MODE)
                            </div>
                          </div>
                        </div>
                      )
                    }
                    if (activePosition.disableTimeExit) {
                      return (
                        <div className="bg-zinc-100 border border-zinc-300 p-2 text-xs flex items-center justify-between gap-2">
                          <div>
                            <div className="text-[10px] font-bold uppercase text-zinc-600">
                              AUTO-CLOSE TIMER
                            </div>
                            <div className="text-xs font-bold text-zinc-900 mt-0.5">
                              OFF · MANUAL HOLD{' '}
                              <span className="text-[10px] font-normal text-zinc-500">
                                (SL/TP active)
                              </span>
                            </div>
                          </div>
                          <button
                            onClick={() => handleTogglePositionTimer(activePosition.id, false)}
                            disabled={busyAction}
                            className="px-3 py-1 bg-emerald-600 text-white border border-zinc-900 font-mono text-[10px] font-bold uppercase tracking-wider whitespace-nowrap disabled:opacity-50"
                          >
                            ENABLE TIMER
                          </button>
                        </div>
                      )
                    }
                    const fallbackAt =
                      activePosition.openedAt +
                      (activePosition.isLaunchSnipe ? 10 * 60_000 : 45 * 60_000)
                    const targetAt = activePosition.autoCloseAt ?? fallbackAt
                    const remSec = Math.max(0, Math.ceil((targetAt - timerNow) / 1000))
                    const mm = String(Math.floor(remSec / 60)).padStart(2, '0')
                    const ss = String(remSec % 60).padStart(2, '0')
                    const urgent = remSec <= 120
                    const label =
                      activePosition.autoCloseLabel ??
                      (activePosition.isLaunchSnipe ? 'LAUNCH MAX-HOLD' : 'MAX-HOLD (45m)')
                    return (
                      <div
                        className={`${
                          urgent ? 'bg-rose-50 border-rose-300' : 'bg-amber-50 border-amber-300'
                        } border p-2 text-xs flex items-center justify-between gap-2`}
                      >
                        <div>
                          <div
                            className={`text-[10px] font-bold uppercase ${
                              urgent ? 'text-rose-700' : 'text-amber-700'
                            }`}
                          >
                            AUTO-CLOSE · {label}
                          </div>
                          <div
                            className={`text-sm font-bold font-mono mt-0.5 ${
                              urgent ? 'text-rose-900' : 'text-amber-900'
                            }`}
                            style={{ fontVariantNumeric: 'tabular-nums' }}
                          >
                            ⏱ {mm}:{ss}
                          </div>
                        </div>
                        <button
                          onClick={() => handleTogglePositionTimer(activePosition.id, true)}
                          disabled={busyAction}
                          className="px-3 py-1 bg-zinc-900 text-white border border-zinc-900 font-mono text-[10px] font-bold uppercase tracking-wider whitespace-nowrap disabled:opacity-50"
                        >
                          CANCEL TIMER
                        </button>
                      </div>
                    )
                  })()}

                  {/* Entry Reason Box */}
                  <div className="bg-amber-50/80 border border-amber-300 p-2.5 text-xs">
                    <div className="text-[10px] font-bold uppercase text-amber-900">
                      ENTRY REASON
                    </div>
                    <div className="text-zinc-900 font-medium mt-0.5 break-words">
                      {activePosition.reason}
                    </div>
                  </div>

                  <div className="flex items-center justify-between pt-1">
                    <span className="text-[11px] text-zinc-500">
                      Peak: {fmtPrice(activePosition.peakPrice)}
                    </span>
                    <button
                      onClick={() => handleClosePosition(activePosition.id, false)}
                      disabled={busyAction}
                      className="px-3.5 py-1.5 bg-rose-600 hover:bg-rose-700 text-white border-2 border-zinc-900 shadow-[2px_2px_0px_0px_rgba(24,24,27,1)] font-mono text-xs font-bold uppercase tracking-wider transition-colors disabled:opacity-50"
                    >
                      CLOSE NOW (${activePosition.symbol})
                    </button>
                  </div>
                </div>
              ) : (
                <div className="p-4 flex flex-col justify-between flex-1 font-mono text-xs">
                  <div className="border border-dashed border-zinc-300 bg-[#F6F5F0] p-4 flex flex-col items-center justify-center text-center my-auto">
                    <CheckCircle2 className="w-6 h-6 text-zinc-400 mb-2" />
                    <div className="font-bold text-zinc-800 uppercase">
                      NO ACTIVE POSITIONS OPEN (0 / {maxSlots} SLOTS)
                    </div>
                    <p className="text-[11px] text-zinc-500 mt-1 max-w-xs">
                      Executor supports up to {maxSlots} concurrent open positions with a FIFO
                      on-chain transaction mutex to prevent nonce conflicts.
                    </p>
                  </div>

                  <div className="grid grid-cols-2 gap-2 mt-4">
                    <div className="border border-zinc-300 bg-zinc-50 p-2">
                      <div className="text-[10px] text-zinc-500 uppercase">Per-Slot Allocation</div>
                      <div className="font-bold text-zinc-900 mt-0.5">
                        {state.flow.sizePct}% ({fmtUsd(state.flow.sizeUsd)})
                      </div>
                    </div>
                    <div className="border border-zinc-300 bg-zinc-50 p-2">
                      <div className="text-[10px] text-zinc-500 uppercase">Execution Mode</div>
                      <div className="font-bold text-zinc-900 mt-0.5">
                        {state.paperMode ? 'Paper Sim (1.5% slip)' : 'Live V3 Router'}
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* MIDDLE ROW: X.COM SENTIMENT & KOL RADAR */}
          {state.sentiment && (
            <div className="bg-white border-2 border-zinc-900 shadow-[4px_4px_0px_0px_rgba(24,24,27,1)] flex flex-col">
              <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 border-b-2 border-zinc-900 bg-[#EFECE4]">
                <div className="flex items-center gap-2 font-mono text-xs font-bold uppercase tracking-wider">
                  <Radio className="w-4 h-4 text-zinc-900" />
                  <span>X.COM SENTIMENT // KOL RADAR</span>
                  <span
                    className={`px-2 py-0.5 text-[10px] font-bold border ${
                      state.sentiment.configured
                        ? 'bg-emerald-100 text-emerald-900 border-emerald-500'
                        : 'bg-amber-100 text-amber-900 border-amber-400'
                    }`}
                  >
                    {state.sentiment.configured
                      ? `GROK LIVE (${state.sentiment.model})`
                      : 'SET XAI_API_KEY IN backend/.env'}
                  </span>
                </div>
                <div className="flex items-center gap-1.5 font-mono text-[10px]">
                  <button
                    onClick={handleScanKolRadar}
                    disabled={sentimentBusy || !state.sentiment.configured}
                    title="Scan curated KOL whitelist posts on X.com for new Robinhood Chain 0x... contracts"
                    className="px-2.5 py-1 bg-white hover:bg-zinc-100 text-zinc-900 border border-zinc-900 font-bold uppercase transition-colors disabled:opacity-50"
                  >
                    {sentimentBusy ? 'Scanning...' : 'Scan KOL Radar'}
                  </button>
                  <button
                    onClick={handleDiscoverKols}
                    disabled={sentimentBusy || !state.sentiment.configured}
                    title="Ask Grok X Search to discover active high-signal Robinhood Chain KOLs"
                    className="px-2.5 py-1 bg-zinc-900 hover:bg-zinc-800 text-white border border-zinc-900 font-bold uppercase transition-colors disabled:opacity-50"
                  >
                    Discover KOLs
                  </button>
                </div>
              </div>

              <div className="p-3 grid grid-cols-1 xl:grid-cols-12 gap-3 font-mono text-xs">
                {/* Left 7 cols: Quick token X checks + Recent verdicts */}
                <div className="xl:col-span-7 flex flex-col gap-2">
                  <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                    <span className="text-zinc-500 font-bold uppercase">Quick X Check:</span>
                    {state.flow.scanned.slice(0, 5).map((row) => (
                      <button
                        key={row.token}
                        onClick={() => handleCheckTokenSentiment(row.token, row.symbol, row.name)}
                        disabled={sentimentBusy || !state.sentiment?.configured}
                        className="px-2 py-0.5 border border-zinc-300 bg-[#F6F5F0] hover:bg-zinc-200 text-zinc-900 font-bold transition-colors disabled:opacity-50"
                      >
                        ${row.symbol}
                      </button>
                    ))}
                  </div>

                  {sentimentErr && (
                    <div className="px-2.5 py-1 bg-rose-50 border border-rose-300 text-rose-800 text-[11px]">
                      {sentimentErr}
                    </div>
                  )}

                  {state.sentiment.lastRadarSummary && (
                    <div className="px-2.5 py-1.5 bg-amber-50/80 border border-amber-300 text-[11px] text-zinc-900">
                      <span className="font-bold uppercase text-amber-900 mr-1.5">RADAR:</span>
                      {state.sentiment.lastRadarSummary}
                    </div>
                  )}

                  <div className="border border-zinc-300 bg-[#FAF9F5] p-2 sentiment-scroll-box space-y-1.5">
                    {state.sentiment.reports.length === 0 ? (
                      <div className="text-zinc-400 text-[11px] py-4 text-center">
                        {state.sentiment.configured
                          ? 'Click any token above or wait for the next candidate — Grok X Search will analyze CA & KOL mentions automatically.'
                          : 'Add XAI_API_KEY=xai-... to backend/.env and restart backend to activate live X.com sentiment & red-flag protection.'}
                      </div>
                    ) : (
                      state.sentiment.reports.map((rep) => {
                        const badgeCls =
                          rep.verdict === 'BULLISH'
                            ? 'bg-emerald-100 text-emerald-900 border-emerald-500'
                            : rep.verdict === 'RED_FLAG' || rep.verdict === 'BEARISH'
                              ? 'bg-rose-100 text-rose-900 border-rose-500'
                              : 'bg-zinc-200 text-zinc-700 border-zinc-400'
                        return (
                          <div
                            key={`${rep.token}-${rep.checkedAt}`}
                            className="border border-zinc-200 bg-white p-2 flex flex-col gap-1"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-1.5 text-[10px]">
                              <div className="flex items-center gap-1.5">
                                <span className={`px-1.5 py-0.5 font-bold border ${badgeCls}`}>
                                  {rep.verdict}
                                </span>
                                <span className="font-bold text-zinc-900 text-xs">
                                  ${rep.symbol}
                                </span>
                                <span
                                  className={`font-bold ${
                                    rep.score > 0
                                      ? 'text-emerald-700'
                                      : rep.score < 0
                                        ? 'text-rose-700'
                                        : 'text-zinc-500'
                                  }`}
                                >
                                  ({rep.score > 0 ? '+' : ''}
                                  {rep.score})
                                </span>
                                {rep.kolMentions.map((kol) => (
                                  <span
                                    key={kol}
                                    className="px-1 py-0 bg-sky-50 border border-sky-500 text-sky-900 font-bold"
                                  >
                                    @{kol}
                                  </span>
                                ))}
                              </div>
                              <span className="text-zinc-400">{fmtClock(rep.checkedAt, false)}</span>
                            </div>
                            <div className="text-[11px] text-zinc-700 leading-snug">
                              {rep.summary}
                            </div>
                            {rep.redFlags.length > 0 && (
                              <div className="flex flex-wrap gap-1">
                                {rep.redFlags.map((flag, i) => (
                                  <span
                                    key={i}
                                    className="px-1.5 py-0.5 text-[10px] bg-rose-50 border border-rose-300 text-rose-800 font-bold"
                                  >
                                    ⚠ {flag}
                                  </span>
                                ))}
                              </div>
                            )}
                            {rep.postUrls.length > 0 && (
                              <div className="flex flex-wrap gap-2 text-[10px]">
                                {rep.postUrls.slice(0, 3).map((u, i) => (
                                  <a
                                    key={u}
                                    href={u}
                                    target="_blank"
                                    rel="noreferrer"
                                    className="text-sky-900 underline"
                                  >
                                    X post #{i + 1} ↗
                                  </a>
                                ))}
                              </div>
                            )}
                          </div>
                        )
                      })
                    )}
                  </div>
                </div>

                {/* Right 5 cols: Curated KOL Whitelist + Discovered KOLs */}
                <div className="xl:col-span-5 flex flex-col gap-2">
                  <div className="flex items-center justify-between text-[10px]">
                    <span className="font-bold uppercase text-zinc-700">
                      KOL WHITELIST ({state.sentiment.kols.length})
                    </span>
                    <div className="flex items-center gap-1">
                      <input
                        type="text"
                        value={kolInput}
                        onChange={(e) => setKolInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') void handleMutateKol('add', kolInput)
                        }}
                        placeholder="@handle"
                        className="sentiment-input w-28 font-mono"
                      />
                      <button
                        onClick={() => handleMutateKol('add', kolInput)}
                        disabled={sentimentBusy || !kolInput.trim()}
                        className="px-2 py-0.5 bg-zinc-900 hover:bg-zinc-800 text-white border border-zinc-900 font-bold uppercase disabled:opacity-50"
                      >
                        Add
                      </button>
                    </div>
                  </div>

                  <div className="border border-zinc-300 bg-[#FAF9F5] p-2 kol-cloud-box flex flex-wrap gap-1.5 content-start">
                    {state.sentiment.kols.map((handle) => (
                      <span
                        key={handle}
                        className="inline-flex items-center gap-1 px-1.5 py-0.5 bg-white border border-zinc-300 text-[10px] font-semibold text-zinc-800"
                      >
                        <span>@{handle}</span>
                        <button
                          onClick={() => handleMutateKol('remove', handle)}
                          disabled={sentimentBusy}
                          title={`Remove @${handle}`}
                          className="text-zinc-400 hover:text-rose-700 font-bold ml-0.5"
                        >
                          ×
                        </button>
                      </span>
                    ))}
                  </div>

                  {state.sentiment.discoveredKols.length > 0 && (
                    <div className="border border-emerald-400 bg-emerald-50/70 p-2 space-y-1 max-h-[96px] overflow-y-auto">
                      <div className="text-[10px] font-bold uppercase text-emerald-900">
                        DISCOVERED ROBINHOOD KOLs (1-CLICK ADD)
                      </div>
                      {state.sentiment.discoveredKols.map((dk) => (
                        <div
                          key={dk.handle}
                          className="flex items-center justify-between gap-2 text-[10px] bg-white border border-zinc-200 px-2 py-1"
                        >
                          <div className="truncate">
                            <strong className="text-zinc-900">@{dk.handle}</strong>{' '}
                            <span className="text-zinc-500">[{dk.category}]</span>{' '}
                            <span className="text-zinc-600">{dk.reason}</span>
                          </div>
                          <button
                            onClick={() => handleMutateKol('add', dk.handle)}
                            disabled={sentimentBusy}
                            className="px-1.5 py-0.5 bg-emerald-600 hover:bg-emerald-700 text-white font-bold uppercase shrink-0"
                          >
                            + Add
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* BOTTOM ROW: LIVE LOG (tail -f night.log) + HISTORY LOG TABLE */}
          <div className="grid grid-cols-1 xl:grid-cols-12 gap-4">
            {/* LIVE LOG BOX (5 cols) */}
            <div className="xl:col-span-5 bg-white border-2 border-zinc-900 shadow-[4px_4px_0px_0px_rgba(24,24,27,1)] flex flex-col h-[360px]">
              <div className="flex items-center justify-between px-4 py-2 border-b-2 border-zinc-900 bg-zinc-900 text-white">
                <div className="flex items-center gap-2 font-mono text-xs font-bold uppercase tracking-wider">
                  <Terminal className="w-3.5 h-3.5 text-emerald-400" />
                  <span>LIVE LOG // tail -f night.log</span>
                </div>
                <button
                  onClick={() => setAutoScroll((prev) => !prev)}
                  className={`px-2 py-0.5 font-mono text-[10px] uppercase border ${
                    autoScroll
                      ? 'border-emerald-400 text-emerald-300 bg-emerald-950/50'
                      : 'border-zinc-600 text-zinc-400'
                  }`}
                >
                  Auto-Scroll: {autoScroll ? 'ON' : 'OFF'}
                </button>
              </div>

              <div
                ref={logContainerRef}
                className="flex-1 overflow-y-auto p-3 bg-[#FAF9F5] font-mono text-[11px] leading-relaxed space-y-1.5"
              >
                {state.events.length === 0 ? (
                  <div className="text-zinc-400 py-8 text-center">
                    Awaiting first pipeline decision...
                  </div>
                ) : (
                  state.events.map((ev: LogEntry) => {
                    const colorClass =
                      ev.kind === 'CIRCUIT_BREAKER'
                        ? 'text-white bg-rose-600 font-bold border-l-4 border-zinc-900 px-2 py-1'
                        : ev.kind === 'ENTER'
                          ? 'text-emerald-800 bg-emerald-50 border-l-2 border-emerald-600 pl-2'
                          : ev.kind === 'EXIT'
                            ? 'text-sky-900 bg-sky-50 border-l-2 border-sky-600 pl-2'
                            : ev.kind === 'FILTERED'
                              ? 'text-rose-800 bg-rose-50/70 border-l-2 border-rose-500 pl-2'
                              : 'text-zinc-700 border-l-2 border-zinc-300 pl-2'
                    return (
                      <div key={ev.id} className={`py-0.5 break-words ${colorClass}`}>
                        {ev.line}
                      </div>
                    )
                  })
                )}
              </div>
            </div>

            {/* HISTORY LOG TABLE (7 cols) */}
            <div className="xl:col-span-7 bg-white border-2 border-zinc-900 shadow-[4px_4px_0px_0px_rgba(24,24,27,1)] flex flex-col h-[360px]">
              <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-2 border-b-2 border-zinc-900 bg-[#EFECE4]">
                <div className="flex items-center gap-2 font-mono text-xs font-bold uppercase tracking-wider">
                  <History className="w-4 h-4 text-zinc-900" />
                  <span>HISTORY LOG ({filteredHistory.length})</span>
                </div>

                <div className="flex flex-wrap items-center gap-1 font-mono text-[10px]">
                  <Filter className="w-3 h-3 text-zinc-500 mr-1" />
                  {(['ALL', 'ENTER', 'EXIT', 'FILTERED', 'SKIP', 'CIRCUIT_BREAKER'] as const).map(
                    (tab) => (
                      <button
                        key={tab}
                        onClick={() => setHistoryFilter(tab)}
                        className={`px-2 py-0.5 font-bold uppercase border transition-colors ${
                          historyFilter === tab
                            ? 'bg-zinc-900 text-white border-zinc-900'
                            : 'bg-white text-zinc-700 border-zinc-300 hover:bg-zinc-100'
                        }`}
                      >
                        {tab === 'CIRCUIT_BREAKER' ? 'BREAKER' : tab}
                      </button>
                    ),
                  )}
                </div>
              </div>

              <div className="flex-1 overflow-y-auto">
                <table className="w-full text-left border-collapse font-mono text-xs">
                  <thead className="sticky top-0 bg-[#F6F5F0] border-b border-zinc-300 text-[10px] uppercase text-zinc-600">
                    <tr>
                      <th className="py-2 px-3">Time</th>
                      <th className="py-2 px-3">Event</th>
                      <th className="py-2 px-3">Token</th>
                      <th className="py-2 px-3 text-right">Size / PnL</th>
                      <th className="py-2 px-3">Decision Reason</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-zinc-200">
                    {filteredHistory.length === 0 ? (
                      <tr>
                        <td colSpan={5} className="py-10 text-center text-zinc-400">
                          No log entries matching filter [{historyFilter}].
                        </td>
                      </tr>
                    ) : (
                      filteredHistory.map((item) => (
                        <tr key={item.id} className="hover:bg-zinc-50">
                          <td className="py-1.5 px-3 text-zinc-500 whitespace-nowrap">
                            {item.time}
                          </td>
                          <td className="py-1.5 px-3 whitespace-nowrap">
                            <span
                              className={`px-1.5 py-0.5 text-[10px] font-bold border ${decisionBadge(
                                item.kind,
                              )}`}
                            >
                              {item.kind}
                            </span>
                          </td>
                          <td className="py-1.5 px-3 font-bold text-zinc-900 whitespace-nowrap">
                            {item.token ? `$${item.token}` : '—'}
                          </td>
                          <td className="py-1.5 px-3 text-right whitespace-nowrap">
                            {item.kind === 'ENTER' && item.sizePct != null ? (
                              <span className="text-zinc-900 font-semibold">
                                {item.sizePct}%
                              </span>
                            ) : item.kind === 'EXIT' && item.pnlPct != null ? (
                              <span
                                className={`font-bold ${
                                  item.pnlPct >= 0 ? 'text-emerald-700' : 'text-rose-700'
                                }`}
                              >
                                {fmtSignedPct(item.pnlPct)} ({fmtUsd(item.pnlUsd)})
                              </span>
                            ) : (
                              <span className="text-zinc-400">—</span>
                            )}
                          </td>
                          <td className="py-1.5 px-3 text-zinc-700 break-words">
                            {item.reason}
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </section>
      </main>
    </div>
  )
}
