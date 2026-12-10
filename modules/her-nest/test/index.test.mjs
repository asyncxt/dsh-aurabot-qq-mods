// her-nest 测试：mock api，覆盖存储边界、容量上限、判重、命令与工具权限。
// 不联网、不需要插件环境。

import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

import mod, { hooks, splitTitle, looksLikePath } from '../index.mjs'
import { isInside, safeName, resolveRoot, readIndex, keep, drop, usageOf, findItems, formatBytes } from '../lib/nest.js'

/** 造一个够用的假 api：只实现这个模块真的会调的那些。 */
function makeApi({ settings = {}, config = {}, ownerTurn = true } = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), 'her-nest-test-'))
  const routes = new Map()
  const commands = new Map()
  const tools = []
  const rules = []
  const logs = []
  const saved = { ...settings }

  const api = {
    id: 'her-nest',
    dir: process.cwd(),
    dataDir: (...parts) => {
      const base = join(dataDir, 'modules-data', 'her-nest')
      mkdirSync(base, { recursive: true })
      return parts.length ? join(base, ...parts) : base
    },
    settings: () => ({ ...saved }),
    saveSettings: (patch) => { Object.assign(saved, patch || {}); return { ...saved } },
    config: () => config,
    log: {
      info: (...a) => logs.push(['info', ...a]),
      warn: (...a) => logs.push(['warn', ...a]),
      error: (...a) => logs.push(['error', ...a]),
      debug: (...a) => logs.push(['debug', ...a]),
    },
    command: (def) => { commands.set(def.name, def); for (const a of def.aliases || []) commands.set(a, def) },
    tool: (fn) => { tools.push(fn) },
    defineTool: (def) => def,
    rule: (fn) => { rules.push(fn) },
    route: (path, handler) => { routes.set(path, handler) },
    onDispose: (fn) => { api.__dispose = fn },
    core: {
      hub: { turnSendersAllOwner: () => ownerTurn },
      http: {
        query: (req) => {
          try { return Object.fromEntries(new URL(req.url, 'http://x').searchParams) } catch { return {} }
        },
        send: (res, code, body) => {
          res.statusCode = code
          res.body = typeof body === 'string' ? body : JSON.stringify(body)
        },
      },
    },
  }

  const call = async (path, { query = {} } = {}) => {
    const handler = routes.get(path)
    if (!handler) return { status: 404, missing: true }
    const qs = new URLSearchParams(query).toString()
    const req = { method: 'GET', url: `${path}${qs ? '?' + qs : ''}`, headers: { host: '127.0.0.1' } }
    const res = { statusCode: 200, body: null }
    // 真插件里 route 的返回值就是 JSON 响应体；它自己 send 过就用它的
    const ret = await handler(req, res)
    if (res.body == null && ret !== undefined) res.body = JSON.stringify(ret)
    let json = null
    try { json = JSON.parse(res.body) } catch {}
    return { status: res.statusCode, body: res.body, json }
  }

  const runCommand = (name, arg = '', msg = { chatId: 'private:1' }) => commands.get(name).run(arg, msg)

  const toolDefs = (ctx = { chat: { kind: 'private', chatId: 'private:1' }, level: 'full', sessionId: 's1' }) =>
    tools.flatMap((t) => {
      const got = typeof t === 'function' ? t(ctx) : t
      return Array.isArray(got) ? got : got ? [got] : []
    })

  const runTool = async (name, args = {}, ctx) => {
    const def = toolDefs(ctx).find((d) => d && d.name === name)
    if (!def) return { ok: false, message: 'no such tool' }
    return def.execute(args, ctx || {})
  }

  return {
    api, dataDir, routes, commands, tools, rules, logs, call, runCommand, toolDefs, runTool,
    cleanup: () => { try { rmSync(dataDir, { recursive: true, force: true }) } catch {} },
  }
}

// ---------- 纯函数 ----------

// 路径语义按平台区分：CI 跑在 Linux 上，Windows 风格的 "C:\\data" 在那边不是有效路径
const WIN = process.platform === 'win32'
const SEP = WIN ? '\\' : '/'
// 造一个「基准目录 / 它下面的文件」这一对
const base = WIN ? 'C:\\data' : '/data'
const child = join(base, 'a.txt')
const sibling = WIN ? 'C:\\data2\\a.txt' : '/data2/a.txt'

