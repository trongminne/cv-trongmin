export type InterpretationProviderId = 'gemini-live' | 'openai-realtime' | 'soniox-elevenlabs'

export type InterpretationDirection = 'unidirectional' | 'bidirectional'

export type AudioSourceMode = 'mic' | 'system'

export type AuthStrategy = 'server-ephemeral' | 'client-key' | 'external-endpoint'

export type ConnectionStatus = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'error'

export interface LanguageOption {
  code: string
  bcp47: string
  nameVi: string
  nameEn: string
  flag: string
}

export interface LanguagePairPreset {
  id: string
  label: string
  direction: InterpretationDirection
  sourceCode: string
  targetCode: string
}

export interface CabinVoiceOption {
  id: string
  name: string
  styleVi: string
  genderHint: string
}

export interface LiveModelOption {
  id: string
  displayName: string
  description: string
  score: number
  isVerifiedOnAccount?: boolean
}

export interface DomainGlossaryPreset {
  id: string
  label: string
  topic: string
  glossary: string
}

export interface TranscriptSegment {
  id: string
  seq: number
  startMs: number
  endMs: number
  wallClock: string
  sourceText: string
  translatedText: string
  sourceFinal: boolean
  translatedFinal: boolean
}

export interface ResolvedCabinAuth {
  credential: string
  apiVersion: 'v1alpha' | 'v1beta'
  isEphemeralToken: boolean
  discoveredModels?: LiveModelOption[]
}

export interface InterpreterSessionConfig {
  model: string
  voiceName: string
  direction: InterpretationDirection
  sourceLang: LanguageOption
  targetLang: LanguageOption
  topicContext: string
  customGlossary: string
  noInterruption: boolean
  vadSilenceMs: number
  temperature: number
  resolveAuth: () => Promise<ResolvedCabinAuth>
}

export interface InterpreterProviderEvents {
  onStatusChange: (status: ConnectionStatus, detail?: string) => void
  onAudioChunk: (pcm16LeBuffer: ArrayBuffer, sampleRate: number) => void
  onInputTranscript: (textChunk: string, isFinal: boolean, replaceInterim?: boolean) => void
  onOutputTranscript: (textChunk: string, isFinal: boolean) => void
  onTurnComplete: () => void
  onInterrupted: () => void
  onResumptionToken: (handle: string, resumable: boolean) => void
  onModelResolved?: (activeModel: string, discovered: LiveModelOption[]) => void
  onUsage?: (totalTokens: number) => void
  onLog: (message: string) => void
  onError: (error: Error) => void
}

/**
 * Open Provider Adapter Contract:
 * Decouples UI & Web Audio DSP from specific S2ST AI engines so Gemini Live,
 * OpenAI Realtime WebRTC (`gpt-realtime-translate`), or Soniox + ElevenLabs Flash v2.5
 * can be swapped cleanly without rewriting the Cabin Studio or AudioWorklet pipeline.
 */
export interface IRealtimeInterpreterProvider {
  readonly id: InterpretationProviderId
  readonly label: string
  readonly transportLabel: string
  readonly isAvailable: boolean
  connect(config: InterpreterSessionConfig, events: InterpreterProviderEvents): Promise<void>
  sendAudioPcm16k(base64Pcm: string): void
  sendAudioStreamEnd(): void
  updateDynamicInstruction?(newSystemInstruction: string): void
  disconnect(): Promise<void>
}

export const CABIN_LANGUAGES: LanguageOption[] = [
  { code: 'en', bcp47: 'en-US', nameVi: 'Tiếng Anh', nameEn: 'English', flag: '🇺🇸' },
  { code: 'vi', bcp47: 'vi-VN', nameVi: 'Tiếng Việt', nameEn: 'Vietnamese', flag: '🇻🇳' },
  { code: 'ja', bcp47: 'ja-JP', nameVi: 'Tiếng Nhật', nameEn: 'Japanese', flag: '🇯🇵' },
  { code: 'ko', bcp47: 'ko-KR', nameVi: 'Tiếng Hàn', nameEn: 'Korean', flag: '🇰🇷' },
  { code: 'zh', bcp47: 'zh-CN', nameVi: 'Tiếng Trung (Phổ thông)', nameEn: 'Mandarin Chinese', flag: '🇨🇳' },
  { code: 'fr', bcp47: 'fr-FR', nameVi: 'Tiếng Pháp', nameEn: 'French', flag: '🇫🇷' },
  { code: 'de', bcp47: 'de-DE', nameVi: 'Tiếng Đức', nameEn: 'German', flag: '🇩🇪' },
  { code: 'es', bcp47: 'es-ES', nameVi: 'Tiếng Tây Ban Nha', nameEn: 'Spanish', flag: '🇪🇸' },
  { code: 'ru', bcp47: 'ru-RU', nameVi: 'Tiếng Nga', nameEn: 'Russian', flag: '🇷🇺' },
  { code: 'th', bcp47: 'th-TH', nameVi: 'Tiếng Thái', nameEn: 'Thai', flag: '🇹🇭' },
]

