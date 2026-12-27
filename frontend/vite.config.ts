import { spawn, type ChildProcess } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig, type Plugin } from 'vite'
import react from '@vitejs/plugin-react'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const backendDir = path.resolve(__dirname, '../backend')
const backendBundle = path.join(backendDir, 'dist/index.mjs')
const bootLog = path.join(backendDir, 'data/boot.log')

function logBoot(msg: string): void {
  try {
    appendFileSync(bootLog, `${new Date().toISOString()} ${msg}\n`, 'utf8')
  } catch {
    /* ignore */
  }
}

function isPortOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ port, host: '127.0.0.1' })
    socket.setTimeout(600)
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

function autoStartBackendPlugin(): Plugin {
  let child: ChildProcess | null = null
  return {
    name: 'auto-start-robinhood-backend',
    configureServer(server) {
      logBoot('configureServer called')
      void isPortOpen(8787).then((open) => {
        logBoot(`isPortOpen(8787) = ${open}`)
        if (open || child) return
        logBoot(`spawning backend: ${process.execPath} ${backendBundle}`)
        child = spawn(process.execPath, [backendBundle], {
          cwd: backendDir,
          env: { ...process.env, TMPDIR: '/tmp' },
          stdio: ['ignore', 'pipe', 'pipe'],
        })
        child.stdout?.on('data', (chunk) => logBoot(`STDOUT: ${String(chunk).trim()}`))
        child.stderr?.on('data', (chunk) => logBoot(`STDERR: ${String(chunk).trim()}`))
        child.on('error', (err) => logBoot(`ERROR: ${err.message}`))
        child.on('exit', (code, sig) => {
          logBoot(`EXIT code=${code} sig=${sig}`)
          child = null
        })
      })

      server.httpServer?.once('close', () => {
        if (child) {
          child.kill()
          child = null
        }
      })
    },
  }
}

export default defineConfig({
  plugins: [react(), autoStartBackendPlugin()],
  server: {
    host: '127.0.0.1',
    port: 5173,
    proxy: {
      '/api': {
        target: 'http://127.0.0.1:8787',
        changeOrigin: true,
      },
      '/ws': {
        target: 'ws://127.0.0.1:8787',
        ws: true,
      },
    },
  },
})
