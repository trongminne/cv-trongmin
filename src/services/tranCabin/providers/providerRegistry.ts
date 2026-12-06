import type {
  IRealtimeInterpreterProvider,
  InterpretationProviderId,
  InterpreterProviderEvents,
  InterpreterSessionConfig,
} from '../types'
import { GeminiLiveS2STProvider } from './geminiLiveProvider'

/**
 * Extensible Adapter Slot for OpenAI Realtime S2ST (`gpt-realtime-translate` over WebRTC).
 * Shares the exact same `IRealtimeInterpreterProvider` contract so the UI & Web Audio DSP
 * require zero architectural refactoring when an OpenAI ephemeral session endpoint is wired.
 */
class OpenAiRealtimeAdapterStub implements IRealtimeInterpreterProvider {
  public readonly id = 'openai-realtime' as const
  public readonly label = 'OpenAI Realtime (gpt-realtime-translate)'
  public readonly transportLabel = 'WebRTC DataChannel • Adapter Slot'
  public readonly isAvailable = false

  public async connect(_config: InterpreterSessionConfig, events: InterpreterProviderEvents): Promise<void> {
    const err = new Error(
      'Adapter OpenAI Realtime WebRTC là khe cắm mở rộng (Provider Adapter). Hiện tại lõi chính đang kích hoạt là Google Gemini Live S2ST (@google/genai).',
    )
    events.onStatusChange('error', err.message)
    throw err
  }
  public sendAudioPcm16k(_base64Pcm: string): void {}
  public sendAudioStreamEnd(): void {}
  public async disconnect(): Promise<void> {}
}

/**
 * Extensible Adapter Slot for Soniox Low-Latency Streaming + ElevenLabs Flash v2.5.
 */
class SonioxElevenLabsAdapterStub implements IRealtimeInterpreterProvider {
  public readonly id = 'soniox-elevenlabs' as const
  public readonly label = 'Soniox Stream + ElevenLabs Flash v2.5'
  public readonly transportLabel = 'Dual-Stream WS • Adapter Slot'
  public readonly isAvailable = false

  public async connect(_config: InterpreterSessionConfig, events: InterpreterProviderEvents): Promise<void> {
    const err = new Error(
      'Adapter Soniox + ElevenLabs Flash v2.5 là khe cắm mở rộng (Provider Adapter). Vui lòng chọn Google Gemini Live S2ST.',
    )
    events.onStatusChange('error', err.message)
    throw err
  }
  public sendAudioPcm16k(_base64Pcm: string): void {}
  public sendAudioStreamEnd(): void {}
  public async disconnect(): Promise<void> {}
}

const registry: Record<InterpretationProviderId, () => IRealtimeInterpreterProvider> = {
  'gemini-live': () => new GeminiLiveS2STProvider(),
  'openai-realtime': () => new OpenAiRealtimeAdapterStub(),
  'soniox-elevenlabs': () => new SonioxElevenLabsAdapterStub(),
}

export const PROVIDER_CATALOG: ReadonlyArray<{
  id: InterpretationProviderId
  label: string
  transportLabel: string
  isAvailable: boolean
}> = [
  {
    id: 'gemini-live',
    label: 'Google Gemini Live Native Audio',
    transportLabel: '@google/genai • 0-Hop Bidi WS',
    isAvailable: true,
  },
  {
    id: 'openai-realtime',
    label: 'OpenAI gpt-realtime-translate',
    transportLabel: 'WebRTC • Adapter Ready',
    isAvailable: false,
  },
  {
    id: 'soniox-elevenlabs',
    label: 'Soniox + ElevenLabs Flash v2.5',
    transportLabel: 'Streaming WS • Adapter Ready',
    isAvailable: false,
  },
]

export function createInterpreterProvider(id: InterpretationProviderId): IRealtimeInterpreterProvider {
  const factory = registry[id] || registry['gemini-live']
  return factory()
}
