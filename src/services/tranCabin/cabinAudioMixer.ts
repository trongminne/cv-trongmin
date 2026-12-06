import type { AudioSourceMode } from './types'

export interface AudioInputDeviceInfo {
  deviceId: string
  label: string
}

export interface MixerSettings {
  originalVolume: number // 0.0 to 1.5
  interpreterVolume: number // 0.0 to 1.5
  autoDucking: boolean
  duckingFloor: number // e.g. 0.15 (15%)
  monitorMicOriginal: boolean // false by default to prevent feedback loop
  hardwareNoiseFilter: boolean // echoCancellation + noiseSuppression + autoGainControl
}

export interface AudioMeterSnapshot {
  inputRms: number // 0..1
  outputRms: number // 0..1
  inputBars: number[] // 20 normalized bars 0..1
  outputBars: number[] // 20 normalized bars 0..1
  isAiSpeaking: boolean
  isDuckingActive: boolean
}

const INLINE_WORKLET_FALLBACK_SOURCE = `
class Pcm16kCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._targetRate = 16000;
    this._frameSamples = 1024;
    this._outBuffer = new ArrayBuffer(this._frameSamples * 2);
    this._outView = new DataView(this._outBuffer);
    this._writeIndex = 0;
    this._resamplePos = 0;
    this._accumSum = 0;
    this._accumCount = 0;
    this._muted = false;
    this.port.onmessage = (e) => {
      if (e.data && e.data.type === 'set-muted') this._muted = Boolean(e.data.muted);
    };
  }
  _push(s) {
    const c = s > 1 ? 1 : s < -1 ? -1 : s;
    const v = c < 0 ? Math.round(c * 32768) : Math.round(c * 32767);
    this._outView.setInt16(this._writeIndex * 2, v, true);
    this._writeIndex += 1;
    if (this._writeIndex >= this._frameSamples) {
      const p = this._outBuffer;
      this.port.postMessage({ type: 'pcm16k', buffer: p }, [p]);
      this._outBuffer = new ArrayBuffer(this._frameSamples * 2);
      this._outView = new DataView(this._outBuffer);
      this._writeIndex = 0;
    }
  }
  process(inputs) {
    const input = inputs[0];
    if (!input || !input.length || this._muted) return true;
    const ch0 = input[0];
    if (!ch0 || !ch0.length) return true;
    const ch1 = input.length > 1 ? input[1] : null;
    const inRate = sampleRate || 48000;
    if (inRate === this._targetRate) {
      for (let i = 0; i < ch0.length; i++) this._push(ch1 ? (ch0[i] + ch1[i]) * 0.5 : ch0[i]);
      return true;
    }
    const ratio = inRate / this._targetRate;
    for (let i = 0; i < ch0.length; i++) {
      const m = ch1 ? (ch0[i] + ch1[i]) * 0.5 : ch0[i];
      this._accumSum += m;
      this._accumCount += 1;
      this._resamplePos += 1;
      if (this._resamplePos >= ratio) {
        this._push(this._accumCount > 0 ? this._accumSum / this._accumCount : m);
        this._resamplePos -= ratio;
        this._accumSum = 0;
        this._accumCount = 0;
      }
    }
    return true;
  }
}
registerProcessor('pcm16k-capture-processor', Pcm16kCaptureProcessor);
`

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer)
  const chunkSize = 0x8000
  let binary = ''
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, i + chunkSize)
    binary += String.fromCharCode(...sub)
  }
  return btoa(binary)
}

export async function listAudioInputDevices(): Promise<AudioInputDeviceInfo[]> {
  if (!navigator.mediaDevices?.enumerateDevices) return []
  const devices = await navigator.mediaDevices.enumerateDevices()
  return devices
    .filter((d) => d.kind === 'audioinput')
    .map((d, idx) => ({
      deviceId: d.deviceId,
      label: d.label || `Microphone #${idx + 1}`,
    }))
}

/**
 * Broadcast Cabin Web Audio Engine:
 * - Captures Mic or Tab/System Audio via AudioWorklet -> 16kHz PCM16LE Base64
 * - Schedules Gapless 24kHz PCM playback from Gemini Live (`nextStartTime`)
 * - Performs real-time Original + Interpreter mixing with smooth exponential Auto-Ducking
 * - Computes live 20-band waveform bars & RMS meters for both Speaker and AI Interpreter
 */
