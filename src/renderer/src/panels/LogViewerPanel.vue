<script setup lang="ts">
/**
 * 超大日志分析器（对标 Klogg / glogg）：
 * - 磁盘稀疏索引 + 虚拟滚动：流畅浏览数百 MB ~ GB 级日志（零全量内存加载）
 * - 上下分屏：上方全量日志 + 下方过滤命中区（支持布尔 AND/OR/NOT 与正则，点击命中行秒跳原文上下文）
 * - 多规则关键词彩色高亮（可实时增删开关）
 * - 嵌入式耗时分析：点击行设基准 A，Shift+点击（或点 ⏱）另一行自动计算精确时间差 Δt
 * - 支持一键打开 DevKit 串口/SSH 历史日志，以及 tail -f 实时追踪追加
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { usePanelMessage } from '@renderer/composables/panelOverlays'
import { Download, FolderOpened, MagicStick, Refresh, Search, Timer } from '@element-plus/icons-vue'
import type { DiffEncoding } from '../../../shared/diff'
import {
  DEFAULT_HIGHLIGHT_RULES,
  extractTimestampMs,
  formatDurationMs,
  type HighlightRule,
  type LogLineItem,
  type LogOpenRes,
  type LogRecentItem
} from '../../../shared/logviewer'
import { ENCODINGS } from '../composables/useDiff'

const props = defineProps<{ panelId: string }>()
const ElMessage = usePanelMessage()
const { t } = useI18n()

function call<T>(action: string, payload: unknown = {}): Promise<T> {
  return window.api.invoke('logviewer', action, props.panelId, payload) as Promise<T>
}

// ---------- 文件状态 ----------
const filePath = ref('')
const enc = ref<DiffEncoding>('auto')
const fileSize = ref(0)
const totalLines = ref(0)
const busy = ref(false)
const tailLive = ref(false)
const recentLogs = ref<LogRecentItem[]>([])
const dropOver = ref(false)

// ---------- 高亮规则 ----------
const rules = ref<HighlightRule[]>(DEFAULT_HIGHLIGHT_RULES.map((r) => ({ ...r })))
const newRulePattern = ref('')
const newRuleColor = ref('#d2a8ff')

function addRule(): void {
  const p = newRulePattern.value.trim()
  if (!p) return
  rules.value.push({
    id: `custom-${Date.now()}`,
    pattern: p,
    color: newRuleColor.value,
    bg: `${newRuleColor.value}22`,
    enabled: true,
    isRegex: false
  })
  newRulePattern.value = ''
}

function removeRule(id: string): void {
  rules.value = rules.value.filter((r) => r.id !== id)
}

/** 预编译高亮规则，避免每帧滚动重复构造 RegExp */
const compiledRules = computed(() => {
  const out: Array<{ test: (line: string) => boolean; color: string; bg: string }> = []
  for (const r of rules.value) {
    if (!r.enabled || !r.pattern.trim()) continue
    if (r.isRegex) {
      try {
        const re = new RegExp(r.pattern, 'i')
        out.push({ test: (line) => re.test(line), color: r.color, bg: r.bg })
      } catch {
        /* 忽略非法正则 */
      }
    } else {
      const needle = r.pattern.toLowerCase()
      out.push({ test: (line) => line.toLowerCase().includes(needle), color: r.color, bg: r.bg })
    }
  }
  return out
})

function rowStyle(text: string): Record<string, string> {
  for (const r of compiledRules.value) {
    if (r.test(text)) return { color: r.color, backgroundColor: r.bg }
  }
  return {}
}

// ---------- 上窗格：全量日志虚拟滚动 ----------
const ROW_H = 22
const OVERSCAN = 18
const mainBox = ref<HTMLElement | null>(null)
const mainScrollTop = ref(0)
const mainViewportH = ref(360)
const mainLines = shallowRef<LogLineItem[]>([])
const activeLine = ref<number>(-1)
const flashLine = ref<number>(-1)
const gotoInput = ref('')

const mainTotalH = computed(() => totalLines.value * ROW_H)
const mainStart = computed(() => Math.max(1, Math.floor(mainScrollTop.value / ROW_H) - OVERSCAN + 1))
const mainCount = computed(() => Math.ceil(mainViewportH.value / ROW_H) + OVERSCAN * 2)
const mainOffsetY = computed(() => (mainStart.value - 1) * ROW_H)

