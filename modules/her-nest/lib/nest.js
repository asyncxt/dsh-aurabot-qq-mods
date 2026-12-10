// 小窝的存储层：目录边界、容量上限、索引与文件落盘。
// 这里只处理本地文件和字符串，不联网、不起进程、不碰别的模块。

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, parse, relative, resolve } from 'node:path'

export const INDEX_NAME = 'index.json'
export const FILES_DIR = 'files'
export const NOTE_NAME = '关于这个小窝.md'

// Windows 保留名：CON.txt 这类名字建不出来，挡一下
const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i
const EMPTY_INDEX = { version: 1, seq: 0, items: [] }

/** target 是否在 base 里面。不能用 startsWith：C:\data2 会被当成在 C:\data 里面。 */
export function isInside(base, target) {
  const r = relative(resolve(base), resolve(target))
  return r === '' || (!r.startsWith('..') && !isAbsolute(r))
}

/** 把标题变成能落盘的文件名：去分隔符、去控制字符、避开保留名，限长。 */
export function safeName(name, fallback = 'note') {
  let s = String(name ?? '')
    .replace(/[\\/:*?"<>|]/g, '-')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  s = s.replace(/^\.+/, '').trim()
  if (!s) s = fallback
  if (RESERVED.test(s.replace(/\.[^.]*$/, ''))) s = '_' + s
  return Array.from(s).slice(0, 80).join('')
}

export function formatBytes(n) {
  const v = Math.max(0, Number(n) || 0)
  if (v < 1024) return `${v} B`
  if (v < 1024 * 1024) return `${(v / 1024).toFixed(1)} KB`
  if (v < 1024 * 1024 * 1024) return `${(v / 1024 / 1024).toFixed(1)} MB`
  return `${(v / 1024 / 1024 / 1024).toFixed(2)} GB`
}

export function dayOf(ts) {
  const d = new Date(Number(ts) || Date.now())
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

export const idOf = (n) => `n-${String(n).padStart(4, '0')}`

export const sha256 = (buf) => createHash('sha256').update(buf).digest('hex')

/**
 * 小窝根目录：设置留空就用数据目录里的 nest/（跟着插件备份走）。
 * 填了就必须是绝对路径，而且不能是整个磁盘根目录（免得一次误配把整块盘当小窝）。
 * 提示语按平台给例子，不然 Linux 上会看到一条 Windows 风格的「比如」。
 */
export function resolveRoot(setting, dataDir) {
  const raw = String(setting ?? '').trim()
  if (!raw) return join(dataDir, 'nest')
  const sample = process.platform === 'win32' ? 'D:\\她的小窝' : '/home/你/她的小窝'
  if (!isAbsolute(raw)) throw new Error(`小窝目录要写绝对路径，比如 ${sample}`)
  const abs = resolve(raw)
  if (abs === parse(abs).root) throw new Error('小窝不能直接放在磁盘根目录，换个文件夹')
  return abs
}

/** 建好小窝和它的 files/，第一次进来放一份说明，方便主人自己在资源管理器里看懂。 */
export function ensureRoot(root, { note = true } = {}) {
  mkdirSync(join(root, FILES_DIR), { recursive: true })
  const file = join(root, NOTE_NAME)
  if (note && !existsSync(file)) {
    writeFileSync(file, [
      '# 她的小窝',
      '',
      '这里是 Aurabot 模块 her-nest 给她留的归档目录。',
      '',
      `- \`${FILES_DIR}/\`：她收进来的东西，文件名前面带编号（n-0001 这种）。`,
      `- \`${INDEX_NAME}\`：索引，记着每件的标题、大小、时间和标签。删了会重建不出来，挪窝时整个文件夹一起挪。`,
      '- 想腾地方可以直接删 files/ 里的文件，索引下次读的时候会跳过找不到的条目。',
      '',
      '容量上限和小窝位置在 Aurabot 面板「她的小窝」页里改。',
      '',
    ].join('\n'), 'utf8')
  }
  return root
}

function normalizeItem(it) {
  if (!it || typeof it !== 'object' || typeof it.id !== 'string') return null
  return {
    id: it.id,
    title: String(it.title ?? '没有标题').slice(0, 120),
    kind: String(it.kind ?? '文件').slice(0, 20),
    name: String(it.name ?? '').slice(0, 200),
    bytes: Math.max(0, Number(it.bytes) || 0),
    sha256: String(it.sha256 ?? ''),
    // 摘要只用来搜索：标题常常看不出内容是什么，一眼扫不全还得靠关键词
    summary: String(it.summary ?? '').slice(0, 160),
    tags: Array.isArray(it.tags) ? it.tags.filter((t) => typeof t === 'string' && t.trim()).slice(0, 8) : [],
    source: String(it.source ?? '').slice(0, 80),
    at: Number(it.at) || 0,
  }
}

/** 读索引。文件缺了、坏了都退回空索引，不让一个坏 JSON 把小窝整个卡死。 */
export function readIndex(root) {
  const file = join(root, INDEX_NAME)
  try {
    if (!existsSync(file)) return { ...EMPTY_INDEX, items: [] }
    const got = JSON.parse(readFileSync(file, 'utf8'))
    if (!got || typeof got !== 'object' || !Array.isArray(got.items)) return { ...EMPTY_INDEX, items: [] }
    const items = got.items.map(normalizeItem).filter(Boolean)
    return { version: 1, seq: Math.max(0, Number(got.seq) || 0), items }
  } catch {
    return { ...EMPTY_INDEX, items: [] }
  }
}

/** 先写 .tmp 再改名，避免写到一半断电留下半个 JSON。 */
export function writeIndex(root, index) {
  mkdirSync(root, { recursive: true })
  const file = join(root, INDEX_NAME)
  const tmp = `${file}.tmp`
  writeFileSync(tmp, `${JSON.stringify(index, null, 2)}\n`, 'utf8')
  renameSync(tmp, file)
}

export function usageOf(index) {
  let bytes = 0
  for (const it of index.items) bytes += Math.max(0, Number(it.bytes) || 0)
  return { bytes, count: index.items.length }
}

/** 新的在前；给关键词就按标题、标签、类型、编号找。 */
export function findItems(index, query) {
  const q = String(query ?? '').trim().toLowerCase()
  const list = [...index.items].sort((a, b) => b.at - a.at)
  if (!q) return list
  return list.filter((it) => {
    if (it.id.toLowerCase() === q) return true
    const hay = [it.title, it.kind, it.source, it.summary, ...it.tags].join(' ').toLowerCase()
    return hay.includes(q)
  })
}

export function itemPath(root, item) {
  const name = String(item?.name ?? '')
  if (!name) return ''
  const file = join(root, FILES_DIR, name)
  return isInside(join(root, FILES_DIR), file) ? file : ''
}

/**
 * 收一件进小窝。内容相同（sha256 一致）就不重复占地方，直接把原来那件还回去。
 * 先查单件上限和总量上限，任一超了就拒收并说明差多少——但判重放在容量判断前面：
 * 同一份内容已经在窝里了，就不该因为「现在满了」被拒。
 */
export function keep({ root, index, data, name, title, kind, tags, source, maxBytes, maxItemBytes }) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data ?? ''), 'utf8')
  if (!buf.length) return { ok: false, reason: '内容是空的，没什么可收的' }

  const digest = sha256(buf)
  const dup = index.items.find((it) => it.sha256 && it.sha256 === digest)
  if (dup) return { ok: true, item: dup, duplicate: true }

  if (buf.length > maxItemBytes) {
    return { ok: false, reason: `这一件有 ${formatBytes(buf.length)}，超过单件上限 ${formatBytes(maxItemBytes)}` }
  }
  const used = usageOf(index).bytes
  if (used + buf.length > maxBytes) {
    const left = Math.max(0, maxBytes - used)
    return {
      ok: false,
      reason: `小窝只剩 ${formatBytes(left)}（上限 ${formatBytes(maxBytes)}），放不下这 ${formatBytes(buf.length)}；先 /扔 几件旧的再来`,
    }
  }

  ensureRoot(root)
  const seq = Math.max(0, Number(index.seq) || 0) + 1
  const id = idOf(seq)
  const fileName = `${id}-${safeName(name || title || 'note')}`
  const target = join(root, FILES_DIR, fileName)
  if (!isInside(join(root, FILES_DIR), target)) return { ok: false, reason: '文件名不合法' }

  writeFileSync(target, buf)

  const item = normalizeItem({
    id,
    title: title || name || '没有标题',
    kind: kind || '文件',
    name: fileName,
    bytes: buf.length,
    sha256: digest,
    // 文字件存一段摘要，搜索时能按内容找到；文件件不读内容，留空
    summary: kind === '文字' ? buf.toString('utf8').replace(/\s+/g, ' ').slice(0, 160) : '',
    tags,
    source,
    at: Date.now(),
  })
  index.seq = seq
  index.items.push(item)
  try {
    writeIndex(root, index)
  } catch (error) {
    // 索引写不进去就把刚落的文件撤掉，别留一个没人认领的孤儿
    try { rmSync(target, { force: true }) } catch {}
    index.items.pop()
    index.seq = seq - 1
    return { ok: false, reason: `索引写不进去：${error.message}` }
  }
  return { ok: true, item, duplicate: false }
}