export class CabinAudioMixer {
  private audioCtx: AudioContext | null = null
  private mediaStream: MediaStream | null = null
  private sourceNode: MediaStreamAudioSourceNode | null = null
  private workletNode: AudioWorkletNode | null = null
  private silentSinkGain: GainNode | null = null

  private originalGainNode: GainNode | null = null
  private duckingGainNode: GainNode | null = null
  private interpreterGainNode: GainNode | null = null

  private inputAnalyser: AnalyserNode | null = null
  private outputAnalyser: AnalyserNode | null = null
  private inputTimeData: Float32Array<ArrayBuffer> = new Float32Array(new ArrayBuffer(256 * 4))
  private outputTimeData: Float32Array<ArrayBuffer> = new Float32Array(new ArrayBuffer(256 * 4))
  private inputFreqData: Uint8Array<ArrayBuffer> = new Uint8Array(new ArrayBuffer(64))
  private outputFreqData: Uint8Array<ArrayBuffer> = new Uint8Array(new ArrayBuffer(64))

  private activePlaybackSources = new Set<AudioBufferSourceNode>()
  private nextStartTime = 0
  private releaseDuckTimer: ReturnType<typeof setTimeout> | null = null
  private isAiCurrentlySpeaking = false
  private isDuckingCurrentlyActive = false
  private currentSourceMode: AudioSourceMode = 'mic'
  private inputMuted = false

  private settings: MixerSettings = {
    originalVolume: 0.85,
    interpreterVolume: 1.0,
    autoDucking: true,
    duckingFloor: 0.15,
    monitorMicOriginal: false,
    hardwareNoiseFilter: true,
  }

  public async startCapture(opts: {
    sourceMode: AudioSourceMode
    micDeviceId?: string
    settings: MixerSettings
    onPcm16kBase64: (base64: string) => void
    onSourceEnded: (reason: string) => void
  }): Promise<{ streamLabel: string }> {
    await this.stopAll()

    this.currentSourceMode = opts.sourceMode
    this.settings = { ...opts.settings }
    this.inputMuted = false

    let stream: MediaStream
    let streamLabel = ''

    if (opts.sourceMode === 'mic') {
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error('Trình duyệt hiện tại không hỗ trợ truy cập Microphone (getUserMedia).')
      }
      const audioConstraints: MediaTrackConstraints = {
        echoCancellation: this.settings.hardwareNoiseFilter,
        noiseSuppression: this.settings.hardwareNoiseFilter,
        autoGainControl: this.settings.hardwareNoiseFilter,
        channelCount: 1,
        sampleRate: 16000,
      }
      if (opts.micDeviceId) {
        audioConstraints.deviceId = { exact: opts.micDeviceId }
      }
      stream = await navigator.mediaDevices.getUserMedia({
        audio: audioConstraints,
        video: false,
      })
      const audioTrack = stream.getAudioTracks()[0]
      streamLabel = audioTrack?.label || 'Microphone trực tiếp'
    } else {
      if (!navigator.mediaDevices?.getDisplayMedia) {
        throw new Error('Trình duyệt không hỗ trợ bắt âm thanh Tab / Hệ thống (getDisplayMedia). Hãy dùng Chrome hoặc Edge trên máy tính.')
      }

      // Request display media with suppressLocalAudioPlayback so Chrome routes tab audio cleanly through our Cabin Mixer + Auto-Ducking!
      stream = await navigator.mediaDevices.getDisplayMedia({
        video: true,
        audio: {
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          suppressLocalAudioPlayback: true,
        } as MediaTrackConstraints,
      })

      const audioTracks = stream.getAudioTracks()
      // Immediately release video tracks — we only need the continuous audio stream!
      stream.getVideoTracks().forEach((vTrack) => {
        vTrack.stop()
        stream.removeTrack(vTrack)
      })

      if (audioTracks.length === 0) {
        throw new Error(
          'Không tìm thấy luồng âm thanh! Khi chọn Tab hoặc Màn hình, bạn nhớ TÍCH CHỌN ô "Also share tab audio / Share system audio" (Chia sẻ âm thanh thẻ/hệ thống) ở góc dưới hộp thoại.',
        )
      }

      streamLabel = audioTracks[0]?.label || 'Tab / System Audio'
    }

