// 她的小窝：把聊天里产出的东西收进一个主人指定的本地目录，按件记账、有容量上限。
// 只是归档，不发消息、不联网、不启动别的程序；所有文件都落在小窝根目录里面。

/** @type {import('../aurabot').AurabotModule} */
import { join, resolve } from 'node:path'

import { ensureRoot, formatBytes, findItems, keep, keepFromPath, readIndex, readItem, resolveRoot, drop, usageOf } from './lib/nest.js'
import { keptText, listText } from './lib/render.js'

const DEFAULTS = { root: '', maxMb: 512, maxItemMb: 32, note: true }

// 测试钩子：把内部用的函数挂出来，测试不用真的起一个 api
export const hooks = {}

const num = (v, fallback) => {
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}

function limits(settings) {
  const maxBytes = Math.max(1, num(settings.maxMb, DEFAULTS.maxMb)) * 1024 * 1024
  const maxItemBytes = Math.max(1, num(settings.maxItemMb, DEFAULTS.maxItemMb)) * 1024 * 1024
  // 单件上限不能比总量还大，否则「超了总量」的提示永远走不到
  return { maxBytes, maxItemBytes: Math.min(maxItemBytes, maxBytes) }
}

/** 「标题 | 内容」切成两半；只有一段时，标题从内容里取前 24 个字。 */
export function splitTitle(arg) {
  const text = String(arg ?? '').trim()
  if (!text) return null
  const bar = text.indexOf('|')
  if (bar >= 0) {
    const title = text.slice(0, bar).trim()
    const body = text.slice(bar + 1).trim()
    if (!body) return { title: title || '', body: '' }
    return { title: title || body.slice(0, 24), body }
  }
  return { title: text.slice(0, 24), body: text }
}

/**
 * 这段内容看起来是不是一个文件路径？
 * 只认「盘符开头」「UNC」「以 / 或 ~ 开头」这几种明确的写法；
 * 一段普通文字里带个斜杠不该被当成路径，但也别把相对路径当正文收进去。
 */
export function looksLikePath(text) {
  const s = String(text ?? '').trim()
  if (!s || /\s/.test(s)) return false
  return /^[a-zA-Z]:[\\/]/.test(s) || /^\\\\/.test(s) || /^[/~]/.test(s)
}

hooks.splitTitle = splitTitle
hooks.limits = limits

