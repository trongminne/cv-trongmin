<script setup lang="ts">
import { ref, reactive, computed, watch, nextTick, onMounted, onBeforeUnmount } from 'vue'
import {
  Radio,
  Mic,
  MicOff,
  Monitor,
  Headphones,
  Play,
  Square,
  RefreshCw,
  ArrowRightLeft,
  ArrowRight,
  KeyRound,
  Eye,
  EyeOff,
  ShieldCheck,
  Sparkles,
  SlidersHorizontal,
  Volume2,
  VolumeX,
  BookOpen,
  Maximize2,
  Download,
  Copy,
  Trash2,
  AlertTriangle,
  Cpu,
  Activity,
  Clock,
  FileText,
  Clapperboard,
  ChevronDown,
  ChevronUp,
  Server,
} from 'lucide-vue-next'
import { useToast } from '@/composables/useToast'
import {
  CABIN_LANGUAGES,
  CABIN_VOICES,
  DOMAIN_GLOSSARY_PRESETS,
  FALLBACK_LIVE_MODELS,
  QUICK_LANGUAGE_PRESETS,
  type AudioSourceMode,
  type AuthStrategy,
  type ConnectionStatus,
  type IRealtimeInterpreterProvider,
  type InterpretationDirection,
  type InterpretationProviderId,
  type LanguagePairPreset,
  type LiveModelOption,
  type ResolvedCabinAuth,
  type TranscriptSegment,
} from '@/services/tranCabin/types'
import {
  buildCabinSystemInstruction,
  formatDurationClock,
  formatTranscriptAsSrt,
  formatTranscriptAsTxt,
  type SrtExportMode,
} from '@/services/tranCabin/systemPrompt'
import {
  discoverLiveModelsFromClientKey,
  fetchEphemeralTokenFromEndpoint,
  probeLocalCabinBackend,
  resolveClientKeyAuth,
  sanitizeGeminiKey,
} from '@/services/tranCabin/authAndModels'
import { createInterpreterProvider, PROVIDER_CATALOG } from '@/services/tranCabin/providers/providerRegistry'
import {
  CabinAudioMixer,
  listAudioInputDevices,
  type AudioInputDeviceInfo,
  type AudioMeterSnapshot,
} from '@/services/tranCabin/cabinAudioMixer'
import TranCabinStageModal from './TranCabinStageModal.vue'

const emit = defineEmits<{ log: [text: string] }>()
const { showToast, copyText } = useToast()

const STORAGE_KEY_API = 'trancabin_gemini_key_v1'
const STORAGE_KEY_ENDPOINT = 'trancabin_token_endpoint_v1'

// ============================================================================
// 1. Auth, Provider & Model Discovery State
// ============================================================================
const showEngineDrawer = ref(true)
const backendProbe = reactive({
  checked: false,
  backendAvailable: false,
  hasServerKey: false,
  keyPrefix: null as string | null,
})

const defaultExternalEndpoint = (import.meta.env.VITE_CABIN_TOKEN_ENDPOINT as string | undefined)?.trim() || ''
const authStrategy = ref<AuthStrategy>('client-key')
const clientApiKey = ref('')
const rememberKeyLocally = ref(false)
const showApiKeyPlain = ref(false)
const externalTokenEndpoint = ref(defaultExternalEndpoint || '/api/tran-cabin/token')

const selectedProviderId = ref<InterpretationProviderId>('gemini-live')
const availableModels = ref<LiveModelOption[]>([...FALLBACK_LIVE_MODELS])
const selectedModelId = ref<string>(FALLBACK_LIVE_MODELS[0].id)
const useCustomModelInput = ref(false)
const customModelId = ref('')
const isScanningModels = ref(false)