    this.mediaStream = stream
    const primaryAudioTrack = stream.getAudioTracks()[0]
    if (primaryAudioTrack) {
      primaryAudioTrack.onended = () => {
        opts.onSourceEnded('Nguồn thu âm (Mic / Tab Audio) đã kết thúc chia sẻ.')
      }
    }

    const AudioContextCtor =
      window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
    const ctx = new AudioContextCtor({ latencyHint: 'interactive' })
    if (ctx.state === 'suspended') {
      await ctx.resume()
    }
    this.audioCtx = ctx

    // Load AudioWorklet module (primary public asset + inline Blob fallback)
    const workletUrl = `${import.meta.env.BASE_URL}worklets/pcm16k-capture-processor.js`
    try {
      await ctx.audioWorklet.addModule(workletUrl)
    } catch {
      const blob = new Blob([INLINE_WORKLET_FALLBACK_SOURCE], { type: 'application/javascript' })
      const blobUrl = URL.createObjectURL(blob)
      try {
        await ctx.audioWorklet.addModule(blobUrl)
      } finally {
        URL.revokeObjectURL(blobUrl)
      }
    }

    // Build Studio DSP Audio Graph
    const sourceNode = ctx.createMediaStreamSource(stream)
    this.sourceNode = sourceNode

    const inputAnalyser = ctx.createAnalyser()
    inputAnalyser.fftSize = 256
    inputAnalyser.smoothingTimeConstant = 0.72
    this.inputAnalyser = inputAnalyser

    const outputAnalyser = ctx.createAnalyser()
    outputAnalyser.fftSize = 256
    outputAnalyser.smoothingTimeConstant = 0.72
    this.outputAnalyser = outputAnalyser

    this.inputTimeData = new Float32Array(new ArrayBuffer(inputAnalyser.fftSize * 4))
    this.outputTimeData = new Float32Array(new ArrayBuffer(outputAnalyser.fftSize * 4))
    this.inputFreqData = new Uint8Array(new ArrayBuffer(inputAnalyser.frequencyBinCount))
    this.outputFreqData = new Uint8Array(new ArrayBuffer(outputAnalyser.frequencyBinCount))

    // 1. Capture branch -> AudioWorklet (unaffected by speaker ducking!)
    const workletNode = new AudioWorkletNode(ctx, 'pcm16k-capture-processor')
    workletNode.port.onmessage = (ev: MessageEvent<{ type?: string; buffer?: ArrayBuffer }>) => {
      if (ev.data?.type === 'pcm16k' && ev.data.buffer && !this.inputMuted) {
        opts.onPcm16kBase64(arrayBufferToBase64(ev.data.buffer))
      }
    }
    this.workletNode = workletNode

    // Keep worklet graph alive via 0-gain sink
    const silentSink = ctx.createGain()
    silentSink.gain.value = 0
    this.silentSinkGain = silentSink

    sourceNode.connect(inputAnalyser)
    inputAnalyser.connect(workletNode)
    workletNode.connect(silentSink)
    silentSink.connect(ctx.destination)

    // 2. Original Audio Monitor + Auto-Ducking branch -> Speakers
    const originalGain = ctx.createGain()
    const duckingGain = ctx.createGain()
    originalGain.gain.value = this.computeEffectiveOriginalGain()
    duckingGain.gain.value = 1.0
    this.originalGainNode = originalGain
    this.duckingGainNode = duckingGain

    sourceNode.connect(originalGain)
    originalGain.connect(duckingGain)
    duckingGain.connect(ctx.destination)

    // 3. AI Interpreter Playback branch -> Output Analyser -> Speakers
    const interpreterGain = ctx.createGain()
    interpreterGain.gain.value = this.settings.interpreterVolume
    this.interpreterGainNode = interpreterGain

    interpreterGain.connect(outputAnalyser)
    outputAnalyser.connect(ctx.destination)

