/**
 * TRAN_CABIN — Real-time 16kHz Mono 16-bit Little-Endian PCM AudioWorkletProcessor
 * Runs on the dedicated Web Audio rendering thread (zero UI blocking).
 * Downsamples any hardware AudioContext sampleRate (48kHz / 44.1kHz / 16kHz)
 * cleanly to 16,000 Hz Mono Int16LE frames (1024 samples = 64ms per packet).
 */
class Pcm16kCaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super()
    this._targetRate = 16000
    this._frameSamples = 1024 // 64ms @ 16kHz -> snappy simultaneous streaming
    this._outBuffer = new ArrayBuffer(this._frameSamples * 2)
    this._outView = new DataView(this._outBuffer)
    this._writeIndex = 0
    this._resamplePos = 0
    this._accumSum = 0
    this._accumCount = 0
    this._muted = false

    this.port.onmessage = (event) => {
      if (event.data && event.data.type === 'set-muted') {
        this._muted = Boolean(event.data.muted)
      }
    }
  }

  _pushMonoSample16k(sampleFloat) {
    const clamped = sampleFloat > 1 ? 1 : sampleFloat < -1 ? -1 : sampleFloat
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

    // Anti-aliased box-averaging downsampler from hardware rate (e.g. 48000/44100) -> 16000 Hz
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
