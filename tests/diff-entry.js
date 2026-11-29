/* diff 服务纯逻辑测试入口（被 diff-test.js 打包执行） */
const { promises: fs } = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { textDiff, inlineCharDetails } = require('../src/shared/textdiff')
const { replaceLineText, applyRowCopy, applyBlockCopy, UndoHistory } = require('../src/shared/diffEdit')
const { hexDiff, inspectBytes, bytesToHex } = require('../src/shared/hexdiff')
const { buildSyncPlan, matchesFavFilter } = require('../src/shared/folderSync')
const { merge3, buildMergedText } = require('../src/shared/merge3')
const { scanFolder, syncFolderItem } = require('../src/main/services/diff/folder')
const { readFileRes, writeHexRes, decode } = require('../src/main/services/diff/io')

let pass = 0
let fail = 0
let roots = []
async function newRoot() {
  const d = await fs.mkdtemp(path.join(os.tmpdir(), 'devkit-diff-'))
  roots.push(d)
  return d
}
function check(name, cond) {
  if (cond) {
    pass++
  } else {
    fail++
    console.log(`  [FAIL] ${name}`)
  }
}
function stats(t) {
  return { add: t.add, del: t.del, same: t.same, identical: t.identical }
}

const NOOP = { ignoreSpace: false, ignoreCase: false }

console.log('== textDiff ==')
check('完全相同', stats(textDiff('a\nb', 'a\nb', NOOP)).identical === true)
const d1 = textDiff('a\nb\nc', 'a\nx\nc', NOOP)
check('中间一行不同 → 1删1加', d1.del === 1 && d1.add === 1 && d1.same === 2)
check('changed 行左右行号对齐', d1.rows.find((r) => r.op === 'changed').left.no === 2 && d1.rows.find((r) => r.op === 'changed').right.no === 2)
check('单处变更 blocks===1', d1.blocks === 1)
check('忽略空白: "a b"=="ab"', textDiff('a b', 'ab', { ignoreSpace: true, ignoreCase: false }).identical === true)
check('忽略大小写', textDiff('ABC', 'abc', { ignoreSpace: false, ignoreCase: true }).identical === true)
check('空串相同', textDiff('', '', NOOP).identical === true)
check('CRLF 与 LF 一致', textDiff('a\r\nb', 'a\nb', NOOP).identical === true)
check('末尾换行不额外增行', textDiff('a\n', 'a', NOOP).identical === true)

// 行内片段：'a b c' vs 'a x c' → 左侧中段 changed、前后段不变
const di = textDiff('a b c', 'a x c', NOOP)
const chRow = di.rows.find((r) => r.op === 'changed')
check('行内片段存在且拼回原文', chRow && chRow.left.segs.map((s) => s.text).join('') === 'a b c')
check('行内中段 changed', chRow && chRow.left.segs.filter((s) => s.changed).map((s) => s.text).join('') === 'b')
check('行内 ignoreCase 保原大小写', (() => {
  const t = textDiff('ABC', 'abc', { ignoreSpace: false, ignoreCase: true })
  return t.identical // 归一化后整行等价 → 无 changed 行
})())
// 不对称块：del 多于 add → 多出的行归 only-left 且同 block
const dasym = textDiff('a\nb\nc', 'a\nc', NOOP)
check('不对称块 only-left', dasym.rows.some((r) => r.op === 'only-left' && r.left.no === 2 && r.block === 0))
const rasym = textDiff('a', 'a\nx\ny', NOOP)
check('不对称块 only-right 同块', (() => {
  const ors = rasym.rows.filter((r) => r.op === 'only-right')
  return ors.length === 2 && ors.every((r) => r.block === 0)
})())
// 多区域 → blocks 计数
check('多区域 blocks===2', textDiff('a\nb\nc\nd', 'a\nx\nc\ny', NOOP).blocks === 2)
// 次要差异：仅空白不同 → minor 行（蓝标可忽略），不计 identical
{
  const t = textDiff('a  b\nx', 'a b\nx', NOOP)
  check('仅空白不同 → minor 行', t.minor === 1 && t.rows.some((r) => r.op === 'minor'))
  check('minor 仍计入变更（identical=false）', t.identical === false)
  const t2 = textDiff('ABC\nx', 'abc\nx', NOOP)
  check('仅大小写不同 → minor 行', t2.minor === 1 && t2.rows.some((r) => r.op === 'minor'))
  const t3 = textDiff('a  b\nx', 'a b\nx', { ignoreSpace: true, ignoreCase: false })
  check('开忽略空白后不标 minor', t3.minor === 0 && t3.identical === true)
}
// INLINE_LIMIT 降级：构造 4500 行配对改动，前 4000 行有行内片段，其后整行单段
{
  const big = Array.from({ length: 4500 }, (_, i) => `line ${i} old`).join('\n')
  const big2 = Array.from({ length: 4500 }, (_, i) => `line ${i} new`).join('\n')
  const t = textDiff(big, big2, NOOP)
  const changed = t.rows.filter((r) => r.op === 'changed')
  const multiSeg = changed.filter((r) => r.left.segs.length > 1).length
  check('INLINE_LIMIT 后段降级整行单段', changed.length === 4500 && multiSeg > 0 && multiSeg < 4500 && changed[4499].left.segs.length === 1)
}

