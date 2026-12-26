import { useEffect, useState, type ReactNode } from 'react'
import { ChevronRight, Layers, Link2, Link2Off, LockKeyhole, PanelTop, Plus, Workflow } from 'lucide-react'
import { resolveReference, type Draft } from './canvas-mentions'
import { InspectorPopover } from './inspector-popover'
import { mentionOptions, type MentionSource } from './mention-picker'
import { activeMentions, sameRef, selectedPins, sendsOutput, type ContextLinks, type ContextRef } from './node-context'
import { sourceName } from './pin-editor'
import { runPath, upstreamOf } from './plan'
import { pinsFor, type ProjectPin } from './project-pins'
import type { CanvasDoc, Mention, Step } from './shared'
import { message } from './workspace'
import './context-editor.css'

function compact(context: ContextLinks) {
  const entries = Object.entries(context).filter(([, value]) => Array.isArray(value) ? value.length : value)
  return entries.length ? Object.fromEntries(entries) as ContextLinks : undefined
}

// A new mention of a previously removed target starts attached.
export function contextForMentions(context: ContextLinks | undefined, mentions: Mention[]) {
  if (!context?.detachedMentions) return context
  return compact({ ...context, detachedMentions: context.detachedMentions.filter(ref => mentions.some(m => sameRef(ref, m))) })
}

function toggle(ids: string[] = [], id: string) {
  return ids.includes(id) ? ids.filter(value => value !== id) : [...ids, id]
}

type RowProps = {
  name: string
  reason: string
  connected?: boolean
  disabled?: boolean
  change?: () => void
  children?: ReactNode
}

function ContextRow({ name, reason, connected = true, disabled, change, children }: RowProps) {
  const [expanded, setExpanded] = useState(false)
  const action = connected ? 'Detach' : 'Connect'
  return (
    <div className="context-row" data-connected={connected}>
      <details onToggle={event => {
        event.stopPropagation()
        setExpanded(event.currentTarget.open)
      }}>
        <summary title={name}>
          <ChevronRight />
          <span><strong>{name}</strong><span>{reason}</span></span>
        </summary>
        {expanded && children && <div className="context-body output">{children}</div>}
      </details>
      {change ? (
        <button type="button" aria-label={action + ' ' + name} aria-description={reason}
          disabled={disabled} onClick={change}>
          {connected ? <Link2Off /> : <Link2 />}{action}
        </button>
      ) : <LockKeyhole aria-label="Inherited" />}
    </div>
  )
}

function ReferenceContent({ target, source }: { target: ContextRef; source: MentionSource }) {
  const ref = resolveReference(target, source.workspace.documents, source.projectId)
  if (!ref) return 'Reference unavailable'
  const nodes = 'node' in ref ? [ref.node] : ref.nodes
  const progress = 'node' in ref ? new Map([[ref.node.id, ref.node.output]])
    : new Map(ref.progress.map(event => [event.nodeId, event.output]))
  if (!nodes.length) return 'Empty canvas'
  return nodes.map(node => (
    <div key={node.id}>
      {'nodes' in ref && <strong>{node.title.trim() || node.id}</strong>}
      {node.proposal !== undefined && <div>{node.rejected ? 'Rejected proposal' : 'Pending proposal'}</div>}
      <div>{node.instruction ?? node.proposal}</div>
      {progress.get(node.id) && <div className="context-output">{progress.get(node.id)}</div>}
    </div>
  ))
}

type ContextProps = {
  source: MentionSource
  value?: ContextLinks
  disabled: boolean
  onChange: (value?: ContextLinks) => void
} & ({ node: Step; doc: CanvasDoc; draft?: never } | { node?: never; doc?: never; draft?: Draft })