export default {
  id: 'her-nest',
  name: '她的小窝',
  version: '1.0.0',
  api: 1,
  description: '把聊天里产出的东西收进一个主人指定的本地目录：按件记编号、算容量、能翻能扔；位置和上限都在面板里改',
  defaults: DEFAULTS,
  settings: [
    { key: 'root', label: '小窝放在哪', type: 'text', placeholder: '留空 = 插件数据目录里的 nest/', hint: '填绝对路径可以放外面，比如 D:\\她的小窝；不能直接填盘符根目录' },
    { key: 'maxMb', label: '整个小窝最多占多少 MB', type: 'number', min: 8, max: 102400, step: 8, hint: '超了就不收新东西，会告诉她还差多少。默认 512 MB' },
    { key: 'maxItemMb', label: '单件最多多少 MB', type: 'number', min: 1, max: 102400, step: 1, hint: '超过单件上限的直接拒收，免得一条大文件把小窝塞满。默认 32 MB' },
    { key: 'note', label: '第一次建窝时放一份说明', type: 'switch', hint: '在小窝根目录写一份「关于这个小窝.md」，方便自己用资源管理器打开时看懂' },
  ],
  navGroup: 'self',

  setup(api) {
    const dataDir = api.dataDir()

    const settings = () => ({ ...DEFAULTS, ...(api.settings() || {}) })

    // 根目录每次现算：主人改了设置不用重载模块
    const nest = () => resolveRoot(settings().root, dataDir)

    // 第一次真正用到小窝时建好它；「放一份说明」关掉就不写那份 md
    const ready = () => {
      const root = nest()
      const wantNote = settings().note !== false
      return wantNote ? ensureRoot(root) : ensureRoot(root, { note: false })
    }

    let cached = null
    const index = () => {
      const root = nest()
      if (!cached || cached.root !== root) cached = { root, data: readIndex(root) }
      return cached.data
    }

    /**
     * 允许从哪些目录收本机文件。只收主人自己指过的两个地方：
     * 小窝自己，和插件的 workspaceDir。别的路径一律不收——
     * 免得聊天里一句「收一下 C:\Windows\...」就把系统文件搬进小窝。
     */
    const allowedRoots = () => {
      const roots = []
      try { roots.push(nest()) } catch {}
      const workspace = String(api.config()?.workspaceDir || '').trim()
      if (workspace) roots.push(workspace)
      return roots
    }

    function summarize() {
      const idx = index()
      const used = usageOf(idx)
      const { maxBytes, maxItemBytes } = limits(settings())
      return { root: nest(), used, maxBytes, maxItemBytes, items: idx.items.length }
    }

    // ---------- 主人命令 ----------

    api.command({
      name: '窝',
      aliases: ['小窝'],
      desc: '看小窝里有什么：/窝 或 /窝 2 翻页，/窝 关键词 找东西',
      run: async (arg) => {
        const idx = index()
        const used = usageOf(idx)
        const { maxBytes } = limits(settings())
        const q = String(arg || '').trim()
        // 纯数字当页码
        const page = /^\d+$/.test(q)
        const items = findItems(idx, page ? '' : q)
        return listText({ items, used, maxBytes, offset: page ? Math.max(0, Number(q) - 1) : 0, query: page ? '' : q })
      },
    })

    api.command({
      name: '收',
      desc: '往小窝里收一件：/收 标题 | 一段文字　或　/收 标题 | 文件绝对路径',
      run: async (arg, msg) => {
        const parsed = splitTitle(arg)
        if (!parsed || !parsed.body) return '要收什么呀：/收 标题 | 内容'
        const idx = index()
        const root = ready()
        const { maxBytes, maxItemBytes } = limits(settings())

        // 内容是本机路径就当文件收，否则当文字存
        const got = looksLikePath(parsed.body)
          ? keepFromPath({
            src: parsed.body,
            allowedRoots: allowedRoots(),
            root,
            index: idx,
            title: parsed.title,
            kind: '文件',
            maxBytes,
            maxItemBytes,
            source: msg?.chatId || '',
          })
          : keep({
            root,
            index: idx,
            data: Buffer.from(parsed.body, 'utf8'),
            name: `${parsed.title || 'note'}.md`,
            title: parsed.title,
            kind: '文字',
            maxBytes,
            maxItemBytes,
            source: msg?.chatId || '',
          })

        if (!got.ok) return `没放进小窝：${got.reason}`
        api.log.debug?.(`her-nest: 收了 ${got.item.id}（${formatBytes(got.item.bytes)}）`)
        return keptText({ item: got.item, duplicate: got.duplicate, used: usageOf(idx), maxBytes })
      },
    })

    api.command({
      name: '扔',
      desc: '从小窝里扔掉一件：/扔 n-0003',
      run: async (arg) => {
        const id = String(arg || '').trim()
        if (!id) return '要扔哪件：/扔 n-0003（编号在 /窝 里看）'
        const idx = index()
        const got = drop({ root: nest(), index: idx, id })
        if (!got.ok) return got.reason
        return `扔掉了 ${got.item.id}　${got.item.title}，空出 ${formatBytes(got.item.bytes)}。`
      },
    })

    api.command({
      name: '窝账',
      desc: '小窝占了多大、还剩多少',
      run: async () => {
        const s = summarize()
        const pct = s.maxBytes ? Math.round((s.used.bytes / s.maxBytes) * 100) : 0
        return [
          `小窝：${s.root}`,
          `已用 ${formatBytes(s.used.bytes)} / ${formatBytes(s.maxBytes)}（${pct}%），共 ${s.used.count} 件`,
          `单件上限 ${formatBytes(s.maxItemBytes)}`,
        ].join('\n')
      },
    })

    // ---------- 她自己的工具 ----------

    api.tool(({ chat, level, sessionId }) => {
      if (chat.kind === 'system') return []
      // 小窝是私人的：写操作和取件都只给主人。
      // 两道门——工具清单这里先按 level 挡（'full' 才是主人私聊、完整权限），
      // execute 里再用 turnSendersAllOwner 复核，群友借不了权。
      const isOwnerLevel = level === 'full'
      const allOwner = () => {
        try { return api.core.hub.turnSendersAllOwner(sessionId) } catch { return false }
      }

      const tools = [
        api.defineTool({
          name: 'nest_list',
          description: '看小窝里有什么，或者按关键词找。主人问「小窝里有什么」「上次那个东西呢」时用。',
          properties: {
            query: { type: 'string', description: '关键词，不给就列最近的' },
          },
          required: [],
          execute: async ({ query }) => {
            const idx = index()
            const used = usageOf(idx)
            const { maxBytes } = limits(settings())
            const items = findItems(idx, query || '')
            return { ok: true, message: listText({ items, used, maxBytes, query: String(query || '') }) }
          },
        }),
      ]

      // 不是主人那一档，连写入和取件的工具都不挂出来
      if (!isOwnerLevel) return tools

      tools.push(
        api.defineTool({
          name: 'nest_keep',
          description: '把一段文字或一个本机文件收进她自己的小窝归档。主人说「整理到你的小窝里」「收好」时用。',
          properties: {
            title: { type: 'string', description: '给这件起的标题，简短' },
            content: { type: 'string', description: '要收的文字内容；收文件时这里填文件的绝对路径' },
            tags: { type: 'string', description: '标签，空格分隔，可以不给' },
          },
          required: ['title', 'content'],
          execute: async ({ title, content, tags }) => {
            if (!allOwner()) return { ok: false, message: '这件事只有主人让我做，我不能替他收。' }
            const body = String(content ?? '').trim()
            if (!body) return { ok: false, message: '内容是空的。' }
            const idx = index()
            const root = ready()
            const { maxBytes, maxItemBytes } = limits(settings())
            const tagList = String(tags || '').split(/\s+/).filter(Boolean).slice(0, 8)
            const got = looksLikePath(body)
              ? keepFromPath({
                src: body,
                allowedRoots: allowedRoots(),
                root,
                index: idx,
                title: String(title || ''),
                kind: '文件',
                tags: tagList,
                maxBytes,
                maxItemBytes,
              })
              : keep({
                root,
                index: idx,
                data: Buffer.from(body, 'utf8'),
                name: `${title || 'note'}.md`,
                title: String(title || ''),
                kind: '文字',
                tags: tagList,
                maxBytes,
                maxItemBytes,
              })
            if (!got.ok) return { ok: false, message: got.reason }
            return { ok: true, message: `收好了：${got.item.id}（${formatBytes(got.item.bytes)}）` }
          },
        }),
        api.defineTool({
          name: 'nest_take',
          description: '把小窝里某一件原样取出来（文字直接给内容，文件给它的本地路径）。主人说「把小窝里那个 xx 拿来」时用。',
          properties: {
            id: { type: 'string', description: '编号，比如 n-0003' },
          },
          required: ['id'],
          execute: async ({ id }) => {
            if (!allOwner()) return { ok: false, message: '小窝里的东西只有主人能取。' }
            const idx = index()
            const key = String(id || '').trim().toLowerCase()
            const item = idx.items.find((it) => it.id.toLowerCase() === key)
            if (!item) return { ok: false, message: `小窝里没有 ${key}。` }
            const root = nest()
            if (item.kind === '文字') {
              const buf = readItem(root, item)
              if (!buf) return { ok: false, message: '这件的内容找不到了，可能被手动删了。' }
              return { ok: true, message: `${item.id} ${item.title}：\n${buf.toString('utf8').slice(0, 4000)}` }
            }
            const file = join(root, 'files', item.name)
            return { ok: true, message: `${item.id} ${item.title}：${file}` }
          },
        }),
      )

      return tools
    })

    api.rule(() => '你有一个自己的小窝（本地归档目录），能收文字和文件、能翻、能扔。主人说「整理到你的小窝里」时用 nest_keep 收进去，问「小窝里有什么」时用 nest_list 看。收和扔只有主人让你做的时候才做。')

    // ---------- 面板接口 ----------

    api.route('/state', async () => {
      const s = summarize()
      const idx = index()
      return {
        ...s,
        items: findItems(idx, '').slice(0, 100).map((it) => ({
          id: it.id, title: it.title, kind: it.kind, bytes: it.bytes, tags: it.tags, at: it.at,
        })),
      }
    }, { access: 'panel' })

    api.route('/drop', async (req, res) => {
      const { query } = api.core.http
      const id = String(query(req).id || '').trim()
      if (!id) {
        api.core.http.send(res, 400, { ok: false, reason: '要给 id' }, 'application/json')
        return
      }
      const idx = index()
      const got = drop({ root: nest(), index: idx, id })
      api.core.http.send(res, got.ok ? 200 : 400, got, 'application/json')
    }, { access: 'panel' })

    api.onDispose(() => {
      // 索引每次写完就落盘了，这里只要把缓存丢掉，别让旧根目录的内容跟着下一次读取
      cached = null
    })

    return { root: nest, summary: summarize, list: () => findItems(index(), '') }
  },
}