console.log('== Phase 1: Patience / Unaligned / Anchors / Rules / Edit ==')
{
  // Patience Diff：唯一函数头锚定优于纯重复括号匹配
  const a = ['void foo() {', '  a();', '}', '', 'void bar() {', '  b();', '}'].join('\n')
  const b = ['void pre() {', '  x();', '}', '', 'void foo() {', '  a();', '}', '', 'void bar() {', '  b();', '}'].join('\n')
  const tp = textDiff(a, b, { ...NOOP, algo: 'patience' })
  const fooRow = tp.rows.find((r) => r.op === 'same' && r.left.segs[0].text === 'void foo() {')
  check('Patience 唯一函数头精准对齐', !!fooRow && fooRow.left.no === 1 && fooRow.right.no === 5)

  // Unaligned 模式：不做插删对齐，1:1 硬比对
  const tu = textDiff('a\nb\nc', 'x\na\nb\nc', { ...NOOP, algo: 'unaligned' })
  check('Unaligned 1:1 硬比对首行配对', tu.rows[0].op === 'changed' && tu.rows[0].left.no === 1 && tu.rows[0].right.no === 1)
  check('Unaligned 末尾多出行归 only-right', tu.rows[3].op === 'only-right' && tu.rows[3].right.no === 4)

  // 手动锚点（Align With）
  const ta = textDiff('L1\nL2\nL3', 'R1\nR2\nR3\nR4', {
    ...NOOP,
    anchors: [{ leftLine: 2, rightLine: 3 }]
  })
  const anchored = ta.rows.find((r) => r.left?.no === 2 && r.right?.no === 3)
  check('手动锚点强制配对 L2 <-> R3', !!anchored)

  // 细粒度规则：行首空白、行尾空白、空行、正则忽略
  check('ignoreLeadingSpace', textDiff('  foo', 'foo', { ...NOOP, ignoreLeadingSpace: true }).identical === true)
  check('ignoreTrailingSpace=false 检出尾随空白', textDiff('foo  ', 'foo', { ...NOOP, ignoreTrailingSpace: false }).identical === false)
  const tb = textDiff('a\n\nb', 'a\nb', { ...NOOP, ignoreBlankLines: true })
  check('ignoreBlankLines 将孤立空行标为 minor', tb.minor === 1 && tb.rows.some((r) => r.op === 'minor'))
  check('ignoreRegex 忽略行尾注释', textDiff('int x = 1; // old', 'int x = 1; // new', { ...NOOP, ignoreRegex: '//.*$' }).identical === true)
  check('非法 ignoreRegex 不崩溃', textDiff('a', 'b', { ...NOOP, ignoreRegex: '[unclosed' }).del === 1)

  // Line Details 字符级对齐
  const ld = inlineCharDetails('hello world', 'hello brave world')
  check('inlineCharDetails 拼回左侧原文', ld.left.map((s) => s.text).join('') === 'hello world')
  check('inlineCharDetails 拼回右侧原文', ld.right.map((s) => s.text).join('') === 'hello brave world')
  check('inlineCharDetails 高亮新增字符', ld.right.some((s) => s.changed && s.text.includes('brave')))

  // 就地行编辑 + 复制 + UndoHistory
  const edited = replaceLineText('a\r\nb\r\nc', '\r\n', 2, 'B2')
  check('replaceLineText 保留 CRLF', edited === 'a\r\nB2\r\nc')
  const dCopy = textDiff('a\nb\nc', 'a\nx\nc', NOOP)
  const afterR = applyRowCopy('a\nb\nc', 'a\nx\nc', '\n', '\n', dCopy.rows, 1, 'r')
  check('applyRowCopy 复制到右', afterR.right === 'a\nb\nc')
  const afterBlk = applyBlockCopy('a\nb\nc', 'a\nx\nc', '\n', '\n', dCopy.rows, 0, 'l', (r) => r.op !== 'same')
  check('applyBlockCopy 整块复制到左', afterBlk.left === 'a\nx\nc')

  const uh = new UndoHistory(10)
  uh.push({ left: '1', right: '2' })
  check('UndoHistory canUndo', uh.canUndo && !uh.canRedo)
  const u1 = uh.undo({ left: '1b', right: '2' })
  check('UndoHistory undo 返回旧快照', u1 && u1.left === '1' && uh.canRedo)
  const r1 = uh.redo(u1)
  check('UndoHistory redo 恢复新快照', r1 && r1.left === '1b')
}

