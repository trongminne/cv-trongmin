import {
  ActivityHandling,
  EndSensitivity,
  GoogleGenAI,
  Modality,
  StartSensitivity,
  type LiveConnectConfig,
  type LiveServerMessage,
  type Session,
} from '@google/genai'
import { buildCabinSystemInstruction } from '../systemPrompt'
import type {
  IRealtimeInterpreterProvider,
  InterpreterProviderEvents,
  InterpreterSessionConfig,
  LiveModelOption,
} from '../types'

function base64ToArrayBuffer(base64: string): ArrayBuffer {
  const binary = atob(base64)
  const len = binary.length
  const bytes = new Uint8Array(len)
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i)
  }
  return bytes.buffer
}

function extractPcmSampleRate(mimeType?: string): number {
  if (!mimeType) return 24000
  const match = /rate=(\d+)/i.exec(mimeType)
  if (match && match[1]) {
    const parsed = Number(match[1])
    if (Number.isFinite(parsed) && parsed >= 8000 && parsed <= 96000) {
      return parsed
    }
  }
  return 24000
}

/**
 * Core Native Streaming Speech-to-Speech (S2ST) Provider powered by `@google/genai`
 * Gemini Live Bidirectional WebSocket API (`bidiGenerateContent`).
 */
export class GeminiLiveS2STProvider implements IRealtimeInterpreterProvider {
  public readonly id = 'gemini-live' as const
  public readonly label = 'Google Gemini Live S2ST'
  public readonly transportLabel = '0-Hop Bidi WebSocket • Native PCM Audio'
  public readonly isAvailable = true

  private session: Session | null = null
  private config: InterpreterSessionConfig | null = null
  private events: InterpreterProviderEvents | null = null
  private manualDisconnect = false
  private isConnecting = false
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private reconnectAttempts = 0
  private readonly maxReconnectAttempts = 4
  private resumptionHandle: string | undefined = undefined
  private resolvedModelId = ''
  private discoveredPool: LiveModelOption[] = []
  private useMinimalSafeConfig = false
  private connectedTimestamp = 0

  public async connect(config: InterpreterSessionConfig, events: InterpreterProviderEvents): Promise<void> {
    this.manualDisconnect = false
    this.reconnectAttempts = 0
    this.resumptionHandle = undefined
    this.resolvedModelId = ''
    this.useMinimalSafeConfig = false
    this.config = config
    this.events = events
    await this.openLiveSocket(false)
  }

  private buildLiveConfig(modelId: string, systemInstruction: string): LiveConnectConfig {
    if (!this.config) return { responseModalities: [Modality.AUDIO] }

    const baseConfig: LiveConnectConfig = {
      responseModalities: [Modality.AUDIO],
      temperature: this.config.temperature,
      speechConfig: {
        voiceConfig: {
          prebuiltVoiceConfig: {
            voiceName: this.config.voiceName,
          },
        },
      },
      systemInstruction,
      inputAudioTranscription: {},
      outputAudioTranscription: {},
    }

    // Safe minimal fallback strips optional parameters if a specific model rejected an advanced field
    if (this.useMinimalSafeConfig) {
      return baseConfig
    }

    const lowerModel = modelId.toLowerCase()
    // Disable internal thinking delay on Gemini 2.5 Native Audio models for instant <1s voice translation!
    if (lowerModel.includes('2.5')) {
      baseConfig.thinkingConfig = {
        thinkingBudget: 0,
      }
    }

    baseConfig.contextWindowCompression = {
      slidingWindow: {},
    }

    baseConfig.sessionResumption = this.resumptionHandle
      ? { handle: this.resumptionHandle }
      : {}

    baseConfig.realtimeInputConfig = {
      activityHandling: this.config.noInterruption
        ? ActivityHandling.NO_INTERRUPTION
        : ActivityHandling.START_OF_ACTIVITY_INTERRUPTS,
      automaticActivityDetection: {
        disabled: false,
        startOfSpeechSensitivity: StartSensitivity.START_SENSITIVITY_HIGH,
        endOfSpeechSensitivity: EndSensitivity.END_SENSITIVITY_HIGH,
        prefixPaddingMs: 120,
        silenceDurationMs: this.config.vadSilenceMs,
      },
    }

    return baseConfig
  }

