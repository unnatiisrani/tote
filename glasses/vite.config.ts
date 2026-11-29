import { execSync } from 'node:child_process'
import { defineConfig, loadEnv } from 'vite'

// Env lives in the repo root .env, shared with the server.
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, '..', '')
  const serverUrl = env.VITE_SERVER_URL || env.PUBLIC_BASE_URL || 'http://127.0.0.1:8787'
  let build = 'dev'
  try { build = execSync('git rev-parse --short HEAD', { stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim() } catch {}
  return {
    envDir: '..',
    define: {
      'import.meta.env.VITE_SERVER_URL': JSON.stringify(serverUrl.replace(/\/$/, '')),
      'import.meta.env.VITE_BUILD': JSON.stringify(build),
    },
    server: { host: '127.0.0.1', port: 5174, strictPort: true },
    build: { target: 'es2022' },
  }
})
