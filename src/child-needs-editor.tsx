import { useState } from 'react'
import { Pencil, Plus, Trash2 } from 'lucide-react'
import { validChildNeeds, type ChildNeed } from './child-needs'
import { runOrder, startNodeId } from './plan'
import type { Graph, Step } from './shared'
import './child-needs-editor.css'

const kinds = { source: 'Source', artifact: 'Built artifact', runtime: 'Loaded capability' }

function producerNames(graph: Graph, child: string) {
  const incoming = new Set(graph.edges.filter(edge => edge.target === child).map(edge => edge.source))
  const names = new Map<string, string>()
  const seen = new Set<string>()
  const duplicates = new Set<string>()
  for (const node of graph.nodes) {
    if (!incoming.has(node.id) || node.additionOf !== undefined) continue
    const name = node.title.trim() || (node.id === startNodeId(graph) ? 'Start Node' : 'Untitled node')
    if (seen.has(name)) duplicates.add(name)
    seen.add(name)
    names.set(node.id, name)
  }
  if (duplicates.size) {
    const numbers = new Map(runOrder(graph).map(({ id }, i) => [id, i + 1]))
    for (const [id, name] of names) {
      if (!duplicates.has(name)) continue
      const number = numbers.get(id)
      names.set(id, (number ? number + '. ' : '') + name + ' · ' + id)
    }
  }
  return names
}

type FormProps = {
  initial?: ChildNeed
  producers: Map<string, string>
  save: (need: ChildNeed) => void
  cancel: () => void
}

function NeedForm({ initial, producers, save, cancel }: FormProps) {
  const [kind, setKind] = useState<ChildNeed['kind'] | ''>(initial?.kind ?? '')
  const [target, setTarget] = useState(initial && initial.kind !== 'source' ? initial.target : '')
  const [producerIds, setProducerIds] = useState(initial?.producerIds ?? [])
  const [reason, setReason] = useState(initial?.reason ?? '')
  const fields = { producerIds, reason }
  const need: ChildNeed | undefined = !kind ? undefined : kind === 'source'
    ? { kind, ...fields } : { kind, target, ...fields }
  const valid = need && validChildNeeds([need])

  return (
    <form className="need-form" onSubmit={event => {
      event.preventDefault()
      if (valid) save(need)
    }} onKeyDown={event => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      cancel()
    }}>
      <label>Kind
        <select autoFocus required value={kind} onChange={event => {
          setKind(event.target.value as ChildNeed['kind'])
          setTarget('')
        }}>
          <option value="" disabled />
          {Object.entries(kinds).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
        </select>
      </label>
      {kind && kind !== 'source' && <label>{kind === 'artifact' ? 'Artifact' : 'Capability'}
        <textarea required rows={1} value={target} onChange={event => setTarget(event.target.value)} />
      </label>}
      <fieldset>
        <legend>Producers</legend>
        {[...producers].map(([id, name]) => (
          <label key={id}>
            <input type="checkbox" value={id} checked={producerIds.includes(id)}
              onChange={event => setProducerIds(event.target.checked
                ? [...producerIds, id] : producerIds.filter(producer => producer !== id))} />
            {name}
          </label>
        ))}
      </fieldset>
      <label>Reason
        <textarea required value={reason} onChange={event => setReason(event.target.value)} />
      </label>
      <div className="node-actions">
        <button type="button" onClick={cancel}>Cancel</button>
        <button type="submit" disabled={!valid}>Save need</button>
      </div>
    </form>
  )
}

type EditorProps = {
  graph: Graph
  node: Step
  locked: boolean
  update: (node: Step) => void
}

export function ChildNeedsEditor({ graph, node, locked, update }: EditorProps) {
  const readOnly = locked || !!node.pending
  const needs = node.needs ?? []
  if (readOnly && !needs.length) return null
  const producers = producerNames(graph, node.id)
  if (!producers.size && !needs.length) return null

  function change(needs: ChildNeed[]) {
    const next: Step = { ...node, needs }
    if (!needs.length) delete next.needs
    update(next)
  }

  // Drafts belong to this exact set of declarations and incoming connections.
  return <NeedList key={JSON.stringify([node.id, readOnly, needs, ...producers.keys()])}
    needs={needs} producers={producers} change={readOnly ? undefined : change} />
}

function NeedList({ needs, producers, change }: {
  needs: ChildNeed[]
  producers: Map<string, string>
  change?: (needs: ChildNeed[]) => void
}) {
  const [editing, setEditing] = useState<number>()
  const form = change && editing !== undefined && (
    <NeedForm initial={needs[editing]} producers={producers} cancel={() => setEditing(undefined)}
      save={need => {
        const next = needs.slice()
        next[editing] = need
        change(next)
        setEditing(undefined)
      }} />
  )

  return (
    <div className="child-needs" role="group" aria-label="Needs">
      <div className="need-heading">
        <h3>Needs</h3>
        {change && <button disabled={!!form} onClick={() => setEditing(needs.length)}><Plus /> Add need</button>}
      </div>
      {needs.map((need, index) => (
        <div key={index} className="need-entry">
          {editing === index ? form : (
            <>
              <div className="need-heading">
                <strong>{kinds[need.kind]}</strong>
                {change && <>
                  <button title="Edit need" aria-label="Edit need" disabled={!!form} onClick={() => setEditing(index)}>
                    <Pencil />
                  </button>
                  <button title="Remove need" aria-label="Remove need" disabled={!!form}
                    onClick={() => change(needs.filter((_, i) => i !== index))}><Trash2 /></button>
                </>}
              </div>
              {need.kind !== 'source' && <div className="output">{need.target}</div>}
              <div className="need-from">From {need.producerIds.map(id => producers.get(id) ?? id).join(', ')}</div>
              <div className="output">{need.reason}</div>
            </>
          )}
        </div>
      ))}
      {editing === needs.length && <div className="need-entry">{form}</div>}
    </div>
  )
}