console.log('== hexDiff ==')
check('相同 → identical', hexDiff({ leftHex: '01 AA 02', rightHex: '01 AA 02' }).identical === true)
const h2 = hexDiff({ leftHex: '01 AA 02', rightHex: '01 AB 02' })
check('翻1字节 → diffCount1', h2.diffCount === 1 && h2.identical === false)
check('缺侧补 --', h2.rows[0].left === '01 AA 02 ' + Array(13).fill('--').join(' '))
const h3 = hexDiff({ leftHex: '00 01 02 03', rightHex: '00 01 02' })
check('长度错位 → left + 计差', h3.rows[0].type === 'left' && h3.diffCount >= 1)
check('左空右有 → right', hexDiff({ leftHex: '', rightHex: '00 01' }).rows[0].type === 'right')
check('容忍输入含 --', hexDiff({ leftHex: 'aa -- bb', rightHex: 'aa bb' }).diffCount === 0)

console.log('== Phase 3a: Hex Byte Align & Data Inspector ==')
{
  // 右侧头部插入 1 字节 0xFF，固定偏移全错位，动态对齐仅 1 字节差异
  const ha = hexDiff({ leftHex: '01 02 03 04 05 06', rightHex: 'FF 01 02 03 04 05 06', align: 'fast' })
  check('字节动态对齐插入 1 字节仅 1 处差异', ha.diffCount === 1 && ha.rows[0].leftBytes[0] === -1 && ha.rows[0].rightBytes[0] === 0xff)
  check('动态对齐后续字节重新配对', ha.rows[0].leftBytes[1] === 1 && ha.rows[0].rightBytes[1] === 1)

  // Data Inspector：小端 0x78 0x56 0x34 0x12 => u16=0x5678, u32=0x12345678
  const raw = [0x78, 0x56, 0x34, 0x12]
  const insLE = inspectBytes(raw, 0, true)
  const insBE = inspectBytes(raw, 0, false)
  check('Data Inspector LE u16/u32', insLE && insLE.u16 === 0x5678 && insLE.u32 === 0x12345678 && insLE.ascii === 'x')
  check('Data Inspector BE u16/u32', insBE && insBE.u16 === 0x7856 && insBE.u32 === 0x78563412)
  check('bytesToHex 往返', bytesToHex(raw) === '78 56 34 12')
}

