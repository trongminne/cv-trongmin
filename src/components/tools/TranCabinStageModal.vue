<script setup lang="ts">
import { ref, computed, watch, nextTick, onMounted, onUnmounted } from 'vue'
import { Minimize2, Columns2, Rows2, Radio, Volume2, Type } from 'lucide-vue-next'
import type { ConnectionStatus, InterpretationDirection, LanguageOption, TranscriptSegment } from '@/services/tranCabin/types'
import { formatDurationClock } from '@/services/tranCabin/systemPrompt'

const props = defineProps<{
  open: boolean
  status: ConnectionStatus
  elapsedMs: number
  direction: InterpretationDirection
  sourceLang: LanguageOption
  targetLang: LanguageOption
  segments: TranscriptSegment[]
  isAiSpeaking: boolean
}>()

const emit = defineEmits<{
  close: []
}>()

type StageLayout = 'split' | 'stacked'
type FontScale = 'md' | 'lg' | 'xl' | '2xl'

const stageRootRef = ref<HTMLElement | null>(null)
const scrollContainerRef = ref<HTMLElement | null>(null)
const layout = ref<StageLayout>('split')
const fontScale = ref<FontScale>('xl')

const fontClassMap: Record<FontScale, { source: string; target: string }> = {
  md: { source: 'text-lg sm:text-xl', target: 'text-xl sm:text-2xl' },
  lg: { source: 'text-xl sm:text-2xl', target: 'text-2xl sm:text-3xl' },
  xl: { source: 'text-2xl sm:text-3xl', target: 'text-3xl sm:text-4xl' },
  '2xl': { source: 'text-3xl sm:text-4xl', target: 'text-4xl sm:text-5xl' },
}

const visibleSegments = computed(() => props.segments.slice(-18))

const scrollToBottom = async () => {
  await nextTick()
  const el = scrollContainerRef.value
  if (el) {
    el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' })
  }
}

watch(
  () => [props.open, props.segments.length, props.segments[props.segments.length - 1]?.translatedText, props.segments[props.segments.length - 1]?.sourceText],
  () => {
    if (props.open) {
      void scrollToBottom()
    }
  },
)

watch(
  () => props.open,
  async (val) => {
    if (val) {
      await nextTick()
      try {
        if (stageRootRef.value && !document.fullscreenElement) {
          await stageRootRef.value.requestFullscreen()
        }
      } catch {
        // Fallback smoothly to fixed viewport overlay if browser blocks fullscreen
      }
      void scrollToBottom()
    } else if (document.fullscreenElement) {
      try {
        await document.exitFullscreen()
      } catch {
        // Ignore
      }
    }
  },
)

const onKeydown = (e: KeyboardEvent) => {
  if (e.key === 'Escape' && props.open) {
    emit('close')
  }
}

const onFullscreenChange = () => {
  if (!document.fullscreenElement && props.open) {
    // Keep overlay open unless user clicked close or ESC; ESC already triggers fullscreen exit, so sync cleanly:
    emit('close')
  }
}

onMounted(() => {
  window.addEventListener('keydown', onKeydown)
  document.addEventListener('fullscreenchange', onFullscreenChange)
})

onUnmounted(() => {
  window.removeEventListener('keydown', onKeydown)
  document.removeEventListener('fullscreenchange', onFullscreenChange)
})
</script>

