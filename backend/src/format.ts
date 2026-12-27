export function clock(ts = Date.now()): string {
  const date = new Date(ts)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

export function trimNum(value: number, digits = 2): string {
  return value.toFixed(digits).replace(/\.0+$/, '').replace(/(\.\d*?)0+$/, '$1')
}

export function signedPct(value: number): string {
  const sign = value > 0 ? '+' : ''
  return `${sign}${value.toFixed(1)}`
}

export function fmtUsd(value: number): string {
  if (!Number.isFinite(value)) return '—'
  const sign = value < 0 ? '-' : ''
  return `${sign}$${Math.abs(value).toFixed(2)}`
}

export function fmtCompactUsd(value: number): string {
  const abs = Math.abs(value)
  const sign = value < 0 ? '-' : ''
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(1).replace(/\.0$/, '')}m`
  if (abs >= 1000) {
    const scaled = abs / 1000
    const text = scaled >= 10 ? scaled.toFixed(0) : scaled.toFixed(1).replace(/\.0$/, '')
    return `${sign}$${text}k`
  }
  return `${sign}$${Math.round(abs)}`
}

export function fmtPrice(value: number): string {
  if (!Number.isFinite(value)) return '—'
  const abs = Math.abs(value)
  if (abs >= 100) return value.toFixed(2)
  if (abs >= 1) return value.toFixed(4)
  if (abs >= 0.01) return value.toFixed(5)
  return value.toPrecision(3)
}

export function formatAge(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000))
  if (sec < 90) return `${sec}s`
  const min = Math.round(sec / 60)
  if (min < 90) return `${min}m`
  return `${Math.round(min / 60)}h`
}

export function redactSecrets(input: string): string {
  return input
    // Redact xAI API keys
    .replace(/\bxai-[A-Za-z0-9_-]{12,}\b/g, '[REDACTED_XAI_KEY]')
    // Redact any 32-byte hex string that could resemble a private key
    .replace(/\b(?:0x)?[0-9a-fA-F]{64}\b/g, '[REDACTED_HEX]')
    // Redact Alchemy / RPC URLs containing API keys or tokens
    .replace(/https?:\/\/[^\s"'<>]+/gi, (url) => {
      try {
        const parsed = new URL(url)
        return `${parsed.protocol}//${parsed.host}/[REDACTED_PATH]`
      } catch {
        return '[REDACTED_URL]'
      }
    })
}

export function shortError(error: unknown): string {
  let raw = ''
  if (typeof error === 'object' && error && 'shortMessage' in error) {
    const message = (error as { shortMessage?: unknown }).shortMessage
    if (typeof message === 'string' && message.trim()) raw = message.split('\n')[0]
  }
  if (!raw) {
    raw = error instanceof Error ? error.message.split('\n')[0] : String(error).split('\n')[0]
  }
  return redactSecrets(raw).slice(0, 180)
}

export function isNetworkError(error: unknown): boolean {
  const message = shortError(error).toLowerCase()
  return (
    message.includes('timeout') ||
    message.includes('network') ||
    message.includes('fetch') ||
    message.includes('http') ||
    message.includes('econn') ||
    message.includes('socket') ||
    message.includes('aborted')
  )
}
