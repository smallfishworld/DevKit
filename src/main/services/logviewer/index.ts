/**
 * 超大日志流式索引与检索服务（多实例：panelId -> IndexedLogSession）
 * - 使用 256 KiB 分块流式扫描，按每 64 行稀疏记录字节偏移（1GB / 千万行日志仅占 ~1.2MB 索引内存）
 * - 完整支持 UTF-8 / GBK / GB18030 / Latin-1 单字节换行及 UTF-16 LE / UTF-16 BE 2 字节对齐换行扫描
 * - 兼容 \r\n 与嵌入式设备常见的 \r\r\n 行尾（循环剥离全部尾随 \r）
 * - 支持任意行区间 O(1) 随机定位、过滤命中行批量按需读取、布尔/正则流式过滤、tail -f 增量追踪、筛选导出
 */
import { promises as fs } from 'node:fs'
import { basename, join } from 'node:path'
import { app, dialog } from 'electron'
import iconv from 'iconv-lite'
import type { ToolService } from '../../ipc'
import { emitToolEvent } from '../../ipc'
import { mainText } from '../../app-locale'
import type {
  LogBatchReq,
  LogFilterReq,
  LogFilterRes,
  LogLineItem,
  LogOpenReq,
  LogOpenRes,
  LogRecentItem,
  LogSliceReq,
  LogSliceRes
} from '../../../shared/logviewer'
import { compileLogQuery } from '../../../shared/logviewer'

/** 每隔多少行记录一次字节偏移（平衡随机访问延迟与索引内存占用） */
const INDEX_STRIDE = 64
const SCAN_CHUNK = 256 * 1024
const FILTER_CHUNK = 512 * 1024
const DEFAULT_MAX_MATCHES = 200_000

export class IndexedLogFile {
  readonly path: string
  readonly encoding: string
  private readonly utf16Mode: 'none' | 'le' | 'be'
  /** checkpoints[k] = 第 (k * INDEX_STRIDE) 行（0-based）的起始字节偏移 */
  private checkpoints: number[] = [0]
  private lineCount = 0
  private indexedBytes = 0
  private trailingNewline = true

  constructor(filePath: string, encoding: string) {
    this.path = filePath
    this.encoding = encoding
    this.utf16Mode = encoding === 'utf16le' ? 'le' : encoding === 'utf16be' ? 'be' : 'none'
  }

  get totalLines(): number {
    return this.lineCount
  }

  get size(): number {
    return this.indexedBytes
  }

  /** 判断 buf 在 2 字节对齐位置 i 是否为 UTF-16 换行（\n） */
  private isUtf16Lf(buf: Buffer, i: number): boolean {
    return this.utf16Mode === 'le'
      ? buf[i] === 0x0a && buf[i + 1] === 0x00
      : buf[i] === 0x00 && buf[i + 1] === 0x0a
  }

  /** 判断 buf 在 2 字节对齐位置 i 是否为 UTF-16 回车（\r） */
  private isUtf16Cr(buf: Buffer, i: number): boolean {
    return this.utf16Mode === 'le'
      ? buf[i] === 0x0d && buf[i + 1] === 0x00
      : buf[i] === 0x00 && buf[i + 1] === 0x0d
  }

  /** 剥离行尾全部 \r（兼容 \r\n 及嵌入式常见的 \r\r\n） */
  private stripTrailingCrEnd(buf: Buffer, start: number, end: number): number {
    let e = end
    if (this.utf16Mode === 'none') {
      while (e > start && buf[e - 1] === 0x0d) e -= 1
    } else {
      while (e - 2 >= start && this.isUtf16Cr(buf, e - 2)) e -= 2
    }
    return e
  }

