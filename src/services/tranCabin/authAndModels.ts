import { GoogleGenAI } from '@google/genai'
import { FALLBACK_LIVE_MODELS, type LiveModelOption, type ResolvedCabinAuth } from './types'

export interface ServerBackendStatus {
  backendAvailable: boolean
  hasServerKey: boolean
  keyPrefix: string | null
}

function scoreModel(id: string, displayName: string): number {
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

/**
 * Validates that a user-provided key or token is non-empty without ANY hardcoded
 * `AIza` regex restriction — fully supporting Google AI Studio's new `AQ.Ab8...`
 * Auth Keys, `auth_tokens/...` ephemeral tokens, and classic `AIza...` keys.
 */
export function sanitizeGeminiKey(raw: string): string {
  return raw.trim().replace(/^["']|["']$/g, '').trim()
}

export async function probeLocalCabinBackend(): Promise<ServerBackendStatus> {
  try {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 2200)
    const res = await fetch('/api/tran-cabin/status', {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    })
    clearTimeout(timeout)
    if (!res.ok) {
      return { backendAvailable: false, hasServerKey: false, keyPrefix: null }
    }
    const contentType = res.headers.get('content-type') || ''
    if (!contentType.includes('application/json')) {
      return { backendAvailable: false, hasServerKey: false, keyPrefix: null }
    }
    const data = (await res.json()) as Partial<ServerBackendStatus>
    return {
      backendAvailable: Boolean(data.backendAvailable),
      hasServerKey: Boolean(data.hasServerKey),
      keyPrefix: data.keyPrefix || null,
    }
  } catch {
    return { backendAvailable: false, hasServerKey: false, keyPrefix: null }
  }
}

export async function fetchEphemeralTokenFromEndpoint(endpointUrl: string): Promise<ResolvedCabinAuth> {
  const res = await fetch(endpointUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({ client: 'tran-cabin-studio' }),
  })

  const contentType = res.headers.get('content-type') || ''
  if (!contentType.includes('application/json')) {
    throw new Error(
      'Endpoint Ephemeral Token không phản hồi JSON (nếu đang chạy trên GitHub Pages tĩnh, hãy nhập trực tiếp Auth Key AQ.Ab8... trên giao diện hoặc cấu hình URL Token Server ngoài).',
    )
  }

  const data = (await res.json()) as {
    token?: string
    apiVersion?: 'v1alpha' | 'v1beta'
    models?: LiveModelOption[]
    error?: string
  }

  if (!res.ok || !data.token) {
    throw new Error(data.error || `Không lấy được Ephemeral Token (HTTP ${res.status}).`)
  }

  const discoveredModels = Array.isArray(data.models)
    ? data.models.map((m) => ({ ...m, isVerifiedOnAccount: true }))
    : undefined

  return {
    credential: data.token,
    apiVersion: data.apiVersion || 'v1alpha',
    isEphemeralToken: true,
    discoveredModels,
  }
}

/**
 * Dynamically lists models supporting `bidiGenerateContent` on the account
 * using `@google/genai` (supports `AQ.Ab8...` and `AIza...` keys).
 */
export async function discoverLiveModelsFromClientKey(rawKey: string): Promise<LiveModelOption[]> {
  const apiKey = sanitizeGeminiKey(rawKey)
  if (!apiKey) {
    throw new Error('Vui lòng nhập Gemini Auth Key (AQ.Ab8... hoặc AIza...) trước khi quét danh sách model.')
  }

  // Ephemeral tokens (`auth_tokens/...`) are scoped to BidiGenerateContent WS only, not Models.list
  if (apiKey.startsWith('auth_tokens/')) {
    return FALLBACK_LIVE_MODELS
  }

  const ai = new GoogleGenAI({ apiKey, httpOptions: { apiVersion: 'v1alpha' } })
  const pager = await ai.models.list({ config: { pageSize: 100 } })
  const found: LiveModelOption[] = []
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
      description: model.description || 'Gemini Live Native Audio (Verified on Account)',
      score: scoreModel(id, displayName),
      isVerifiedOnAccount: true,
    })
  }

  found.sort((a, b) => b.score - a.score)
  return found.length > 0 ? found : FALLBACK_LIVE_MODELS
}

/**
 * Resolves authentication for static browser mode when the user enters a key directly:
 * 1. Accepts `auth_tokens/...` directly via `v1alpha`.
 * 2. For `AQ.Ab8...` or `AIza...` keys, attempts to mint a `v1alpha` Ephemeral Token
 *    (`ai.authTokens.create`) first for consistent v1alpha session constraints, and
 *    gracefully falls back to using the key directly with `v1alpha` if token minting
 *    is restricted by CORS or account tier.
 */
export async function resolveClientKeyAuth(rawKey: string, preferMintEphemeral = true): Promise<ResolvedCabinAuth> {
  const cleaned = sanitizeGeminiKey(rawKey)
  if (!cleaned) {
    throw new Error('Chưa có Gemini Auth Key. Hãy nhập Key (AQ.Ab8... hoặc AIza...) hoặc cấu hình .env.local.')
  }

  if (cleaned.startsWith('auth_tokens/')) {
    return {
      credential: cleaned,
      apiVersion: 'v1alpha',
      isEphemeralToken: true,
    }
  }

  let discoveredModels: LiveModelOption[] | undefined
  try {
    discoveredModels = await discoverLiveModelsFromClientKey(cleaned)
  } catch {
    // Model discovery is best-effort; connection will still proceed
  }

  if (preferMintEphemeral) {
    try {
      const ai = new GoogleGenAI({
        apiKey: cleaned,
        httpOptions: { apiVersion: 'v1alpha' },
      })
      const now = Date.now()
      const tokenRes = await ai.authTokens.create({
        config: {
          uses: 0,
          expireTime: new Date(now + 4 * 60 * 60 * 1000).toISOString(),
          newSessionExpireTime: new Date(now + 2 * 60 * 60 * 1000).toISOString(),
        },
      })
      if (tokenRes.name) {
        return {
          credential: tokenRes.name,
          apiVersion: 'v1alpha',
          isEphemeralToken: true,
          discoveredModels,
        }
      }
    } catch {
      // Fallback cleanly to direct v1alpha WebSocket auth with the provided key
    }
  }

  return {
    credential: cleaned,
    apiVersion: 'v1alpha',
    isEphemeralToken: false,
    discoveredModels,
  }
}
