# Multi-Agent Automation Pipeline

An event-driven **8-agent Node.js / TypeScript** automation backend with a **React WebSocket live dashboard**, REST API, outbound webhooks, hard daily LLM call budgeting, JSONL decision telemetry, and a pre-start invariant regression gate.

> **R&D project — safe default:** Runs in `PAPER_MODE=true` by default (simulated execution, no private key required). No live secrets, logs, wallet addresses, or runtime telemetry are committed to this repository.

## Architecture (8 Single-Responsibility Agents)

Every 3–5 seconds, the backend orchestrates 8 focused agents inside `backend/src/agents/`:

1. **`scanner.ts`** — Monitors market pairs, volume spikes, buy-flow ratios, and new pool events; emits candidate records with explicit trigger reasons.
2. **`rugCheck.ts`** — Runs contract/liquidity/holder-concentration and round-trip simulation checks before any execution decision.
3. **`regime.ts`** — Tracks broader market regime signals to gate risk exposure.
4. **`sentiment.ts`** — Queries the xAI Grok API behind a **hard daily call budget** with graceful fallback when budget is reached or the API is unavailable.
5. **`sizer.ts`** — Computes position size as a strict percentage of live equity.
6. **`executor.ts`** — Enforces single-position risk rules, slippage caps, trailing stop-loss, and take-profit exits (`PAPER_MODE=true` simulates fills safely).
7. **`logger.ts`** — Logs every decision (`SKIP`, `FILTERED`, `ENTER`, `EXIT`) with a human-readable `reason`, broadcasts real-time updates over WebSockets, and fires outbound HTTP POST webhooks when `WEBHOOK_URL` is configured.
8. **`equity.ts`** — Tracks equity, cash balance, wins/losses, and equity curve history.

## Pre-Start Invariant Regression Gate

`backend/scripts/regression-check.mjs` runs offline in **<250 ms** with zero network calls before backend startup. It verifies ~85+ previously fixed incident invariants across both TypeScript source (`backend/src/*`) and the compiled runtime bundle (`backend/dist/index.mjs`) so regressions cannot silently ship.

## Project Layout

```text
multi-agent-automation-pipeline/
├── .env.example
├── package.json
├── backend/
│   ├── .env.example
│   ├── package.json
│   ├── tsconfig.json
│   ├── data/.gitkeep
│   ├── scripts/
│   │   └── regression-check.mjs
│   └── src/
│       ├── index.ts          # Express REST API + WebSocket server + agent loops
│       ├── store.ts          # Persistence + WS state broadcaster
│       ├── chain.ts          # RPC / client setup
│       ├── dex.ts            # External API client + rate-limit backoff
│       ├── config.ts         # Env parser & validation
│       ├── abi.ts            # Contract ABIs
│       ├── types.ts
│       ├── format.ts
│       └── agents/           # 8 single-responsibility agents
└── frontend/
    ├── package.json
    ├── vite.config.ts
    └── src/
        ├── App.tsx           # React real-time WebSocket dashboard
        ├── main.tsx
        └── types.ts
```

## Quick Start (Paper Mode)

```bash
# 1. Copy env templates (keep PAPER_MODE=true for local simulation)
cp .env.example .env
cp backend/.env.example backend/.env

# 2. Install dependencies
cd backend && npm install
cd ../frontend && npm install

# 3. Build backend & run regression gate
cd ../backend && npm run build && node scripts/regression-check.mjs
```

## License

MIT — see [LICENSE](LICENSE).