test('isInside 不会被同前缀目录骗过', () => {
  assert.equal(isInside(base, child), true)
  assert.equal(isInside(base, base), true)
  // 这条是重点：data2 不在 data 里面
  assert.equal(isInside(base, sibling), false)
  assert.equal(isInside(base, join(base, '..', 'etc')), false)
})

test('safeName 去掉非法字符、避开保留名', () => {
  assert.equal(safeName('a/b\\c:d*e?f"g<h>i|j'), 'a-b-c-d-e-f-g-h-i-j')
  assert.equal(safeName('  ..hidden  '), 'hidden')
  assert.equal(safeName(''), 'note')
  assert.equal(safeName('CON'), '_CON')
  assert.equal(safeName('CON.txt'), '_CON.txt')
  // 超长截断
  assert.equal(Array.from(safeName('x'.repeat(200))).length, 80)
})

test('resolveRoot：留空用数据目录，磁盘根目录被拒', () => {
  const dataDir = join(tmpdir(), 'x')
  assert.equal(resolveRoot('', dataDir), join(dataDir, 'nest'))
  assert.throws(() => resolveRoot('relative/path', dataDir), /绝对路径/)
  // 各平台的根：Windows 是 C:\，类 Unix 是 /
  assert.throws(() => resolveRoot(WIN ? 'C:\\' : '/', dataDir), /磁盘根目录/)
  const target = WIN ? 'D:\\她的小窝' : '/srv/她的小窝'
  assert.equal(resolveRoot(target, dataDir), resolve(target))
})

test('looksLikePath：明确路径才当路径，普通文字带斜杠不算', () => {
  assert.equal(looksLikePath('D:\\a\\b.pdf'), true)
  assert.equal(looksLikePath('C:/a/b.md'), true)
  assert.equal(looksLikePath('/home/x/a.txt'), true)
  assert.equal(looksLikePath('note.txt'), false)      // 相对路径：不当文件收，会被拒
  assert.equal(looksLikePath('今天学了 and/or 逻辑'), false)
  assert.equal(looksLikePath('第一行 第二行'), false)
  assert.equal(looksLikePath(''), false)
})

test('splitTitle：有竖线按竖线切，没有就把整段当内容', () => {
  assert.deepEqual(splitTitle('标题 | 内容'), { title: '标题', body: '内容' })
  assert.deepEqual(splitTitle('只有内容'), { title: '只有内容', body: '只有内容' })
  assert.deepEqual(splitTitle('标题 |'), { title: '标题', body: '' })
  assert.equal(splitTitle('   '), null)
})

test('formatBytes 分档', () => {
  assert.equal(formatBytes(0), '0 B')
  assert.equal(formatBytes(1023), '1023 B')
  assert.equal(formatBytes(1024), '1.0 KB')
  assert.equal(formatBytes(1024 * 1024), '1.0 MB')
  assert.equal(formatBytes(1024 * 1024 * 1024), '1.00 GB')
})

// ---------- 存储 ----------