/**
 * 从本机已有文件收一件。只认绝对路径，而且必须落在 allowedRoots 里，
 * 免得被一句「收一下 C:\Windows\...」把系统文件搬进小窝。
 */
export function keepFromPath({ src, allowedRoots = [], maxItemBytes = 0, ...rest }) {
  const raw = String(src ?? '').trim()
  if (!raw) return { ok: false, reason: '要给一个文件路径' }
  if (!isAbsolute(raw)) return { ok: false, reason: '路径要写绝对路径' }
  const abs = resolve(raw)
  if (!allowedRoots.some((base) => base && isInside(base, abs))) {
    return { ok: false, reason: '这个位置不在允许收取的目录里' }
  }
  let info
  try {
    info = statSync(abs)
  } catch {
    return { ok: false, reason: '找不到这个文件' }
  }
  if (!info.isFile()) return { ok: false, reason: '这不是一个文件' }
  if (maxItemBytes && info.size > maxItemBytes) {
    return { ok: false, reason: `这一件有 ${formatBytes(info.size)}，超过单件上限 ${formatBytes(maxItemBytes)}` }
  }
  let data
  try {
    data = readFileSync(abs)
  } catch (error) {
    return { ok: false, reason: `读不了这个文件：${error.message}` }
  }
  return keep({ ...rest, data, name: rest.name || abs.split(/[\\/]/).pop() })
}

/** 扔掉一件：先删文件再改索引；文件本来就不在也照样把它从索引里去掉。 */
export function drop({ root, index, id }) {
  const key = String(id ?? '').trim().toLowerCase()
  if (!key) return { ok: false, reason: '要给一个编号，比如 n-0001' }
  const i = index.items.findIndex((it) => it.id.toLowerCase() === key)
  if (i < 0) return { ok: false, reason: `小窝里没有 ${key}` }
  const item = index.items[i]
  const file = itemPath(root, item)
  if (file && existsSync(file)) {
    try {
      rmSync(file, { force: true })
    } catch (error) {
      return { ok: false, reason: `文件删不掉：${error.message}` }
    }
  }
  index.items.splice(i, 1)
  try {
    writeIndex(root, index)
  } catch (error) {
    return { ok: false, reason: `索引写不进去：${error.message}` }
  }
  return { ok: true, item }
}

export function readItem(root, item) {
  const file = itemPath(root, item)
  if (!file || !existsSync(file)) return null
  try {
    return readFileSync(file)
  } catch {
    return null
  }
}