  /** 从当前 indexedBytes 增量索引至文件末尾（支持初次全量索引与 tail -f 增量追加） */
  async indexToEnd(): Promise<{ size: number; totalLines: number; mtimeMs: number; appended: boolean }> {
    const st = await fs.stat(this.path)
    if (!st.isFile()) throw new Error('目标不是普通文件')

    // 若文件被截断/轮转，重置索引重扫
    if (st.size < this.indexedBytes) {
      this.checkpoints = [0]
      this.lineCount = 0
      this.indexedBytes = 0
      this.trailingNewline = true
    }

    if (st.size === this.indexedBytes) {
      return { size: st.size, totalLines: this.lineCount, mtimeMs: st.mtimeMs, appended: false }
    }

    const prevLines = this.lineCount
    const fd = await fs.open(this.path, 'r')
    try {
      const buf = Buffer.allocUnsafe(SCAN_CHUNK)
      let pos = this.indexedBytes
      let linesCompleted = this.trailingNewline ? this.lineCount : Math.max(0, this.lineCount - 1)
      let endedWithLf = true

      // UTF-16 按偶数长度对齐扫描，避免半个 code unit 跨块
      const step = this.utf16Mode === 'none' ? 1 : 2
      const targetSize = step === 2 ? st.size - (st.size % 2) : st.size

      while (pos < targetSize) {
        let want = Math.min(SCAN_CHUNK, targetSize - pos)
        if (step === 2) want -= want % 2
        if (want <= 0) break
        const { bytesRead } = await fd.read(buf, 0, want, pos)
        if (bytesRead <= 0) break
        const usable = step === 2 ? bytesRead - (bytesRead % 2) : bytesRead

        if (step === 1) {
          for (let i = 0; i < usable; i += 1) {
            if (buf[i] === 0x0a) {
              linesCompleted += 1
              if (linesCompleted % INDEX_STRIDE === 0) {
                this.checkpoints.push(pos + i + 1)
              }
            }
          }
          endedWithLf = buf[usable - 1] === 0x0a
        } else {
          for (let i = 0; i < usable; i += 2) {
            if (this.isUtf16Lf(buf, i)) {
              linesCompleted += 1
              if (linesCompleted % INDEX_STRIDE === 0) {
                this.checkpoints.push(pos + i + 2)
              }
            }
          }
          endedWithLf = usable >= 2 && this.isUtf16Lf(buf, usable - 2)
        }
        pos += usable
        await new Promise((r) => setImmediate(r))
      }

      this.indexedBytes = pos
      this.trailingNewline = pos === 0 || endedWithLf
      this.lineCount = pos === 0 ? 0 : this.trailingNewline ? linesCompleted : linesCompleted + 1
      return {
        size: st.size,
        totalLines: this.lineCount,
        mtimeMs: st.mtimeMs,
        appended: this.lineCount !== prevLines || pos > 0
      }
    } finally {
      await fd.close().catch(() => {})
    }
  }

  /** 读取 [startLine, startLine + count) 区间（1-based） */
  async readRange(startLine: number, count: number): Promise<LogLineItem[]> {
    if (this.lineCount === 0 || count <= 0) return []
    const clampedStart = Math.max(1, Math.min(startLine, this.lineCount))
    const endLine = Math.min(this.lineCount, clampedStart + count - 1)
    const cpIdx = Math.floor((clampedStart - 1) / INDEX_STRIDE)
    const startByte = this.checkpoints[cpIdx] ?? 0
    const endCpIdx = Math.floor(endLine / INDEX_STRIDE) + 1
    const endByte =
      endCpIdx < this.checkpoints.length ? this.checkpoints[endCpIdx] : this.indexedBytes

    const readLen = Math.max(0, endByte - startByte)
    if (readLen === 0) return []

    const fd = await fs.open(this.path, 'r')
    try {
      const buf = Buffer.allocUnsafe(readLen)
      let filled = 0
      while (filled < readLen) {
        const { bytesRead } = await fd.read(buf, filled, readLen - filled, startByte + filled)
        if (bytesRead <= 0) break
        filled += bytesRead
      }
      const chunk = buf.subarray(0, filled)
      const baseLineNo = cpIdx * INDEX_STRIDE + 1
      return this.decodeLinesFromBuffer(chunk, baseLineNo, clampedStart, endLine)
    } finally {
      await fd.close().catch(() => {})
    }
  }

