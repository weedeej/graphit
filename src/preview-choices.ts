import type { Token } from 'markdown-it'
import { parseReply } from './reply-markdown'
import type { PreviewChoice } from './result-preview'
import type { PreviewContent } from './result-source'

const documentStart = /^\s*(?:<!doctype\s+html\b|<html(?:\s|>))/i

export async function loadThumbnail(projectId: string, { source, html }: PreviewChoice): Promise<PreviewContent> {
  return html === undefined ? window.graphit.openResultPreview(projectId, source) : { kind: 'html', html }
}

// Discover candidates from the reply only. The project file loader checks
// containment before reading a chosen file.
export function previewChoices(text: string, parsed?: Token[]): PreviewChoice[] {
  if (documentStart.test(text)) return [{ source: 'HTML 1', html: text }]
  if (!/\.(?:html?|png|jpe?g|webp)\b|\x60{3}|~{3}/i.test(text)) return []
  const choices: PreviewChoice[] = []
  const files = new Set<string>()
  let block = 0
  function file(reference: string | null) {
    if (!reference) return
    const source = reference.replace(/(?::\d+(?::\d+)?|#L\d+(?:-L?\d+)?)$/i, '')
    if (!/[^\\/]\.(?:html?|png|jpe?g|webp)$/i.test(source)) return
    let path: string
    try {
      path = decodeURIComponent(source).replaceAll('\\', '/')
    } catch {
      return
    }
    const local = path.replace(/^\/?[a-z]:\//i, '')
    if (local.startsWith('/') || /[:*?"<>|\x00-\x1f\x7f]/.test(local) || local.split('/').includes('..')) return
    const key = path.split('/').filter(part => part && part !== '.').join('/')
    if (files.has(key)) return
    files.add(key)
    choices.push({ source })
  }

  for (const token of parsed ?? parseReply(text)) {
    if (token.type === 'fence' && token.content.trim() &&
      (/^html?(?:\s|$)/i.test(token.info.trim()) || (!token.info && documentStart.test(token.content)))) {
      choices.push({ source: 'HTML ' + ++block, html: token.content })
    }
    let inLink = false
    for (const part of token.children ?? []) {
      // Link labels can themselves look like paths. Use only actual destinations.
      if (part.type === 'link_open') {
        inLink = true
        file(part.attrGet('href'))
      } else if (part.type === 'link_close') inLink = false
      else if (part.type === 'image') file(part.attrGet('src'))
      else if (!inLink && part.type === 'code_inline') file(part.content)
      else if (!inLink && part.type === 'text') {
        for (const [word, double, single] of part.content.matchAll(/"([^"\n]+)"|'([^'\n]+)'|[^\s()<>,"']+/g)) {
          file(double ?? single ?? word.replace(/[.;:!?]+$/, ''))
        }
      }
    }
  }
  return choices
}
