import { defineConfig, loadEnv, type Plugin, type Connect } from 'vite'
import vue from '@vitejs/plugin-vue'
import tailwindcss from '@tailwindcss/vite'
import { fileURLToPath, URL } from 'node:url'
import { copyFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import type { ServerResponse } from 'node:http'
import { GoogleGenAI } from '@google/genai'

// Plugin to generate 404.html from index.html for GitHub Pages SPA routing (/tool, etc.)
function githubPagesSpaFallback(): Plugin {
  return {
    name: 'github-pages-spa-fallback',
    closeBundle() {
      const distDir = resolve(__dirname, 'dist')
      const indexHtml = resolve(distDir, 'index.html')
      const notFoundHtml = resolve(distDir, '404.html')
      if (existsSync(indexHtml)) {
        copyFileSync(indexHtml, notFoundHtml)
      }
    },
  }
}

interface DiscoveredLiveModel {
  id: string
  displayName: string
  description: string
  score: number
}

function scoreLiveModel(id: string, displayName: string): number {
  const lower = `${id} ${displayName}`.toLowerCase()
  let score = 10
  if (lower.includes('native-audio')) score += 100
  if (lower.includes('live')) score += 60
  if (lower.includes('flash')) score += 40
  if (lower.includes('3.') || lower.includes('-3-')) score += 35
  if (lower.includes('2.5')) score += 30
  if (lower.includes('12-2025') || lower.includes('2026')) score += 20
  if (lower.includes('09-2025')) score += 15
  if (lower.includes('2.0')) score += 5
  if (lower.includes('deprecated') || lower.includes('legacy')) score -= 80
  return score
}

async function discoverLiveModelsWithKey(apiKey: string): Promise<DiscoveredLiveModel[]> {
  const ai = new GoogleGenAI({ apiKey, httpOptions: { apiVersion: 'v1alpha' } })
  const pager = await ai.models.list({ config: { pageSize: 100 } })
  const found: DiscoveredLiveModel[] = []
  const seen = new Set<string>()

  for await (const model of pager) {
    const rawName = model.name || ''
    const id = rawName.replace(/^models\//, '').trim()
    if (!id || seen.has(id)) continue

    const actions = model.supportedActions || []
    const supportsBidi =
      actions.some((a) => a.toLowerCase().includes('bidigeneratecontent')) ||
      id.includes('native-audio') ||
      id.includes('-live')

    if (!supportsBidi) continue
    seen.add(id)

    const displayName = model.displayName || id
    found.push({
      id,
      displayName,
      description: model.description || 'Gemini Live Bidirectional Audio Model',
      score: scoreLiveModel(id, displayName),
    })
  }

  found.sort((a, b) => b.score - a.score)
  return found
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown) {
  res.statusCode = statusCode
  res.setHeader('Content-Type', 'application/json; charset=utf-8')
  res.setHeader('Cache-Control', 'no-store')
  res.end(JSON.stringify(payload))
}

/**
 * Local Node Backend Middleware for TRAN_CABIN (/tool/tran-cabin):
 * Reads GEMINI_API_KEY from `.env.local` on the server and mints short-lived
 * v1alpha Ephemeral Tokens (`auth_tokens/...`) via `@google/genai` so the raw
 * master key (`AQ.Ab8...` / `AIza...`) is NEVER exposed to the browser!
 */
function tranCabinEphemeralBackendPlugin(): Plugin {
  const resolveServerApiKey = () => {
    const env = loadEnv('development', process.cwd(), '')
    const raw = (process.env.GEMINI_API_KEY || env.GEMINI_API_KEY || '').trim()
    if (!raw || raw.includes('your_google_ai_studio_key_here')) return ''
    return raw
  }

  const attachMiddleware = (middlewares: Connect.Server) => {
    middlewares.use(async (req, res, next) => {
      const url = req.url?.split('?')[0] || ''
      if (!url.startsWith('/api/tran-cabin/')) {
        next()
        return
      }

      const apiKey = resolveServerApiKey()

      if (url === '/api/tran-cabin/status' && req.method === 'GET') {
        sendJson(res, 200, {
          backendAvailable: true,
          hasServerKey: Boolean(apiKey),
          keyPrefix: apiKey ? `${apiKey.slice(0, 6)}••••` : null,
        })
        return
      }

      if (url === '/api/tran-cabin/models' && req.method === 'GET') {
        if (!apiKey) {
          sendJson(res, 400, {
            error: 'Chưa cấu hình GEMINI_API_KEY trong file .env.local ở phía Server.',
          })
          return
        }
        try {
          const models = await discoverLiveModelsWithKey(apiKey)
          sendJson(res, 200, { models })
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Lỗi truy vấn danh sách model Gemini Live.'
          sendJson(res, 500, { error: message })
        }
        return
      }

      if (url === '/api/tran-cabin/token' && req.method === 'POST') {
        if (!apiKey) {
          sendJson(res, 400, {
            error: 'Chưa tìm thấy GEMINI_API_KEY trong .env.local. Hãy dán key (AQ.Ab8...) vào .env.local hoặc nhập trực tiếp trên giao diện.',
          })
          return
        }

        try {
          const ai = new GoogleGenAI({
            apiKey,
            httpOptions: { apiVersion: 'v1alpha' },
          })

          const now = Date.now()
          const expireTime = new Date(now + 4 * 60 * 60 * 1000).toISOString()
          const newSessionExpireTime = new Date(now + 2 * 60 * 60 * 1000).toISOString()

          const tokenResponse = await ai.authTokens.create({
            config: {
              uses: 0, // Allow seamless sessionResumption reconnects within window
              expireTime,
              newSessionExpireTime,
            },
          })

          if (!tokenResponse.name) {
            throw new Error('Google AI Studio không trả về Ephemeral Token hợp lệ (tokenResponse.name trống).')
          }

          let models: DiscoveredLiveModel[] = []
          try {
            models = await discoverLiveModelsWithKey(apiKey)
          } catch {
            // Non-fatal if model listing fails while token succeeded
          }

          sendJson(res, 200, {
            token: tokenResponse.name,
            expireTime,
            apiVersion: 'v1alpha',
            models,
          })
        } catch (err) {
          const message = err instanceof Error ? err.message : 'Không thể khởi tạo Ephemeral Token (v1alpha).'
          sendJson(res, 500, { error: message })
        }
        return
      }

      sendJson(res, 404, { error: 'Endpoint không tồn tại.' })
    })
  }

  return {
    name: 'tran-cabin-ephemeral-backend',
    configureServer(server) {
      attachMiddleware(server.middlewares)
    },
    configurePreviewServer(server) {
      attachMiddleware(server.middlewares)
    },
  }
}

export default defineConfig({
  // Custom domain (trongmin.io.vn) uses root base '/'.
  // If deploying to username.github.io/repo-name without custom domain, set base: '/cv-trongmin/'
  base: '/',
  plugins: [vue(), tailwindcss(), tranCabinEphemeralBackendPlugin(), githubPagesSpaFallback()],
  resolve: {
    alias: {
      '@': fileURLToPath(new URL('./src', import.meta.url)),
    },
  },
  build: {
    rollupOptions: {
      output: {
        manualChunks: {
          'three-vendor': ['three'],
          'vue-vendor': ['vue', 'vue-router'],
          'genai-vendor': ['@google/genai'],
        },
      },
    },
  },
})
