/**
 * TRAN_CABIN — Real-time 16kHz Mono 16-bit Little-Endian PCM AudioWorkletProcessor
 * Runs on the dedicated Web Audio rendering thread.
 * Downsamples native hardware AudioContext sampleRate (e.g. 48kHz / 44.1kHz)
 * cleanly to 16,000 Hz Mono Int16LE frames (1600 samples = 100ms per packet).
 * Outputs silence (zeros) to outputs[0] so it can connect directly to destination
 * without a 0-gain node (preventing Chromium silent-subgraph culling).
 */
class Pcm16kCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super()
    this._targetRate = 16000
    this._frameSamples = 1600 // 100ms @ 16kHz -> optimal VAD chunk size for Gemini Live
    this._outBuffer = new ArrayBuffer(this._frameSamples * 2)
    this._outView = new DataView(this._outBuffer)
    this._writeIndex = 0
    this._resamplePos = 0
    this._accumSum = 0
    this._accumCount = 0
    this._muted = false
    this._preGain = 1.35 // Gentle mic boost so laptop mics trigger server VAD cleanly

    this.port.onmessage = (event) => {
      if (event.data && event.data.type === 'set-muted') {
        this._muted = Boolean(event.data.muted)
      }
    }
  }

  _pushMonoSample16k(sampleFloat) {
    const boosted = sampleFloat * this._preGain
    const clamped = boosted > 1 ? 1 : boosted < -1 ? -1 : boosted
    const int16 = clamped < 0 ? Math.round(clamped * 32768) : Math.round(clamped * 32767)
    this._outView.setInt16(this._writeIndex * 2, int16, true) // Explicit Little-Endian
    this._writeIndex += 1

    if (this._writeIndex >= this._frameSamples) {
      const payload = this._outBuffer
      this.port.postMessage({ type: 'pcm16k', buffer: payload }, [payload])
      this._outBuffer = new ArrayBuffer(this._frameSamples * 2)
      this._outView = new DataView(this._outBuffer)
      this._writeIndex = 0
    }
  }

  process(inputs) {
    const input = inputs[0]
    if (!input || input.length === 0 || this._muted) {
      return true
    }

    const ch0 = input[0]
    if (!ch0 || ch0.length === 0) {
      return true
    }

    const ch1 = input.length > 1 ? input[1] : null
    const inLen = ch0.length
    const inRate = sampleRate || 48000

    if (inRate === this._targetRate) {
      for (let i = 0; i < inLen; i++) {
        const mono = ch1 ? (ch0[i] + ch1[i]) * 0.5 : ch0[i]
        this._pushMonoSample16k(mono)
      }
      return true
    }

    const ratio = inRate / this._targetRate
    for (let i = 0; i < inLen; i++) {
      const mono = ch1 ? (ch0[i] + ch1[i]) * 0.5 : ch0[i]
      this._accumSum += mono
      this._accumCount += 1
      this._resamplePos += 1

      if (this._resamplePos >= ratio) {
        const avg = this._accumCount > 0 ? this._accumSum / this._accumCount : mono
        this._pushMonoSample16k(avg)
        this._resamplePos -= ratio
        this._accumSum = 0
        this._accumCount = 0
      }
    }

    return true
  }
}

registerProcessor('pcm16k-capture-processor', Pcm16kCaptureProcessor)