let mainFetchSeq = 0
async function fetchMainWindow(): Promise<void> {
  if (totalLines.value === 0) {
    mainLines.value = []
    return
  }
  const seq = ++mainFetchSeq
  const res = await call<{ ok: boolean; lines: LogLineItem[] }>('slice', {
    startLine: mainStart.value,
    count: mainCount.value
  })
  if (seq !== mainFetchSeq || !res.ok) return
  mainLines.value = res.lines
}

let mainScrollRaf = 0
function onMainScroll(): void {
  const box = mainBox.value
  if (!box) return
  mainScrollTop.value = box.scrollTop
  if (box.clientHeight > 0) mainViewportH.value = box.clientHeight
  if (!mainScrollRaf) {
    mainScrollRaf = requestAnimationFrame(() => {
      mainScrollRaf = 0
      void fetchMainWindow()
    })
  }
}

function jumpToLine(lineNo: number): void {
  const box = mainBox.value
  if (!box || totalLines.value === 0) return
  const clamped = Math.max(1, Math.min(lineNo, totalLines.value))
  const top = Math.max(0, (clamped - 1) * ROW_H - Math.floor(box.clientHeight / 2) + ROW_H)
  box.scrollTop = top
  mainScrollTop.value = top
  activeLine.value = clamped
  flashLine.value = clamped
  void fetchMainWindow()
  setTimeout(() => {
    if (flashLine.value === clamped) flashLine.value = -1
  }, 900)
}

function onGotoEnter(): void {
  const n = parseInt(gotoInput.value.trim(), 10)
  if (!Number.isNaN(n) && n >= 1) jumpToLine(n)
}

// ---------- 嵌入式时间戳耗时差（Δt） ----------
const pinA = ref<{ lineNo: number; ts: number } | null>(null)
const pinB = ref<{ lineNo: number; ts: number } | null>(null)

const deltaText = computed(() => {
  if (!pinA.value || !pinB.value) return ''
  return formatDurationMs(pinB.value.ts - pinA.value.ts)
})

function onSelectMainLine(item: LogLineItem, e: MouseEvent): void {
  activeLine.value = item.lineNo
  const ts = extractTimestampMs(item.text)
  if (ts === null) return
  if (e.shiftKey && pinA.value) {
    pinB.value = { lineNo: item.lineNo, ts }
  } else {
    pinA.value = { lineNo: item.lineNo, ts }
    pinB.value = null
  }
}

// ---------- 下窗格：Klogg 风格过滤命中视图 ----------
const query = ref('')
const isRegex = ref(false)
const caseSensitive = ref(false)
const filtering = ref(false)
const filterMatches = shallowRef<number[]>([])
const filterTruncated = ref(false)
const filterElapsedMs = ref(0)
const filterOpen = ref(false)
const filterBox = ref<HTMLElement | null>(null)
const filterScrollTop = ref(0)
const filterViewportH = ref(200)
const filterLines = shallowRef<LogLineItem[]>([])

const filterTotalH = computed(() => filterMatches.value.length * ROW_H)
const filterStartIdx = computed(() => Math.max(0, Math.floor(filterScrollTop.value / ROW_H) - OVERSCAN))
const filterEndIdx = computed(() =>
  Math.min(filterMatches.value.length, Math.ceil((filterScrollTop.value + filterViewportH.value) / ROW_H) + OVERSCAN)
)
const filterOffsetY = computed(() => filterStartIdx.value * ROW_H)

let filterFetchSeq = 0
async function fetchFilterWindow(): Promise<void> {
  const slice = filterMatches.value.slice(filterStartIdx.value, filterEndIdx.value)
  if (!slice.length) {
    filterLines.value = []
    return
  }
  const seq = ++filterFetchSeq
  const res = await call<{ ok: boolean; lines: LogLineItem[] }>('batch', { lineNos: slice })
  if (seq !== filterFetchSeq || !res.ok) return
  filterLines.value = res.lines
}

let filterScrollRaf = 0
function onFilterScroll(): void {
  const box = filterBox.value
  if (!box) return
  filterScrollTop.value = box.scrollTop
  if (box.clientHeight > 0) filterViewportH.value = box.clientHeight
  if (!filterScrollRaf) {
    filterScrollRaf = requestAnimationFrame(() => {
      filterScrollRaf = 0
      void fetchFilterWindow()
    })
  }
}