  /** 按需批量读取指定 1-based 行号集合（用于过滤结果窗口虚拟滚动） */
  async readBatch(lineNos: number[]): Promise<LogLineItem[]> {
    if (!lineNos.length || this.lineCount === 0) return []
    const byBlock = new Map<number, number[]>()
    for (const no of lineNos) {
      if (no < 1 || no > this.lineCount) continue
      const cp = Math.floor((no - 1) / INDEX_STRIDE)
      const list = byBlock.get(cp) ?? []
      list.push(no)
      byBlock.set(cp, list)
    }

    const lineMap = new Map<number, string>()
    const fd = await fs.open(this.path, 'r')
    try {
      for (const [cpIdx, nos] of byBlock) {
        const startByte = this.checkpoints[cpIdx] ?? 0
        const endByte =
          cpIdx + 1 < this.checkpoints.length ? this.checkpoints[cpIdx + 1] : this.indexedBytes
        const len = Math.max(0, endByte - startByte)
        if (len === 0) continue
        const buf = Buffer.allocUnsafe(len)
        let filled = 0
        while (filled < len) {
          const { bytesRead } = await fd.read(buf, filled, len - filled, startByte + filled)
          if (bytesRead <= 0) break
          filled += bytesRead
        }
        const minNo = Math.min(...nos)
        const maxNo = Math.max(...nos)
        const decoded = this.decodeLinesFromBuffer(
          buf.subarray(0, filled),
          cpIdx * INDEX_STRIDE + 1,
          minNo,
          maxNo
        )
        for (const item of decoded) lineMap.set(item.lineNo, item.text)
      }
    } finally {
      await fd.close().catch(() => {})
    }

    return lineNos
      .filter((no) => lineMap.has(no))
      .map((lineNo) => ({ lineNo, text: lineMap.get(lineNo) ?? '' }))
  }

  /** 流式全文件过滤，返回命中行号列表 */
  async filter(req: LogFilterReq): Promise<LogFilterRes> {
    const t0 = Date.now()
    const compiled = compileLogQuery(req.query, req.isRegex, req.caseSensitive)
    if (!compiled.ok) {
      return { ok: false, matches: [], truncated: false, elapsedMs: 0, error: compiled.error }
    }
    const maxMatches = req.maxMatches ?? DEFAULT_MAX_MATCHES
    const matches: number[] = []
    let truncated = false
    const step = this.utf16Mode === 'none' ? 1 : 2

    const fd = await fs.open(this.path, 'r')
    try {
      const buf = Buffer.allocUnsafe(FILTER_CHUNK)
      let pos = 0
      let lineNo = 1
      let leftover: Buffer = Buffer.alloc(0)

      while (pos < this.indexedBytes) {
        let want = Math.min(FILTER_CHUNK, this.indexedBytes - pos)
        if (step === 2) want -= want % 2
        if (want <= 0) break
        const { bytesRead } = await fd.read(buf, 0, want, pos)
        if (bytesRead <= 0) break
        const usable = step === 2 ? bytesRead - (bytesRead % 2) : bytesRead
        pos += usable

        const combined = leftover.length
          ? Buffer.concat([leftover, buf.subarray(0, usable)])
          : buf.subarray(0, usable)
        let lineStart = 0

        if (step === 1) {
          for (let i = 0; i < combined.length; i += 1) {
            if (combined[i] === 0x0a) {
              const lineEnd = this.stripTrailingCrEnd(combined, lineStart, i)
              const text = this.decodeSlice(combined.subarray(lineStart, lineEnd), lineNo === 1)
              if (compiled.match(text)) {
                if (matches.length < maxMatches) matches.push(lineNo)
                else {
                  truncated = true
                  break
                }
              }
              lineNo += 1
              lineStart = i + 1
            }
          }
        } else {
          const limit = combined.length - (combined.length % 2)
          for (let i = 0; i < limit; i += 2) {
            if (this.isUtf16Lf(combined, i)) {
              const lineEnd = this.stripTrailingCrEnd(combined, lineStart, i)
              const text = this.decodeSlice(combined.subarray(lineStart, lineEnd), lineNo === 1)
              if (compiled.match(text)) {
                if (matches.length < maxMatches) matches.push(lineNo)
                else {
                  truncated = true
                  break
                }
              }
              lineNo += 1
              lineStart = i + 2
            }
          }
        }

        if (truncated) break
        leftover = lineStart < combined.length ? Buffer.from(combined.subarray(lineStart)) : Buffer.alloc(0)
        await new Promise((r) => setImmediate(r))
      }

      if (!truncated && leftover.length > 0) {
        const lineEnd = this.stripTrailingCrEnd(leftover, 0, leftover.length)
        const text = this.decodeSlice(leftover.subarray(0, lineEnd), lineNo === 1)
        if (compiled.match(text)) {
          if (matches.length < maxMatches) matches.push(lineNo)
          else truncated = true
        }
      }
    } finally {
      await fd.close().catch(() => {})
    }

    return { ok: true, matches, truncated, elapsedMs: Date.now() - t0 }
  }