console.log('== Phase 3b: 3-Way Merge ==')
{
  const base = 'line1\nline2\nline3\nline4'
  const left = 'line1\nLEFT2\nline3\nline4'
  const right = 'line1\nline2\nline3\nRIGHT4'
  const m1 = merge3(base, left, right, NOOP)
  check('三向无冲突自动合并', m1.conflictCount === 0 && m1.autoResolvedCount === 2)
  check('三向自动合并输出正确', buildMergedText(m1.regions) === 'line1\nLEFT2\nline3\nRIGHT4')

  const m2 = merge3('a\nb\nc', 'a\nL\nc', 'a\nR\nc', NOOP)
  check('三向冲突检出', m2.conflictCount === 1)
  check('冲突默认输出含标记', buildMergedText(m2.regions).includes('<<<<<<< LEFT'))
  const resolved = m2.regions.map((r) => (r.kind === 'conflict' ? { ...r, choice: 'both-lr' } : r))
  check('冲突 Take Both 解决', buildMergedText(resolved) === 'a\nL\nR\nc')
}

console.log('== Phase 2: Folder Favorites & Sync Presets ==')
{
  const entries = [
    { rel: 'same.txt', isDir: false, status: 'identical', left: { size: 10, mtimeMs: 1000 }, right: { size: 10, mtimeMs: 1000 } },
    { rel: 'lnew.txt', isDir: false, status: 'differ', left: { size: 10, mtimeMs: 2000 }, right: { size: 10, mtimeMs: 1000 } },
    { rel: 'rnew.txt', isDir: false, status: 'differ', left: { size: 10, mtimeMs: 1000 }, right: { size: 10, mtimeMs: 3000 } },
    { rel: 'ol.txt', isDir: false, status: 'only-left', left: { size: 5, mtimeMs: 1000 } },
    { rel: 'or.txt', isDir: false, status: 'only-right', right: { size: 5, mtimeMs: 1000 } }
  ]
  check('Favorites left-newer 命中左较新与仅左', matchesFavFilter(entries[1], 'left-newer') && matchesFavFilter(entries[3], 'left-newer') && !matchesFavFilter(entries[2], 'left-newer'))
  check('Favorites no-orphans 排除孤立文件', matchesFavFilter(entries[0], 'no-orphans') && !matchesFavFilter(entries[3], 'no-orphans'))

  const pUpR = buildSyncPlan(entries, 'update-right')
  check('Sync update-right 仅复制 lnew + ol', pUpR.length === 2 && pUpR.every((x) => x.dir === 'left-to-right' && x.op === 'copy'))
  const pMirR = buildSyncPlan(entries, 'mirror-right')
  check('Sync mirror-right 含 3 复制 + 1 删除', pMirR.filter((x) => x.op === 'copy').length === 3 && pMirR.filter((x) => x.op === 'delete').length === 1)
}

console.log('== io / 编码 ==')
async function ioTest() {
  const root = await newRoot()
  const f1 = path.join(root, 'utf8bom.bin')
  await fs.writeFile(f1, Buffer.from([0xef, 0xbb, 0xbf, 0x41, 0x42]))
  const r1 = await readFileRes({ path: f1, encoding: 'auto' })
  check('BOM utf8 判文本', r1.ok && r1.kind === 'text' && r1.encoding === 'utf8')
  check('BOM 文本剥离', r1.ok && r1.text === 'AB')

  const f2 = path.join(root, 'nul.bin')
  await fs.writeFile(f2, Buffer.from([0x41, 0x00, 0x42]))
  const r2 = await readFileRes({ path: f2, encoding: 'auto' })
  check('含NUL 判二进制', r2.ok && r2.kind === 'binary')
  check('二进制给 hex', r2.ok && typeof r2.hex === 'string' && r2.hex.length > 0)

  check('GBK 解码 你', decode(Buffer.from([0xc4, 0xe3]), 'gbk') === '你')

  const f3 = path.join(root, 'utf16.bin')
  await fs.writeFile(f3, Buffer.from([0xff, 0xfe, 0x41, 0x00, 0x42, 0x00]))
  const r3 = await readFileRes({ path: f3, encoding: 'auto' })
  check('UTF-16LE BOM 识别', r3.ok && r3.kind === 'text' && r3.text === 'AB')

  const f4 = path.join(root, 'writehex.bin')
  const wh = await writeHexRes({ path: f4, hex: 'DE AD BE EF' })
  const raw4 = await fs.readFile(f4)
  check('writeHexRes 写回二进制字节正确', wh.ok && raw4.equals(Buffer.from([0xde, 0xad, 0xbe, 0xef])))
}