async function runFilter(): Promise<void> {
  if (!filePath.value || totalLines.value === 0) return
  const q = query.value.trim()
  if (!q) {
    filterMatches.value = []
    filterLines.value = []
    filterOpen.value = false
    return
  }
  filtering.value = true
  try {
    const res = await call<{ ok: boolean; matches: number[]; truncated: boolean; elapsedMs: number; error?: string }>(
      'filter',
      { query: q, isRegex: isRegex.value, caseSensitive: caseSensitive.value }
    )
    if (!res.ok) {
      ElMessage.warning(res.error ?? t('logViewer.filterFailed'))
      return
    }
    filterMatches.value = res.matches
    filterTruncated.value = res.truncated
    filterElapsedMs.value = res.elapsedMs
    filterOpen.value = true
    filterScrollTop.value = 0
    if (filterBox.value) filterBox.value.scrollTop = 0
    await fetchFilterWindow()
  } finally {
    filtering.value = false
  }
}

async function exportFiltered(): Promise<void> {
  if (!filterMatches.value.length) return
  const res = await call<{ ok: boolean; path?: string; error?: string }>('export', {
    lineNos: filterMatches.value
  })
  if (res.ok && res.path) ElMessage.success(t('logViewer.exported', { path: res.path }))
  else if (res.error) ElMessage.warning(res.error)
}

// ---------- 文件加载 & Tail -f ----------
async function openPath(p: string): Promise<void> {
  if (!p.trim()) return
  busy.value = true
  try {
    const res = await call<LogOpenRes>('open', { path: p.trim(), encoding: enc.value })
    if (!res.ok) {
      ElMessage.warning(res.error ?? t('logViewer.openFailed'))
      return
    }
    filePath.value = res.path
    fileSize.value = res.size
    totalLines.value = res.totalLines
    pinA.value = null
    pinB.value = null
    filterMatches.value = []
    filterLines.value = []
    filterOpen.value = false
    mainScrollTop.value = 0
    if (mainBox.value) mainBox.value.scrollTop = 0
    await fetchMainWindow()
    if (tailLive.value) await call('watch', { enabled: true })
  } finally {
    busy.value = false
  }
}

async function pickAndOpen(): Promise<void> {
  const picked = await call<{ ok: boolean; path?: string }>('pick')
  if (picked.ok && picked.path) await openPath(picked.path)
}

async function loadRecent(): Promise<void> {
  recentLogs.value = await call<LogRecentItem[]>('recent')
}

watch(tailLive, async (enabled) => {
  if (!filePath.value) return
  await call('watch', { enabled })
})

watch(enc, () => {
  if (filePath.value) void openPath(filePath.value)
})

function fmtSize(sz: number): string {
  if (sz < 1024) return `${sz} B`
  if (sz < 1024 * 1024) return `${(sz / 1024).toFixed(1)} KB`
  if (sz < 1024 * 1024 * 1024) return `${(sz / (1024 * 1024)).toFixed(2)} MB`
  return `${(sz / (1024 * 1024 * 1024)).toFixed(2)} GB`
}

// ---------- 拖放日志文件 ----------
function onDragOver(e: DragEvent): void {
  if (!e.dataTransfer?.types.includes('Files')) return
  e.preventDefault()
  dropOver.value = true
}

async function onDrop(e: DragEvent): Promise<void> {
  if (!e.dataTransfer?.types.includes('Files')) return
  e.preventDefault()
  dropOver.value = false
  const f = e.dataTransfer.files[0]
  if (!f) return
  try {
    const p = window.api.dragPath(f)
    if (p) await openPath(p)
  } catch {
    /* ignore */
  }
}

// ---------- 监听 tail 追加事件 & 窗口尺寸变化 ----------
let offEvent: (() => void) | null = null
let resizeObs: ResizeObserver | null = null
onMounted(() => {
  void loadRecent()
  if (typeof ResizeObserver !== 'undefined') {
    resizeObs = new ResizeObserver(() => {
      if (mainBox.value && mainBox.value.clientHeight > 0 && mainBox.value.clientHeight !== mainViewportH.value) {
        mainViewportH.value = mainBox.value.clientHeight
        void fetchMainWindow()
      }
      if (filterBox.value && filterBox.value.clientHeight > 0 && filterBox.value.clientHeight !== filterViewportH.value) {
        filterViewportH.value = filterBox.value.clientHeight
        void fetchFilterWindow()
      }
    })
    if (mainBox.value) resizeObs.observe(mainBox.value)
  }
  offEvent = window.api.on('logviewer', props.panelId, 'appended', (data) => {
    const info = data as { totalLines: number; size: number }
    totalLines.value = info.totalLines
    fileSize.value = info.size
    if (tailLive.value && mainBox.value) {
      const targetTop = Math.max(0, totalLines.value * ROW_H - mainBox.value.clientHeight)
      mainBox.value.scrollTop = targetTop
      mainScrollTop.value = targetTop
      void fetchMainWindow()
    }
  })
})

