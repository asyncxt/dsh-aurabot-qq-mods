// 把索引渲染成聊天里读得懂的文字。只做字符串拼接，不碰文件。

import { dayOf, formatBytes } from './nest.js'

export const MAX_LINES = 12

const KIND_ICON = {
  文字: '📝',
  文件: '📄',
  图片: '🖼️',
  语音: '🎙️',
  链接: '🔗',
}

export function iconOf(kind) {
  return KIND_ICON[kind] || '📄'
}

/** 一行一件：编号、图标、标题、大小、日子；有标签就挂在后面。 */
export function lineOf(item) {
  const bits = [
    `${iconOf(item.kind)} ${item.title}`,
    formatBytes(item.bytes),
    dayOf(item.at),
  ]
  if (item.tags.length) bits.push(item.tags.map((t) => `#${t}`).join(' '))
  return `${item.id}　${bits.join('　')}`
}

/**
 * 清单：超出 MAX_LINES 只列最近的，剩下的用一句话交代，不刷屏。
 * offset 用于「/窝 2」这种翻页。
 */
export function listText({ items, used, maxBytes, offset = 0, query = '' }) {
  const head = query
    ? `小窝里和「${query}」有关的（${items.length} 件）`
    : `小窝里有 ${items.length} 件，占了 ${formatBytes(used.bytes)} / ${formatBytes(maxBytes)}`

  if (!items.length) {
    return query
      ? `${head}\n没找到。换个词试试，或者发「/窝」看全部。`
      : '小窝还空着。让我收点什么进来吧：\n/收 标题 | 内容\n/收 标题 | 文件绝对路径'
  }

  const start = Math.max(0, Number(offset) || 0) * MAX_LINES
  const page = items.slice(start, start + MAX_LINES)
  const lines = [head, '']
  for (const item of page) lines.push(lineOf(item))

  const rest = items.length - start - page.length
  if (rest > 0) lines.push('', `还有 ${rest} 件没列出来，发「/窝 ${offset + 2}」接着看。`)
  else if (start > 0) lines.push('', '到底了。')
  return lines.join('\n')
}

/** 收进来以后回一句，让人知道落哪了、还剩多少地方。 */
export function keptText({ item, duplicate, used, maxBytes }) {
  const head = duplicate
    ? `这件小窝里已经有了，就是 ${item.id}，不用再占一份地方。`
    : `收好了：${item.id}　${iconOf(item.kind)} ${item.title}（${formatBytes(item.bytes)}）`
  return `${head}\n小窝现在 ${used.count} 件，用了 ${formatBytes(used.bytes)} / ${formatBytes(maxBytes)}。`
}