function ContextFields({ source, node, doc, draft, value, disabled, onChange }: ContextProps) {
  const { projectId, workspace: { documents } } = source
  const [pins, setPins] = useState<ProjectPin[]>()
  const [rules, setRules] = useState<{ path: string; text: string }[]>()
  const [pinError, setPinError] = useState('')
  const [ruleError, setRuleError] = useState('')
  const [query, setQuery] = useState<string>()
  useEffect(() => {
    window.graphit.listPins(projectId).then(setPins).catch(e => setPinError(message(e)))
    window.graphit.projectRules(projectId).then(setRules).catch(e => setRuleError(message(e)))
  }, [projectId])

  function edit(patch: ContextLinks) {
    if (!disabled) onChange(compact({ ...value, ...patch }))
  }

  const applicable = pinsFor({ pins }, doc?.id, node?.id)
  const included = selectedPins(applicable, value)
  const evidence = node?.resultEvidence
  const fields = node ? [
    { name: 'Title', mentions: node.mentions?.title ?? [] },
    { name: 'Instructions', mentions: node.mentions?.instruction ?? [] },
  ] : [{ name: 'Message', mentions: draft?.mentions ?? [] }]
  const mentions = fields.flatMap(field => field.mentions)
  const active = activeMentions(mentions, value)
  const links = value?.references ?? []
  const targets = [...mentions, ...links].filter((target, i, all) => all.findIndex(ref => sameRef(ref, target)) === i)
  const options = mentionOptions(source, '', node?.id).map(option => {
    const { id, nodeId, context } = option
    // The mention picker adds a tooltip for duplicate names. Keep the target
    // distinguishable in the editor even when two nodes have identical text.
    const origin = context.includes('\n') ? [context.split('\n')[0], id, nodeId].join(' · ') : context
    return { ...option, origin }
  })

  function reference({ id, nodeId }: ContextRef) {
    const target = nodeId === undefined ? { id } : { id, nodeId }
    const matches = (ref: ContextRef) => sameRef(ref, target)
    const option = options.find(matches)
    const origins = fields.filter(field => field.mentions.some(matches)).map(field => field.name)
    const connected = active.some(matches) || links.some(matches)
    const reason = origins.length ? origins.join(' + ') + ' mention' : 'Linked ' + (nodeId ? 'node' : 'canvas')
    const live = origins.length && !nodeId
    const access = !option ? 'Unavailable' : live ? connected ? 'Live access' : 'Snapshot detached · Live access'
      : connected ? 'Snapshot only' : 'Detached'
    return (
      <ContextRow key={JSON.stringify(target)} name={option?.name ?? 'Missing reference'}
        reason={[reason, option?.origin, access].filter(Boolean).join(' · ')}
        connected={connected} disabled={disabled || (!option && !connected)}
        change={() => edit({
          references: links.filter(ref => !matches(ref)),
          detachedMentions: connected && origins.length ? [...(value?.detachedMentions ?? []), target]
            : value?.detachedMentions?.filter(ref => !matches(ref)),
        })}>
        <ReferenceContent target={target} source={source} />
      </ContextRow>
    )
  }

  const path = doc && runPath(doc.graph)
  const parents = path && node && path.parents.get(node.id)
  const upstream = path && node && upstreamOf(path.order, path.parents).get(node.id)
  const outputs = options.filter(option => option.id === doc?.id && option.nodeId && upstream?.has(option.nodeId))
  const available = query === undefined ? [] : options.filter(option =>
    option.name.toLowerCase().includes(query.trim().toLowerCase()) && !targets.some(ref => sameRef(ref, option)))

  return (
    <>
      <div className="context-toolbar">
        <strong>Context</strong>
        <button type="button" disabled={disabled} aria-expanded={query !== undefined}
          onClick={() => setQuery(query === undefined ? '' : undefined)}><Plus />Add reference</button>
      </div>
      {query !== undefined && (
        <div className="context-options">
          <input autoFocus type="search" value={query} placeholder="Search canvases and nodes" aria-label="Search references"
            onChange={event => setQuery(event.target.value)} />
          <div className="context-results">
            {!available.length && <div role="status">No matching references</div>}
            {available.map(({ id, nodeId, name, origin }) => (
              <button type="button" key={JSON.stringify([id, nodeId])} disabled={disabled} aria-label={'Connect ' + name}
                aria-description={origin || 'Canvas'} title={origin ? name + '\n' + origin : name}
                onClick={() => {
                  edit({ references: [...links, nodeId === undefined ? { id } : { id, nodeId }] })
                  setQuery(undefined)
                }}>
                {nodeId ? <PanelTop /> : <Workflow />}<span className="mention-name">{name}</span>
                {origin && <span>{origin}</span>}
              </button>
            ))}
          </div>
        </div>
      )}
      {ruleError && <div role="alert">{ruleError}</div>}
      {rules?.map(({ path, text }) => (
        <ContextRow key={path} name={path} reason="Inherited project rules">{text}</ContextRow>
      ))}
      {targets.map(reference)}
      {pinError && <div role="alert">{pinError}</div>}
      {applicable.map(pin => (
        <ContextRow key={pin.id} name={pin.text} connected={included.includes(pin)} disabled={disabled}
          reason={pin.scope[0].toUpperCase() + pin.scope.slice(1) + ' ' + pin.kind + ' · ' + sourceName(pin.source, documents)}
          change={() => edit({ excludedPins: toggle(value?.excludedPins, pin.id) })} />
      ))}
      {outputs.map(({ nodeId, name, origin, context }) => {
        if (!nodeId || !parents) return null
        const direct = parents.has(nodeId)
        const connected = sendsOutput(value, nodeId, direct)
        const result = doc?.progress.find(event => event.nodeId === nodeId && event.status === 'completed')
        const reason = direct ? 'Direct parent' : 'Earlier ancestor'
        const status = connected ? result ? 'Included' : 'On completion'
          : !direct || outputs.length > parents.size ? 'On demand' : 'Detached'
        return (
          <ContextRow key={nodeId} name={name + ' output'}
            reason={[reason, status, context !== origin && origin].filter(Boolean).join(' · ')}
            connected={connected} disabled={disabled} change={() => edit(direct
              ? { excludedParents: toggle(value?.excludedParents, nodeId) }
              : { includedAncestors: toggle(value?.includedAncestors, nodeId) })}>
            {result?.output || 'No completed output'}
          </ContextRow>
        )
      })}
      {evidence && (
        <ContextRow name={evidence.source} reason={evidence.failed ? 'Failed check' : 'Follow-up evidence'}
          connected={!value?.excludeEvidence} disabled={disabled}
          change={() => edit({ excludeEvidence: value?.excludeEvidence ? undefined : true })}>
          {evidence.quote}{evidence.note && <div>{evidence.note}</div>}
        </ContextRow>
      )}
      {(!pins && !pinError || !rules && !ruleError) ? <div role="status">Loading…</div>
        : pins && rules && !rules.length && !applicable.length && !targets.length && !outputs.length && !evidence &&
          <div role="status">No context</div>}
    </>
  )
}

export function ContextEditor(props: ContextProps) {
  return (
    <InspectorPopover label="Context" icon={<Layers className={props.value ? 'context-edited' : undefined} />}
      className="context-editor">
      <ContextFields key={props.source.projectId} {...props} />
    </InspectorPopover>
  )
}