watch(filterOpen, (open) => {
  if (open) {
    void nextTick(() => {
      if (filterBox.value) {
        resizeObs?.observe(filterBox.value)
        if (filterBox.value.clientHeight > 0) {
          filterViewportH.value = filterBox.value.clientHeight
          void fetchFilterWindow()
        }
      }
    })
  }
})

onBeforeUnmount(() => {
  offEvent?.()
  resizeObs?.disconnect()
  if (mainScrollRaf) cancelAnimationFrame(mainScrollRaf)
  if (filterScrollRaf) cancelAnimationFrame(filterScrollRaf)
})
</script>

<template>
  <div
    class="panel logv-root"
    :class="{ 'drop-over': dropOver }"
    @dragover="onDragOver"
    @dragleave="dropOver = false"
    @drop="onDrop"
  >
    <!-- 顶栏：文件打开 / 最近串口SSH日志 / 编码 / Tail / 高亮规则 / 跳行 -->
    <div class="logv-toolbar">
      <el-button type="primary" size="small" :icon="FolderOpened" :loading="busy" @click="pickAndOpen">
        {{ t('logViewer.openFile') }}
      </el-button>
      <el-dropdown trigger="click" @visible-change="(v: boolean) => v && loadRecent()" @command="openPath">
        <el-button size="small" plain>{{ t('logViewer.recentLogs') }} ▾</el-button>
        <template #dropdown>
          <el-dropdown-menu class="recent-menu">
            <el-dropdown-item v-if="recentLogs.length === 0" disabled>{{ t('logViewer.noRecent') }}</el-dropdown-item>
            <el-dropdown-item v-for="r in recentLogs" :key="r.path" :command="r.path">
              <span class="rec-tag" :class="r.source">{{ r.source.toUpperCase() }}</span>
              <span class="rec-name mono">{{ r.name }}</span>
              <span class="rec-size">{{ fmtSize(r.size) }}</span>
            </el-dropdown-item>
          </el-dropdown-menu>
        </template>
      </el-dropdown>

      <el-select v-model="enc" size="small" style="width: 120px">
        <el-option v-for="e in ENCODINGS" :key="e.value" :value="e.value" :label="e.label" />
      </el-select>

      <el-button size="small" text :icon="Refresh" :disabled="!filePath" :title="t('logViewer.reload')" @click="openPath(filePath)" />
      <el-checkbox v-model="tailLive" size="small" :disabled="!filePath">{{ t('logViewer.tailFollow') }}</el-checkbox>

      <el-popover placement="bottom-start" :width="320" trigger="click">
        <template #reference>
          <el-button size="small" text :icon="MagicStick">{{ t('logViewer.highlights') }}</el-button>
        </template>
        <div class="hl-pop">
          <div v-for="r in rules" :key="r.id" class="hl-item">
            <el-checkbox v-model="r.enabled" size="small" />
            <span class="hl-swatch" :style="{ background: r.color }" />
            <span class="hl-pat mono">{{ r.pattern }}</span>
            <el-button size="small" text type="danger" @click="removeRule(r.id)">✕</el-button>
          </div>
          <div class="hl-add">
            <input v-model="newRuleColor" type="color" class="hl-color-pick" />
            <el-input v-model="newRulePattern" size="small" :placeholder="t('logViewer.addHighlightPlaceholder')" @keydown.enter="addRule" />
            <el-button size="small" type="primary" @click="addRule">+</el-button>
          </div>
        </div>
      </el-popover>

      <span class="tb-spacer" />
      <el-input
        v-model="gotoInput"
        size="small"
        class="mono"
        style="width: 110px"
        :placeholder="t('logViewer.gotoLine')"
        @keydown.enter="onGotoEnter"
      />
    </div>

    <!-- 路径条 + 过滤器栏 -->
    <div class="logv-pathbar">
      <el-input
        v-model="filePath"
        size="small"
        class="path-input mono"
        :placeholder="t('logViewer.pathPlaceholder')"
        clearable
        @change="openPath(filePath)"
      />
    </div>

    <!-- 上窗格：全量日志虚拟滚动区 -->
    <div ref="mainBox" class="logv-scroller main-pane mono" @scroll.passive="onMainScroll">
      <div v-if="totalLines === 0" class="empty-hint">{{ t('logViewer.emptyHint') }}</div>
      <div v-else class="v-spacer" :style="{ height: `${mainTotalH}px` }">
        <div class="v-window" :style="{ transform: `translateY(${mainOffsetY}px)` }">
          <div
            v-for="item in mainLines"
            :key="item.lineNo"
            class="lrow"
            :class="{
              active: activeLine === item.lineNo,
              flash: flashLine === item.lineNo,
              pinned: pinA?.lineNo === item.lineNo || pinB?.lineNo === item.lineNo
            }"
            :style="rowStyle(item.text)"
            @click="onSelectMainLine(item, $event)"
          >
            <span class="l-no">{{ item.lineNo }}</span>
            <span class="l-txt">{{ item.text }}</span>
          </div>
        </div>
      </div>
    </div>

    <!-- 中间过滤工具条（Klogg 风格布尔/正则搜索） -->
    <div class="filter-bar">
      <el-input
        v-model="query"
        size="small"
        class="filter-input mono"
        clearable
        :placeholder="t('logViewer.filterPlaceholder')"
        @keydown.enter="runFilter"
      />
      <el-checkbox v-model="isRegex" size="small">{{ t('logViewer.regex') }}</el-checkbox>
      <el-checkbox v-model="caseSensitive" size="small">{{ t('logViewer.caseSensitive') }}</el-checkbox>
      <el-button size="small" type="primary" :icon="Search" :loading="filtering" :disabled="!filePath" @click="runFilter">
        {{ t('logViewer.filterBtn') }}
      </el-button>
      <span v-if="filterOpen" class="filter-stat">
        {{ t('logViewer.matchStat', { count: filterMatches.length, ms: filterElapsedMs }) }}
        <template v-if="filterTruncated"> ({{ t('logViewer.truncated') }})</template>
      </span>
      <el-button
        v-if="filterOpen && filterMatches.length"
        size="small"
        text
        :icon="Download"
        @click="exportFiltered"
      >
        {{ t('logViewer.exportFiltered') }}
      </el-button>
      <el-button v-if="filterOpen" size="small" text @click="filterOpen = false">✕</el-button>
    </div>

    <!-- 下窗格：Klogg 过滤结果分屏（点击跳原文上下文） -->
    <div v-if="filterOpen" ref="filterBox" class="logv-scroller filter-pane mono" @scroll.passive="onFilterScroll">
      <div v-if="filterMatches.length === 0" class="empty-hint">{{ t('logViewer.noMatches') }}</div>
      <div v-else class="v-spacer" :style="{ height: `${filterTotalH}px` }">
        <div class="v-window" :style="{ transform: `translateY(${filterOffsetY}px)` }">
          <div
            v-for="item in filterLines"
            :key="item.lineNo"
            class="lrow f-hit"
            :style="rowStyle(item.text)"
            @click="jumpToLine(item.lineNo)"
          >
            <span class="l-no">{{ item.lineNo }}</span>
            <span class="l-txt">{{ item.text }}</span>
          </div>
        </div>
      </div>
    </div>

    <!-- 底部状态栏（含 Δt 耗时差显示） -->
    <div class="logv-status mono">
      <span class="st-group">
        <span>{{ t('logViewer.totalLines', { count: totalLines.toLocaleString() }) }}</span>
        <span class="sep">|</span>
        <span>{{ fmtSize(fileSize) }}</span>
        <span v-if="tailLive" class="tail-badge">● TAIL LIVE</span>
      </span>
      <span class="st-group">
        <template v-if="pinA && pinB">
          <el-icon><Timer /></el-icon>
          <span class="delta-badge">L{{ pinA.lineNo }} → L{{ pinB.lineNo }}: {{ deltaText }}</span>
        </template>
        <template v-else-if="pinA">
          <span class="delta-hint">{{ t('logViewer.deltaShiftHint', { line: pinA.lineNo }) }}</span>
        </template>
        <template v-else>
          <span class="delta-hint">{{ t('logViewer.deltaTip') }}</span>
        </template>
      </span>
    </div>
  </div>
