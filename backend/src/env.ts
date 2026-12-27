import dotenv from 'dotenv'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export function loadEnv(): void {
  const backendRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
  const repoRoot = path.resolve(backendRoot, '..')
  const backendEnv = path.join(backendRoot, '.env')
  const rootEnv = path.join(repoRoot, '.env')
  if (existsSync(backendEnv)) {
    dotenv.config({ path: backendEnv })
  }
  if (existsSync(rootEnv)) {
    dotenv.config({ path: rootEnv })
  }
}

