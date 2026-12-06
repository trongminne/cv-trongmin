import {
  ActivityHandling,
  GoogleGenAI,
  Modality,
  type LiveConnectConfig,
  type LiveServerMessage,
  type Session,
} from '@google/genai'
import { buildCabinSystemInstruction } from '../systemPrompt'
import type {
  IRealtimeInterpreterProvider,
  InterpreterProviderEvents,
  InterpreterSessionConfig,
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
  private readonly maxReconnectAttempts = 5
  private resumptionHandle: string | undefined = undefined
  private resolvedModelId = ''

  public async connect(config: InterpreterSessionConfig, events: InterpreterProviderEvents): Promise<void> {
    this.manualDisconnect = false
    this.reconnectAttempts = 0
    this.resumptionHandle = undefined
    this.config = config
    this.events = events
    await this.openLiveSocket(false)
  }

  private async openLiveSocket(isResume: boolean): Promise<void> {
    if (!this.config || !this.events || this.isConnecting) return
    this.isConnecting = true

    try {
      this.events.onStatusChange(
        isResume ? 'reconnecting' : 'connecting',
        isResume ? 'Đang tự động nối lại phiên Cabin (Session Resumption)...' : 'Đang xin cấp Ephemeral Token & mở luồng Gemini Live...',
      )

      const auth = await this.config.resolveAuth()

      // Auto-verify model against discovered account models to prevent 404 on deprecated preview IDs
      let modelToUse = this.resolvedModelId || this.config.model.replace(/^models\//, '').trim()
      if (auth.discoveredModels && auth.discoveredModels.length > 0) {
        const exactMatch = auth.discoveredModels.find((m) => m.id === modelToUse)
        if (!exactMatch && !isResume) {
          const bestModel = auth.discoveredModels[0]
          this.events.onLog(
            `Model "${modelToUse}" không có trên tài khoản -> Tự động chuyển sang "${bestModel.id}" (hỗ trợ bidiGenerateContent).`,
          )
          modelToUse = bestModel.id
        }
        this.events.onModelResolved?.(modelToUse, auth.discoveredModels)
      }
      this.resolvedModelId = modelToUse

      const aiClient = new GoogleGenAI({
        apiKey: auth.credential,
        httpOptions: { apiVersion: auth.apiVersion },
      })

      const systemInstruction = buildCabinSystemInstruction({
        direction: this.config.direction,
        sourceLang: this.config.sourceLang,
        targetLang: this.config.targetLang,
        topicContext: this.config.topicContext,
        customGlossary: this.config.customGlossary,
      })

      const liveConfig: LiveConnectConfig = {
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
        // Mandatory real-time dual subtitles
        inputAudioTranscription: {},
        outputAudioTranscription: {},
        // Mandatory sliding-window compression to prevent 15-minute cutoff & token cost explosion
        contextWindowCompression: {
          slidingWindow: {},
        },
        // Mandatory seamless session resumption across transient network drops / server rotations
        sessionResumption: this.resumptionHandle
          ? { handle: this.resumptionHandle }
          : {},
        // Simultaneous Cabin VAD tuning: prevent speaker's next sentence from cutting off AI's current translation
        realtimeInputConfig: {
          activityHandling: this.config.noInterruption
            ? ActivityHandling.NO_INTERRUPTION
            : ActivityHandling.START_OF_ACTIVITY_INTERRUPTS,
          automaticActivityDetection: {
            silenceDurationMs: this.config.vadSilenceMs,
          },
        },
      }

      const connectedSession = await aiClient.live.connect({
        model: modelToUse,
        config: liveConfig,
        callbacks: {
          onopen: () => {
            this.reconnectAttempts = 0
            this.events?.onStatusChange('connected', `Đang trực tuyến (${modelToUse})`)
            this.events?.onLog(
              auth.isEphemeralToken
                ? `Kết nối thành công qua Ephemeral Token (${auth.apiVersion}) • Model: ${modelToUse}`
                : `Kết nối trực tiếp WebSocket (${auth.apiVersion}) • Model: ${modelToUse}`,
            )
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
            const reason = closeEvent?.reason ? ` (${closeEvent.reason})` : ` (code ${closeEvent?.code ?? 1006})`
            this.scheduleAutoReconnect(`Mất kết nối tạm thời${reason}`)
          },
        },
      })

      this.session = connectedSession
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err))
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

    // 1. Track Session Resumption Handle
    if (msg.sessionResumptionUpdate) {
      const { newHandle, resumable } = msg.sessionResumptionUpdate
      if (resumable && newHandle) {
        this.resumptionHandle = newHandle
        this.events.onResumptionToken(newHandle, true)
      }
    }

    // 2. Proactive reconnect hint when Google rotates WebSocket server (`goAway`)
    if (msg.goAway) {
      this.events.onLog(`Server thông báo chuyển phiên (timeLeft: ${msg.goAway.timeLeft || 'sắp tới'}), chuẩn bị nối mượt...`)
    }

    // 3. Token usage telemetry
    if (msg.usageMetadata?.totalTokenCount) {
      this.events.onUsage?.(msg.usageMetadata.totalTokenCount)
    }

    const content = msg.serverContent
    if (!content) return

    // 4. Handle interruption (when Barge-in mode is selected)
    if (content.interrupted) {
      this.events.onInterrupted()
    }

    // 5. Decode Native 24kHz PCM Audio Output chunks
    if (content.modelTurn?.parts) {
      for (const part of content.modelTurn.parts) {
        const inline = part.inlineData
        if (inline?.data && (!inline.mimeType || inline.mimeType.startsWith('audio/pcm'))) {
          const rate = extractPcmSampleRate(inline.mimeType)
          const pcmBuffer = base64ToArrayBuffer(inline.data)
          if (pcmBuffer.byteLength > 0) {
            this.events.onAudioChunk(pcmBuffer, rate)
          }
        }
      }
    }

    // 6. Real-time Input Audio Transcription (Speaker Original)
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

    // 7. Real-time Output Audio Transcription (AI Cabin Translation)
    if (content.outputTranscription?.text) {
      this.events.onOutputTranscript(
        content.outputTranscription.text,
        Boolean(content.outputTranscription.finished),
      )
    } else if (content.outputTranscription?.finished) {
      this.events.onOutputTranscript('', true)
    }

    // 8. Turn / generation completion boundary
    if (content.turnComplete || content.generationComplete) {
      this.events.onTurnComplete()
    }
  }

  private scheduleAutoReconnect(reason: string): void {
    if (this.manualDisconnect || !this.events) return
    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      const err = new Error(`Không thể tự nối lại sau ${this.maxReconnectAttempts} lần thử. Chi tiết: ${reason}`)
      this.events.onStatusChange('error', err.message)
      this.events.onError(err)
      return
    }

    this.reconnectAttempts += 1
    const delayMs = Math.min(800 * Math.pow(1.7, this.reconnectAttempts - 1), 6000)
    this.events.onStatusChange(
      'reconnecting',
      `${reason} — Đang nối lại lần ${this.reconnectAttempts}/${this.maxReconnectAttempts}...`,
    )
    this.events.onLog(`Tự động kết nối lại sau ${(delayMs / 1000).toFixed(1)}s (Session Resumption)...`)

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
      this.events?.onLog('Đã cập nhật nóng Ngữ cảnh & Từ điển chuyên ngành vào phiên Cabin đang chạy.')
    } catch {
      this.events?.onLog('Đã lưu Ngữ cảnh & Từ điển (sẽ áp dụng đầy đủ ở lần kết nối tiếp theo).')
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