console.log('== folder ==')
async function folderTest() {
  const root = await newRoot()
  const L = path.join(root, 'L')
  const R = path.join(root, 'R')
  await fs.mkdir(path.join(L, 'sub'), { recursive: true })
  await fs.mkdir(path.join(R, 'sub'), { recursive: true })
  await fs.writeFile(path.join(L, 'a.txt'), 'hello')
  await fs.writeFile(path.join(R, 'a.txt'), 'hello')
  await fs.writeFile(path.join(L, 'b.txt'), 'same-content')
  await fs.writeFile(path.join(R, 'b.txt'), 'DIFFERENT')
  await fs.writeFile(path.join(L, 'onlyL.txt'), 'x')
  await fs.writeFile(path.join(R, 'onlyR.txt'), 'y')
  await fs.writeFile(path.join(L, 'sub', 'common.log'), 'log')
  await fs.writeFile(path.join(R, 'sub', 'common.log'), 'log')

  const filter = { extIgnore: ['log'], ignoreCase: false, ignoreWhitespace: false }
  const res = await scanFolder({ left: L, right: R, filter })
  check('扫描 ok', res.ok === true)
  const by = Object.fromEntries(res.entries.map((e) => [e.rel, e.status]))
  check('相同文件', by['a.txt'] === 'identical')
  check('不同文件', by['b.txt'] === 'differ')
  check('仅左', by['onlyL.txt'] === 'only-left')
  check('仅右', by['onlyR.txt'] === 'only-right')
  check('目录', by['sub'] === 'dir')
  check('忽略扩展名', by['sub/common.log'] === 'ignored')
  check(
    'counts 汇总',
    res.counts.identical === 1 &&
      res.counts.differ === 1 &&
      res.counts['only-left'] === 1 &&
      res.counts['only-right'] === 1 &&
      res.counts.dir === 1 &&
      res.counts.ignored === 1
  )

  const sync1 = await syncFolderItem({ dir: 'left-to-right', rel: 'onlyL.txt', op: 'copy', left: L, right: R })
  check('复制到右 ok', sync1.ok === true && (await fs.readFile(path.join(R, 'onlyL.txt'), 'utf8')) === 'x')

  const sync2 = await syncFolderItem({ dir: 'left-to-right', rel: 'onlyR.txt', op: 'delete', left: L, right: R })
  const gone = await fs.access(path.join(R, 'onlyR.txt')).then(() => false, () => true)
  check('删除右 ok', sync2.ok === true && gone)

  const sync3 = await syncFolderItem({ dir: 'left-to-right', rel: '../evil', op: 'copy', left: L, right: R })
  check('拒绝 .. 穿越', sync3.ok === false && !!sync3.error)
  const sync4 = await syncFolderItem({ dir: 'left-to-right', rel: 'C:\\abs', op: 'copy', left: L, right: R })
  check('拒绝绝对路径', sync4.ok === false)
}

async function main() {
  await ioTest()
  await folderTest()
  for (const r of roots) await fs.rm(r, { recursive: true, force: true })
  console.log(`\n结果: ${pass} 通过, ${fail} 失败`)
  process.exit(fail > 0 ? 1 : 0)
}
main().catch((e) => {
  console.error(e)
  process.exit(1)
})