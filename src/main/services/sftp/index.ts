/**
 * SFTP 双栏文件管理服务（多实例：panelId -> SftpSession）
 * - 复用 ssh2 依赖与已保存的 SSH 预设（configStore 'ssh' 节 + safeStorage 解密）
 * - 提供本地目录浏览/新建/重命名/删除 + 远端 SFTP 浏览/新建/重命名/递归删除/chmod
 * - 支持文件与目录递归上传/下载（含符号链接跟随与环检测、断线立即终止并清理半截文件、实时进度推送）
 */
import { Client, type SFTPWrapper } from 'ssh2'
import { randomUUID } from 'node:crypto'
import { promises as fs, createReadStream, createWriteStream } from 'node:fs'
import { homedir } from 'node:os'
import * as path from 'node:path'
import { dialog, safeStorage } from 'electron'
import type { ToolService } from '../../ipc'
import { emitToolEvent } from '../../ipc'
import { mainText } from '../../app-locale'
import { DEFAULT_SSH_CONFIG, type SshConfig, type SshParams } from '../../../shared/ssh'
import { getSection } from '../macro/configStore'
import { decodeSshConfigFromStorage } from '../ssh/secret'
import {
  formatPermissions,
  posixDirname,
  posixJoin,
  type SftpConnectReq,
  type SftpConnectRes,
  type SftpEntry,
  type SftpListRes,
  type SftpTransferItem
} from '../../../shared/sftp'

interface SftpSession {
  client: Client
  sftp: SFTPWrapper
  params: SshParams
}

const S_IFMT = 0o170000
const S_IFDIR = 0o040000
const S_IFLNK = 0o120000

/** 校验单段目录/文件名，拒绝空串、`.`、`..` 及路径分隔符 */
function isValidEntryName(name: string): boolean {
  const n = name.trim()
  if (!n || n === '.' || n === '..') return false
  return !n.includes('/') && !n.includes('\\') && !n.includes('\0')
}

class SftpService implements ToolService {
  private sessions = new Map<string, SftpSession>()

  invoke(panelId: string, action: string, payload: unknown): Promise<unknown> | unknown {
    switch (action) {
      case 'presets':
        return this.loadSshPresets()
      case 'pickKey':
        return this.pickPrivateKey()
      case 'local:home':
        return { ok: true, dir: homedir() }
      case 'local:pickDir':
        return this.pickLocalDir()
      case 'local:list':
        return this.listLocal((payload as { dir: string }).dir)
      case 'local:mkdir':
        return this.mkdirLocal(payload as { dir: string; name: string })
      case 'local:rename':
        return this.renameLocal(payload as { oldPath: string; newName: string })
      case 'local:delete':
        return this.deleteLocal((payload as { targetPath: string }).targetPath)
      case 'connect':
        return this.connect(panelId, payload as SftpConnectReq)
      case 'disconnect':
        this.dispose(panelId)
        return { ok: true }
      case 'remote:list':
        return this.listRemote(panelId, (payload as { dir: string }).dir)
      case 'remote:mkdir':
        return this.mkdirRemote(panelId, payload as { dir: string; name: string })
      case 'remote:rename':
        return this.renameRemote(panelId, payload as { oldPath: string; newName: string })
      case 'remote:delete':
        return this.deleteRemote(panelId, payload as { targetPath: string; isDir: boolean })
      case 'remote:chmod':
        return this.chmodRemote(panelId, payload as { targetPath: string; mode: number })
      case 'transfer:upload':
        return this.upload(panelId, payload as { localPath: string; remoteDir: string })
      case 'transfer:download':
        return this.download(panelId, payload as { remotePath: string; localDir: string; isDir: boolean })
      default:
        throw new Error(`sftp 服务未知操作: ${action}`)
    }
  }

  dispose(panelId: string): void {
    if (panelId === '*') {
      for (const id of [...this.sessions.keys()]) this.dispose(id)
      return
    }
    const s = this.sessions.get(panelId)
    if (!s) return
    this.sessions.delete(panelId)
    try {
      s.sftp.end()
    } catch {
      /* ignore */
    }
    try {
      s.client.end()
    } catch {
      /* ignore */
    }
  }

  private async loadSshPresets(): Promise<SshConfig> {
    const raw = await getSection<unknown>('ssh', DEFAULT_SSH_CONFIG)
    return decodeSshConfigFromStorage(raw, safeStorage)
  }