  private decodeSlice(buf: Buffer, stripBom = false): string {
    if (buf.length === 0) return ''
    let text = this.encoding === 'utf8' ? buf.toString('utf8') : iconv.decode(buf, this.encoding)
    if (stripBom && text.charCodeAt(0) === 0xfeff) text = text.slice(1)
    return text
  }

  private decodeLinesFromBuffer(
    buf: Buffer,
    baseLineNo: number,
    wantStart: number,
    wantEnd: number
  ): LogLineItem[] {
    const out: LogLineItem[] = []
    let lineNo = baseLineNo
    let start = 0

    if (this.utf16Mode === 'none') {
      for (let i = 0; i < buf.length; i += 1) {
        if (buf[i] === 0x0a) {
          if (lineNo >= wantStart && lineNo <= wantEnd) {
            const end = this.stripTrailingCrEnd(buf, start, i)
            out.push({ lineNo, text: this.decodeSlice(buf.subarray(start, end), lineNo === 1) })
          }
          lineNo += 1
          start = i + 1
          if (lineNo > wantEnd) return out
        }
      }
    } else {
      const limit = buf.length - (buf.length % 2)
      for (let i = 0; i < limit; i += 2) {
        if (this.isUtf16Lf(buf, i)) {
          if (lineNo >= wantStart && lineNo <= wantEnd) {
            const end = this.stripTrailingCrEnd(buf, start, i)
            out.push({ lineNo, text: this.decodeSlice(buf.subarray(start, end), lineNo === 1) })
          }
          lineNo += 1
          start = i + 2
          if (lineNo > wantEnd) return out
        }
      }
    }

    if (start < buf.length && lineNo >= wantStart && lineNo <= wantEnd) {
      const end = this.stripTrailingCrEnd(buf, start, buf.length)
      out.push({ lineNo, text: this.decodeSlice(buf.subarray(start, end), lineNo === 1) })
    }
    return out
  }
}

interface LogSession {
  file: IndexedLogFile
  watchTimer: NodeJS.Timeout | null
}

class LogViewerService implements ToolService {
  private sessions = new Map<string, LogSession>()

  invoke(panelId: string, action: string, payload: unknown): Promise<unknown> | unknown {
    switch (action) {
      case 'pick':
        return this.pickFile()
      case 'recent':
        return this.listRecentLogs()
      case 'open':
        return this.openFile(panelId, payload as LogOpenReq)
      case 'slice':
        return this.readSlice(panelId, payload as LogSliceReq)
      case 'batch':
        return this.readBatch(panelId, payload as LogBatchReq)
      case 'filter':
        return this.filterFile(panelId, payload as LogFilterReq)
      case 'watch':
        return this.setWatch(panelId, Boolean((payload as { enabled?: boolean })?.enabled))
      case 'export':
        return this.exportLines(panelId, payload as { lineNos: number[] })
      default:
        throw new Error(`logviewer 服务未知操作: ${action}`)
    }
  }

  dispose(panelId: string): void {
    if (panelId === '*') {
      for (const s of this.sessions.values()) {
        if (s.watchTimer) clearInterval(s.watchTimer)
      }
      this.sessions.clear()
      return
    }
    const s = this.sessions.get(panelId)
    if (s?.watchTimer) clearInterval(s.watchTimer)
    this.sessions.delete(panelId)
  }

  private async pickFile(): Promise<{ ok: boolean; path?: string }> {
    const { canceled, filePaths } = await dialog.showOpenDialog({
      title: mainText('openHistoryLog'),
      properties: ['openFile'],
      filters: [
        { name: mainText('logFiles'), extensions: ['log', 'txt', 'out', 'csv'] },
        { name: mainText('allFiles'), extensions: ['*'] }
      ]
    })
    if (canceled || !filePaths[0]) return { ok: false }
    return { ok: true, path: filePaths[0] }
  }

  private async listRecentLogs(): Promise<LogRecentItem[]> {
    const userData = app.getPath('userData')
    const dirs: Array<{ dir: string; source: 'serial' | 'ssh' }> = [
      { dir: join(userData, 'serial-logs'), source: 'serial' },
      { dir: join(userData, 'ssh-logs'), source: 'ssh' }
    ]
    const items: LogRecentItem[] = []
    for (const { dir, source } of dirs) {
      try {
        const names = await fs.readdir(dir)
        for (const name of names) {
          const full = join(dir, name)
          try {
            const st = await fs.stat(full)
            if (st.isFile()) {
              items.push({ path: full, name, source, size: st.size, mtimeMs: st.mtimeMs })
            }
          } catch {
            /* skip */
          }
        }
      } catch {
        /* dir not created yet */
      }
    }
    items.sort((a, b) => b.mtimeMs - a.mtimeMs)
    return items.slice(0, 30)
  }

