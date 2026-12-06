import { GoogleGenAI } from '@google/genai'
import { FALLBACK_LIVE_MODELS, type LiveModelOption, type ResolvedCabinAuth } from './types'

const EXCLUDED_MODEL_KEYWORDS = [
  'lyria',
  'tts',
  'thinking-dialog',
  'imagen',
  'image',
  'veo',
  'embedding',
  'robotics',
  'computer-use',
  'aqa',
]

function scoreModel(id: string, displayName: string): number {
  const lower = `${id} ${displayName}`.toLowerCase()
  let score = 10
  // Prioritize proven low-latency Gemini 2.5 Native Audio models first
  if (lower.includes('gemini-2.5-flash-native-audio-preview-12-2025')) score += 160
  if (lower.includes('gemini-2.5-flash-native-audio-preview-09-2025')) score += 145
  if (lower.includes('gemini-2.5-flash-native-audio')) score += 130
  if (lower.includes('native-audio')) score += 90
  if (lower.includes('live')) score += 65
  if (lower.includes('flash')) score += 40
  if (lower.includes('2.5')) score += 30
  if (lower.includes('3.1') || lower.includes('3-')) score += 25
  if (lower.includes('2.0')) score += 10
  if (lower.includes('deprecated') || lower.includes('legacy')) score -= 120
  return score
}

/**
 * Cleans user-entered API Key without blocking `AQ.Ab8...`, `AIza...`, or `auth_tokens/...`.
 */
export function sanitizeGeminiKey(raw: string): string {
  return raw.trim().replace(/^["']|["']$/g, '').trim()
}

/**
 * Queries real speech models supporting `bidiGenerateContent` on the user's Google AI Studio account.
 */
export async function discoverLiveModelsFromClientKey(rawKey: string): Promise<LiveModelOption[]> {
  const apiKey = sanitizeGeminiKey(rawKey)
  if (!apiKey) {
    throw new Error('Vui lòng nhập Gemini API Key trước khi kiểm tra.')
  }

  if (apiKey.startsWith('auth_tokens/')) {
    return FALLBACK_LIVE_MODELS
  }

  const ai = new GoogleGenAI({ apiKey })
  const pager = await ai.models.list({ config: { pageSize: 100 } })
  const found: LiveModelOption[] = []
  const seen = new Set<string>()

  for await (const model of pager) {
    const rawName = model.name || ''
    const id = rawName.replace(/^models\//, '').trim()
    const lowerId = id.toLowerCase()
    if (!id || seen.has(id) || !lowerId.startsWith('gemini')) continue
    if (EXCLUDED_MODEL_KEYWORDS.some((kw) => lowerId.includes(kw))) continue

    const actions = model.supportedActions || []
    const supportsBidi = actions.some((a) => a.toLowerCase().includes('bidigeneratecontent'))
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
 * Resolves authentication directly using standard `v1beta` `BidiGenerateContent` for API keys
 * (`AQ.Ab8...` / `AIza...`), or `v1alpha` if an `auth_tokens/...` token is supplied directly.
 */
export async function resolveClientKeyAuth(rawKey: string): Promise<ResolvedCabinAuth> {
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

  return {
    credential: cleaned,
    apiVersion: 'v1beta',
    isEphemeralToken: false,
    discoveredModels,
  }
}