  private async pickPrivateKey(): Promise<{ ok: boolean; path?: string }> {
    const { canceled, filePaths } = await dialog.showOpenDialog({
      title: mainText('selectPrivateKey'),
      properties: ['openFile']
    })
    if (canceled || !filePaths[0]) return { ok: false }
    return { ok: true, path: filePaths[0] }
  }

  private async pickLocalDir(): Promise<{ ok: boolean; path?: string }> {
    const { canceled, filePaths } = await dialog.showOpenDialog({
      title: mainText('selectCompareDirectory'),
      properties: ['openDirectory']
    })
    if (canceled || !filePaths[0]) return { ok: false }
    return { ok: true, path: filePaths[0] }
  }

  // ---------- 本地文件系统操作 ----------
  private async listLocal(dir: string): Promise<SftpListRes> {
    try {
      const resolved = path.resolve(dir || homedir())
      const dirents = await fs.readdir(resolved, { withFileTypes: true })
      const entries: SftpEntry[] = []
      for (const d of dirents) {
        const full = path.join(resolved, d.name)
        try {
          const st = await fs.stat(full)
          entries.push({
            name: d.name,
            path: full,
            isDir: st.isDirectory(),
            isSymlink: d.isSymbolicLink(),
            size: st.isDirectory() ? 0 : st.size,
            mtimeMs: st.mtimeMs,
            mode: st.mode & 0o777,
            permissions: formatPermissions(st.mode)
          })
        } catch {
          // 断链符号链接回退 lstat，与远端行为一致（保留可见性）
          try {
            const lst = await fs.lstat(full)
            entries.push({
              name: d.name,
              path: full,
              isDir: false,
              isSymlink: lst.isSymbolicLink(),
              size: lst.size,
              mtimeMs: lst.mtimeMs,
              mode: lst.mode & 0o777,
              permissions: formatPermissions(lst.mode)
            })
          } catch {
            /* 无权限跳过 */
          }
        }
      }
      return { ok: true, dir: resolved, entries }
    } catch (err) {
      return { ok: false, dir, entries: [], error: err instanceof Error ? err.message : String(err) }
    }
  }

