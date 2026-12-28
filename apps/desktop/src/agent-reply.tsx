import { createElement, memo, type ReactNode } from 'react'
import { renderReply } from './reply-markdown'
import './agent-reply.css'

export const AgentReply = memo(function AgentReply({ text }: { text: string }) {
  const nodes = renderReply<ReactNode>(text, (token, key, children, url) => {
    const { tag, type } = token
    // Keep destinations selectable without creating links or loading images.
    if (tag === 'a' || type === 'image') return <span key={key} className="reply-reference" data-source={url}>{children}</span>
    if (tag === 'table') return <div key={key} className="reply-table"><table>{children}</table></div>
    if (tag === 'ol') return <ol key={key} start={Number(token.attrGet('start') ?? 1)}>{children}</ol>
    if (type === 'inline') return children
    if (type === 'fence' || type === 'code_block') return <pre key={key}><code>{children}</code></pre>
    if (type === 'softbreak' || type === 'hardbreak') return <br key={key} />
    if (type === 'hr') return <hr key={key} />
    return createElement(tag, { key }, children)
  })
  return <div className="agent-reply">{nodes}</div>
})
