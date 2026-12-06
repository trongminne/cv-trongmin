import { GoogleGenAI } from '@google/genai'
import { FALLBACK_LIVE_MODELS, type LiveModelOption, type ResolvedCabinAuth } from './types'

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
 * Cleans user-entered API Key without blocking `AQ.Ab8...`, `AIza...`, or `auth_tokens/...`.
 */
export function sanitizeGeminiKey(raw: string): string {
  return raw.trim().replace(/^["']|["']$/g, '').trim()
}

/**
 * Queries models supporting `bidiGenerateContent` on the user's Google AI Studio account.
 */
export async function discoverLiveModelsFromClientKey(rawKey: string): Promise<LiveModelOption[]> {
  const apiKey = sanitizeGeminiKey(rawKey)
  if (!apiKey) {
    throw new Error('Vui lòng nhập Gemini API Key trước khi kiểm tra.')
  }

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
      description: model.description || 'Gemini Live Native Audio',
      score: scoreModel(id, displayName),
      isVerifiedOnAccount: true,
    })
  }

  found.sort((a, b) => b.score - a.score)
  return found.length > 0 ? found : FALLBACK_LIVE_MODELS
}

/**
 * Resolves authentication from the user-entered Gemini API Key (`AQ.Ab8...`, `AIza...`, or `auth_tokens/...`).
 * Mints a short-lived `v1alpha` Ephemeral Token when supported, or connects directly via `v1alpha`.
 */
export async function resolveClientKeyAuth(rawKey: string, preferMintEphemeral = true): Promise<ResolvedCabinAuth> {
  const cleaned = sanitizeGeminiKey(rawKey)
  if (!cleaned) {
    throw new Error('Vui lòng nhập Gemini API Key để bắt đầu phiên dịch Cabin.')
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
    // Best-effort model check; connection proceeds cleanly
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
      // Fallback cleanly to direct v1alpha WebSocket connection
    }
  }

  return {
    credential: cleaned,
    apiVersion: 'v1alpha',
    isEphemeralToken: false,
    discoveredModels,
  }
}
