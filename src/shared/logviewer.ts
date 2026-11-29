/**
 * 超大日志分析器共享类型与纯逻辑（主进程、渲染端与单测共用）
 * - Klogg 风格布尔组合查询（AND / OR / NOT / 引号短语）与正则查询
 * - 嵌入式常见时间戳提取（DevKit [HH:MM:SS.mmm]、ISO8601、dmesg [  12.345678]）与耗时差计算
 * - 多规则关键词高亮配置与匹配
 */
import type { DiffEncoding } from './diff'

export interface LogLineItem {
  /** 1-based 原始行号 */
  lineNo: number
  text: string
}

export interface LogOpenReq {
  path: string
  encoding?: DiffEncoding
}

export interface LogOpenRes {
  ok: boolean
  path: string
  size: number
  totalLines: number
  encoding: string
  mtimeMs: number
  error?: string
}

export interface LogSliceReq {
  /** 1-based 起始行号 */
  startLine: number
  count: number
}

export interface LogSliceRes {
  ok: boolean
  lines: LogLineItem[]
  totalLines: number
  error?: string
}

export interface LogBatchReq {
  lineNos: number[]
}

export interface LogFilterReq {
  query: string
  isRegex: boolean
  caseSensitive: boolean
  maxMatches?: number
}

export interface LogFilterRes {
  ok: boolean
  matches: number[]
  truncated: boolean
  elapsedMs: number
  error?: string
}

export interface LogRecentItem {
  path: string
  name: string
  source: 'serial' | 'ssh'
  size: number
  mtimeMs: number
}

export interface HighlightRule {
  id: string
  pattern: string
  color: string
  bg: string
  enabled: boolean
  isRegex?: boolean
}

export const DEFAULT_HIGHLIGHT_RULES: HighlightRule[] = [
  { id: 'err', pattern: 'ERROR|FATAL|PANIC|ASSERT|CRASH|FAIL', color: '#ff7b72', bg: 'rgba(229,83,75,0.16)', enabled: true, isRegex: true },
  { id: 'warn', pattern: 'WARN|WARNING|TIMEOUT|RETRY', color: '#e3b341', bg: 'rgba(210,153,34,0.14)', enabled: true, isRegex: true },
  { id: 'tx', pattern: '\\[TX\\]|>>>', color: '#58a6ff', bg: 'rgba(88,166,255,0.12)', enabled: true, isRegex: true },
  { id: 'ok', pattern: 'BOOT|READY|CONNECTED|PASS', color: '#7ee787', bg: 'rgba(63,185,80,0.12)', enabled: true, isRegex: true }
]

