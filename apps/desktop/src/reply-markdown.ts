import MarkdownIt, { type Token } from 'markdown-it'

const markdown = new MarkdownIt({ html: false })

export function parseReply(text: string) {
  return markdown.parse(text, {})
}

// Share the same text nodes between the desktop and clients choosing rendered
// passages. Layout breaks (including <br>) take no space in a DOM range.
export function renderReply<T>(reply: string | Token[],
  element: (token: Token, key: number, children: (string | T)[], url?: string | null) => T,
) {
  function render(tokens: Token[]) {
    let index = 0
    function group(): (string | T)[] {
      const nodes: (string | T)[] = []
      while (index < tokens.length) {
        const key = index
        const token = tokens[index++]
        const { tag, type, content, nesting } = token
        if (token.hidden) continue
        if (nesting === -1) break
        if (!tag && type !== 'inline') {
          nodes.push(content)
          continue
        }
        const children = nesting === 1 ? group() : token.children ? render(token.children) : [content]
        if (tag === 'a' || type === 'image') {
          // The destination is visible text unless already shown as the label.
          const url = token.attrGet('href') || token.attrGet('src')
          const first = type === 'image' ? token.children?.[0] : tokens[key + 1]
          if (url && token.info !== 'auto' && !(first?.type === 'text' && first.content === url)) {
            children.push(children.length ? ' (' + url + ')' : url)
          }
          nodes.push(element(token, key, children, url))
        } else nodes.push(element(token, key, children))
      }
      return nodes
    }
    return group()
  }
  return render(typeof reply === 'string' ? parseReply(reply) : reply)
}

export function renderedReply(tokens: Token[]) {
  // Keep ranges in DOM text coordinates. Chromium inserts layout separators
  // into the visible selection, but they do not advance Range offsets.
  let text = ''
  const breaks = new Map<number, string>()
  const links: { start: number; end: number; url: string }[] = []
  const code: { start: number; end: number }[] = []
  function separate(value: string) {
    const before = breaks.get(text.length)
    if (!before || before === '\t' || before.length < value.length) breaks.set(text.length, value)
  }
  function append(children: (string | (() => void))[]) {
    for (const child of children) {
      if (typeof child === 'string') text += child
      else child()
    }
  }
  append(renderReply<() => void>(tokens, (token, _, children, url) => () => {
    const start = text.length
    const block = token.block && token.type !== 'inline'
    const separator = token.tag === 'p' ? '\n\n' : token.tag === 'td' || token.tag === 'th' ? '\t' : '\n'
    if (block || token.tag === 'br') separate(separator)
    append(children)
    if (url) links.push({ start, end: text.length, url })
    // Inline, fenced and indented code all render inside <code>.
    if (token.tag === 'code') code.push({ start, end: text.length })
    if (block) separate(separator)
  }))
  function visible(start: number, end: number) {
    let offset = start, quote = ''
    for (const [position, separator] of breaks) {
      if (position >= end) break
      if (position <= start) continue
      quote += text.slice(offset, position) + separator
      offset = position
    }
    return quote + text.slice(offset, end)
  }
  return { text, links, code, visible }
}