<template>
  <Teleport to="body">
    <Transition name="fade">
      <div
        v-if="open"
        ref="stageRootRef"
        class="fixed inset-0 z-[9999] flex flex-col bg-[#020611] text-slate-50 select-none"
      >
        <!-- Top Minimal LED Stage Bar -->
        <header class="flex flex-wrap items-center justify-between gap-4 border-b border-cyan-500/20 bg-slate-950/90 px-6 py-3.5 backdrop-blur-md">
          <div class="flex flex-wrap items-center gap-4">
            <div
              class="inline-flex items-center gap-2 rounded-full border px-3.5 py-1 font-mono text-xs font-extrabold tracking-wider"
              :class="
                status === 'connected'
                  ? 'border-rose-500/60 bg-rose-500/15 text-rose-300 shadow-[0_0_20px_rgba(244,63,94,0.35)]'
                  : 'border-slate-700 bg-slate-900 text-slate-400'
              "
            >
              <span
                class="h-2.5 w-2.5 rounded-full"
                :class="status === 'connected' ? 'animate-ping bg-rose-400' : 'bg-slate-500'"
              />
              <span>{{ status === 'connected' ? 'ON-AIR STAGE LED' : status.toUpperCase() }}</span>
            </div>

            <span class="font-mono text-sm font-bold text-cyan-300">
              {{ sourceLang.flag }} {{ sourceLang.nameVi }}
              {{ direction === 'bidirectional' ? '↔' : '→' }}
              {{ targetLang.flag }} {{ targetLang.nameVi }}
            </span>

            <span class="rounded-lg border border-slate-800 bg-slate-900/90 px-3 py-1 font-mono text-sm font-bold text-emerald-400">
              {{ formatDurationClock(elapsedMs) }}
            </span>

            <span
              v-if="isAiSpeaking"
              class="inline-flex items-center gap-1.5 rounded-full border border-emerald-400/40 bg-emerald-400/15 px-3 py-1 font-mono text-xs font-semibold text-emerald-300"
            >
              <Volume2 class="h-3.5 w-3.5 animate-pulse" />
              CABIN SPEAKING
            </span>
          </div>

          <div class="flex flex-wrap items-center gap-2">
            <!-- Layout Toggle -->
            <div class="inline-flex rounded-xl border border-slate-800 bg-slate-900 p-1">
              <button
                type="button"
                class="inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition"
                :class="layout === 'split' ? 'bg-cyan-500/20 text-cyan-300' : 'text-slate-400 hover:text-slate-200'"
                @click="layout = 'split'"
              >
                <Columns2 class="h-3.5 w-3.5" />
                <span>2 Cột LED</span>
              </button>
              <button
                type="button"
                class="inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition"
                :class="layout === 'stacked' ? 'bg-cyan-500/20 text-cyan-300' : 'text-slate-400 hover:text-slate-200'"
                @click="layout = 'stacked'"
              >
                <Rows2 class="h-3.5 w-3.5" />
                <span>Xếp Tầng</span>
              </button>
            </div>

            <!-- Font Scale Selector -->
            <div class="inline-flex items-center gap-1 rounded-xl border border-slate-800 bg-slate-900 p-1 font-mono text-xs">
              <Type class="ml-2 h-3.5 w-3.5 text-slate-400" />
              <button
                v-for="scale in (['md', 'lg', 'xl', '2xl'] as FontScale[])"
                :key="scale"
                type="button"
                class="cursor-pointer rounded-lg px-2.5 py-1 font-bold uppercase transition"
                :class="fontScale === scale ? 'bg-emerald-500/25 text-emerald-300' : 'text-slate-400 hover:text-slate-200'"
                @click="fontScale = scale"
              >
                {{ scale }}
              </button>
            </div>

            <button
              type="button"
              class="inline-flex cursor-pointer items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-900 px-3.5 py-2 text-xs font-bold text-slate-200 transition hover:border-cyan-400 hover:text-cyan-300"
              @click="emit('close')"
            >
              <Minimize2 class="h-4 w-4" />
              <span>Thoát Trình Chiếu (ESC)</span>
            </button>
          </div>
        </header>

        <!-- Column Headers in Split Mode -->
        <div
          v-if="layout === 'split'"
          class="grid grid-cols-2 border-b border-slate-800/80 bg-slate-950/60 px-8 py-2.5 font-mono text-xs font-bold tracking-wider uppercase"
        >
          <div class="text-sky-300/90">
            {{ sourceLang.flag }} LỜI DIỄN GIẢ GỐC ({{ sourceLang.nameVi }})
          </div>
          <div class="pl-6 text-emerald-300">
            {{ targetLang.flag }} BẢN DỊCH CABIN ĐỒNG THỜI ({{ targetLang.nameVi }})
          </div>
        </div>

        <!-- Giant Stage Subtitles Feed -->
        <div ref="scrollContainerRef" class="flex-1 overflow-y-auto px-6 py-8 sm:px-12">
          <div
            v-if="visibleSegments.length === 0"
            class="flex h-full flex-col items-center justify-center text-center text-slate-500"
          >
            <Radio class="mb-4 h-14 w-14 text-cyan-500/40 animate-pulse" />
            <p class="font-heading text-2xl font-bold text-slate-300">Màn hình LED Hội trường đã sẵn sàng</p>
            <p class="mt-2 max-w-xl text-base text-slate-400">
              Phụ đề song ngữ thời gian thực sẽ tự động chạy chữ kích thước lớn ngay khi diễn giả cất tiếng.
            </p>
          </div>

          <div v-else class="mx-auto max-w-[1720px] space-y-6">
            <div
              v-for="(seg, idx) in visibleSegments"
              :key="seg.id"
              class="rounded-3xl border px-7 py-6 transition-all duration-300"
              :class="
                idx === visibleSegments.length - 1
                  ? 'border-cyan-400/50 bg-slate-900/90 shadow-[0_0_45px_rgba(0,245,255,0.12)]'
                  : 'border-slate-800/70 bg-slate-950/65 opacity-75'
              "
            >
              <div class="mb-2 flex items-center gap-3 font-mono text-xs text-slate-400">
                <span class="text-cyan-400 font-bold">#{{ String(seg.seq).padStart(2, '0') }}</span>
                <span>{{ formatDurationClock(seg.startMs) }}</span>
              </div>

              <!-- Split 2-column LED View -->
              <div v-if="layout === 'split'" class="grid grid-cols-1 gap-6 lg:grid-cols-2">
                <p class="leading-snug font-medium text-slate-200 border-r border-slate-800/80 pr-6" :class="fontClassMap[fontScale].source">
                  {{ seg.sourceText || '…' }}
                </p>
                <p class="leading-snug font-extrabold text-emerald-300 lg:pl-2" :class="fontClassMap[fontScale].target">
                  {{ seg.translatedText || '…' }}
                  <span
                    v-if="!seg.translatedFinal && idx === visibleSegments.length - 1"
                    class="ml-1 inline-block h-6 w-2.5 animate-pulse rounded-sm bg-emerald-400 align-middle"
                  />
                </p>
              </div>

              <!-- Stacked Cinema View -->
              <div v-else class="space-y-3">
                <p class="leading-snug font-medium text-sky-200/85" :class="fontClassMap[fontScale].source">
                  {{ seg.sourceText || '…' }}
                </p>
                <p class="leading-snug font-extrabold text-amber-300" :class="fontClassMap[fontScale].target">
                  {{ seg.translatedText || '…' }}
                  <span
                    v-if="!seg.translatedFinal && idx === visibleSegments.length - 1"
                    class="ml-1 inline-block h-6 w-2.5 animate-pulse rounded-sm bg-amber-300 align-middle"
                  />
                </p>
              </div>
            </div>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>
