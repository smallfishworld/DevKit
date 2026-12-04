/* SFTP + 超大日志分析器纯逻辑与磁盘索引测试入口 */
const { promises: fs } = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const {
  compileLogQuery,
  extractTimestampMs,
  formatDurationMs,
  matchRowHighlight,
  DEFAULT_HIGHLIGHT_RULES,
  LOG_MAX_SCROLL_H,
  computeVirtualMetrics,
  scrollTopToVirtualTop,
  virtualTopToScrollTop,
  computeWindowOffsetY,
  isBufferCovering
} = require('../src/shared/logviewer')
const { IndexedLogFile } = require('../src/main/services/logviewer')
const {
  posixJoin,
  posixDirname,
  formatPermissions,
  parseOctalMode,
  sortSftpEntries,
  formatFileSize
} = require('../src/shared/sftp')

let pass = 0
let fail = 0
function check(name, cond) {
  if (cond) pass++
  else {
    fail++
    console.log(`  [FAIL] ${name}`)
  }
}

console.log('== logviewer pure logic ==')
{
  const q1 = compileLogQuery('ERROR AND uart NOT timeout', false, false)
  check('布尔 AND+NOT 编译成功', q1.ok)
  check('布尔 AND+NOT 命中正确', q1.match('error in UART rx') && !q1.match('error in UART timeout'))

  const q2 = compileLogQuery('"boot failed" OR panic', false, false)
  check('引号短语 OR 编译成功', q2.ok && q2.match('system boot failed now') && q2.match('kernel PANIC') && !q2.match('boot ok'))

  const q3 = compileLogQuery('rx_len=\\d{3,}', true, false)
  check('正则查询匹配', q3.ok && q3.match('rx_len=1024') && !q3.match('rx_len=12'))

  const qBad = compileLogQuery('[unclosed', true, false)
  check('非法正则返回 ok=false', !qBad.ok)

  const t1 = extractTimestampMs('[12:34:56.100] [RX] boot start')
  const t2 = extractTimestampMs('[12:34:56.350] [RX] boot ready')
  check('DevKit [HH:MM:SS.mmm] 提取与 Δt', t1 !== null && t2 !== null && Math.round(t2 - t1) === 250)
  check('formatDurationMs 毫秒格式', formatDurationMs(250) === '+250 ms')
  check('formatDurationMs 秒格式', formatDurationMs(1500) === '+1.500 s')

  const dm1 = extractTimestampMs('[   12.100000] usbcore: registered')
  const dm2 = extractTimestampMs('[   12.250500] eth0: link up')
  check('dmesg 时间戳提取', dm1 !== null && dm2 !== null && Math.abs(dm2 - dm1 - 150.5) < 0.01)

  const iso = extractTimestampMs('2026-11-29 10:00:00.500 WARN low voltage')
  check('ISO 日期时间戳提取', iso !== null && iso > 0)

  const hl = matchRowHighlight('[12:00:00.000] ERROR sensor timeout', DEFAULT_HIGHLIGHT_RULES)
  check('默认高亮规则命中 ERROR', hl && hl.id === 'err')

  // 虚拟滚动几何与缓冲滞回校验
  const mSmall = computeVirtualMetrics(10_000, 22, 400)
  check('常规文件不缩放 1:1 高度', !mSmall.isScaled && mSmall.spacerH === 220_000 && mSmall.maxScrollTop === 219_600)
  check(
    '非缩放模式 translateY 严格锁定渲染首行（不随 scrollTop 抖动）',
    computeWindowOffsetY(100, 22, 2200, 2200, false) === 2200 &&
      computeWindowOffsetY(100, 22, 2266, 2266, false) === 2200
  )

  const mHuge = computeVirtualMetrics(3_500_000, 22, 400)
  check('350万行启用比例映射且 spacerH 不越界', mHuge.isScaled && mHuge.spacerH === LOG_MAX_SCROLL_H)
  const targetV = 1_800_000 * 22
  const mappedS = virtualTopToScrollTop(targetV, mHuge)
  const backV = scrollTopToVirtualTop(mappedS, mHuge)
  check('缩放模式 virtualTop <-> scrollTop 双向映射精确', Math.abs(backV - targetV) < 1)
  const offScaled = computeWindowOffsetY(1_799_980, 22, mappedS, targetV, true)
  check('缩放模式视口相对像素对齐准确', Math.abs(offScaled - mappedS - (1_799_980 * 22 - targetV)) < 0.001)

  check('缓冲覆盖判断：命中余量内无需重取', isBufferCovering(900, 1200, 1000, 1020, 5000, 45))
  check('缓冲覆盖判断：接近下边界触发预取', !isBufferCovering(900, 1060, 1000, 1020, 5000, 45))
  check('缓冲覆盖判断：贴近文件头尾边界不误触发', isBufferCovering(0, 150, 0, 20, 5000, 45) && isBufferCovering(4850, 4999, 4980, 4999, 5000, 45))
}