  private async openFile(panelId: string, req: LogOpenReq): Promise<LogOpenRes> {
    this.dispose(panelId)
    try {
      const enc = req.encoding && req.encoding !== 'auto' ? req.encoding : 'utf8'
      const file = new IndexedLogFile(req.path, enc)
      const info = await file.indexToEnd()
      this.sessions.set(panelId, { file, watchTimer: null })
      return {
        ok: true,
        path: req.path,
        size: info.size,
        totalLines: info.totalLines,
        encoding: enc,
        mtimeMs: info.mtimeMs
      }
    } catch (err) {
      return {
        ok: false,
        path: req.path,
        size: 0,
        totalLines: 0,
        encoding: 'utf8',
        mtimeMs: 0,
        error: err instanceof Error ? err.message : String(err)
      }
    }
  }

  private async readSlice(panelId: string, req: LogSliceReq): Promise<LogSliceRes> {
    const s = this.sessions.get(panelId)
    if (!s) return { ok: false, lines: [], totalLines: 0, error: '未打开日志文件' }
    try {
      const lines = await s.file.readRange(req.startLine, req.count)
      return { ok: true, lines, totalLines: s.file.totalLines }
    } catch (err) {
      return { ok: false, lines: [], totalLines: s.file.totalLines, error: err instanceof Error ? err.message : String(err) }
    }
  }

  private async readBatch(panelId: string, req: LogBatchReq): Promise<LogSliceRes> {
    const s = this.sessions.get(panelId)
    if (!s) return { ok: false, lines: [], totalLines: 0, error: '未打开日志文件' }
    try {
      const lines = await s.file.readBatch(req.lineNos)
      return { ok: true, lines, totalLines: s.file.totalLines }
    } catch (err) {
      return { ok: false, lines: [], totalLines: s.file.totalLines, error: err instanceof Error ? err.message : String(err) }
    }
  }

  private async filterFile(panelId: string, req: LogFilterReq): Promise<LogFilterRes> {
    const s = this.sessions.get(panelId)
    if (!s) return { ok: false, matches: [], truncated: false, elapsedMs: 0, error: '未打开日志文件' }
    return s.file.filter(req)
  }

  private setWatch(panelId: string, enabled: boolean): { ok: boolean } {
    const s = this.sessions.get(panelId)
    if (!s) return { ok: false }
    if (s.watchTimer) {
      clearInterval(s.watchTimer)
      s.watchTimer = null
    }
    if (enabled) {
      let busy = false
      s.watchTimer = setInterval(() => {
        if (busy) return
        busy = true
        void s.file
          .indexToEnd()
          .then((info) => {
            if (info.appended) {
              emitToolEvent('logviewer', panelId, 'appended', {
                totalLines: info.totalLines,
                size: info.size,
                mtimeMs: info.mtimeMs
              })
            }
          })
          .catch(() => {})
          .finally(() => {
            busy = false
          })
      }, 600)
    }
    return { ok: true }
  }

  private async exportLines(panelId: string, req: { lineNos: number[] }): Promise<{ ok: boolean; path?: string; error?: string }> {
    const s = this.sessions.get(panelId)
    if (!s) return { ok: false, error: '未打开日志文件' }
    const defaultName = `${basename(s.file.path)}.filtered.log`
    const { canceled, filePath } = await dialog.showSaveDialog({
      title: mainText('saveSessionLog'),
      defaultPath: defaultName
    })
    if (canceled || !filePath) return { ok: false }
    try {
      const fd = await fs.open(filePath, 'w')
      try {
        for (let i = 0; i < req.lineNos.length; i += 2000) {
          const slice = req.lineNos.slice(i, i + 2000)
          const lines = await s.file.readBatch(slice)
          const chunk = lines.map((l) => l.text).join('\n') + (lines.length ? '\n' : '')
          await fd.write(chunk, undefined, 'utf8')
        }
      } finally {
        await fd.close()
      }
      return { ok: true, path: filePath }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }
}

export const logViewerService = new LogViewerService()