    this.nextStartTime = 0
    return { streamLabel }
  }

  private computeEffectiveOriginalGain(): number {
    if (this.currentSourceMode === 'mic' && !this.settings.monitorMicOriginal) {
      return 0
    }
    return Math.max(0, Math.min(1.5, this.settings.originalVolume))
  }

  public updateSettings(partial: Partial<MixerSettings>): void {
    this.settings = { ...this.settings, ...partial }
    const ctx = this.audioCtx
    if (!ctx) return
    const now = ctx.currentTime

    if (this.originalGainNode) {
      this.originalGainNode.gain.setTargetAtTime(this.computeEffectiveOriginalGain(), now, 0.04)
    }
    if (this.interpreterGainNode) {
      this.interpreterGainNode.gain.setTargetAtTime(
        Math.max(0, Math.min(1.5, this.settings.interpreterVolume)),
        now,
        0.04,
      )
    }
    this.applyDuckingEnvelope()
  }

  public setInputMuted(muted: boolean): void {
    this.inputMuted = muted
    this.workletNode?.port.postMessage({ type: 'set-muted', muted })
  }

  private applyDuckingEnvelope(): void {
    const ctx = this.audioCtx
    const duckNode = this.duckingGainNode
    if (!ctx || !duckNode) return

    const now = ctx.currentTime
    const shouldDuck =
      this.isAiCurrentlySpeaking &&
      this.settings.autoDucking &&
      (this.currentSourceMode === 'system' || this.settings.monitorMicOriginal)

    this.isDuckingCurrentlyActive = shouldDuck
    const targetRatio = shouldDuck ? Math.max(0, Math.min(1, this.settings.duckingFloor)) : 1.0
    const timeConstant = shouldDuck ? 0.055 : 0.18 // Fast smooth 55ms attack, gentle 180ms broadcast release

    duckNode.gain.cancelScheduledValues(now)
    duckNode.gain.setTargetAtTime(targetRatio, now, timeConstant)
  }

  /**
   * Gapless 24kHz PCM Queue Scheduler:
   * Decodes signed 16-bit Little-Endian PCM from Gemini Live and schedules
   * zero-gap playback using `AudioContext.currentTime` (`nextStartTime`).
   */
  public enqueueAiPcmChunk(pcm16LeBuffer: ArrayBuffer, sampleRate = 24000): void {
    const ctx = this.audioCtx
    const interpreterGain = this.interpreterGainNode
    if (!ctx || !interpreterGain || pcm16LeBuffer.byteLength < 2) return

    if (ctx.state === 'suspended') {
      void ctx.resume()
    }

    const sampleCount = Math.floor(pcm16LeBuffer.byteLength / 2)
    const view = new DataView(pcm16LeBuffer)
    const floatSamples = new Float32Array(sampleCount)

    for (let i = 0; i < sampleCount; i++) {
      const int16 = view.getInt16(i * 2, true)
      floatSamples[i] = int16 / 32768
    }

    const now = ctx.currentTime
    const isStartingFreshPhrase = this.nextStartTime < now

    // Tiny 1.5ms micro fade-in on the first chunk of a new spoken burst prevents DC offset clicks
    if (isStartingFreshPhrase && sampleCount > 48) {
      const rampSamples = Math.min(36, sampleCount)
      for (let i = 0; i < rampSamples; i++) {
        floatSamples[i] *= i / rampSamples
      }
    }

    const audioBuffer = ctx.createBuffer(1, sampleCount, sampleRate)
    audioBuffer.copyToChannel(floatSamples, 0)

    const source = ctx.createBufferSource()
    source.buffer = audioBuffer
    source.connect(interpreterGain)

    if (isStartingFreshPhrase) {
      this.nextStartTime = now + 0.035 // 35ms jitter safety cushion
    }

    const startAt = this.nextStartTime
    this.nextStartTime += audioBuffer.duration

    this.activePlaybackSources.add(source)
    if (this.releaseDuckTimer) {
      clearTimeout(this.releaseDuckTimer)
      this.releaseDuckTimer = null
    }
    if (!this.isAiCurrentlySpeaking) {
      this.isAiCurrentlySpeaking = true
      this.applyDuckingEnvelope()
    }

    source.onended = () => {
      this.activePlaybackSources.delete(source)
      if (this.activePlaybackSources.size === 0) {
        // Hold ducking for 240ms across brief inter-chunk breath pauses so background volume never pumps
        if (this.releaseDuckTimer) clearTimeout(this.releaseDuckTimer)
        this.releaseDuckTimer = setTimeout(() => {
          if (this.activePlaybackSources.size === 0) {
            this.isAiCurrentlySpeaking = false
            this.applyDuckingEnvelope()
          }
        }, 240)
      }
    }

    source.start(startAt)
  }

  public flushAiPlaybackQueue(): void {
    for (const src of this.activePlaybackSources) {
      try {
        src.onended = null
        src.stop()
        src.disconnect()
      } catch {
        // Ignore already-ended source
      }
    }
    this.activePlaybackSources.clear()
    this.nextStartTime = 0
    if (this.releaseDuckTimer) {
      clearTimeout(this.releaseDuckTimer)
      this.releaseDuckTimer = null
    }
    this.isAiCurrentlySpeaking = false
    this.applyDuckingEnvelope()
  }

  public sampleMeters(barCount = 20): AudioMeterSnapshot {
    if (!this.audioCtx || !this.inputAnalyser || !this.outputAnalyser) {
      return {
        inputRms: 0,
        outputRms: 0,
        inputBars: Array(barCount).fill(0),
        outputBars: Array(barCount).fill(0),
        isAiSpeaking: false,
        isDuckingActive: false,
      }
    }

    this.inputAnalyser.getFloatTimeDomainData(this.inputTimeData)
    this.outputAnalyser.getFloatTimeDomainData(this.outputTimeData)
    this.inputAnalyser.getByteFrequencyData(this.inputFreqData)
    this.outputAnalyser.getByteFrequencyData(this.outputFreqData)

    const calcRms = (arr: Float32Array): number => {
      let sum = 0
      for (let i = 0; i < arr.length; i++) {
        sum += arr[i] * arr[i]
      }
      return Math.min(1, Math.sqrt(sum / arr.length) * 3.4)
    }

    const extractBars = (freq: Uint8Array, muted: boolean): number[] => {
      if (muted) return Array(barCount).fill(0)
      const usableBins = Math.max(barCount, Math.floor(freq.length * 0.65))
      const out: number[] = []
      for (let b = 0; b < barCount; b++) {
        const idx = Math.min(freq.length - 1, Math.floor((b / barCount) * usableBins))
        out.push(Math.min(1, (freq[idx] || 0) / 235))
      }
      return out
    }

    return {
      inputRms: this.inputMuted ? 0 : calcRms(this.inputTimeData),
      outputRms: calcRms(this.outputTimeData),
      inputBars: extractBars(this.inputFreqData, this.inputMuted),
      outputBars: extractBars(this.outputFreqData, false),
      isAiSpeaking: this.isAiCurrentlySpeaking,
      isDuckingActive: this.isDuckingCurrentlyActive,
    }
  }

  public async stopAll(): Promise<void> {
    this.flushAiPlaybackQueue()

    if (this.workletNode) {
      try {
        this.workletNode.port.onmessage = null
        this.workletNode.disconnect()
      } catch {
        // Ignore
      }
      this.workletNode = null
    }

    if (this.sourceNode) {
      try {
        this.sourceNode.disconnect()
      } catch {
        // Ignore
      }
      this.sourceNode = null
    }

    if (this.mediaStream) {
      this.mediaStream.getTracks().forEach((t) => {
        t.onended = null
        t.stop()
      })
      this.mediaStream = null
    }

    if (this.audioCtx) {
      try {
        await this.audioCtx.close()
      } catch {
        // Ignore
      }
      this.audioCtx = null
    }

    this.inputAnalyser = null
    this.outputAnalyser = null
    this.originalGainNode = null
    this.duckingGainNode = null
    this.interpreterGainNode = null
    if (this.silentSinkGain) {
      try {
        this.silentSinkGain.disconnect()
      } catch {
        // Ignore
      }
      this.silentSinkGain = null
    }
  }
}