console.log('== sftp pure logic ==')
{
  check('posixJoin 根目录', posixJoin('/', 'etc') === '/etc')
  check('posixJoin 子目录', posixJoin('/home/root/', '/app.bin') === '/home/root/app.bin')
  check('posixDirname 常规', posixDirname('/home/root/app.bin') === '/home/root')
  check('posixDirname 根', posixDirname('/etc') === '/' && posixDirname('/') === '/')
  check('formatPermissions 0755', formatPermissions(0o100755) === 'rwxr-xr-x')
  check('formatPermissions 0644', formatPermissions(0o644) === 'rw-r--r--')
  check('parseOctalMode 合法与非法', parseOctalMode('755') === 0o755 && parseOctalMode('0644') === 0o644 && parseOctalMode('999') === null)
  check('formatFileSize', formatFileSize(1536) === '1.5 KB')

  const sorted = sortSftpEntries(
    [
      { name: 'z.bin', path: '/z.bin', isDir: false, isSymlink: false, size: 10, mtimeMs: 1, mode: 0o644, permissions: 'rw-r--r--' },
      { name: 'b_dir', path: '/b_dir', isDir: true, isSymlink: false, size: 0, mtimeMs: 1, mode: 0o755, permissions: 'rwxr-xr-x' },
      { name: 'a.txt', path: '/a.txt', isDir: false, isSymlink: false, size: 20, mtimeMs: 2, mode: 0o644, permissions: 'rw-r--r--' }
    ],
    'name',
    true
  )
  check('sortSftpEntries 目录始终置顶', sorted[0].name === 'b_dir' && sorted[1].name === 'a.txt' && sorted[2].name === 'z.bin')
}

