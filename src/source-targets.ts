import type { Token } from 'markdown-it'
import { parseReply } from './reply-markdown'

const file = /(?:\.[\p{L}][\w-]*|[\\/][\w.-]+)(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)?$/iu

function scan(text: string, targets: Set<string>) {
  const input = text.trim()
  // A local path may itself contain spaces, even without quotes.
  if (file.test(input) && /^(?:[a-z]:)?[^\s"'()\x60]*[\\/][^<>\n"'()\x60]*$/i.test(input) &&
      !/\.\w+(?::\d+)?\s/.test(input) && !input.includes('://')) {
    targets.add(input)
    return
  }
  const tokens = /\[[^[\]\n]*\]\(\s*(?:<([^>\n]+)>|((?:[^\s()]|\([^\s()]*\))+))|\x60([^\x60\n]+)\x60|"([^"\n]+)"|'([^'\n]+)'|https?:\/\/[^\s<>"'\x60]+|[^\s\x60[\]()<>,"']+/gi
  for (const [token, path, destination, code, double, single] of input.matchAll(tokens)) {
    const target = path ?? destination ?? code ?? double ?? single ?? token.replace(/[.;:!?*)]+$/, '')
    if (path || destination || /^https?:\/\//i.test(target) || file.test(target)) targets.add(target)
  }
}

// The renderer supplies references from a formatted selection. In a whole
// result resolve inline and reference-style links without scanning their labels.
export function sourceTargets(text: string, targets = new Set<string>(), parsed?: Token[]) {
  for (const token of parsed ?? parseReply(text)) {
    if (token.type === 'fence' || token.type === 'code_block') scan(token.content, targets)
    let inLink = false
    for (const part of token.children ?? []) {
      if (part.type === 'link_open' || part.type === 'image') {
        const url = part.attrGet('href') || part.attrGet('src')
        if (url) targets.add(url)
        if (part.type === 'link_open') inLink = true
      } else if (part.type === 'link_close') inLink = false
      else if (!inLink && part.type === 'text') scan(part.content, targets)
      else if (!inLink && part.type === 'code_inline' && (file.test(part.content) || /^https?:\/\//i.test(part.content))) {
        targets.add(part.content)
      }
    }
  }
  return [...targets]
}
