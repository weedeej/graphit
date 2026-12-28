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
  return renderReply<string>(tokens, (_, __, children) => children.join('')).join('')
}