</template>

<style scoped>
.logv-root {
  display: flex;
  flex-direction: column;
  block-size: 100%;
  min-block-size: 0;
  padding: 0;
  overflow: clip;
  background: var(--el-bg-color-page);
}
.logv-toolbar {
  display: flex;
  align-items: safe center;
  gap: 6px;
  flex-wrap: wrap;
  padding: 5px 8px;
  background: var(--el-fill-color-lighter);
  border-block-end: 1px solid var(--el-border-color-lighter);
  flex-shrink: 0;
}
.tb-spacer {
  margin-inline-start: auto;
}
.logv-pathbar {
  display: flex;
  align-items: center;
  padding: 2px 8px;
  background: var(--el-fill-color-extra-light);
  border-block-end: 1px solid var(--el-border-color-lighter);
  flex-shrink: 0;
}
.path-input :deep(.el-input__wrapper) {
  background: transparent;
  box-shadow: none !important;
  padding-inline: 2px;
}
.mono {
  font-family: var(--font-mono);
}
.logv-scroller {
  overflow-y: auto;
  overflow-x: auto;
  scrollbar-gutter: stable;
  overscroll-behavior: contain;
  scrollbar-width: thin;
  scrollbar-color: rgba(144, 147, 153, 0.45) transparent;
  font-size: 12px;
  line-height: 22px;
  color: var(--el-text-color-regular);
}
.main-pane {
  flex: 1 1 0;
  min-block-size: 140px;
}
.filter-pane {
  flex: 0 0 34%;
  min-block-size: 110px;
  background: var(--el-bg-color);
}
.v-spacer {
  position: relative;
  inline-size: 100%;
}
.v-window {
  position: absolute;
  inset-block-start: 0;
  inset-inline: 0;
  will-change: transform;
}
.lrow {
  display: grid;
  grid-template-columns: 64px minmax(0, 1fr);
  align-items: center;
  block-size: 22px;
  cursor: pointer;
}
.lrow:hover {
  background: var(--el-fill-color-light);
}
.lrow.active {
  box-shadow: inset 0 0 0 1px var(--el-color-primary-light-5);
}
.lrow.pinned .l-no {
  color: #e3b341;
  font-weight: 700;
}
.lrow.flash {
  box-shadow: inset 0 0 0 2px var(--el-color-primary);
}
.l-no {
  padding-inline: 8px;
  text-align: end;
  color: var(--el-text-color-placeholder);
  background: var(--el-fill-color-extra-light);
  border-inline-end: 1px solid var(--el-border-color-extra-light);
  user-select: none;
}
.l-txt {
  padding-inline: 8px;
  white-space: pre;
}
.empty-hint {
  padding: 20px;
  text-align: center;
  font-size: 12px;
  color: var(--el-text-color-secondary);
}
.filter-bar {
  display: flex;
  align-items: safe center;
  gap: 8px;
  padding: 5px 8px;
  background: var(--el-fill-color-lighter);
  border-block: 1px solid var(--el-border-color-lighter);
  flex-shrink: 0;
  flex-wrap: wrap;
}
.filter-input {
  flex: 1 1 260px;
  min-inline-size: 180px;
}
.filter-stat {
  font-size: 12px;
  color: var(--el-color-primary);
}
.logv-status {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 3px 10px;
  font-size: 11px;
  color: var(--el-text-color-secondary);
  background: var(--el-fill-color-darker);
  border-block-start: 1px solid var(--el-border-color-lighter);
  flex-shrink: 0;
}
.st-group {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.sep {
  opacity: 0.4;
}
.tail-badge {
  color: #7ee787;
  font-weight: 600;
}
.delta-badge {
  color: #e3b341;
  font-weight: 600;
}
.delta-hint {
  opacity: 0.8;
}
.rec-tag {
  display: inline-block;
  padding: 0 4px;
  margin-inline-end: 6px;
  border-radius: 3px;
  font-size: 10px;
  font-weight: 700;
}
.rec-tag.serial {
  background: rgba(88, 166, 255, 0.2);
  color: #58a6ff;
}
.rec-tag.ssh {
  background: rgba(126, 231, 135, 0.2);
  color: #7ee787;
}
.rec-name {
  margin-inline-end: 8px;
}
.rec-size {
  margin-inline-start: auto;
  font-size: 11px;
  color: var(--el-text-color-secondary);
}
.hl-pop {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.hl-item {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
}
.hl-swatch {
  inline-size: 10px;
  block-size: 10px;
  border-radius: 50%;
  flex-shrink: 0;
}
.hl-pat {
  flex: 1;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.hl-add {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-block-start: 4px;
}
.hl-color-pick {
  inline-size: 24px;
  block-size: 24px;
  border: none;
  background: none;
  cursor: pointer;
}
</style>