export const QUICK_LANGUAGE_PRESETS: LanguagePairPreset[] = [
  { id: 'en-vi', label: '🇺🇸 Anh → 🇻🇳 Việt (Hội nghị)', direction: 'unidirectional', sourceCode: 'en', targetCode: 'vi' },
  { id: 'vi-en', label: '🇻🇳 Việt → 🇺🇸 Anh (Keynote)', direction: 'unidirectional', sourceCode: 'vi', targetCode: 'en' },
  { id: 'en-vi-bi', label: '🇺🇸 Anh ↔ 🇻🇳 Việt (Đàm phán 2 chiều)', direction: 'bidirectional', sourceCode: 'en', targetCode: 'vi' },
  { id: 'ja-vi', label: '🇯🇵 Nhật → 🇻🇳 Việt', direction: 'unidirectional', sourceCode: 'ja', targetCode: 'vi' },
  { id: 'ja-vi-bi', label: '🇯🇵 Nhật ↔ 🇻🇳 Việt (Song phương)', direction: 'bidirectional', sourceCode: 'ja', targetCode: 'vi' },
  { id: 'ko-vi', label: '🇰🇷 Hàn → 🇻🇳 Việt', direction: 'unidirectional', sourceCode: 'ko', targetCode: 'vi' },
  { id: 'zh-vi', label: '🇨🇳 Trung → 🇻🇳 Việt', direction: 'unidirectional', sourceCode: 'zh', targetCode: 'vi' },
  { id: 'fr-vi', label: '🇫🇷 Pháp → 🇻🇳 Việt', direction: 'unidirectional', sourceCode: 'fr', targetCode: 'vi' },
  { id: 'de-vi', label: '🇩🇪 Đức → 🇻🇳 Việt', direction: 'unidirectional', sourceCode: 'de', targetCode: 'vi' },
]

export const CABIN_VOICES: CabinVoiceOption[] = [
  { id: 'Kore', name: 'Kore', styleVi: 'Rõ ràng, chuyên nghiệp chuẩn Cabin Hội nghị', genderHint: 'Nữ • Trung tính' },
  { id: 'Aoede', name: 'Aoede', styleVi: 'Mượt mà, truyền cảm, tự nhiên cho Keynote', genderHint: 'Nữ • Ấm áp' },
  { id: 'Puck', name: 'Puck', styleVi: 'Linh hoạt, nhịp nhanh, bắt tốc độ diễn giả tốt', genderHint: 'Nam • Năng động' },
  { id: 'Charon', name: 'Charon', styleVi: 'Trầm ổn, điềm đạm cho Tài chính / Ngoại giao', genderHint: 'Nam • Trầm ấm' },
  { id: 'Fenrir', name: 'Fenrir', styleVi: 'Dứt khoát, uy lực cho Kỹ thuật / Đối thoại', genderHint: 'Nam • Mạnh mẽ' },
  { id: 'Zephyr', name: 'Zephyr', styleVi: 'Thanh thoát, nhẹ nhàng, dễ nghe phiên dài', genderHint: 'Nữ • Thanh lịch' },
]

export const FALLBACK_LIVE_MODELS: LiveModelOption[] = [
  {
    id: 'gemini-2.5-flash-native-audio-preview-12-2025',
    displayName: 'Gemini 2.5 Flash Native Audio (12-2025)',
    description: 'Ưu tiên hàng đầu — Native S2ST độ trễ cực thấp, giữ ngữ điệu tự nhiên',
    score: 260,
  },
  {
    id: 'gemini-2.5-flash-native-audio-preview-09-2025',
    displayName: 'Gemini 2.5 Flash Native Audio (09-2025)',
    description: 'Bản ổn định Native Audio S2ST hỗ trợ phiên dịch cabin liên tục',
    score: 245,
  },
  {
    id: 'gemini-live-2.5-flash-preview',
    displayName: 'Gemini Live 2.5 Flash Preview',
    description: 'Luồng Bidi WebSocket tốc độ cao cho hội thảo đa ngôn ngữ',
    score: 210,
  },
  {
    id: 'gemini-2.0-flash-live-001',
    displayName: 'Gemini 2.0 Flash Live 001',
    description: 'Model Live tương thích rộng cho mọi tài khoản AI Studio',
    score: 175,
  },
]

export const DOMAIN_GLOSSARY_PRESETS: DomainGlossaryPreset[] = [
  {
    id: 'ai-tech',
    label: 'AI & Bán dẫn',
    topic: 'Hội nghị Trí tuệ Nhân tạo Tạo sinh, Kiến trúc Agentic AI, Bán dẫn và Điện toán Đám mây',
    glossary:
      'LLM => Mô hình ngôn ngữ lớn\nInference latency => Độ trễ suy luận\nTokenization => Tách token\nEdge AI => AI tại biên\nNPU => Bộ xử lý thần kinh',
  },
  {
    id: 'finance',
    label: 'Tài chính & M&A',
    topic: 'Họp Hội đồng Quản trị, Báo cáo Tài chính Quý, Thẩm định M&A và Kinh tế Vĩ mô',
    glossary:
      'EBITDA => Lợi nhuận trước lãi vay, thuế và khấu hao\nDue Diligence => Thẩm định chuyên sâu\nYoY => So với cùng kỳ năm trước\nBasis points (bps) => Điểm cơ bản\nLiquidity => Thanh khoản',
  },
  {
    id: 'medical',
    label: 'Y khoa & Lâm sàng',
    topic: 'Hội thảo Y khoa Quốc tế, Thử nghiệm Lâm sàng, Chẩn đoán Hình ảnh và Điều trị Đích',
    glossary:
      'Randomized Controlled Trial (RCT) => Thử nghiệm đối chứng ngẫu nhiên\nBiomarker => Dấu ấn sinh học\nImmunotherapy => Liệu pháp miễn dịch\nContraindication => Chống chỉ định',
  },
  {
    id: 'realestate',
    label: 'Bất động sản & Pháp lý',
    topic: 'Xúc tiến Đầu tư Bất động sản Công nghiệp, Quy hoạch Đô thị Xanh và Hợp đồng Pháp lý',
    glossary:
      'FDI => Đầu tư trực tiếp nước ngoài\nGross Floor Area (GFA) => Tổng diện tích sàn\nLand Use Right => Quyền sử dụng đất\nNet Zero => Phát thải ròng bằng không',
  },
]
