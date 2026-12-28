import type { Token } from 'markdown-it'
import { parseReply, renderedReply } from './reply-markdown'
import type { PassageNote } from './result-evidence'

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

// Resolve inline and reference-style links without scanning their labels.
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

export function selectedSources(output: string, passage: Omit<PassageNote, 'note'>,
  rendered?: ReturnType<typeof renderedReply>) {
  const { quote, start, end = start + quote.length, plain } = passage
  const layout = plain ? undefined : rendered ?? renderedReply(parseReply(output))
  if (!start && end === (layout?.text ?? output).length) return sourceTargets(output)
  // Do not join unrelated words into a filename across a block boundary.
  let input = (layout?.visible(start, end) ?? quote).trim()
  const targets = new Set<string>()
  if (layout) {
    // Match the destinations, not filenames or URLs used as link labels.
    let offset = start
    const parts = []
    for (const link of layout.links) {
      if (link.end <= start || link.start >= end) continue
      if (link.start <= start && end <= link.end) return [link.url]
      targets.add(link.url)
      parts.push(layout.visible(offset, link.start))
      offset = link.end
    }
    if (targets.size) input = [...parts, layout.visible(offset, end)].join(' ').trim()
  }
  const choices = sourceTargets(input, targets)
  return !choices.length && !input.includes('\n') ? [input] : choices
}