const effectiveModelId = computed(() =>
  useCustomModelInput.value && customModelId.value.trim()
    ? customModelId.value.trim().replace(/^models\//, '')
    : selectedModelId.value,
)

// ============================================================================
// 2. Simultaneous Interpretation Language, Voice & Context State
// ============================================================================
const direction = ref<InterpretationDirection>('unidirectional')
const sourceLangCode = ref('en')
const targetLangCode = ref('vi')
const selectedVoiceId = ref('Kore')
const noInterruption = ref(true)
const vadSilenceMs = ref(450)
const temperature = ref(0.25)

const topicContext = ref('')
const customGlossary = ref('')

const sourceLang = computed(() => CABIN_LANGUAGES.find((l) => l.code === sourceLangCode.value) || CABIN_LANGUAGES[0])
const targetLang = computed(() => CABIN_LANGUAGES.find((l) => l.code === targetLangCode.value) || CABIN_LANGUAGES[1])
const selectedVoice = computed(() => CABIN_VOICES.find((v) => v.id === selectedVoiceId.value) || CABIN_VOICES[0])

// ============================================================================
// 3. Web Audio DSP, Input Source & Cabin Mixer State
// ============================================================================
const audioMixer = new CabinAudioMixer()
const sourceMode = ref<AudioSourceMode>('mic')
const micDevices = ref<AudioInputDeviceInfo[]>([])
const selectedMicId = ref('')
const activeStreamLabel = ref('')
const isInputMuted = ref(false)

const mixerConfig = reactive({
  originalVolume: 0.85,
  interpreterVolume: 1.0,
  autoDucking: true,
  duckingFloor: 0.15,
  monitorMicOriginal: false,
  hardwareNoiseFilter: true,
})

const meters = reactive<AudioMeterSnapshot>({
  inputRms: 0,
  outputRms: 0,
  inputBars: Array(20).fill(0),
  outputBars: Array(20).fill(0),
  isAiSpeaking: false,
  isDuckingActive: false,
})

// ============================================================================
// 4. Live Session Telemetry & Dual-Transcript State
// ============================================================================
const status = ref<ConnectionStatus>('idle')
const statusDetail = ref('Sẵn sàng kết nối buồng dịch Cabin')
const errorBanner = ref('')
const hasResumptionHandle = ref(false)
const totalTokensUsed = ref(0)

const sessionStartedAt = ref<number | null>(null)
const elapsedMs = ref(0)
let clockInterval: ReturnType<typeof setInterval> | null = null
let meterRafId: number | null = null
let activeProvider: IRealtimeInterpreterProvider | null = null

const segments = ref<TranscriptSegment[]>([])
const transcriptScrollRef = ref<HTMLElement | null>(null)
const autoScroll = ref(true)
const isStageModeOpen = ref(false)
const srtMode = ref<SrtExportMode>('bilingual')

// Internal buffer to prevent duplicate text when both interim and committed chunks stream
let committedSourceBuffer = ''
let interimSourcePreview = ''
let segmentCounter = 0

const isSessionActive = computed(
  () => status.value === 'connecting' || status.value === 'connected' || status.value === 'reconnecting',
)

// ============================================================================
// 5. Initialization & Hardware Device Discovery
// ============================================================================
const refreshMicDevices = async () => {
  try {
    const list = await listAudioInputDevices()
    micDevices.value = list
    if (list.length > 0 && !list.some((d) => d.deviceId === selectedMicId.value)) {
      selectedMicId.value = list[0].deviceId
    }
  } catch {
    // Ignore permission-gated enumeration before first prompt
  }
}

onMounted(async () => {
  const savedKey = localStorage.getItem(STORAGE_KEY_API)
  if (savedKey) {
    clientApiKey.value = savedKey
    rememberKeyLocally.value = true
  }
  const savedEndpoint = localStorage.getItem(STORAGE_KEY_ENDPOINT)
  if (savedEndpoint) {
    externalTokenEndpoint.value = savedEndpoint
  }

  const probe = await probeLocalCabinBackend()
  backendProbe.checked = true
  backendProbe.backendAvailable = probe.backendAvailable
  backendProbe.hasServerKey = probe.hasServerKey
  backendProbe.keyPrefix = probe.keyPrefix

  if (probe.backendAvailable && probe.hasServerKey) {
    authStrategy.value = 'server-ephemeral'
    showEngineDrawer.value = false
    emit('log', `Phát hiện GEMINI_API_KEY (${probe.keyPrefix}) từ .env.local — Sẵn sàng cấp Ephemeral Token v1alpha`)
    void scanSupportedModels(true)
  } else if (defaultExternalEndpoint) {
    authStrategy.value = 'external-endpoint'
  } else {
    authStrategy.value = 'client-key'
  }

  await refreshMicDevices()
  startMeterLoop()
})

onBeforeUnmount(() => {
  stopClock()
  if (meterRafId !== null) {
    cancelAnimationFrame(meterRafId)
    meterRafId = null
  }
  void stopCabinSession(true)
})

watch([clientApiKey, rememberKeyLocally], ([key, remember]) => {
  if (remember && key.trim()) {
    localStorage.setItem(STORAGE_KEY_API, sanitizeGeminiKey(key))
  } else {
    localStorage.removeItem(STORAGE_KEY_API)
  }
})

watch(externalTokenEndpoint, (val) => {
  if (val.trim() && val.trim() !== '/api/tran-cabin/token') {
    localStorage.setItem(STORAGE_KEY_ENDPOINT, val.trim())
  }
})

watch(
  mixerConfig,
  (val) => {
    audioMixer.updateSettings({ ...val })
  },
  { deep: true },
)

// ============================================================================
// 6. Real-time Audio Meter Animation Loop & Session Clock
// ============================================================================
function startMeterLoop() {
  const tick = () => {
    const snap = audioMixer.sampleMeters(20)
    meters.inputRms = snap.inputRms
    meters.outputRms = snap.outputRms
    meters.inputBars = snap.inputBars
    meters.outputBars = snap.outputBars
    meters.isAiSpeaking = snap.isAiSpeaking
    meters.isDuckingActive = snap.isDuckingActive
    meterRafId = requestAnimationFrame(tick)
  }
  meterRafId = requestAnimationFrame(tick)
}

function startClock() {
  stopClock()
  sessionStartedAt.value = Date.now()
  elapsedMs.value = 0
  clockInterval = setInterval(() => {
    if (sessionStartedAt.value) {
      elapsedMs.value = Date.now() - sessionStartedAt.value
    }
  }, 250)
}

function stopClock() {
  if (clockInterval) {
    clearInterval(clockInterval)
    clockInterval = null
  }
}

// ============================================================================
// 7. Model Discovery & Auth Resolution
// ============================================================================
async function scanSupportedModels(silent = false) {
  isScanningModels.value = true
  errorBanner.value = ''
  try {
    let models: LiveModelOption[] = []
    if (authStrategy.value === 'server-ephemeral') {
      const res = await fetch('/api/tran-cabin/models')
      const data = (await res.json()) as { models?: LiveModelOption[]; error?: string }
      if (!res.ok) throw new Error(data.error || 'Không thể truy vấn danh sách model từ Server.')
      models = (data.models || []).map((m) => ({ ...m, isVerifiedOnAccount: true }))
    } else if (authStrategy.value === 'client-key') {
      models = await discoverLiveModelsFromClientKey(clientApiKey.value)
    } else {
      const tokenRes = await fetchEphemeralTokenFromEndpoint(externalTokenEndpoint.value)
      models = tokenRes.discoveredModels || FALLBACK_LIVE_MODELS
    }

    if (models.length > 0) {
      availableModels.value = models
      if (!models.some((m) => m.id === selectedModelId.value)) {
        selectedModelId.value = models[0].id
      }
      if (!silent) {
        showToast(`Đã tìm thấy ${models.length} model hỗ trợ Gemini Live Audio!`, '✓')
      }
      emit('log', `Quét thành công ${models.length} model bidiGenerateContent (ưu tiên: ${models[0].id})`)
    }
  } catch (err) {
    if (!silent) {
      const msg = err instanceof Error ? err.message : 'Lỗi quét danh sách model.'
      showToast(msg, '⚠️')
      errorBanner.value = msg
    }
  } finally {
    isScanningModels.value = false
  }
}

async function resolveSessionAuth(): Promise<ResolvedCabinAuth> {
  if (authStrategy.value === 'server-ephemeral') {
    return fetchEphemeralTokenFromEndpoint('/api/tran-cabin/token')
  }
  if (authStrategy.value === 'external-endpoint') {
    const url = externalTokenEndpoint.value.trim()
    if (!url) throw new Error('Vui lòng nhập URL Endpoint cấp Ephemeral Token.')
    return fetchEphemeralTokenFromEndpoint(url)
  }
  return resolveClientKeyAuth(clientApiKey.value, true)
}

// ============================================================================
// 8. Live Dual-Transcript Pairing Engine
// ============================================================================
function nowWallClock(): string {
  return new Date().toTimeString().split(' ')[0] || '00:00:00'
}

function createFreshSegment(): TranscriptSegment {
  segmentCounter += 1
  const nowOffset = elapsedMs.value
  const seg: TranscriptSegment = {
    id: `seg-${Date.now()}-${segmentCounter}`,
    seq: segmentCounter,
    startMs: nowOffset,
    endMs: nowOffset + 1800,
    wallClock: nowWallClock(),
    sourceText: '',
    translatedText: '',
    sourceFinal: false,
    translatedFinal: false,
  }
  segments.value.push(seg)
  return seg
}

function triggerTranscriptScroll() {
  if (!autoScroll.value) return
  void nextTick(() => {
    const el = transcriptScrollRef.value
    if (el) {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
    }
  })
}

function handleIncomingSourceTranscript(chunk: string, isFinal: boolean, replaceInterim = false) {
  let openSourceSeg = [...segments.value].reverse().find((s) => !s.sourceFinal)
  if (!openSourceSeg) {
    if (!chunk && isFinal) return
    committedSourceBuffer = ''
    interimSourcePreview = ''
    openSourceSeg = createFreshSegment()
  }

  if (replaceInterim) {
    interimSourcePreview = chunk
  } else if (chunk) {
    committedSourceBuffer += chunk
    interimSourcePreview = ''
  }

  const combined = `${committedSourceBuffer}${interimSourcePreview}`.replace(/^\s+/, '')
  openSourceSeg.sourceText = combined
  openSourceSeg.endMs = Math.max(openSourceSeg.startMs + 1200, elapsedMs.value)

  if (isFinal) {
    openSourceSeg.sourceFinal = true
    committedSourceBuffer = ''
    interimSourcePreview = ''
  }

  triggerTranscriptScroll()
}

function handleIncomingTranslatedTranscript(chunk: string, isFinal: boolean) {
  // Pair onto the earliest segment whose translation is still open (essential for NO_INTERRUPTION simultaneous overlap!)
  let targetSeg = segments.value.find((s) => !s.translatedFinal)
  if (!targetSeg) {
    if (!chunk && isFinal) return
    targetSeg = createFreshSegment()
  }

  if (chunk) {
    targetSeg.translatedText = `${targetSeg.translatedText}${chunk}`.replace(/^\s+/, '')
    targetSeg.endMs = Math.max(targetSeg.startMs + 1400, elapsedMs.value)
  }

  if (isFinal) {
    targetSeg.translatedFinal = true
    if (targetSeg.sourceText.length > 0) {
      targetSeg.sourceFinal = true
      committedSourceBuffer = ''
      interimSourcePreview = ''
    }
  }

  triggerTranscriptScroll()
}

function handleTurnCompleteBoundary() {
  const activeTranslatedSeg = segments.value.find((s) => !s.translatedFinal && s.translatedText.trim().length > 0)
  if (activeTranslatedSeg) {
    activeTranslatedSeg.translatedFinal = true
    activeTranslatedSeg.endMs = Math.max(activeTranslatedSeg.startMs + 1500, elapsedMs.value)
    if (activeTranslatedSeg.sourceText.length > 0) {
      activeTranslatedSeg.sourceFinal = true
      committedSourceBuffer = ''
      interimSourcePreview = ''
    }
  }
}

// ============================================================================
// 9. Start / Stop / Live Controls
// ============================================================================
async function startCabinSession() {
  if (isSessionActive.value) return
  errorBanner.value = ''

  if (sourceLangCode.value === targetLangCode.value) {
    const msg = 'Ngôn ngữ gốc và ngôn ngữ đích đang trùng nhau! Vui lòng chọn 2 ngôn ngữ khác nhau.'
    errorBanner.value = msg
    showToast(msg, '⚠️')
    return
  }

  if (authStrategy.value === 'client-key' && !sanitizeGeminiKey(clientApiKey.value)) {
    showEngineDrawer.value = true
    const msg = 'Vui lòng dán Gemini Auth Key (AQ.Ab8... hoặc AIza...) hoặc cấu hình GEMINI_API_KEY trong .env.local!'
    errorBanner.value = msg
    showToast(msg, '🔑')
    return
  }

  try {
    status.value = 'connecting'
    statusDetail.value =
      sourceMode.value === 'system'
        ? 'Đang mở hộp thoại chọn Tab / System Audio (nhớ tích chọn Share Audio)...'
        : 'Đang khởi tạo AudioWorklet 16kHz DSP & xin quyền Microphone...'

    // 1. Start Web Audio Worklet Capture & Cabin Mixer FIRST (requires user gesture for getDisplayMedia / AudioContext!)
    const { streamLabel } = await audioMixer.startCapture({
      sourceMode: sourceMode.value,
      micDeviceId: selectedMicId.value || undefined,
      settings: { ...mixerConfig },
      onPcm16kBase64: (base64Pcm) => {
        activeProvider?.sendAudioPcm16k(base64Pcm)
      },
      onSourceEnded: (reason) => {
        emit('log', reason)
        showToast(reason, 'ℹ️')
        void stopCabinSession()
      },
    })

    activeStreamLabel.value = streamLabel
    isInputMuted.value = false
    await refreshMicDevices()

    // 2. Connect Realtime S2ST Provider (0-Hop WebSocket to Gemini Live)
    const provider = createInterpreterProvider(selectedProviderId.value)
    activeProvider = provider
    hasResumptionHandle.value = false
    startClock()

    await provider.connect(
      {
        model: effectiveModelId.value,
        voiceName: selectedVoiceId.value,
        direction: direction.value,
        sourceLang: sourceLang.value,
        targetLang: targetLang.value,
        topicContext: topicContext.value,
        customGlossary: customGlossary.value,
        noInterruption: noInterruption.value,
        vadSilenceMs: vadSilenceMs.value,
        temperature: temperature.value,
        resolveAuth: resolveSessionAuth,
      },
      {
        onStatusChange: (nextStatus, detail) => {
          status.value = nextStatus
          if (detail) statusDetail.value = detail
        },
        onAudioChunk: (pcm24k, rate) => {
          audioMixer.enqueueAiPcmChunk(pcm24k, rate)
        },
        onInputTranscript: (text, isFinal, replaceInterim) => {
          handleIncomingSourceTranscript(text, isFinal, replaceInterim)
        },
        onOutputTranscript: (text, isFinal) => {
          handleIncomingTranslatedTranscript(text, isFinal)
        },
        onTurnComplete: () => {
          handleTurnCompleteBoundary()
        },
        onInterrupted: () => {
          if (!noInterruption.value) {
            audioMixer.flushAiPlaybackQueue()
          }
        },
        onResumptionToken: (_handle, resumable) => {
          hasResumptionHandle.value = resumable
        },
        onModelResolved: (activeModel, discovered) => {
          availableModels.value = discovered
          selectedModelId.value = activeModel
        },
        onUsage: (tokens) => {
          totalTokensUsed.value = tokens
        },
        onLog: (msg) => {
          emit('log', msg)
        },
        onError: (err) => {
          errorBanner.value = err.message
          showToast(err.message, '⚠️', 4500)
          void stopCabinSession(true)
        },
      },
    )

    emit(
      'log',
      `ON-AIR Cabin [${sourceLang.value.code.toUpperCase()} ${direction.value === 'bidirectional' ? '<->' : '->'} ${targetLang.value.code.toUpperCase()}] • Nguồn: ${streamLabel}`,
    )
    showToast('Buồng dịch Cabin đã LÊN SÓNG (ON-AIR)!', '🎙️')
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Không thể khởi động phiên dịch Cabin.'
    errorBanner.value = message
    status.value = 'error'
    statusDetail.value = message
    showToast(message, '⚠️', 4500)
    await audioMixer.stopAll()
    stopClock()
  }
}

async function stopCabinSession(silent = false) {
  stopClock()
  if (activeProvider) {
    const p = activeProvider
    activeProvider = null
    await p.disconnect()
  }
  await audioMixer.stopAll()
  activeStreamLabel.value = ''
  isInputMuted.value = false
  if (status.value !== 'error') {
    status.value = 'idle'
    statusDetail.value = 'Đã dừng phiên dịch Cabin'
  }
  if (!silent) {
    emit('log', 'Đã dừng phiên dịch Cabin.')
    showToast('Đã ngắt phiên dịch Cabin.', '✓')
  }
}

function toggleInputMute() {
  isInputMuted.value = !isInputMuted.value
  audioMixer.setInputMuted(isInputMuted.value)
  if (isInputMuted.value) {
    activeProvider?.sendAudioStreamEnd()
    emit('log', 'Đã tạm tắt thu âm đầu vào (giữ nguyên kết nối Cabin).')
  } else {
    emit('log', 'Đã mở lại thu âm đầu vào.')
  }
}

function swapLanguages() {
  const prevSource = sourceLangCode.value
  sourceLangCode.value = targetLangCode.value
  targetLangCode.value = prevSource
  if (isSessionActive.value) {
    pushHotInstructionUpdate()
  }
}

function applyLanguagePreset(preset: LanguagePairPreset) {
  direction.value = preset.direction
  sourceLangCode.value = preset.sourceCode
  targetLangCode.value = preset.targetCode
  emit('log', `Chọn chế độ dịch: ${preset.label}`)
  if (isSessionActive.value) {
    pushHotInstructionUpdate()
  }
}

function applyDomainPreset(presetId: string) {
  const found = DOMAIN_GLOSSARY_PRESETS.find((p) => p.id === presetId)
  if (!found) return
  topicContext.value = found.topic
  customGlossary.value = found.glossary
  showToast(`Đã nạp từ điển chuyên ngành: ${found.label}`, '📚')
  if (isSessionActive.value) {
    pushHotInstructionUpdate()
  }
}

function pushHotInstructionUpdate() {
  if (!activeProvider?.updateDynamicInstruction) {
    showToast('Đã lưu Ngữ cảnh & Từ điển cho phiên kết nối!', '✓')
    return
  }
  const updated = buildCabinSystemInstruction({
    direction: direction.value,
    sourceLang: sourceLang.value,
    targetLang: targetLang.value,
    topicContext: topicContext.value,
    customGlossary: customGlossary.value,
  })
  activeProvider.updateDynamicInstruction(updated)
  showToast('Đã bơm nóng Ngữ cảnh & Từ điển mới vào Cabin!', '⚡')
}

// ============================================================================
// 10. Transcript Export (.txt & .srt) & Clipboard
// ============================================================================
function downloadTextFile(filename: string, content: string, mime = 'text/plain;charset=utf-8') {
  const blob = new Blob(['\uFEFF' + content], { type: mime })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  document.body.removeChild(a)
  URL.revokeObjectURL(url)
}

function handleExportTxt() {
  if (segments.value.length === 0) {
    showToast('Chưa có nội dung phiên dịch để xuất biên bản!', '⚠️')
    return
  }
  const txt = formatTranscriptAsTxt(segments.value, {
    direction: direction.value,
    sourceLang: sourceLang.value,
    targetLang: targetLang.value,
    model: effectiveModelId.value,
    voiceName: selectedVoiceId.value,
    durationMs: elapsedMs.value,
    topicContext: topicContext.value,
  })
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
  downloadTextFile(`BienBan-TranCabin-${sourceLangCode.value}-${targetLangCode.value}-${stamp}.txt`, txt)
  emit('log', `Xuất biên bản song ngữ .TXT (${segments.value.length} câu)`)
  showToast('Đã tải xuống biên bản song ngữ (.txt)!', '📄')
}

function handleExportSrt() {
  if (segments.value.length === 0) {
    showToast('Chưa có phụ đề nào để xuất file .SRT!', '⚠️')
    return
  }
  const srt = formatTranscriptAsSrt(segments.value, srtMode.value)
  const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')
  downloadTextFile(`PhuDe-TranCabin-${srtMode.value}-${stamp}.srt`, srt)
  emit('log', `Xuất phụ đề video .SRT (${srtMode.value}, ${segments.value.length} câu)`)
  showToast('Đã tải xuống phụ đề chuẩn video (.srt)!', '🎬')
}

async function handleCopyTranscript() {
  if (segments.value.length === 0) {
    showToast('Chưa có nội dung để sao chép!', '⚠️')
    return
  }
  const txt = formatTranscriptAsTxt(segments.value, {
    direction: direction.value,
    sourceLang: sourceLang.value,
    targetLang: targetLang.value,
    model: effectiveModelId.value,
    voiceName: selectedVoiceId.value,
    durationMs: elapsedMs.value,
    topicContext: topicContext.value,
  })
  await copyText(txt, 'Đã sao chép toàn bộ biên bản song ngữ!')
}

function clearTranscriptHistory() {
  segments.value = []
  segmentCounter = 0
  committedSourceBuffer = ''
  interimSourcePreview = ''
  emit('log', 'Đã xóa màn hình phụ đề hiện tại.')
}
</script>

<template>
  <div class="space-y-6">
    <!-- ================================================================== -->
    <!-- 1. TOP BROADCAST CABIN COMMAND BAR (ON-AIR CONSOLE)                -->
    <!-- ================================================================== -->
    <section
      class="cyber-glass relative overflow-hidden rounded-3xl border p-5 sm:p-6"
      :class="status === 'connected' ? 'border-rose-500/50 shadow-[0_0_40px_rgba(244,63,94,0.16)]' : ''"
    >
      <div class="flex flex-wrap items-center justify-between gap-4">
        <!-- Status Badges & Clock -->
        <div class="flex flex-wrap items-center gap-3">
          <!-- ON-AIR Broadcast Indicator -->
          <div
            class="inline-flex items-center gap-2 rounded-2xl border px-4 py-2 font-mono text-xs font-extrabold tracking-wider uppercase"
            :class="{
              'border-rose-500/60 bg-rose-500/15 text-rose-300 shadow-[0_0_22px_rgba(244,63,94,0.3)]': status === 'connected',
              'border-amber-400/50 bg-amber-400/15 text-amber-300': status === 'connecting' || status === 'reconnecting',
              'border-red-500/50 bg-red-500/15 text-red-300': status === 'error',
              'border-slate-600/50 bg-slate-900/50 text-slate-300': status === 'idle',
            }"
          >
            <span
              class="h-2.5 w-2.5 rounded-full"
              :class="{
                'animate-ping bg-rose-400': status === 'connected',
                'animate-pulse bg-amber-400': status === 'connecting' || status === 'reconnecting',
                'bg-red-500': status === 'error',
                'bg-slate-400': status === 'idle',
              }"
            />
            <span>
              {{
                status === 'connected'
                  ? 'ON-AIR • LIVE CABIN'
                  : status === 'connecting'
                    ? 'CONNECTING...'
                    : status === 'reconnecting'
                      ? 'AUTO-RESUMING...'
                      : status === 'error'
                        ? 'FAULT / RETRY'
                        : 'STANDBY STUDIO'
              }}
            </span>
          </div>

          <!-- Session Stopwatch -->
          <div
            class="inline-flex items-center gap-2 rounded-2xl border px-3.5 py-2 font-mono text-sm font-bold"
            style="border-color: var(--border-subtle); background: var(--bg-input)"
          >
            <Clock class="h-4 w-4 text-cyan-400" />
            <span class="text-emerald-400">{{ formatDurationClock(elapsedMs) }}</span>
          </div>

          <!-- Technical Telemetry Pills -->
          <div class="hidden flex-wrap items-center gap-2 xl:flex">
            <span
              class="inline-flex items-center gap-1.5 rounded-xl border border-cyan-400/30 bg-cyan-400/10 px-2.5 py-1 font-mono text-[11px] text-cyan-300"
              title="Sliding Window Context Compression — Chống văng phiên 15 phút & chống phình chi phí token"
            >
              <Cpu class="h-3.5 w-3.5" />
              SlidingWindow ON
            </span>
            <span
              class="inline-flex items-center gap-1.5 rounded-xl border px-2.5 py-1 font-mono text-[11px]"
              :class="
                hasResumptionHandle
                  ? 'border-emerald-400/35 bg-emerald-400/10 text-emerald-300'
                  : 'border-slate-600/40 bg-slate-900/40 text-slate-400'
              "
              title="Tự động nối lại phiên mượt mà khi rớt mạng tạm thời"
            >
              <ShieldCheck class="h-3.5 w-3.5" />
              {{ hasResumptionHandle ? 'Resumption Armed' : 'Session Resumption' }}
            </span>
            <span
              v-if="totalTokensUsed > 0"
              class="rounded-xl border border-purple-400/30 bg-purple-400/10 px-2.5 py-1 font-mono text-[11px] text-purple-300"
            >
              {{ totalTokensUsed.toLocaleString() }} tok
            </span>
          </div>
        </div>

        <!-- Primary Studio Transport Controls -->
        <div class="flex flex-wrap items-center gap-2.5">
          <!-- Start / Stop Master Button -->
          <button
            v-if="!isSessionActive"
            type="button"
            class="inline-flex cursor-pointer items-center gap-2 rounded-2xl bg-gradient-to-r from-emerald-400 via-cyan-400 to-sky-500 px-5 py-3 text-sm font-extrabold text-slate-950 shadow-[0_0_28px_rgba(0,245,255,0.35)] transition hover:scale-[1.02] hover:brightness-110"
            @click="startCabinSession"
          >
            <Play class="h-4 w-4 fill-current" />
            <span>BẮT ĐẦU DỊCH CABIN</span>
          </button>

          <button
            v-else
            type="button"
            class="inline-flex cursor-pointer items-center gap-2 rounded-2xl bg-gradient-to-r from-rose-500 to-red-600 px-5 py-3 text-sm font-extrabold text-white shadow-[0_0_28px_rgba(244,63,94,0.45)] transition hover:brightness-110"
            @click="stopCabinSession(false)"
          >
            <Square class="h-4 w-4 fill-current" />
            <span>DỪNG PHIÊN CABIN</span>
          </button>

          <!-- Mute Input Button while Live -->
          <button
            v-if="isSessionActive"
            type="button"
            class="inline-flex cursor-pointer items-center gap-1.5 rounded-2xl border px-3.5 py-3 text-xs font-bold transition"
            :class="
              isInputMuted
                ? 'border-amber-400/60 bg-amber-400/20 text-amber-300'
                : 'border-cyan-400/35 bg-cyan-400/10 text-cyan-200 hover:border-cyan-400'
            "
            @click="toggleInputMute"
          >
            <MicOff v-if="isInputMuted" class="h-4 w-4" />
            <Mic v-else class="h-4 w-4" />
            <span>{{ isInputMuted ? 'Đang Tắt Thu' : 'Tạm Tắt Thu' }}</span>
          </button>

          <!-- Fullscreen LED Stage Mode Button -->
          <button
            type="button"
            class="inline-flex cursor-pointer items-center gap-1.5 rounded-2xl border px-4 py-3 text-xs font-bold transition hover:border-cyan-400"
            style="border-color: var(--border-subtle); background: var(--bg-input); color: var(--text-main)"
            @click="isStageModeOpen = true"
          >
            <Maximize2 class="h-4 w-4 text-cyan-400" />
            <span>Stage Mode (LED Hội Trường)</span>
          </button>

          <!-- Auth & Engine Config Drawer Toggle -->
          <button
            type="button"
            class="inline-flex cursor-pointer items-center gap-1.5 rounded-2xl border px-3.5 py-3 text-xs font-semibold transition hover:border-cyan-400"
            style="border-color: var(--border-subtle); background: var(--bg-input); color: var(--text-muted)"
            @click="showEngineDrawer = !showEngineDrawer"
          >
            <KeyRound class="h-4 w-4 text-amber-400" />
            <span class="hidden sm:inline">Auth & Model</span>
            <ChevronUp v-if="showEngineDrawer" class="h-3.5 w-3.5" />
            <ChevronDown v-else class="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      <!-- Live Status Subtitle Line -->
      <div class="mt-3 flex flex-wrap items-center justify-between gap-2 border-t pt-3 font-mono text-xs" style="border-color: var(--border-subtle)">
        <span style="color: var(--text-muted)">
          <strong class="text-cyan-400">TRẠNG THÁI:</strong> {{ statusDetail }}
          <template v-if="activeStreamLabel"> • Nguồn: <span class="text-emerald-400">{{ activeStreamLabel }}</span></template>
        </span>
        <span style="color: var(--text-dim)">
          Engine: {{ effectiveModelId }} • Voice: {{ selectedVoice.name }}
        </span>
      </div>

      <!-- Error Alert Banner -->
      <div
        v-if="errorBanner"
        class="mt-3 flex items-start gap-2.5 rounded-2xl border border-rose-500/50 bg-rose-500/12 px-4 py-3 text-xs text-rose-200"
      >
        <AlertTriangle class="mt-0.5 h-4 w-4 shrink-0 text-rose-400" />
        <div class="flex-1 leading-relaxed">{{ errorBanner }}</div>
        <button type="button" class="cursor-pointer font-mono text-[11px] underline" @click="errorBanner = ''">Đóng</button>
      </div>
    </section>

    <!-- ================================================================== -->
    <!-- 2. AUTH KEY (AQ.Ab8... / EPHEMERAL v1alpha) & MODEL ADAPTER DRAWER -->
    <!-- ================================================================== -->
    <Transition name="fade">
      <section v-if="showEngineDrawer" class="cyber-glass rounded-3xl p-5 sm:p-6">
        <div class="mb-4 flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 class="font-heading flex items-center gap-2 text-base font-bold sm:text-lg">
              <KeyRound class="h-5 w-5 text-amber-400" />
              <span>Xác thực Bảo mật (`v1alpha`) & Lõi AI Provider Adapter</span>
            </h2>
            <p class="mt-0.5 text-xs" style="color: var(--text-muted)">
              Hỗ trợ chuẩn Auth Key mới <code class="text-cyan-300">AQ.Ab8...</code>, Ephemeral Token <code class="text-emerald-300">auth_tokens/...</code> từ <code class="text-cyan-300">.env.local</code>, và tự động dò Model <code class="text-cyan-300">bidiGenerateContent</code>.
            </p>
          </div>

          <span
            v-if="backendProbe.hasServerKey"
            class="inline-flex items-center gap-1.5 rounded-full border border-emerald-400/40 bg-emerald-400/15 px-3 py-1 font-mono text-[11px] font-bold text-emerald-300"
          >
            <ShieldCheck class="h-3.5 w-3.5" />
            .env.local Ready ({{ backendProbe.keyPrefix }})
          </span>
        </div>

        <div class="grid grid-cols-1 gap-5 lg:grid-cols-12">
          <!-- Auth Mode Column (7 cols) -->
          <div class="space-y-3 lg:col-span-7">
            <label class="block font-mono text-[11px] font-bold uppercase" style="color: var(--text-dim)">
              Phương thức Xác thực Gemini Live (0-Hop WebSocket)
            </label>

            <div class="grid grid-cols-1 gap-2 sm:grid-cols-3">
              <button
                type="button"
                class="cursor-pointer rounded-2xl border p-3 text-left transition"
                :style="
                  authStrategy === 'server-ephemeral'
                    ? 'border-color: var(--accent-cyan); background: var(--accent-cyan-dim)'
                    : 'border-color: var(--border-subtle); background: var(--bg-input)'
                "
                @click="authStrategy = 'server-ephemeral'"
              >
                <div class="flex items-center justify-between font-mono text-xs font-bold text-emerald-400">
                  <span>.env.local Server</span>
                  <ShieldCheck class="h-4 w-4" />
                </div>
                <p class="mt-1 text-[11px]" style="color: var(--text-muted)">
                  {{ backendProbe.hasServerKey ? 'Đã sẵn sàng cấp Ephemeral Token' : 'Dùng khi chạy local npm run dev' }}
                </p>
              </button>

              <button
                type="button"
                class="cursor-pointer rounded-2xl border p-3 text-left transition"
                :style="
                  authStrategy === 'client-key'
                    ? 'border-color: var(--accent-cyan); background: var(--accent-cyan-dim)'
                    : 'border-color: var(--border-subtle); background: var(--bg-input)'
                "
                @click="authStrategy = 'client-key'"
              >
                <div class="flex items-center justify-between font-mono text-xs font-bold text-cyan-400">
                  <span>Nhập Key Trên UI</span>
                  <KeyRound class="h-4 w-4" />
                </div>
                <p class="mt-1 text-[11px]" style="color: var(--text-muted)">
                  Hỗ trợ AQ.Ab8..., AIza... (Web tĩnh GitHub Pages)
                </p>
              </button>

              <button
                type="button"
                class="cursor-pointer rounded-2xl border p-3 text-left transition"
                :style="
                  authStrategy === 'external-endpoint'
                    ? 'border-color: var(--accent-cyan); background: var(--accent-cyan-dim)'
                    : 'border-color: var(--border-subtle); background: var(--bg-input)'
                "
                @click="authStrategy = 'external-endpoint'"
              >
                <div class="flex items-center justify-between font-mono text-xs font-bold text-purple-400">
                  <span>Token API Ngoài</span>
                  <Server class="h-4 w-4" />
                </div>
                <p class="mt-1 text-[11px]" style="color: var(--text-muted)">
                  Gọi Vercel / Worker cấp auth_tokens/...
                </p>
              </button>
            </div>

            <!-- Strategy 1 Details -->
            <div
              v-if="authStrategy === 'server-ephemeral'"
              class="rounded-2xl border p-3.5 text-xs leading-relaxed"
              style="border-color: var(--border-subtle); background: var(--bg-input); color: var(--text-muted)"
            >
              <template v-if="backendProbe.hasServerKey">
                <span class="font-bold text-emerald-400">✓ Đã kết nối kho khóa `.env.local` ({{ backendProbe.keyPrefix }}):</span>
                Mỗi phiên họp sẽ tự động gọi <code>POST /api/tran-cabin/token</code> để xin <strong>Ephemeral Token ngắn hạn (`v1alpha`)</strong> mà không bao giờ lộ key gốc ra trình duyệt.
              </template>
              <template v-else>
                <span class="font-bold text-amber-400">⚠ Chưa phát hiện `.env.local` trên Server hiện tại:</span>
                Nếu bạn đang chạy local, hãy tạo file <code>.env.local</code> với dòng <code>GEMINI_API_KEY=AQ.Ab8...</code>. Nếu đang mở trên <strong>GitHub Pages tĩnh</strong>, hãy chuyển sang tab <strong>"Nhập Key Trên UI"</strong> bên cạnh.
              </template>
            </div>

            <!-- Strategy 2 Details: Direct Key Input (AQ.Ab8... / AIza...) -->
            <div v-else-if="authStrategy === 'client-key'" class="space-y-2">
              <div class="relative">
                <input
                  v-model="clientApiKey"
                  :type="showApiKeyPlain ? 'text' : 'password'"
                  autocomplete="off"
                  spellcheck="false"
                  placeholder="Dán Google AI Studio Key (AQ.Ab8... hoặc AIza... hoặc auth_tokens/...)"
                  class="w-full rounded-2xl border py-2.5 pr-11 pl-4 font-mono text-xs outline-none focus:border-cyan-400"
                  style="border-color: var(--border-subtle); background: var(--bg-input); color: var(--text-main)"
                />
                <button
                  type="button"
                  class="absolute top-1/2 right-3 -translate-y-1/2 cursor-pointer text-slate-400 hover:text-cyan-400"
                  @click="showApiKeyPlain = !showApiKeyPlain"
                >
                  <EyeOff v-if="showApiKeyPlain" class="h-4 w-4" />
                  <Eye v-else class="h-4 w-4" />
                </button>
              </div>
              <div class="flex flex-wrap items-center justify-between gap-2 text-[11px]" style="color: var(--text-dim)">
                <label class="inline-flex cursor-pointer items-center gap-2">
                  <input v-model="rememberKeyLocally" type="checkbox" class="accent-cyan-400" />
                  <span>Ghi nhớ trên trình duyệt máy này (Bỏ tích = Chỉ lưu RAM tự xóa khi đóng tab)</span>
                </label>
                <span class="text-emerald-400">Không chặn regex AIza • Tương thích AQ.Ab8...</span>
              </div>
            </div>

            <!-- Strategy 3 Details: External Ephemeral Token URL -->
            <div v-else class="space-y-1.5">
              <input
                v-model="externalTokenEndpoint"
                type="url"
                placeholder="https://your-backend.vercel.app/api/tran-cabin/token"
                class="w-full rounded-2xl border px-4 py-2.5 font-mono text-xs outline-none focus:border-cyan-400"
                style="border-color: var(--border-subtle); background: var(--bg-input); color: var(--text-main)"
              />
              <p class="text-[11px]" style="color: var(--text-dim)">
                Endpoint nhận <code>POST</code> và trả JSON <code>{"token": "auth_tokens/...", "apiVersion": "v1alpha"}</code>.
              </p>
            </div>
          </div>

          <!-- Provider Adapter & Auto Model Selector Column (5 cols) -->
          <div class="space-y-3 lg:col-span-5">
            <div>
              <label class="mb-1.5 block font-mono text-[11px] font-bold uppercase" style="color: var(--text-dim)">
                Kiến trúc Mở — S2ST Provider Adapter
              </label>
              <select
                v-model="selectedProviderId"
                :disabled="isSessionActive"
                class="w-full rounded-2xl border px-3.5 py-2.5 text-xs font-semibold outline-none focus:border-cyan-400"
                style="border-color: var(--border-subtle); background: var(--bg-input); color: var(--text-main)"
              >
                <option
                  v-for="prov in PROVIDER_CATALOG"
                  :key="prov.id"
                  :value="prov.id"
                  :disabled="!prov.isAvailable"
                >
                  {{ prov.label }} ({{ prov.transportLabel }}){{ !prov.isAvailable ? ' — Mở rộng sau' : '' }}
                </option>
              </select>
            </div>

            <div>
              <div class="mb-1.5 flex items-center justify-between">
                <label class="font-mono text-[11px] font-bold uppercase" style="color: var(--text-dim)">
                  Model Live Audio (`bidiGenerateContent`)
                </label>
                <div class="flex items-center gap-2">
                  <button
                    type="button"
                    class="cursor-pointer font-mono text-[11px] text-cyan-400 hover:underline"
                    @click="useCustomModelInput = !useCustomModelInput"
                  >
                    {{ useCustomModelInput ? 'Chọn từ danh sách' : 'Nhập ID tùy chỉnh' }}
                  </button>
                  <button
                    type="button"
                    :disabled="isScanningModels || isSessionActive"
                    class="inline-flex cursor-pointer items-center gap-1 rounded-lg border border-cyan-400/40 bg-cyan-400/10 px-2 py-0.5 font-mono text-[11px] font-bold text-cyan-300 transition hover:bg-cyan-400/20 disabled:opacity-50"
                    @click="scanSupportedModels(false)"
                  >
                    <RefreshCw class="h-3 w-3" :class="{ 'animate-spin': isScanningModels }" />
                    <span>Quét Model</span>
                  </button>
                </div>
              </div>

              <input
                v-if="useCustomModelInput"
                v-model="customModelId"
                type="text"
                placeholder="VD: gemini-2.5-flash-native-audio-preview-12-2025"
                class="w-full rounded-2xl border px-3.5 py-2.5 font-mono text-xs outline-none focus:border-cyan-400"
                style="border-color: var(--border-subtle); background: var(--bg-input); color: var(--text-main)"
              />
              <select
                v-else
                v-model="selectedModelId"
                :disabled="isSessionActive"
                class="w-full rounded-2xl border px-3.5 py-2.5 font-mono text-xs outline-none focus:border-cyan-400"
                style="border-color: var(--border-subtle); background: var(--bg-input); color: var(--text-main)"
              >
                <option v-for="m in availableModels" :key="m.id" :value="m.id">
                  {{ m.isVerifiedOnAccount ? '✓ ' : '' }}{{ m.id }}
                </option>
              </select>
            </div>
          </div>
        </div>
      </section>
    </Transition>

    <!-- ================================================================== -->
    <!-- 3. STUDIO WORKSPACE GRID: LANGUAGE + CABIN DSP MIXER + GLOSSARY    -->
    <!-- ================================================================== -->
    <div class="grid grid-cols-1 gap-6 xl:grid-cols-12">
      <!-- PANEL A: Language Pair, Direction & Cabin Voice (4 cols) -->
      <section class="cyber-glass flex flex-col justify-between rounded-3xl p-5 xl:col-span-4">
        <div class="space-y-4">
          <div class="flex items-center justify-between">
            <h3 class="font-heading flex items-center gap-2 text-base font-bold">
              <Radio class="h-4 w-4 text-cyan-400" />
              <span>Chế độ Dịch & Giọng Cabin</span>
            </h3>
            <span class="rounded-full border border-cyan-400/30 bg-cyan-400/10 px-2.5 py-0.5 font-mono text-[10px] font-bold text-cyan-300">
              S2ST NATIVE
            </span>
          </div>

          <!-- 1-Way vs 2-Way Toggle -->
          <div class="grid grid-cols-2 gap-2 rounded-2xl border p-1" style="border-color: var(--border-subtle); background: var(--bg-input)">
            <button
              type="button"
              class="cursor-pointer rounded-xl px-3 py-2 text-xs font-bold transition"
              :style="
                direction === 'unidirectional'
                  ? 'background: var(--accent-cyan-dim); color: var(--accent-cyan)'
                  : 'color: var(--text-muted)'
              "
              @click="direction = 'unidirectional'; isSessionActive && pushHotInstructionUpdate()"
            >
              → Dịch 1 Chiều (Hội nghị)
            </button>
            <button
              type="button"
              class="cursor-pointer rounded-xl px-3 py-2 text-xs font-bold transition"
              :style="
                direction === 'bidirectional'
                  ? 'background: var(--accent-cyan-dim); color: var(--accent-cyan)'
                  : 'color: var(--text-muted)'
              "
              @click="direction = 'bidirectional'; isSessionActive && pushHotInstructionUpdate()"
            >
              ↔ Dịch 2 Chiều (Đàm phán)
            </button>
          </div>

          <!-- Source <-> Target Selectors -->
          <div class="flex items-center gap-2">
            <div class="flex-1">
              <label class="mb-1 block font-mono text-[10px] uppercase" style="color: var(--text-dim)">
                {{ direction === 'bidirectional' ? 'Ngôn ngữ A' : 'Diễn giả nói' }}
              </label>
              <select
                v-model="sourceLangCode"
                class="w-full rounded-xl border px-2.5 py-2 text-xs font-semibold outline-none focus:border-cyan-400"
                style="border-color: var(--border-subtle); background: var(--bg-input); color: var(--text-main)"
                @change="isSessionActive && pushHotInstructionUpdate()"
              >
                <option v-for="lang in CABIN_LANGUAGES" :key="lang.code" :value="lang.code">
                  {{ lang.flag }} {{ lang.nameVi }}
                </option>
              </select>
            </div>

            <button
              type="button"
              title="Đảo chiều ngôn ngữ"
              class="mt-4 inline-flex h-9 w-9 shrink-0 cursor-pointer items-center justify-center rounded-xl border transition hover:border-cyan-400"
              style="border-color: var(--border-subtle); background: var(--bg-input); color: var(--accent-cyan)"
              @click="swapLanguages"
            >
              <ArrowRightLeft v-if="direction === 'bidirectional'" class="h-4 w-4" />
              <ArrowRight v-else class="h-4 w-4" />
            </button>

            <div class="flex-1">
              <label class="mb-1 block font-mono text-[10px] uppercase" style="color: var(--text-dim)">
                {{ direction === 'bidirectional' ? 'Ngôn ngữ B' : 'Cabin phát ra' }}
              </label>
              <select
                v-model="targetLangCode"
                class="w-full rounded-xl border px-2.5 py-2 text-xs font-semibold outline-none focus:border-cyan-400"
                style="border-color: var(--border-subtle); background: var(--bg-input); color: var(--text-main)"
                @change="isSessionActive && pushHotInstructionUpdate()"
              >
                <option v-for="lang in CABIN_LANGUAGES" :key="lang.code" :value="lang.code">
                  {{ lang.flag }} {{ lang.nameVi }}
                </option>
              </select>
            </div>
          </div>

          <!-- Quick Conference Language Pills -->
          <div class="flex flex-wrap gap-1.5">
            <button
              v-for="preset in QUICK_LANGUAGE_PRESETS"
              :key="preset.id"
              type="button"
              class="cursor-pointer rounded-lg border px-2 py-1 font-mono text-[10px] transition hover:border-cyan-400"
              :style="
                direction === preset.direction && sourceLangCode === preset.sourceCode && targetLangCode === preset.targetCode
                  ? 'border-color: var(--accent-cyan); background: var(--accent-cyan-dim); color: var(--accent-cyan)'
                  : 'border-color: var(--border-subtle); background: var(--bg-input); color: var(--text-muted)'
              "
              @click="applyLanguagePreset(preset)"
            >
              {{ preset.label }}
            </button>
          </div>

          <!-- Cabin Voice Selector -->
          <div>
            <label class="mb-1 block font-mono text-[10px] font-bold uppercase" style="color: var(--text-dim)">
              Giọng đọc Phiên dịch viên Cabin (`PrebuiltVoiceConfig`)
            </label>
            <select
              v-model="selectedVoiceId"
              :disabled="isSessionActive"
              class="w-full rounded-xl border px-3 py-2 text-xs font-semibold outline-none focus:border-cyan-400 disabled:opacity-60"
              style="border-color: var(--border-subtle); background: var(--bg-input); color: var(--text-main)"
            >
              <option v-for="voice in CABIN_VOICES" :key="voice.id" :value="voice.id">
                🎙️ {{ voice.name }} ({{ voice.genderHint }}) — {{ voice.styleVi }}
              </option>
            </select>
          </div>
        </div>

        <!-- Simultaneous VAD & Anti-Interruption Settings -->
        <div class="mt-4 space-y-2.5 border-t pt-3.5 text-xs" style="border-color: var(--border-subtle)">
          <label class="flex cursor-pointer items-start gap-2.5">
            <input
              v-model="noInterruption"
              type="checkbox"
              :disabled="isSessionActive"
              class="mt-0.5 accent-emerald-400"
            />
            <span style="color: var(--text-muted)">
              <strong class="text-emerald-400">Chống tự ngắt câu (No-Interruption Cabin):</strong>
              Diễn giả nói tiếp câu 2 sẽ KHÔNG cắt ngang lời dịch câu 1 đang phát.
            </span>
          </label>

          <div class="flex items-center justify-between gap-3">
            <span class="font-mono text-[11px]" style="color: var(--text-dim)">Nhịp ngắt cụm ý VAD:</span>
            <select
              v-model.number="vadSilenceMs"
              :disabled="isSessionActive"
              class="rounded-lg border px-2.5 py-1 font-mono text-[11px] outline-none"
              style="border-color: var(--border-subtle); background: var(--bg-input); color: var(--text-main)"
            >
              <option :value="320">320ms (Cuốn chiếu cực nhanh)</option>
              <option :value="450">450ms (Chuẩn Cabin khuyên dùng)</option>
              <option :value="700">700ms (Đợi ngắt câu rõ ràng)</option>
            </select>
          </div>
        </div>
      </section>

      <!-- PANEL B: Audio Input Source + Dual Waveforms + Cabin Mixer & Auto-Ducking (4 cols) -->
      <section class="cyber-glass flex flex-col justify-between rounded-3xl p-5 xl:col-span-4">
        <div class="space-y-4">
          <div class="flex items-center justify-between">
            <h3 class="font-heading flex items-center gap-2 text-base font-bold">
              <SlidersHorizontal class="h-4 w-4 text-emerald-400" />
              <span>Nguồn Thu & Cabin Audio Mixer</span>
            </h3>
            <span class="rounded-full border border-emerald-400/35 bg-emerald-400/10 px-2.5 py-0.5 font-mono text-[10px] font-bold text-emerald-300">
              16kHz IN / 24kHz OUT
            </span>
          </div>

          <!-- 2 Capture Modes: Mic vs Tab/System Audio -->
          <div class="grid grid-cols-2 gap-2 rounded-2xl border p-1" style="border-color: var(--border-subtle); background: var(--bg-input)">
            <button
              type="button"
              :disabled="isSessionActive"
              class="inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-xl px-3 py-2 text-xs font-bold transition disabled:opacity-60"
              :style="
                sourceMode === 'mic'
                  ? 'background: var(--accent-cyan-dim); color: var(--accent-cyan)'
                  : 'color: var(--text-muted)'
              "
              @click="sourceMode = 'mic'"
            >
              <Mic class="h-3.5 w-3.5" />
              <span>Microphone</span>
            </button>
            <button
              type="button"
              :disabled="isSessionActive"
              class="inline-flex cursor-pointer items-center justify-center gap-1.5 rounded-xl px-3 py-2 text-xs font-bold transition disabled:opacity-60"
              :style="
                sourceMode === 'system'
                  ? 'background: var(--accent-cyan-dim); color: var(--accent-cyan)'
                  : 'color: var(--text-muted)'
              "
              @click="sourceMode = 'system'"
            >
              <Monitor class="h-3.5 w-3.5" />
              <span>Tab / System Audio</span>
            </button>
          </div>

          <!-- Mic Device Selector OR Tab/System Audio Guide -->
          <div v-if="sourceMode === 'mic'" class="space-y-2">
            <div class="flex items-center gap-2">
              <select
                v-model="selectedMicId"
                :disabled="isSessionActive"
                class="flex-1 rounded-xl border px-3 py-2 text-xs outline-none focus:border-cyan-400 disabled:opacity-60"
                style="border-color: var(--border-subtle); background: var(--bg-input); color: var(--text-main)"
              >
                <option value="">Microphone mặc định hệ thống</option>
                <option v-for="dev in micDevices" :key="dev.deviceId" :value="dev.deviceId">
                  {{ dev.label }}
                </option>
              </select>
              <button
                type="button"
                title="Làm mới danh sách Mic"
                :disabled="isSessionActive"
                class="inline-flex h-9 w-9 cursor-pointer items-center justify-center rounded-xl border transition hover:border-cyan-400 disabled:opacity-50"
                style="border-color: var(--border-subtle); background: var(--bg-input)"
                @click="refreshMicDevices"
              >
                <RefreshCw class="h-3.5 w-3.5 text-cyan-400" />
              </button>
            </div>
            <label class="flex cursor-pointer items-center gap-2 text-[11px]" style="color: var(--text-muted)">
              <input v-model="mixerConfig.hardwareNoiseFilter" type="checkbox" :disabled="isSessionActive" class="accent-cyan-400" />
              <span>Lọc ồn DSP phần cứng (`echoCancellation` + `noiseSuppression` + `autoGain`)</span>
            </label>
          </div>

          <div
            v-else
            class="rounded-2xl border border-cyan-400/35 bg-cyan-400/8 p-3 text-[11px] leading-relaxed"
            style="color: var(--text-muted)"
          >
            <strong class="text-cyan-300">💡 Dịch trực tiếp Zoom / Meet / Teams / YouTube:</strong>
            Khi bấm <em>Bắt đầu Dịch Cabin</em>, hãy chọn Tab hoặc Toàn màn hình và <strong class="text-amber-300 underline">bắt buộc tích chọn "Share tab audio / Share system audio"</strong> ở góc dưới hộp thoại. Video track sẽ tự động được giải phóng ngay để tiết kiệm 100% GPU.
          </div>

          <!-- Dual Live Spectrum / Waveform Meters -->
          <div class="space-y-2.5 rounded-2xl border p-3" style="border-color: var(--border-subtle); background: var(--bg-input)">
            <!-- Speaker Input Waveform -->
            <div>
              <div class="mb-1 flex items-center justify-between font-mono text-[10px]">
                <span class="flex items-center gap-1 font-bold text-sky-300">
                  <Activity class="h-3 w-3" /> DIỄN GIẢ GỐC (IN)
                </span>
                <span :class="isInputMuted ? 'text-amber-400' : 'text-sky-400'">
                  {{ isInputMuted ? 'MUTED' : `${Math.round(meters.inputRms * 100)}%` }}
                </span>
              </div>
              <div class="flex h-7 items-end gap-1">
                <div
                  v-for="(bar, idx) in meters.inputBars"
                  :key="`in-${idx}`"
                  class="flex-1 rounded-t bg-gradient-to-t from-sky-500 to-cyan-300 transition-[height] duration-75"
                  :style="{ height: `${Math.max(12, Math.round(bar * 100))}%`, opacity: bar > 0.04 ? 1 : 0.22 }"
                />
              </div>
            </div>

            <!-- AI Cabin Output Waveform -->
            <div>
              <div class="mb-1 flex items-center justify-between font-mono text-[10px]">
                <span class="flex items-center gap-1 font-bold text-emerald-300">
                  <Headphones class="h-3 w-3" /> PHIÊN DỊCH CABIN AI (OUT)
                </span>
                <div class="flex items-center gap-1.5">
                  <span
                    v-if="meters.isDuckingActive"
                    class="rounded bg-amber-400/20 px-1.5 py-0.2 text-[9px] font-extrabold text-amber-300"
                  >
                    DUCKING {{ Math.round(mixerConfig.duckingFloor * 100) }}%
                  </span>
                  <span class="text-emerald-400">{{ Math.round(meters.outputRms * 100) }}%</span>
                </div>
              </div>
              <div class="flex h-7 items-end gap-1">
                <div
                  v-for="(bar, idx) in meters.outputBars"
                  :key="`out-${idx}`"
                  class="flex-1 rounded-t bg-gradient-to-t from-emerald-500 to-teal-300 transition-[height] duration-75"
                  :style="{ height: `${Math.max(12, Math.round(bar * 100))}%`, opacity: bar > 0.04 ? 1 : 0.22 }"
                />
              </div>
            </div>
          </div>
        </div>

        <!-- Fader Sliders & Auto-Ducking Controls -->
        <div class="mt-4 space-y-2.5 border-t pt-3.5 text-xs" style="border-color: var(--border-subtle)">
          <!-- Original Volume -->
          <div>
            <div class="mb-1 flex items-center justify-between font-mono text-[11px]">
              <span class="flex items-center gap-1" style="color: var(--text-muted)">
                <VolumeX v-if="sourceMode === 'mic' && !mixerConfig.monitorMicOriginal" class="h-3.5 w-3.5 text-amber-400" />
                <Volume2 v-else class="h-3.5 w-3.5 text-sky-400" />
                Âm lượng gốc (Original)
              </span>
              <span v-if="sourceMode === 'mic' && !mixerConfig.monitorMicOriginal" class="text-[10px] text-amber-400">
                Chống hú Mic (0%)
              </span>
              <span v-else class="text-sky-300">{{ Math.round(mixerConfig.originalVolume * 100) }}%</span>
            </div>
            <input
              v-model.number="mixerConfig.originalVolume"
              type="range"
              min="0"
              max="1.5"
              step="0.05"
              :disabled="sourceMode === 'mic' && !mixerConfig.monitorMicOriginal"
              class="h-1.5 w-full cursor-pointer accent-sky-400 disabled:opacity-40"
            />
          </div>

          <!-- AI Interpreter Volume -->
          <div>
            <div class="mb-1 flex items-center justify-between font-mono text-[11px]">
              <span class="flex items-center gap-1" style="color: var(--text-muted)">
                <Volume2 class="h-3.5 w-3.5 text-emerald-400" />
                Âm lượng dịch Cabin AI
              </span>
              <span class="text-emerald-300">{{ Math.round(mixerConfig.interpreterVolume * 100) }}%</span>
            </div>
            <input
              v-model.number="mixerConfig.interpreterVolume"
              type="range"
              min="0"
              max="1.5"
              step="0.05"
              class="h-1.5 w-full cursor-pointer accent-emerald-400"
            />
          </div>

          <!-- Auto-Ducking Toggle + Floor -->
          <div class="flex flex-wrap items-center justify-between gap-2 pt-1">
            <label class="inline-flex cursor-pointer items-center gap-2 text-[11px]" style="color: var(--text-muted)">
              <input v-model="mixerConfig.autoDucking" type="checkbox" class="accent-amber-400" />
              <span><strong>Auto-Ducking:</strong> Hạ nền tiếng gốc xuống</span>
            </label>
            <select
              v-model.number="mixerConfig.duckingFloor"
              :disabled="!mixerConfig.autoDucking"
              class="rounded-lg border px-2 py-0.5 font-mono text-[11px]"
              style="border-color: var(--border-subtle); background: var(--bg-input); color: var(--text-main)"
            >
              <option :value="0.08">8% (Rất nhỏ)</option>
              <option :value="0.15">15% (Chuẩn Cabin)</option>
              <option :value="0.25">25% (Nghe rõ nền)</option>
              <option :value="0">0% (Tắt hẳn tiếng gốc khi AI nói)</option>
            </select>
          </div>
        </div>
      </section>

      <!-- PANEL C: Domain Context & Custom Glossary Injection (4 cols) -->
      <section class="cyber-glass flex flex-col justify-between rounded-3xl p-5 xl:col-span-4">
        <div class="space-y-3.5">
          <div class="flex items-center justify-between">
            <h3 class="font-heading flex items-center gap-2 text-base font-bold">
              <BookOpen class="h-4 w-4 text-purple-400" />
              <span>Ngữ cảnh & Từ điển Chuyên ngành</span>
            </h3>
            <span class="rounded-full border border-purple-400/35 bg-purple-400/10 px-2.5 py-0.5 font-mono text-[10px] font-bold text-purple-300">
              100% TERM LOCK
            </span>
          </div>

          <!-- Domain Quick Presets -->
          <div>
            <span class="mb-1.5 block font-mono text-[10px] uppercase" style="color: var(--text-dim)">
              Mẫu chuyên ngành nạp nhanh:
            </span>
            <div class="flex flex-wrap gap-1.5">
              <button
                v-for="dom in DOMAIN_GLOSSARY_PRESETS"
                :key="dom.id"
                type="button"
                class="cursor-pointer rounded-lg border px-2.5 py-1 font-mono text-[10px] font-semibold transition hover:border-purple-400"
                style="border-color: var(--border-subtle); background: var(--bg-input); color: var(--text-muted)"
                @click="applyDomainPreset(dom.id)"
              >
                + {{ dom.label }}
              </button>
            </div>
          </div>

          <!-- Topic Context -->
          <div>
            <label class="mb-1 block font-mono text-[10px] font-bold uppercase" style="color: var(--text-dim)">
              Chủ đề & Bối cảnh buổi họp
            </label>
            <textarea
              v-model="topicContext"
              rows="2"
              placeholder="VD: Hội thảo AI Tạo sinh trong Chẩn đoán Y khoa, diễn giả là Giám đốc Công nghệ..."
              class="w-full resize-none rounded-xl border p-2.5 text-xs outline-none focus:border-cyan-400"
              style="border-color: var(--border-subtle); background: var(--bg-input); color: var(--text-main)"
            />
          </div>

          <!-- Custom Glossary -->
          <div>
            <label class="mb-1 block font-mono text-[10px] font-bold uppercase" style="color: var(--text-dim)">
              Từ điển thuật ngữ & Tên riêng (`Thuật ngữ => Bản dịch`)
            </label>
            <textarea
              v-model="customGlossary"
              rows="4"
              placeholder="Ephemeral Token => Khóa xác thực tạm thời&#10;Audio Ducking => Tự động dìm âm nền&#10;Trọng Min => Trọng Min (Giữ nguyên tên riêng)"
              class="w-full resize-none rounded-xl border p-2.5 font-mono text-xs outline-none focus:border-cyan-400"
              style="border-color: var(--border-subtle); background: var(--bg-input); color: var(--text-main)"
            />
          </div>
        </div>

        <div class="mt-4 flex items-center justify-between gap-2 border-t pt-3.5" style="border-color: var(--border-subtle)">
          <span class="text-[11px]" style="color: var(--text-dim)">
            Ép vai trò <strong>Simultaneous Interpreter</strong> (tuyệt đối không trả lời câu hỏi).
          </span>
          <button
            type="button"
            class="inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-xl border border-purple-400/45 bg-purple-400/15 px-3 py-2 font-mono text-xs font-bold text-purple-200 transition hover:bg-purple-400/25"
            @click="pushHotInstructionUpdate"
          >
            <Sparkles class="h-3.5 w-3.5 text-purple-300" />
            <span>{{ isSessionActive ? 'Bơm Nóng Vào Cabin' : 'Lưu Ngữ Cảnh' }}</span>
          </button>
        </div>
      </section>
    </div>

    <!-- ================================================================== -->
    <!-- 4. LIVE DUAL-TRANSCRIPT STUDIO MONITOR & MINUTES EXPORT (.TXT/.SRT)-->
    <!-- ================================================================== -->
    <section class="cyber-glass overflow-hidden rounded-3xl">
      <!-- Transcript Toolbar -->
      <div
        class="flex flex-wrap items-center justify-between gap-3 border-b px-5 py-4"
        style="border-color: var(--border-subtle); background: var(--bg-surface-strong)"
      >
        <div class="flex items-center gap-2.5">
          <span class="font-heading text-base font-extrabold sm:text-lg">
            Phụ đề Song ngữ Thời gian thực (Live Dual-Transcript)
          </span>
          <span class="rounded-full border border-cyan-400/35 bg-cyan-400/10 px-2.5 py-0.5 font-mono text-xs font-bold text-cyan-300">
            {{ segments.length }} câu
          </span>
        </div>

        <div class="flex flex-wrap items-center gap-2">
          <label class="mr-1 inline-flex cursor-pointer items-center gap-1.5 font-mono text-xs" style="color: var(--text-muted)">
            <input v-model="autoScroll" type="checkbox" class="accent-cyan-400" />
            <span>Tự cuộn</span>
          </label>

          <button
            type="button"
            class="inline-flex cursor-pointer items-center gap-1.5 rounded-xl border px-3 py-1.5 text-xs font-semibold transition hover:border-cyan-400"
            style="border-color: var(--border-subtle); background: var(--bg-input)"
            @click="handleCopyTranscript"
          >
            <Copy class="h-3.5 w-3.5 text-cyan-400" />
            <span>Sao chép</span>
          </button>

          <button
            type="button"
            class="inline-flex cursor-pointer items-center gap-1.5 rounded-xl border border-sky-400/40 bg-sky-400/12 px-3 py-1.5 text-xs font-bold text-sky-300 transition hover:bg-sky-400/20"
            @click="handleExportTxt"
          >
            <FileText class="h-3.5 w-3.5" />
            <span>Xuất .TXT</span>
          </button>

          <!-- SRT Mode + Export -->
          <div class="inline-flex items-center rounded-xl border border-emerald-400/40 bg-emerald-400/10 p-0.5">
            <select
              v-model="srtMode"
              class="bg-transparent px-2 py-1 font-mono text-[11px] font-semibold text-emerald-200 outline-none"
              title="Chế độ xuất phụ đề .SRT"
            >
              <option value="bilingual" class="bg-slate-900 text-slate-100">SRT Song ngữ</option>
              <option value="translated-only" class="bg-slate-900 text-slate-100">SRT Bản dịch</option>
              <option value="source-only" class="bg-slate-900 text-slate-100">SRT Lời gốc</option>
            </select>
            <button
              type="button"
              class="inline-flex cursor-pointer items-center gap-1 rounded-lg bg-emerald-400/20 px-2.5 py-1 text-xs font-bold text-emerald-200 transition hover:bg-emerald-400/35"
              @click="handleExportSrt"
            >
              <Clapperboard class="h-3.5 w-3.5" />
              <Download class="h-3 w-3" />
              <span>.SRT</span>
            </button>
          </div>

          <button
            type="button"
            title="Xóa lịch sử phụ đề"
            class="inline-flex cursor-pointer items-center justify-center rounded-xl border p-2 text-rose-400 transition hover:border-rose-400"
            style="border-color: var(--border-subtle); background: var(--bg-input)"
            @click="clearTranscriptHistory"
          >
            <Trash2 class="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      <!-- Dual Column Subheader -->
      <div
        class="hidden grid-cols-12 border-b px-6 py-2.5 font-mono text-[11px] font-bold tracking-wider uppercase md:grid"
        style="border-color: var(--border-subtle); background: var(--bg-input)"
      >
        <div class="col-span-6 pr-4 text-sky-300">
          {{ sourceLang.flag }} LỜI DIỄN GIẢ GỐC ({{ sourceLang.nameVi }}){{ direction === 'bidirectional' ? ' / ĐA CHIỀU' : '' }}
        </div>
        <div class="col-span-6 pl-4 text-emerald-300">
          {{ targetLang.flag }} BẢN DỊCH CABIN ĐỒNG THỜI ({{ targetLang.nameVi }})
        </div>
      </div>

      <!-- Scrollable Bilingual Stream Viewport -->
      <div ref="transcriptScrollRef" class="h-[460px] overflow-y-auto p-4 sm:p-6">
        <div
          v-if="segments.length === 0"
          class="flex h-full flex-col items-center justify-center text-center"
          style="color: var(--text-dim)"
        >
          <div class="mb-4 flex h-16 w-16 items-center justify-center rounded-3xl border border-cyan-400/30 bg-cyan-400/10">
            <Headphones class="h-8 w-8 text-cyan-400" />
          </div>
          <p class="font-heading text-lg font-bold" style="color: var(--text-main)">
            Buồng Dịch Cabin Sẵn Sàng Nhận Luồng Âm Thanh Liên Tục
          </p>
          <p class="mt-1.5 max-w-lg text-xs leading-relaxed sm:text-sm" style="color: var(--text-muted)">
            Bấm <strong>BẮT ĐẦU DỊCH CABIN</strong> ở thanh điều khiển phía trên. Lời diễn giả gốc và giọng dịch + phụ đề Cabin sẽ chạy song song thời gian thực với độ trễ ~1–2 giây mà không cần đợi ngắt câu.
          </p>
        </div>

        <div v-else class="space-y-3.5">
          <article
            v-for="(seg, idx) in segments"
            :key="seg.id"
            class="rounded-2xl border p-4 transition-all"
            :style="
              idx === segments.length - 1 && (!seg.sourceFinal || !seg.translatedFinal)
                ? 'border-color: var(--border-active); background: var(--bg-surface-strong)'
                : 'border-color: var(--border-subtle); background: var(--bg-input)'
            "
          >
            <!-- Timestamp Row -->
            <div class="mb-2 flex items-center justify-between font-mono text-[11px]" style="color: var(--text-dim)">
              <div class="flex items-center gap-2">
                <span class="rounded bg-cyan-400/15 px-1.5 py-0.5 font-bold text-cyan-300">
                  #{{ String(seg.seq).padStart(2, '0') }}
                </span>
                <span>{{ formatDurationClock(seg.startMs) }}</span>
                <span class="opacity-60">({{ seg.wallClock }})</span>
              </div>
              <span
                v-if="!seg.translatedFinal"
                class="inline-flex items-center gap-1 text-[10px] font-bold text-emerald-400"
              >
                <span class="h-1.5 w-1.5 animate-ping rounded-full bg-emerald-400" />
                LIVE STREAMING
              </span>
            </div>

            <!-- 2-Column Aligned Transcript -->
            <div class="grid grid-cols-1 gap-4 md:grid-cols-12">
              <div
                class="text-sm leading-relaxed md:col-span-6 md:border-r md:pr-4"
                style="border-color: var(--border-subtle); color: var(--text-main)"
              >
                <span class="mb-1 block font-mono text-[10px] font-bold text-sky-400 md:hidden">GỐC:</span>
                {{ seg.sourceText || 'Đang nghe diễn giả...' }}
                <span
                  v-if="!seg.sourceFinal"
                  class="ml-1 inline-block h-3.5 w-1.5 animate-pulse rounded-sm bg-sky-400 align-middle"
                />
              </div>

              <div class="text-sm leading-relaxed font-semibold text-emerald-300 md:col-span-6 md:pl-2 sm:text-base">
                <span class="mb-1 block font-mono text-[10px] font-bold text-emerald-400 md:hidden">DỊCH CABIN:</span>
                {{ seg.translatedText || '…' }}
                <span
                  v-if="!seg.translatedFinal"
                  class="ml-1 inline-block h-4 w-1.5 animate-pulse rounded-sm bg-emerald-400 align-middle"
                />
              </div>
            </div>
          </article>
        </div>
      </div>
    </section>

    <!-- Fullscreen LED Presentation / Stage Modal -->
    <TranCabinStageModal
      :open="isStageModeOpen"
      :status="status"
      :elapsed-ms="elapsedMs"
      :direction="direction"
      :source-lang="sourceLang"
      :target-lang="targetLang"
      :segments="segments"
      :is-ai-speaking="meters.isAiSpeaking"
      @close="isStageModeOpen = false"
    />
  </div>
</template>