  private async mkdirLocal(req: { dir: string; name: string }): Promise<{ ok: boolean; error?: string }> {
    if (!isValidEntryName(req.name)) return { ok: false, error: '非法名称' }
    try {
      const target = path.join(req.dir, req.name.trim())
      await fs.mkdir(target, { recursive: true })
      return { ok: true }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  private async renameLocal(req: { oldPath: string; newName: string }): Promise<{ ok: boolean; error?: string }> {
    if (!isValidEntryName(req.newName)) return { ok: false, error: '非法名称' }
    try {
      const dst = path.join(path.dirname(req.oldPath), req.newName.trim())
      // 防止静默覆盖已存在的不同目标（与 OpenSSH remote:rename 语义一致）
      const sameIgnoreCase =
        path.resolve(req.oldPath).toLowerCase() === path.resolve(dst).toLowerCase()
      if (!sameIgnoreCase) {
        const exists = await fs.lstat(dst).then(
          () => true,
          () => false
        )
        if (exists) return { ok: false, error: '目标名称已存在' }
      }
      await fs.rename(req.oldPath, dst)
      return { ok: true }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  private async deleteLocal(targetPath: string): Promise<{ ok: boolean; error?: string }> {
    try {
      await fs.lstat(targetPath)
      await fs.rm(targetPath, { recursive: true, force: false })
      return { ok: true }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  // ---------- 远端 SFTP 连接与操作 ----------
  private async connect(panelId: string, req: SftpConnectReq): Promise<SftpConnectRes> {
    const p = req.params
    if (!p.host.trim()) return { ok: false, error: mainText('sshHostRequired') }
    if (!p.username.trim()) return { ok: false, error: mainText('sshUserRequired') }

    let privateKey: Buffer | undefined
    if (p.authType === 'key') {
      if (!p.privateKeyPath.trim()) return { ok: false, error: mainText('sshKeyRequired') }
      try {
        privateKey = await fs.readFile(p.privateKeyPath.trim())
      } catch (err) {
        return { ok: false, error: mainText('sshKeyReadFailed', { error: err instanceof Error ? err.message : String(err) }) }
      }
    }

    // 参数与私钥读取均校验通过后再释放旧会话
    this.dispose(panelId)

    return new Promise<SftpConnectRes>((resolve) => {
      const client = new Client()
      let settled = false
      const done = (res: SftpConnectRes): void => {
        if (settled) return
        settled = true
        resolve(res)
      }

      client.on('ready', () => {
        client.sftp((err, sftp) => {
          if (err) {
            client.end()
            done({ ok: false, error: err.message })
            return
          }
          this.sessions.set(panelId, { client, sftp, params: p })
          sftp.realpath('.', (rpErr, absPath) => {
            done({ ok: true, homeDir: rpErr || !absPath ? '/' : absPath })
          })
        })
      })

      client.on('error', (err) => {
        if (this.sessions.get(panelId)?.client === client) {
          this.dispose(panelId)
          emitToolEvent('sftp', panelId, 'disconnected', { error: err.message })
        }
        done({ ok: false, error: err.message })
      })

      client.on('close', () => {
        if (this.sessions.get(panelId)?.client === client) {
          this.sessions.delete(panelId)
          emitToolEvent('sftp', panelId, 'disconnected', {})
        }
        done({ ok: false, error: mainText('sshClosed') })
      })

      client.on('keyboard-interactive', (_name, _instr, _lang, prompts, finish) => {
        finish(prompts.map(() => p.password))
      })

      // 捕获 ssh2.connect 同步抛错（如加密私钥缺少 passphrase）→ 严格遵循 { ok, error } 契约
      try {
        client.connect({
          host: p.host.trim(),
          port: Number(p.port) || 22,
          username: p.username.trim(),
          password: p.authType === 'password' ? p.password : undefined,
          privateKey,
          passphrase: p.authType === 'key' && p.passphrase ? p.passphrase : undefined,
          tryKeyboard: p.authType === 'password',
          readyTimeout: 15000
        })
      } catch (err) {
        try {
          client.end()
        } catch {
          /* ignore */
        }
        done({ ok: false, error: err instanceof Error ? err.message : String(err) })
      }
    })
  }

  private getSession(panelId: string): SftpSession {
    const s = this.sessions.get(panelId)
    if (!s) throw new Error('SFTP 未连接')
    return s
  }

  private async listRemote(panelId: string, dir: string): Promise<SftpListRes> {
    const targetDir = dir || '/'
    try {
      const { sftp } = this.getSession(panelId)
      const list = await new Promise<SftpEntry[]>((resolve, reject) => {
        sftp.readdir(targetDir, (err, items) => {
          if (err) return reject(err)
          const out: SftpEntry[] = items.map((it) => {
            const mode = it.attrs.mode ?? 0
            const fmt = mode & S_IFMT
            const isDir = fmt === S_IFDIR || (it.longname?.startsWith('d') ?? false)
            const isSymlink = fmt === S_IFLNK || (it.longname?.startsWith('l') ?? false)
            return {
              name: it.filename,
              path: posixJoin(targetDir, it.filename),
              isDir,
              isSymlink,
              size: isDir ? 0 : it.attrs.size ?? 0,
              mtimeMs: (it.attrs.mtime ?? 0) * 1000,
              mode: mode & 0o777,
              permissions: formatPermissions(mode)
            }
          })
          resolve(out)
        })
      })
      return { ok: true, dir: targetDir, entries: list }
    } catch (err) {
      return { ok: false, dir: targetDir, entries: [], error: err instanceof Error ? err.message : String(err) }
    }
  }

  private async mkdirRemote(panelId: string, req: { dir: string; name: string }): Promise<{ ok: boolean; error?: string }> {
    if (!isValidEntryName(req.name)) return { ok: false, error: '非法名称' }
    try {
      const { sftp } = this.getSession(panelId)
      const target = posixJoin(req.dir, req.name.trim())
      await new Promise<void>((resolve, reject) => sftp.mkdir(target, (err) => (err ? reject(err) : resolve())))
      return { ok: true }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  private async renameRemote(panelId: string, req: { oldPath: string; newName: string }): Promise<{ ok: boolean; error?: string }> {
    if (!isValidEntryName(req.newName)) return { ok: false, error: '非法名称' }
    try {
      const { sftp } = this.getSession(panelId)
      const parent = posixDirname(req.oldPath)
      const dst = posixJoin(parent, req.newName.trim())
      await new Promise<void>((resolve, reject) => sftp.rename(req.oldPath, dst, (err) => (err ? reject(err) : resolve())))
      return { ok: true }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  private async deleteRemote(panelId: string, req: { targetPath: string; isDir: boolean }): Promise<{ ok: boolean; error?: string }> {
    try {
      const { sftp } = this.getSession(panelId)
      await this.rmRemoteRecursive(sftp, req.targetPath, req.isDir)
      return { ok: true }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  private async rmRemoteRecursive(sftp: SFTPWrapper, target: string, isDir: boolean): Promise<void> {
    if (!isDir) {
      await new Promise<void>((resolve, reject) => sftp.unlink(target, (err) => (err ? reject(err) : resolve())))
      return
    }
    const children = await new Promise<Array<{ name: string; isDir: boolean }>>((resolve, reject) => {
      sftp.readdir(target, (err, items) => {
        if (err) return reject(err)
        resolve(
          items.map((it) => ({
            name: it.filename,
            isDir: ((it.attrs.mode ?? 0) & S_IFMT) === S_IFDIR
          }))
        )
      })
    })
    for (const ch of children) {
      await this.rmRemoteRecursive(sftp, posixJoin(target, ch.name), ch.isDir)
    }
    await new Promise<void>((resolve, reject) => sftp.rmdir(target, (err) => (err ? reject(err) : resolve())))
  }

  private async chmodRemote(panelId: string, req: { targetPath: string; mode: number }): Promise<{ ok: boolean; error?: string }> {
    try {
      const { sftp } = this.getSession(panelId)
      await new Promise<void>((resolve, reject) => sftp.chmod(req.targetPath, req.mode, (err) => (err ? reject(err) : resolve())))
      return { ok: true }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  // ---------- 上传 / 下载（支持符号链接跟随 + 断线感知 + 残缺文件清理） ----------
  private async ensureRemoteDir(sftp: SFTPWrapper, remoteDir: string): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      sftp.mkdir(remoteDir, (err) => {
        if (!err) return resolve()
        // 仅当目标已存在且确实是目录时忽略 mkdir 报错，其他权限/断线错误如实抛出
        sftp.stat(remoteDir, (stErr, attrs) => {
          if (!stErr && ((attrs.mode ?? 0) & S_IFMT) === S_IFDIR) resolve()
          else reject(err)
        })
      })
    })
  }

  private async upload(
    panelId: string,
    req: { localPath: string; remoteDir: string }
  ): Promise<{ ok: boolean; skipped?: number; error?: string }> {
    try {
      const session = this.getSession(panelId)
      const st = await fs.stat(req.localPath)
      const name = path.basename(req.localPath)
      const remoteTarget = posixJoin(req.remoteDir, name)
      const ctx = { skipped: 0, visited: new Set<string>() }
      if (st.isDirectory()) {
        await this.uploadDirRecursive(panelId, session, req.localPath, remoteTarget, ctx)
      } else {
        await this.uploadSingleFile(panelId, session, req.localPath, remoteTarget, st.size)
      }
      return { ok: true, skipped: ctx.skipped }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  private async uploadDirRecursive(
    panelId: string,
    session: SftpSession,
    localDir: string,
    remoteDir: string,
    ctx: { skipped: number; visited: Set<string> }
  ): Promise<void> {
    const real = await fs.realpath(localDir).catch(() => localDir)
    if (ctx.visited.has(real)) {
      ctx.skipped += 1
      return
    }
    ctx.visited.add(real)
    try {
      await this.ensureRemoteDir(session.sftp, remoteDir)
      const items = await fs.readdir(localDir, { withFileTypes: true })
      for (const it of items) {
        const lFull = path.join(localDir, it.name)
        const rFull = posixJoin(remoteDir, it.name)
        let st: { isDirectory(): boolean; isFile(): boolean; size: number }
        try {
          // 使用 stat 跟随符号链接（指向文件或目录均可完整上传）
          st = await fs.stat(lFull)
        } catch {
          // 断链符号链接无法读取，计入 skipped 上报
          ctx.skipped += 1
          continue
        }
        if (st.isDirectory()) {
          await this.uploadDirRecursive(panelId, session, lFull, rFull, ctx)
        } else if (st.isFile()) {
          await this.uploadSingleFile(panelId, session, lFull, rFull, st.size)
        } else {
          ctx.skipped += 1
        }
      }
    } finally {
      ctx.visited.delete(real)
    }
  }

  private async uploadSingleFile(
    panelId: string,
    session: SftpSession,
    localPath: string,
    remotePath: string,
    totalBytes: number
  ): Promise<void> {
    const { client, sftp } = session
    const id = randomUUID()
    const item: SftpTransferItem = {
      id,
      direction: 'upload',
      name: path.basename(localPath),
      localPath,
      remotePath,
      totalBytes,
      transferredBytes: 0,
      status: 'running'
    }
    emitToolEvent('sftp', panelId, 'progress', { ...item })

    let lastEmit = 0
    await new Promise<void>((resolve, reject) => {
      let settled = false
      let rsEnded = false
      const rs = createReadStream(localPath)
      const ws = sftp.createWriteStream(remotePath)

      const cleanupListeners = (): void => {
        sftp.off('close', onDisconnect)
        sftp.off('end', onDisconnect)
        client.off('close', onDisconnect)
        client.off('error', onDisconnect)
      }

      const fail = (err: Error, tryUnlinkRemote: boolean): void => {
        if (settled) return
        settled = true
        cleanupListeners()
        rs.destroy()
        ws.destroy()
        item.status = 'error'
        item.error = err.message
        emitToolEvent('sftp', panelId, 'progress', { ...item })
        if (tryUnlinkRemote) {
          try {
            sftp.unlink(remotePath, () => {})
          } catch {
            /* 连接已断时忽略清理失败 */
          }
        }
        reject(err)
      }

      const onDisconnect = (err?: Error): void => {
        fail(err instanceof Error ? err : new Error(mainText('sshClosed')), false)
      }

      sftp.once('close', onDisconnect)
      sftp.once('end', onDisconnect)
      client.once('close', onDisconnect)
      client.once('error', onDisconnect)

      rs.on('data', (chunk: string | Buffer) => {
        item.transferredBytes += typeof chunk === 'string' ? Buffer.byteLength(chunk) : chunk.length
        const now = Date.now()
        if (now - lastEmit >= 80) {
          lastEmit = now
          emitToolEvent('sftp', panelId, 'progress', { ...item })
        }
      })
      rs.on('end', () => {
        rsEnded = true
      })
      ws.on('close', () => {
        if (settled) return
        if (!rsEnded || item.transferredBytes < totalBytes) {
          fail(new Error(mainText('sshClosed')), true)
          return
        }
        settled = true
        cleanupListeners()
        item.transferredBytes = totalBytes
        item.status = 'done'
        emitToolEvent('sftp', panelId, 'progress', { ...item })
        resolve()
      })
      rs.on('error', (err) => fail(err, true))
      ws.on('error', (err: Error) => fail(err, true))
      rs.pipe(ws)
    })
  }

  private async download(
    panelId: string,
    req: { remotePath: string; localDir: string; isDir: boolean }
  ): Promise<{ ok: boolean; skipped?: number; error?: string }> {
    try {
      const session = this.getSession(panelId)
      const name = req.remotePath.split('/').filter(Boolean).pop() || 'download'
      const localTarget = path.join(req.localDir, name)
      const ctx = { skipped: 0, visited: new Set<string>() }
      if (req.isDir) {
        await this.downloadDirRecursive(panelId, session, req.remotePath, localTarget, ctx)
      } else {
        const st = await new Promise<{ size: number }>((resolve, reject) =>
          session.sftp.stat(req.remotePath, (err, attrs) => (err ? reject(err) : resolve({ size: attrs.size ?? 0 })))
        )
        await this.downloadSingleFile(panelId, session, req.remotePath, localTarget, st.size)
      }
      return { ok: true, skipped: ctx.skipped }
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) }
    }
  }

  private async downloadDirRecursive(
    panelId: string,
    session: SftpSession,
    remoteDir: string,
    localDir: string,
    ctx: { skipped: number; visited: Set<string> }
  ): Promise<void> {
    const { sftp } = session
    const real = await new Promise<string>((resolve) =>
      sftp.realpath(remoteDir, (err, abs) => resolve(err || !abs ? remoteDir : abs))
    )
    if (ctx.visited.has(real)) {
      ctx.skipped += 1
      return
    }
    ctx.visited.add(real)
    try {
      await fs.mkdir(localDir, { recursive: true })
      const items = await new Promise<Array<{ name: string; fmt: number; size: number }>>((resolve, reject) => {
        sftp.readdir(remoteDir, (err, list) => {
          if (err) return reject(err)
          resolve(
            list.map((it) => ({
              name: it.filename,
              fmt: (it.attrs.mode ?? 0) & S_IFMT,
              size: it.attrs.size ?? 0
            }))
          )
        })
      })
      for (const it of items) {
        const rFull = posixJoin(remoteDir, it.name)
        const lFull = path.join(localDir, it.name)
        if (it.fmt === S_IFDIR) {
          await this.downloadDirRecursive(panelId, session, rFull, lFull, ctx)
        } else if (it.fmt === S_IFLNK) {
          // 远端符号链接用 sftp.stat 跟随目标
          const target = await new Promise<{ isDir: boolean; size: number } | null>((resolve) =>
            sftp.stat(rFull, (err, attrs) => {
              if (err) return resolve(null)
              resolve({ isDir: ((attrs.mode ?? 0) & S_IFMT) === S_IFDIR, size: attrs.size ?? 0 })
            })
          )
          if (!target) {
            ctx.skipped += 1
            continue
          }
          if (target.isDir) await this.downloadDirRecursive(panelId, session, rFull, lFull, ctx)
          else await this.downloadSingleFile(panelId, session, rFull, lFull, target.size)
        } else {
          await this.downloadSingleFile(panelId, session, rFull, lFull, it.size)
        }
      }
    } finally {
      ctx.visited.delete(real)
    }
  }

  private async downloadSingleFile(
    panelId: string,
    session: SftpSession,
    remotePath: string,
    localPath: string,
    totalBytes: number
  ): Promise<void> {
    const { client, sftp } = session
    const id = randomUUID()
    const item: SftpTransferItem = {
      id,
      direction: 'download',
      name: path.basename(localPath),
      localPath,
      remotePath,
      totalBytes,
      transferredBytes: 0,
      status: 'running'
    }
    emitToolEvent('sftp', panelId, 'progress', { ...item })

    let lastEmit = 0
    await new Promise<void>((resolve, reject) => {
      let settled = false
      let rsEnded = false
      const rs = sftp.createReadStream(remotePath)
      const ws = createWriteStream(localPath)

      const cleanupListeners = (): void => {
        sftp.off('close', onDisconnect)
        sftp.off('end', onDisconnect)
        client.off('close', onDisconnect)
        client.off('error', onDisconnect)
      }

      const fail = (err: Error): void => {
        if (settled) return
        settled = true
        cleanupListeners()
        rs.destroy()
        ws.destroy()
        item.status = 'error'
        item.error = err.message
        emitToolEvent('sftp', panelId, 'progress', { ...item })
        // 清理本地截断的半截文件，避免固件/日志误用
        void fs.unlink(localPath).catch(() => {})
        reject(err)
      }

      const onDisconnect = (err?: Error): void => {
        fail(err instanceof Error ? err : new Error(mainText('sshClosed')))
      }

      sftp.once('close', onDisconnect)
      sftp.once('end', onDisconnect)
      client.once('close', onDisconnect)
      client.once('error', onDisconnect)

      rs.on('data', (chunk: Buffer) => {
        item.transferredBytes += chunk.length
        const now = Date.now()
        if (now - lastEmit >= 80) {
          lastEmit = now
          emitToolEvent('sftp', panelId, 'progress', { ...item })
        }
      })
      rs.on('end', () => {
        rsEnded = true
      })
      ws.on('close', () => {
        if (settled) return
        if (!rsEnded || item.transferredBytes < totalBytes) {
          fail(new Error(mainText('sshClosed')))
          return
        }
        settled = true
        cleanupListeners()
        item.transferredBytes = totalBytes
        item.status = 'done'
        emitToolEvent('sftp', panelId, 'progress', { ...item })
        resolve()
      })
      rs.on('error', fail)
      ws.on('error', fail)
      rs.pipe(ws)
    })
  }
}

export const sftpService = new SftpService()
