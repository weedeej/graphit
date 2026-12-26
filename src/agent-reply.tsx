import MarkdownIt, { type Token } from 'markdown-it'
import { createElement, memo, type ReactNode } from 'react'
import './agent-reply.css'

const markdown = new MarkdownIt({ html: false })

// Graphit blocks navigation. Keep destinations selectable without creating links or loading images.
function reference(key: number, token: Token, label: ReactNode[]) {
  const url = token.attrGet('href') || token.attrGet('src')
  const showUrl = url && token.info !== 'auto' && label[0] !== url
  return (
    <span key={key} className="reply-reference" data-source={url}>
      {label}{showUrl && (label.length ? ' (' + url + ')' : url)}
    </span>
  )
}

// Group paired Markdown tokens into React elements so streaming updates can reuse existing DOM.
function render(tokens: Token[]) {
  let index = 0
  function group(): ReactNode[] {
    const nodes: ReactNode[] = []
    while (index < tokens.length) {
      const key = index
      const token = tokens[index++]
      const { tag, type, content, nesting } = token
      if (token.hidden) continue
      if (nesting === -1) break
      if (nesting === 1) {
        const children = group()
        if (tag === 'a') nodes.push(reference(key, token, children))
        else if (tag === 'table') nodes.push(<div key={key} className="reply-table"><table>{children}</table></div>)
        else if (tag === 'ol') nodes.push(<ol key={key} start={Number(token.attrGet('start') ?? 1)}>{children}</ol>)
        else nodes.push(createElement(tag, { key }, children))
      } else if (type === 'inline') nodes.push(render(token.children ?? []))
      else if (type === 'image') nodes.push(reference(key, token, render(token.children ?? [])))
      else if (type === 'code_inline') nodes.push(<code key={key}>{content}</code>)
      else if (type === 'fence' || type === 'code_block') nodes.push(<pre key={key}><code>{content}</code></pre>)
      else if (type === 'softbreak' || type === 'hardbreak') nodes.push(<br key={key} />)
      else if (type === 'hr') nodes.push(<hr key={key} />)
      else nodes.push(content)
    }
    return nodes
  }
  return group()
}

export const AgentReply = memo(function AgentReply({ text }: { text: string }) {
  return <div className="agent-reply">{render(markdown.parse(text, {}))}</div>
})