  private async openLiveSocket(isResume: boolean): Promise<void> {
    if (!this.config || !this.events || this.isConnecting) return
    this.isConnecting = true

    try {
      this.events.onStatusChange(
        isResume ? 'reconnecting' : 'connecting',
        isResume ? 'Đang tự động kết nối lại luồng Cabin...' : 'Đang mở luồng Gemini Live Audio...',
      )

      const auth = await this.config.resolveAuth()
      if (auth.discoveredModels && auth.discoveredModels.length > 0) {
        this.discoveredPool = auth.discoveredModels
      }

      let modelToUse = this.resolvedModelId || this.config.model.replace(/^models\//, '').trim()
      if (this.discoveredPool.length > 0) {
        const exactMatch = this.discoveredPool.find((m) => m.id === modelToUse)
        if (!exactMatch && !isResume) {
          const bestModel = this.discoveredPool[0]
          this.events.onLog(
            `Model "${modelToUse}" không khả dụng trên tài khoản -> Tự động chọn "${bestModel.id}".`,
          )
          modelToUse = bestModel.id
        }
        this.events.onModelResolved?.(modelToUse, this.discoveredPool)
      }
      this.resolvedModelId = modelToUse

      const aiClient =
        auth.apiVersion === 'v1alpha'
          ? new GoogleGenAI({ apiKey: auth.credential, httpOptions: { apiVersion: 'v1alpha' } })
          : new GoogleGenAI({ apiKey: auth.credential })

      const systemInstruction = buildCabinSystemInstruction({
        direction: this.config.direction,
        sourceLang: this.config.sourceLang,
        targetLang: this.config.targetLang,
        topicContext: this.config.topicContext,
        customGlossary: this.config.customGlossary,
      })

      const liveConfig = this.buildLiveConfig(modelToUse, systemInstruction)

      const connectedSession = await aiClient.live.connect({
        model: modelToUse,
        config: liveConfig,
        callbacks: {
          onopen: () => {
            this.connectedTimestamp = Date.now()
            this.events?.onLog(`WebSocket mở thành công (${modelToUse})`)
          },
          onmessage: (msg: LiveServerMessage) => {
            this.handleServerMessage(msg)
          },
          onerror: (errEvent: ErrorEvent) => {
            const detail = errEvent?.message || 'Lỗi kết nối WebSocket Gemini Live.'
            this.events?.onLog(`Cảnh báo luồng Live: ${detail}`)
          },
          onclose: (closeEvent: CloseEvent) => {
            this.session = null
            if (this.manualDisconnect) {
              this.events?.onStatusChange('idle', 'Đã ngắt phiên Cabin.')
              return
            }

            const code = closeEvent?.code ?? 1006
            const rawReason = closeEvent?.reason ? closeEvent.reason : `code ${code}`
            const livedDurationMs = Date.now() - this.connectedTimestamp

            // If socket died immediately (< 4.5s) or rejected config (1007 / 1008 / 1003), fall back to safe minimal config!
            if ((code === 1007 || code === 1008 || code === 1003 || livedDurationMs < 4500) && !this.useMinimalSafeConfig) {
              this.useMinimalSafeConfig = true
              this.resumptionHandle = undefined
              this.events?.onLog(`Tự động chuyển cấu hình tương thích tối đa (${rawReason})...`)
              void this.openLiveSocket(true)
              return
            }

            this.scheduleAutoReconnect(`Ngắt kết nối (${rawReason})`)
          },
        },
      })

      this.session = connectedSession
      this.reconnectAttempts = 0
      this.events.onStatusChange('connected', `Đang trực tuyến (${modelToUse}) — Hãy nói vào Mic!`)
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err))

      // Automatic fallback if initial connect rejected an advanced parameter or model
      if (!this.manualDisconnect && !this.useMinimalSafeConfig) {
        this.useMinimalSafeConfig = true
        this.resumptionHandle = undefined
        // Also try next discovered model if current failed setup
        if (this.discoveredPool.length > 1) {
          const nextModel = this.discoveredPool.find((m) => m.id !== this.resolvedModelId)
          if (nextModel) {
            this.resolvedModelId = nextModel.id
          }
        }
        this.events.onLog(`Đang tự động thử lại với cấu hình tương thích chuẩn (${error.message})...`)
        this.isConnecting = false
        await this.openLiveSocket(true)
        return
      }

      if (!this.manualDisconnect && isResume && this.reconnectAttempts < this.maxReconnectAttempts) {
        this.scheduleAutoReconnect(error.message)
      } else {
        this.events.onStatusChange('error', error.message)
        this.events.onError(error)
      }
    } finally {
      this.isConnecting = false
    }
  }

  private handleServerMessage(msg: LiveServerMessage): void {
    if (!this.events) return

    if (msg.sessionResumptionUpdate) {
      const { newHandle, resumable } = msg.sessionResumptionUpdate
      if (resumable && newHandle) {
        this.resumptionHandle = newHandle
        this.events.onResumptionToken(newHandle, true)
      }
    }

    if (msg.goAway) {
      this.events.onLog(`Server chuẩn bị chuyển phiên (${msg.goAway.timeLeft || 'sắp tới'})...`)
    }

    if (msg.usageMetadata?.totalTokenCount) {
      this.events.onUsage?.(msg.usageMetadata.totalTokenCount)
    }

    const content = msg.serverContent
    if (!content) return

    if (content.interrupted) {
      this.events.onInterrupted()
    }

    // Decode Native 24kHz PCM Audio Output chunks (ignore internal thought text parts)
    if (content.modelTurn?.parts) {
      for (const part of content.modelTurn.parts) {
        if (part.thought) continue
        const inline = part.inlineData
        if (inline?.data && (!inline.mimeType || inline.mimeType.toLowerCase().startsWith('audio/'))) {
          const rate = extractPcmSampleRate(inline.mimeType)
          const pcmBuffer = base64ToArrayBuffer(inline.data)
          if (pcmBuffer.byteLength > 0) {
            this.events.onAudioChunk(pcmBuffer, rate)
          }
        }
      }
    }

    if (content.interimInputTranscription?.text) {
      this.events.onInputTranscript(
        content.interimInputTranscription.text,
        Boolean(content.interimInputTranscription.finished),
        true,
      )
    }
    if (content.inputTranscription?.text) {
      this.events.onInputTranscript(
        content.inputTranscription.text,
        Boolean(content.inputTranscription.finished),
        false,
      )
    } else if (content.inputTranscription?.finished) {
      this.events.onInputTranscript('', true, false)
    }

    if (content.outputTranscription?.text) {
      this.events.onOutputTranscript(
        content.outputTranscription.text,
        Boolean(content.outputTranscription.finished),
      )
    } else if (content.outputTranscription?.finished) {
      this.events.onOutputTranscript('', true)
    }

    if (content.turnComplete || content.generationComplete) {
      this.events.onTurnComplete()
    }
  }

  private scheduleAutoReconnect(reason: string): void {
    if (this.manualDisconnect || !this.events) return
    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      const err = new Error(`Phiên kết nối bị ngắt: ${reason}`)
      this.events.onStatusChange('error', err.message)
      this.events.onError(err)
      return
    }

    this.reconnectAttempts += 1
    const delayMs = Math.min(900 * Math.pow(1.6, this.reconnectAttempts - 1), 5000)
    this.events.onStatusChange(
      'reconnecting',
      `${reason} — Đang nối lại (${this.reconnectAttempts}/${this.maxReconnectAttempts})...`,
    )

    if (this.reconnectTimer) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = setTimeout(() => {
      void this.openLiveSocket(true)
    }, delayMs)
  }

  public sendAudioPcm16k(base64Pcm: string): void {
    if (!this.session || !base64Pcm) return
    try {
      this.session.sendRealtimeInput({
        audio: {
          data: base64Pcm,
          mimeType: 'audio/pcm;rate=16000',
        },
      })
    } catch {
      // Ignore transient frame send error while socket is reconnecting
    }
  }

  public sendAudioStreamEnd(): void {
    if (!this.session) return
    try {
      this.session.sendRealtimeInput({
        audioStreamEnd: true,
      })
    } catch {
      // Ignore if socket already closed
    }
  }

  public updateDynamicInstruction(newSystemInstruction: string): void {
    if (!this.session) return
    try {
      this.session.sendContextUpdate({
        systemInstruction: newSystemInstruction,
      })
      this.events?.onLog('Đã cập nhật nóng Ngữ cảnh & Từ điển vào phiên Cabin đang chạy.')
    } catch {
      this.events?.onLog('Đã lưu Ngữ cảnh & Từ điển cho lần kết nối tiếp theo.')
    }
  }

  public async disconnect(): Promise<void> {
    this.manualDisconnect = true
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
    if (this.session) {
      try {
        this.sendAudioStreamEnd()
        this.session.close()
      } catch {
        // Ignore close errors
      }
      this.session = null
    }
    this.events?.onStatusChange('idle', 'Đã dừng phiên dịch Cabin.')
  }
}
