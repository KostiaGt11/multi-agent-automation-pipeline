import { execSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const distDir = path.join(__dirname, 'dist')
const backendDir = path.resolve(__dirname, '../backend')
const backendBundle = path.join(backendDir, 'dist/index.mjs')

const PORT = Number(process.env.FRONTEND_PORT || 5173)
const BACKEND_PORT = Number(process.env.PORT || 8787)

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
}

function isPortOpen(port) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ port, host: '127.0.0.1' })
    socket.setTimeout(500)
    socket.once('connect', () => {
      socket.destroy()
      resolve(true)
    })
    const fail = () => {
      socket.destroy()
      resolve(false)
    }
    socket.once('error', fail)
    socket.once('timeout', fail)
  })
}

// 1. Ensure Backend on 127.0.0.1:8787 is running in-process if not already active
const backendOpen = await isPortOpen(BACKEND_PORT)
if (!backendOpen) {
  console.log(`[terminal] Starting Robinhood Chain backend on 127.0.0.1:${BACKEND_PORT}...`)
  process.chdir(backendDir)
  await import(pathToFileURL(backendBundle).href)
} else {
  console.log(`[terminal] Backend already active on http://127.0.0.1:${BACKEND_PORT}`)
  let lastSigintAt = 0
  const checkBeforeExit = () => {
    const req = http.get(
      { hostname: '127.0.0.1', port: BACKEND_PORT, path: '/api/health', timeout: 800 },
      (res) => {
        let body = ''
        res.on('data', (chunk) => (body += chunk))
        res.on('end', () => {
          try {
            const data = JSON.parse(body)
            if (data?.hasOpenPosition) {
              const now = Date.now()
              if (now - lastSigintAt < 5000) {
                process.exit(0)
              }
              lastSigintAt = now
              console.error(
                `\n\x1b[31m\x1b[1m⚠️ WARNING: Active open position ($${data.openSymbol || 'TOKEN'})! Closing the terminal now will leave the position unmanaged without trailing stop-loss. Press Ctrl+C again within 5 seconds to force exit, or close the trade in the dashboard first.\x1b[0m\n`,
              )
              return
            }
          } catch {
            /* exit cleanly */
          }
          process.exit(0)
        })
      },
    )
    req.on('error', () => process.exit(0))
  }
  process.on('SIGINT', checkBeforeExit)
  process.on('SIGTERM', checkBeforeExit)
}

// 2. If a stale frontend process is holding port 5173, free it cleanly
const uiAlreadyOpen = await isPortOpen(PORT)
if (uiAlreadyOpen) {
  try {
    const pids = execSync(`/usr/sbin/lsof -ti :${PORT}`, { encoding: 'utf8' })
      .trim()
      .split(/\s+/)
      .filter((pid) => pid && Number(pid) !== process.pid)
    for (const pid of pids) {
      try {
        process.kill(Number(pid), 'SIGKILL')
      } catch {
        /* ignore */
      }
    }
    await new Promise((r) => setTimeout(r, 250))
  } catch {
    /* ignore */
  }
}

// Preload frontend/dist into RAM so macOS iCloud Drive eviction ("Optimize Mac Storage")
// can NEVER cause 404 "Not found" after overnight sleep/wake cycles (~230 KB total).
const staticCache = new Map()
function preloadDist(dir, prefix = '') {
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      const rel = `${prefix}/${entry.name}`
      if (entry.isDirectory()) {
        preloadDist(full, rel)
      } else if (entry.isFile()) {
        try {
          staticCache.set(rel, { ext: path.extname(full), content: readFileSync(full) })
        } catch {
          /* ignore unreadable file */
        }
      }
    }
  } catch {
    /* ignore missing dist */
  }
}
preloadDist(distDir)

const server = http.createServer((req, res) => {
  const url = req.url || '/'

  // Proxy /api requests to backend on 127.0.0.1:8787
  if (url.startsWith('/api')) {
    const proxyReq = http.request(
      {
        hostname: '127.0.0.1',
        port: BACKEND_PORT,
        path: url,
        method: req.method,
        headers: req.headers,
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode || 200, proxyRes.headers)
        proxyRes.pipe(res)
      },
    )
    proxyReq.on('error', (err) => {
      res.writeHead(502, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: `Backend unavailable: ${err.message}` }))
    })
    req.pipe(proxyReq)
    return
  }

  // Serve static files from RAM cache first (immune to iCloud eviction), fallback to disk
  const cleanPath = url.split('?')[0]
  const reqKey = cleanPath === '/' ? '/index.html' : cleanPath
  const cached = staticCache.get(reqKey) ?? (!cleanPath.includes('.') ? staticCache.get('/index.html') : null)
  if (cached) {
    res.writeHead(200, {
      'content-type': MIME[cached.ext] || 'application/octet-stream',
      'cache-control': 'no-store',
    })
    res.end(cached.content)
    return
  }

  let filePath = path.join(distDir, cleanPath === '/' ? 'index.html' : cleanPath)
  if (!existsSync(filePath) || statSync(filePath).isDirectory()) {
    filePath = path.join(distDir, 'index.html')
  }

  try {
    const ext = path.extname(filePath)
    const content = readFileSync(filePath)
    staticCache.set(reqKey, { ext, content })
    res.writeHead(200, {
      'content-type': MIME[ext] || 'application/octet-stream',
      'cache-control': 'no-store',
    })
    res.end(content)
  } catch {
    res.writeHead(404)
    res.end('Not found')
  }
})

// Proxy WebSocket upgrades (/ws or /) to backend on 127.0.0.1:8787
server.on('upgrade', (req, socket, head) => {
  const backendSocket = net.connect(BACKEND_PORT, '127.0.0.1', () => {
    const lines = [`GET ${req.url || '/'} HTTP/1.1`]
    for (let i = 0; i < req.rawHeaders.length; i += 2) {
      lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`)
    }
    lines.push('', '')
    backendSocket.write(lines.join('\r\n'))
    if (head && head.length) backendSocket.write(head)
    socket.pipe(backendSocket).pipe(socket)
  })
  backendSocket.on('error', () => socket.destroy())
  socket.on('error', () => backendSocket.destroy())
})

server.listen(PORT, '127.0.0.1', () => {
  console.log(
    `\n  ➜  Grok Bot Terminal UI + Backend ready: http://127.0.0.1:${PORT}/ (localhost only)\n`,
  )
})