/** 将布尔查询或正则编译为行匹配函数 */
export function compileLogQuery(
  query: string,
  isRegex: boolean,
  caseSensitive: boolean
): { ok: true; match: (line: string) => boolean } | { ok: false; error: string } {
  const q = query.trim()
  if (!q) return { ok: true, match: () => true }

  if (isRegex) {
    try {
      const re = new RegExp(q, caseSensitive ? '' : 'i')
      return { ok: true, match: (line) => re.test(line) }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  // Klogg 风格布尔表达式解析：支持 OR / || 分支，每个分支内支持 AND / && 与 NOT / ! 取反及引号短语
  const orBranches = splitOutsideQuotes(q, /\s+(?:OR|\|\|)\s+/i)
  const compiledBranches: Array<Array<{ negated: boolean; needle: string }>> = []

  for (const branch of orBranches) {
    const trimmed = branch.trim()
    if (!trimmed) continue
    const tokens = tokenizeAndBranch(trimmed)
    const terms: Array<{ negated: boolean; needle: string }> = []
    let nextNeg = false
    for (const tok of tokens) {
      const upper = tok.toUpperCase()
      if (upper === 'AND' || tok === '&&') continue
      if (upper === 'NOT' || tok === '!') {
        nextNeg = !nextNeg
        continue
      }
      let raw = tok
      let neg = nextNeg
      nextNeg = false
      if (!raw.startsWith('"') && raw.startsWith('!') && raw.length > 1) {
        neg = !neg
        raw = raw.slice(1)
      }
      if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
        raw = raw.slice(1, -1)
      }
      if (!raw) continue
      terms.push({ negated: neg, needle: caseSensitive ? raw : raw.toLowerCase() })
    }
    if (terms.length > 0) compiledBranches.push(terms)
  }

  if (compiledBranches.length === 0) return { ok: true, match: () => true }

  return {
    ok: true,
    match: (line: string) => {
      const hay = caseSensitive ? line : line.toLowerCase()
      return compiledBranches.some((terms) =>
        terms.every((t) => {
          const hit = hay.includes(t.needle)
          return t.negated ? !hit : hit
        })
      )
    }
  }
}

function splitOutsideQuotes(input: string, sep: RegExp): string[] {
  const parts: string[] = []
  let inQuote = false
  let cur = ''
  const tokens = input.split(/(")/)
  for (const seg of tokens) {
    if (seg === '"') {
      inQuote = !inQuote
      cur += seg
    } else if (inQuote) {
      cur += seg
    } else {
      const subs = seg.split(sep)
      if (subs.length === 1) {
        cur += subs[0]
      } else {
        parts.push(cur + subs[0])
        for (let i = 1; i < subs.length - 1; i += 1) parts.push(subs[i])
        cur = subs[subs.length - 1]
      }
    }
  }
  parts.push(cur)
  return parts
}

function tokenizeAndBranch(branch: string): string[] {
  const out: string[] = []
  const re = /!"[^"]*"|"[^"]*"|\S+/g
  let m: RegExpExecArray | null
  while ((m = re.exec(branch)) !== null) {
    out.push(m[0])
  }
  return out
}

/**
 * 提取日志行中的时间戳（返回毫秒数值，便于计算两行间耗时差 Δt）：
 * 1. ISO / 日期时间：2026-11-29 12:34:56.789 或 2026-11-29T12:34:56.789
 * 2. 时分秒毫秒：[12:34:56.789] 或 12:34:56.789（DevKit 串口/SSH 日志默认格式）
 * 3. Linux dmesg 相对秒：[   12.345678]
 */
export function extractTimestampMs(line: string): number | null {
  const iso = line.match(/(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?/)
  if (iso) {
    const [, y, mo, d, h, mi, s, frac = '0'] = iso
    const ms = Number(frac.slice(0, 3).padEnd(3, '0')) + Number(frac.slice(3, 6).padEnd(3, '0')) / 1000
    const base = Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s))
    return base + ms
  }

  const hms = line.match(/(?:^|[\[\s])(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?(?:[\]\s]|$)/)
  if (hms) {
    const [, h, mi, s, frac = '0'] = hms
    const ms = Number(frac.slice(0, 3).padEnd(3, '0')) + Number(frac.slice(3, 6).padEnd(3, '0')) / 1000
    return ((Number(h) * 60 + Number(mi)) * 60 + Number(s)) * 1000 + ms
  }

  const dmesg = line.match(/\[\s*(\d+\.\d{1,6})\s*\]/)
  if (dmesg) {
    return Number(dmesg[1]) * 1000
  }

  return null
}

/** 格式化两个时间戳之间的耗时差 */
export function formatDurationMs(deltaMs: number): string {
  const sign = deltaMs < 0 ? '-' : '+'
  const abs = Math.abs(deltaMs)
  if (abs < 1) return `${sign}${Math.round(abs * 1000)} µs`
  if (abs < 1000) return `${sign}${Number(abs.toFixed(2))} ms`
  if (abs < 60_000) return `${sign}${(abs / 1000).toFixed(3)} s`
  const mins = Math.floor(abs / 60_000)
  const secs = ((abs % 60_000) / 1000).toFixed(2)
  return `${sign}${mins}m ${secs}s`
}

/** 为单行匹配第一条命中的高亮规则（用于行级配色） */
export function matchRowHighlight(line: string, rules: HighlightRule[]): HighlightRule | null {
  for (const r of rules) {
    if (!r.enabled || !r.pattern.trim()) continue
    try {
      if (r.isRegex) {
        if (new RegExp(r.pattern, 'i').test(line)) return r
      } else if (line.toLowerCase().includes(r.pattern.toLowerCase())) {
        return r
      }
    } catch {
      /* 忽略非法正则 */
    }
  }
  return null
}
