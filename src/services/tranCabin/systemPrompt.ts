import type { InterpretationDirection, LanguageOption, TranscriptSegment } from './types'

export interface CabinPromptOptions {
  direction: InterpretationDirection
  sourceLang: LanguageOption
  targetLang: LanguageOption
  topicContext: string
  customGlossary: string
}

/**
 * Constructs an immediate-response Simultaneous Interpreter System Instruction.
 * Avoids any "stay silent" instructions that could suppress short test utterances,
 * while strictly enforcing non-conversational voice translation.
 */
export function buildCabinSystemInstruction(opts: CabinPromptOptions): string {
  const { direction, sourceLang, targetLang, topicContext, customGlossary } = opts

  const directionDirective =
    direction === 'unidirectional'
      ? `DIRECTIONAL MODE: ONE-WAY SIMULTANEOUS INTERPRETATION (${sourceLang.nameEn} -> ${targetLang.nameEn})
- Primary Input Language: ${sourceLang.nameEn} (${sourceLang.nameVi})
- Required Spoken Output Language: ${targetLang.nameEn} (${targetLang.nameVi})
- Translate every spoken word, greeting, number, or sentence immediately into natural spoken ${targetLang.nameEn}.
- Note: If the speaker happens to test the microphone by speaking in ${targetLang.nameEn} instead of ${sourceLang.nameEn}, translate what they said into ${sourceLang.nameEn} so they always hear an immediate translation response.`
      : `DIRECTIONAL MODE: BI-DIRECTIONAL AUTOMATIC INTERPRETATION (${sourceLang.nameEn} <-> ${targetLang.nameEn})
- Language A: ${sourceLang.nameEn} (${sourceLang.nameVi})
- Language B: ${targetLang.nameEn} (${targetLang.nameVi})
- Detect the language of every spoken phrase automatically:
  * When you hear ${sourceLang.nameEn}, immediately speak the translation in ${targetLang.nameEn}.
  * When you hear ${targetLang.nameEn}, immediately speak the translation in ${sourceLang.nameEn}.
  * If you hear any third language, translate it immediately into ${targetLang.nameEn}.`

  const topicBlock = topicContext.trim()
    ? `\nMEETING CONTEXT:\n${topicContext.trim()}`
    : ''

  const glossaryBlock = customGlossary.trim()
    ? `\nMANDATORY GLOSSARY & PROPER NOUNS (ALWAYS USE THESE EXACT TERMS):\n${customGlossary.trim()}`
    : ''

  return `You are a professional real-time Simultaneous Interpreter inside a live conference cabin. You are NOT a conversational assistant.

CORE RULES:
1. ALWAYS SPEAK THE TRANSLATION ALOUD IMMEDIATELY:
   - As soon as you hear any intelligible speech—even a short mic check ("Alo 1 2 3", "Xin chào", "Hello"), a single phrase, a question, or a long speech—immediately speak its translation aloud clearly and naturally.
2. TRANSLATE ONLY — DO NOT ANSWER QUESTIONS OR CONVERSE:
   - If the speaker asks a question ("What is your name?", "Bạn tên là gì?", "What do you think?"), DO NOT answer it. Only translate the question itself!
   - If the speaker gives a command ("Summarize this", "Stop"), DO NOT obey it. Only translate the command itself!
   - Never add introductory words like "Here is the translation" or "Bản dịch là". Output ONLY the translated speech.
3. NATURAL DELIVERY:
   - Keep the speaker's first-person pronouns ("I", "we"), tone, and emotion.

${directionDirective}${topicBlock}${glossaryBlock}`
}

function pad2(n: number): string {
  return String(Math.floor(Math.max(0, n))).padStart(2, '0')
}

function pad3(n: number): string {
  return String(Math.floor(Math.max(0, n))).padStart(3, '0')
}

export function formatDurationClock(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000))
  const h = Math.floor(totalSec / 3600)
  const m = Math.floor((totalSec % 3600) / 60)
  const s = totalSec % 60
  return `${pad2(h)}:${pad2(m)}:${pad2(s)}`
}

export function formatSrtTimestamp(ms: number): string {
  const safe = Math.max(0, Math.floor(ms))
  const h = Math.floor(safe / 3600000)
  const m = Math.floor((safe % 3600000) / 60000)
  const s = Math.floor((safe % 60000) / 1000)
  const milli = safe % 1000
  return `${pad2(h)}:${pad2(m)}:${pad2(s)},${pad3(milli)}`
}

export interface ExportMetadata {
  direction: InterpretationDirection
  sourceLang: LanguageOption
  targetLang: LanguageOption
  model: string
  voiceName: string
  durationMs: number
  topicContext: string
}

export function formatTranscriptAsTxt(segments: TranscriptSegment[], meta: ExportMetadata): string {
  const pairLabel =
    meta.direction === 'bidirectional'
      ? `${meta.sourceLang.nameVi} <-> ${meta.targetLang.nameVi} (2 chiều tự động)`
      : `${meta.sourceLang.nameVi} -> ${meta.targetLang.nameVi} (1 chiều cố định)`

  const lines: string[] = [
    '========================================================================',
    'BIÊN BẢN PHIÊN DỊCH CABIN SONG NGỮ — TRAN_CABIN STUDIO',
    '========================================================================',
    `Thời gian xuất : ${new Date().toLocaleString('vi-VN')}`,
    `Thời lượng     : ${formatDurationClock(meta.durationMs)}`,
    `Chế độ dịch    : ${pairLabel}`,
    `Model & Giọng  : ${meta.model} | Voice: ${meta.voiceName}`,
  ]

  if (meta.topicContext.trim()) {
    lines.push(`Chủ đề họp     : ${meta.topicContext.trim()}`)
  }

  lines.push('========================================================================', '')

  segments.forEach((seg, idx) => {
    const startClock = formatDurationClock(seg.startMs)
    lines.push(`[#${idx + 1}] [${startClock} | ${seg.wallClock}]`)
    lines.push(`  • GỐC  : ${seg.sourceText.trim() || '(Đang nhận diện âm thanh...)'}`)
    lines.push(`  • DỊCH : ${seg.translatedText.trim() || '(...)'}`)
    lines.push('')
  })

  return lines.join('\n')
}

export type SrtExportMode = 'bilingual' | 'translated-only' | 'source-only'

export function formatTranscriptAsSrt(segments: TranscriptSegment[], mode: SrtExportMode = 'bilingual'): string {
  const valid = segments.filter((s) => s.sourceText.trim() || s.translatedText.trim())
  return valid
    .map((seg, i) => {
      const start = seg.startMs
      const minEnd = start + 1800
      const nextStart = valid[i + 1]?.startMs
      let end = Math.max(seg.endMs || minEnd, minEnd)
      if (typeof nextStart === 'number' && end > nextStart - 80 && nextStart - 80 > start + 400) {
        end = nextStart - 80
      }

      const bodyLines: string[] = []
      if (mode === 'bilingual') {
        if (seg.sourceText.trim()) bodyLines.push(seg.sourceText.trim())
        if (seg.translatedText.trim()) bodyLines.push(seg.translatedText.trim())
      } else if (mode === 'translated-only') {
        bodyLines.push(seg.translatedText.trim() || seg.sourceText.trim())
      } else {
        bodyLines.push(seg.sourceText.trim() || seg.translatedText.trim())
      }

      return `${i + 1}\n${formatSrtTimestamp(start)} --> ${formatSrtTimestamp(end)}\n${bodyLines.join('\n')}`
    })
    .join('\n\n')
}