async function indexedLogTest() {
  console.log('== IndexedLogFile streaming index ==')
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'devkit-logv-'))
  try {
    const f = path.join(dir, 'big.log')
    const lines = Array.from({ length: 1000 }, (_, i) => {
      const tag = i % 100 === 0 ? 'ERROR' : i % 50 === 0 ? 'WARN' : 'INFO'
      return `[10:00:${String(Math.floor(i / 60)).padStart(2, '0')}.${String(i % 1000).padStart(3, '0')}] ${tag} msg #${i + 1}`
    })
    await fs.writeFile(f, lines.join('\n') + '\n', 'utf8')

    const idx = new IndexedLogFile(f, 'utf8')
    const info = await idx.indexToEnd()
    check('1000行稀疏索引总数正确', info.totalLines === 1000)

    const slice = await idx.readRange(640, 5)
    check('跨 stride 块随机读范围正确', slice.length === 5 && slice[0].lineNo === 640 && slice[0].text.includes('msg #640') && slice[4].lineNo === 644)

    const filt = await idx.filter({ query: 'ERROR AND "#501"', isRegex: false, caseSensitive: false })
    check('流式过滤精确命中', filt.ok && filt.matches.length === 1 && filt.matches[0] === 501)

    const batch = await idx.readBatch([1, 501, 1000])
    check('批量跨块按行号读取正确', batch.length === 3 && batch[0].lineNo === 1 && batch[1].lineNo === 501 && batch[2].lineNo === 1000)

    // 模拟 tail -f 追加 2 行
    await fs.appendFile(f, '[10:16:40.001] BOOT tail line 1001\n[10:16:40.101] OK tail line 1002\n', 'utf8')
    const inc = await idx.indexToEnd()
    check('tail -f 增量索引行数更新至 1002', inc.appended && inc.totalLines === 1002)
    const tailSlice = await idx.readRange(1001, 2)
    check('tail 追加行可立即读取', tailSlice.length === 2 && tailSlice[1].text.includes('tail line 1002'))

    // UTF-16 LE（带 BOM + CRLF）2 字节对齐索引与过滤
    const utf16lePath = path.join(dir, 'u16le.log')
    const u16Text = '第一行 INFO\r\n第二行 ERROR 中文\r\n第三行 OK\r\n'
    const u16leBuf = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(u16Text, 'utf16le')])
    await fs.writeFile(utf16lePath, u16leBuf)
    const idxLe = new IndexedLogFile(utf16lePath, 'utf16le')
    const infoLe = await idxLe.indexToEnd()
    check('UTF-16LE 行数精确为 3（无幻影空行）', infoLe.totalLines === 3)
    const leLines = await idxLe.readRange(1, 3)
    check(
      'UTF-16LE 解码无乱码且去除 BOM/CRLF',
      leLines.length === 3 &&
        leLines[0].text === '第一行 INFO' &&
        leLines[1].text === '第二行 ERROR 中文' &&
        leLines[2].text === '第三行 OK'
    )
    const leFilt = await idxLe.filter({ query: 'ERROR', isRegex: false, caseSensitive: false })
    check('UTF-16LE 流式过滤精确命中第 2 行', leFilt.ok && leFilt.matches.length === 1 && leFilt.matches[0] === 2)

    // UTF-16 BE（带 BOM + LF）2 字节对齐索引与过滤
    const utf16bePath = path.join(dir, 'u16be.log')
    const leRaw = Buffer.from('alpha\nERROR beta\ngamma\n', 'utf16le')
    const beRaw = Buffer.alloc(leRaw.length)
    for (let i = 0; i < leRaw.length; i += 2) {
      beRaw[i] = leRaw[i + 1]
      beRaw[i + 1] = leRaw[i]
    }
    await fs.writeFile(utf16bePath, Buffer.concat([Buffer.from([0xfe, 0xff]), beRaw]))
    const idxBe = new IndexedLogFile(utf16bePath, 'utf16be')
    const infoBe = await idxBe.indexToEnd()
    check('UTF-16BE 行数精确为 3', infoBe.totalLines === 3)
    const beLines = await idxBe.readRange(1, 3)
    check(
      'UTF-16BE 解码正确',
      beLines.length === 3 && beLines[0].text === 'alpha' && beLines[1].text === 'ERROR beta' && beLines[2].text === 'gamma'
    )
    const beFilt = await idxBe.filter({ query: 'ERROR', isRegex: false, caseSensitive: false })
    check('UTF-16BE 流式过滤精确命中第 2 行', beFilt.ok && beFilt.matches.length === 1 && beFilt.matches[0] === 2)

    // \r\r\n 设备日志行尾剥离全部 \r
    const crlfPath = path.join(dir, 'dcr.log')
    await fs.writeFile(crlfPath, 'lineA\r\r\nlineB\r\r\r\nlineC\r\n', 'utf8')
    const idxDcr = new IndexedLogFile(crlfPath, 'utf8')
    const infoDcr = await idxDcr.indexToEnd()
    const dcrLines = await idxDcr.readRange(1, 3)
    check(
      '\\r\\r\\n 行尾全部剥离不残留 \\r',
      infoDcr.totalLines === 3 &&
        dcrLines[0].text === 'lineA' &&
        dcrLines[1].text === 'lineB' &&
        dcrLines[2].text === 'lineC'
    )
    const dcrFilt = await idxDcr.filter({ query: '^lineB$', isRegex: true, caseSensitive: true })
    check('\\r\\r\\n 过滤行尾剥离精确匹配 ^lineB$', dcrFilt.ok && dcrFilt.matches.length === 1 && dcrFilt.matches[0] === 2)
  } finally {
    await fs.rm(dir, { recursive: true, force: true })
  }
}

indexedLogTest()
  .then(() => {
    console.log(`\n结果: ${pass} 通过, ${fail} 失败`)
    process.exit(fail > 0 ? 1 : 0)
  })
  .catch((err) => {
    console.error(err)
    process.exit(1)
  })