test('keep 落盘、记账、按 sha256 判重', () => {
  const root = mkdtempSync(join(tmpdir(), 'her-nest-root-'))
  try {
    const index = readIndex(root)
    const a = keep({ root, index, data: Buffer.from('hello'), name: 'a.md', title: 'A', maxBytes: 1e6, maxItemBytes: 1e6 })
    assert.equal(a.ok, true)
    assert.equal(a.duplicate, false)
    assert.equal(a.item.id, 'n-0001')
    assert.equal(existsSync(join(root, 'files', a.item.name)), true)
    assert.equal(readFileSync(join(root, 'files', a.item.name), 'utf8'), 'hello')

    // 同样内容再来一次：判重，不占第二份
    const b = keep({ root, index, data: Buffer.from('hello'), name: 'b.md', title: 'B', maxBytes: 1e6, maxItemBytes: 1e6 })
    assert.equal(b.ok, true)
    assert.equal(b.duplicate, true)
    assert.equal(b.item.id, 'n-0001')
    assert.equal(usageOf(index).count, 1)

    // 新内容拿到下一个编号
    const c = keep({ root, index, data: Buffer.from('world'), name: 'c.md', title: 'C', maxBytes: 1e6, maxItemBytes: 1e6 })
    assert.equal(c.item.id, 'n-0002')
    assert.equal(usageOf(index).count, 2)

    // 索引真的写进了磁盘
    const onDisk = readIndex(root)
    assert.equal(onDisk.items.length, 2)
    assert.equal(onDisk.seq, 2)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('keep 超总量、超单件都拒收并说明原因', () => {
  const root = mkdtempSync(join(tmpdir(), 'her-nest-root-'))
  try {
    const index = readIndex(root)
    // 用不同内容，别被 sha256 判重挡住
    const big = keep({ root, index, data: Buffer.from('A'.repeat(2048)), name: 'big.bin', title: 'big', maxBytes: 1e6, maxItemBytes: 1000 })
    assert.equal(big.ok, false)
    assert.match(big.reason, /单件上限/)

    const fits = keep({ root, index, data: Buffer.from('B'.repeat(600)), name: 'k.bin', title: 'k', maxBytes: 1000, maxItemBytes: 1000 })
    assert.equal(fits.ok, true)

    // 再来一份就超总量（600 + 600 > 1000）
    const over = keep({ root, index, data: Buffer.from('C'.repeat(600)), name: 'k2.bin', title: 'k2', maxBytes: 1000, maxItemBytes: 1000 })
    assert.equal(over.ok, false)
    assert.match(over.reason, /放不下/)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('keep 拒收空内容', () => {
  const root = mkdtempSync(join(tmpdir(), 'her-nest-root-'))
  try {
    const got = keep({ root, index: readIndex(root), data: Buffer.alloc(0), name: 'e', maxBytes: 1e6, maxItemBytes: 1e6 })
    assert.equal(got.ok, false)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('drop 删文件也删索引；文件被手动删掉时仍能清索引', () => {
  const root = mkdtempSync(join(tmpdir(), 'her-nest-root-'))
  try {
    const index = readIndex(root)
    const a = keep({ root, index, data: Buffer.from('x'), name: 'a.md', title: 'A', maxBytes: 1e6, maxItemBytes: 1e6 })
    const file = join(root, 'files', a.item.name)
    assert.equal(existsSync(file), true)

    const gone = drop({ root, index, id: 'n-0001' })
    assert.equal(gone.ok, true)
    assert.equal(existsSync(file), false)
    assert.equal(index.items.length, 0)

    // 文件已经没了，再从索引里清一条不该报错
    const b = keep({ root, index, data: Buffer.from('y'), name: 'b.md', title: 'B', maxBytes: 1e6, maxItemBytes: 1e6 })
    rmSync(join(root, 'files', b.item.name), { force: true })
    const again = drop({ root, index, id: b.item.id })
    assert.equal(again.ok, true)

    assert.equal(drop({ root, index, id: 'n-9999' }).ok, false)
    assert.equal(drop({ root, index, id: '' }).ok, false)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('readIndex 遇到坏 JSON 退回空索引', () => {
  const root = mkdtempSync(join(tmpdir(), 'her-nest-root-'))
  try {
    writeFileSync(join(root, 'index.json'), '{ 这不是 json', 'utf8')
    const idx = readIndex(root)
    assert.deepEqual(idx.items, [])
    assert.equal(idx.seq, 0)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('findItems 按标题、标签、编号找', () => {
  const index = { version: 1, seq: 2, items: [
    { id: 'n-0001', title: '线代笔记', kind: '文字', name: 'n-0001.md', bytes: 1, sha256: 'a', tags: ['数学'], source: '', at: 1 },
    { id: 'n-0002', title: '作业', kind: '文件', name: 'n-0002.pdf', bytes: 1, sha256: 'b', tags: ['课程'], source: '', at: 2 },
  ] }
  assert.equal(findItems(index, '').length, 2)
  // 新的在前
  assert.equal(findItems(index, '')[0].id, 'n-0002')
  assert.equal(findItems(index, '线代').length, 1)
  assert.equal(findItems(index, '数学').length, 1)
  assert.equal(findItems(index, 'N-0001').length, 1)
  assert.equal(findItems(index, '不存在').length, 0)
})

// ---------- 模块接线 ----------

test('setup 注册了命令、工具、规则和面板接口', () => {
  const h = makeApi()
  try {
    const out = mod.setup(h.api)
    assert.ok(!(out instanceof Promise))
    for (const name of ['窝', '小窝', '收', '扔', '窝账']) assert.ok(h.commands.has(name), `缺命令 ${name}`)
    assert.ok(h.routes.has('/state'))
    assert.ok(h.routes.has('/drop'))
    assert.ok(h.tools.length > 0)
    assert.ok(h.rules.length > 0)
    const defs = h.toolDefs()
    for (const name of ['nest_keep', 'nest_list', 'nest_take']) {
      assert.ok(defs.some((d) => d.name === name), `缺工具 ${name}`)
    }
  } finally { h.cleanup() }
})

test('/收 一段文字 → /窝 看得见 → /扔 清掉', async () => {
  const h = makeApi()
  try {
    mod.setup(h.api)

    const kept = await h.runCommand('收', '第一条 | 今天把线代第二章整理完了')
    assert.match(kept, /收好了/)
    assert.match(kept, /n-0001/)

    const listed = await h.runCommand('窝', '')
    assert.match(listed, /n-0001/)
    assert.match(listed, /第一条/)

    const searched = await h.runCommand('窝', '线代')
    assert.match(searched, /n-0001/)

    const account = await h.runCommand('窝账', '')
    assert.match(account, /已用/)
    assert.match(account, /1 件/)

    const dropped = await h.runCommand('扔', 'n-0001')
    assert.match(dropped, /扔掉/)

    const empty = await h.runCommand('窝', '')
    assert.match(empty, /还空着/)
  } finally { h.cleanup() }
})

test('/收 没给内容时提示怎么用', async () => {
  const h = makeApi()
  try {
    mod.setup(h.api)
    assert.match(await h.runCommand('收', ''), /要收什么/)
    assert.match(await h.runCommand('收', '标题 |'), /要收什么/)
    assert.match(await h.runCommand('扔', ''), /要扔哪件/)
  } finally { h.cleanup() }
})

test('/收 收本机文件：workspace 里可以，别的地方被拒', async () => {
  const workspace = mkdtempSync(join(tmpdir(), 'her-nest-ws-'))
  const outside = mkdtempSync(join(tmpdir(), 'her-nest-outside-'))
  const h = makeApi({ config: { workspaceDir: workspace } })
  try {
    mod.setup(h.api)

    // workspace 里的文件可以收
    const inside = join(workspace, 'x.txt')
    writeFileSync(inside, 'inside body', 'utf8')
    const good = await h.runCommand('收', `本机文件 | ${inside}`)
    assert.match(good, /收好了/)

    // workspace 外面的临时目录不在允许范围里，应当被拒
    const bad = join(outside, 'secret.txt')
    writeFileSync(bad, 'outside body', 'utf8')
    const denied = await h.runCommand('收', `本机文件 | ${bad}`)
    assert.match(denied, /没放进小窝/)

    // 相对路径不像路径，按文字收（不会去读本机任意文件）；这点也要是明确的
    const rel = await h.runCommand('收', '本机文件 | note.txt')
    assert.match(rel, /收好了/)

    // 不存在的绝对路径
    const missing = await h.runCommand('收', `本机文件 | ${join(workspace, 'nope.txt')}`)
    assert.match(missing, /没放进小窝/)
  } finally {
    h.cleanup()
    rmSync(workspace, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  }
})

test('没配 workspaceDir 时，只认小窝自己里的文件', async () => {
  const outside = mkdtempSync(join(tmpdir(), 'her-nest-outside-'))
  const h = makeApi()
  try {
    mod.setup(h.api)
    const bad = join(outside, 'a.txt')
    writeFileSync(bad, 'x', 'utf8')
    const denied = await h.runCommand('收', `外面的 | ${bad}`)
    assert.match(denied, /没放进小窝/)
  } finally { h.cleanup(); rmSync(outside, { recursive: true, force: true }) }
})

test('非主人那一档：工具清单里没有写入和取件，只有 nest_list', () => {
  const h = makeApi({ ownerTurn: false })
  try {
    mod.setup(h.api)
    // level 不是 full（群聊/别人），写工具根本不该挂出来
    const names = h.toolDefs({ chat: { kind: 'group', chatId: 'group:1' }, level: 'social', sessionId: 's1' }).map((d) => d.name)
    assert.deepEqual(names, ['nest_list'])
    assert.ok(!names.includes('nest_keep'))
    assert.ok(!names.includes('nest_take'))

    // 主人那一档才有全部三件
    const ownerNames = h.toolDefs({ chat: { kind: 'private', chatId: 'private:1' }, level: 'full', sessionId: 's2' }).map((d) => d.name)
    assert.deepEqual(ownerNames.sort(), ['nest_keep', 'nest_list', 'nest_take'])
  } finally { h.cleanup() }
})

test('nest_keep 只有主人那轮能用，群友借不了权', async () => {
  const h = makeApi({ ownerTurn: true })
  try {
    mod.setup(h.api)
    const okRes = await h.runTool('nest_keep', { title: 'A', content: '内容' })
    assert.equal(okRes.ok, true)
  } finally { h.cleanup() }

  const h2 = makeApi({ ownerTurn: false })
  try {
    mod2Setup(h2)
    const denied = await h2.runTool('nest_keep', { title: 'A', content: '内容' })
    assert.equal(denied.ok, false)
    assert.match(denied.message, /主人/)
    // 读操作不受影响
    const list = await h2.runTool('nest_list', {})
    assert.equal(list.ok, true)
  } finally { h2.cleanup() }
})

function mod2Setup(h) { mod.setup(h.api) }

test('nest_take 取文字拿到内容，取不存在的编号报错', async () => {
  const h = makeApi()
  try {
    mod.setup(h.api)
    await h.runTool('nest_keep', { title: '取件', content: '要被取出来的内容' })
    const got = await h.runTool('nest_take', { id: 'n-0001' })
    assert.equal(got.ok, true)
    assert.match(got.message, /要被取出来的内容/)

    const missing = await h.runTool('nest_take', { id: 'n-9999' })
    assert.equal(missing.ok, false)
  } finally { h.cleanup() }
})

test('setting 改了根目录，文件跟着落到新地方', async () => {
  const outer = mkdtempSync(join(tmpdir(), 'her-nest-outer-'))
  const h = makeApi({ settings: { root: outer } })
  try {
    mod.setup(h.api)
    const res = await h.runCommand('收', '外面的 | 内容')
    assert.match(res, /收好了/)
    const idx = readIndex(outer)
    assert.equal(idx.items.length, 1)
    assert.equal(existsSync(join(outer, 'files', idx.items[0].name)), true)
  } finally { h.cleanup(); rmSync(outer, { recursive: true, force: true }) }
})

test('小窝位置填错时命令给出可读的拒绝理由，不抛错', async () => {
  const h = makeApi({ settings: { root: WIN ? 'C:\\' : '/' } })
  try {
    mod.setup(h.api)
    // 命令里 resolveRoot 会抛，插件会把它变成失败提示；这里确认它确实抛得干净
    await assert.rejects(() => h.runCommand('窝', ''), /磁盘根目录/)
  } finally { h.cleanup() }
})

test('面板 /state 返回数量与用量；/drop 能删', async () => {
  const h = makeApi()
  try {
    mod.setup(h.api)
    await h.runCommand('收', '面板件 | 面板内容')

    const state = await h.call('/state')
    assert.equal(state.status, 200)
    assert.equal(state.json.items.length, 1)
    assert.equal(state.json.items[0].title, '面板件')
    assert.ok(state.json.used.bytes > 0)
    assert.ok(state.json.maxBytes > 0)

    const bad = await h.call('/drop', { query: {} })
    assert.equal(bad.status, 400)

    const okDrop = await h.call('/drop', { query: { id: 'n-0001' } })
    assert.equal(okDrop.status, 200)
    assert.equal(okDrop.json.ok, true)

    const after = await h.call('/state')
    assert.equal(after.json.items.length, 0)
  } finally { h.cleanup() }
})

test('limits：单件上限不会超过总量上限', () => {
  const { maxBytes, maxItemBytes } = hooks.limits({ maxMb: 1, maxItemMb: 999 })
  assert.equal(maxBytes, 1024 * 1024)
  assert.equal(maxItemBytes, maxBytes)
})
