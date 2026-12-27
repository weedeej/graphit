import { useId, useLayoutEffect, useRef, useState, type MouseEventHandler, type ReactNode } from 'react'
import { ChevronDown, Ellipsis, Flag, NotepadText, PanelTop, Play, RotateCcw, Trash2, X } from 'lucide-react'
import { ActivityEntry, ActivityFeed } from './activity-entry'
import { appRestartAfterEdit, setAppRestart } from './app-restart'
import { AppRestartControl } from './app-restart-control'
import { Status, waitingLabel } from './canvas'
import type { Draft } from './canvas-mentions'
import { ChatComposer, type ComposerState } from './chat-composer'
import { ChildNeedsEditor } from './child-needs-editor'
import { ComparisonButton } from './comparison-view'
import { ContextEditor, contextForMentions } from './context-editor'
import { GitButton } from './git-inspector'
import { InspectorPopover } from './inspector-popover'
import { useMentionPicker, type MentionSource } from './mention-picker'
import { chooseModel } from './model-preferences'
import { ModelSettingsButton } from './model-settings'
import { PinResultButton } from './pin-editor'
import { startNodeId } from './plan'
import { EvidenceQuote, ResultOutput } from './result-actions'
import { BranchResultButton } from './result-branch'
import type { ResultNote } from './result-evidence'
import type { Activity, Progress, Step } from './shared'
import { UsageButton } from './usage-inspector'
import type { Document, NodeProgress, Workspace } from './workspace'
import { WriteScopeEditor } from './write-scope-editor'
import './node-inspector.css'

function Close({ onClick }: { onClick: () => void }) {
  return <button onClick={onClick} title="Close" aria-label="Close"><X /></button>
}

type ActivityProps = {
  doc: Document
  title: string
  waiting: (nodeId: string) => boolean
  select: (id: string) => void
  close: () => void
  results: Map<string, Progress>
}

export function ActivityPanel({ doc, title: canvasTitle, results, waiting, select, close }: ActivityProps) {
  const { activity, progress, graph } = doc

  const logged = new Set(activity.map(item => item.nodeId))
  const nodes = new Map(graph.nodes.map(node => [node.id, node]))
  const start = startNodeId(graph)
  function nodeName(id: string) {
    return nodes.get(id)?.title.trim() || (id === start ? 'Start Node' : 'Untitled node')
  }
  function link(id: string) {
    const title = nodeName(id)
    return (
      <button className="activity-node" key={id} aria-label={'Show ' + title} onClick={() => select(id)}
        aria-description={waiting(id) ? waitingLabel : undefined}>
        <Status event={results.get(id)} waiting={waiting(id)} />
        <span>{title}</span>
      </button>
    )
  }
  return (
    <aside className="activity-panel" aria-label="Activity">
      <div className="inspector-head"><h2>Activity</h2><Close onClick={close} /></div>
      <ActivityFeed activity={activity} progress={progress} className="activity-feed" role="log">
        {activity.map((item, index) => (
          <div className="activity-item" key={JSON.stringify([item.nodeId, item.id])}>
            {item.nodeId !== activity[index - 1]?.nodeId && link(item.nodeId)}
            <ActivityEntry item={item} active={results.get(item.nodeId)?.status === 'running' && !waiting(item.nodeId)}
              followUp={{ projectId: doc.projectId, source: canvasTitle + ' · ' + nodeName(item.nodeId) }} />
          </div>
        ))}
        {progress.filter(event => !logged.has(event.nodeId)).map(event => link(event.nodeId))}
      </ActivityFeed>
    </aside>
  )
}

type InspectorProps = {
  doc: Document
  node: Step
  event?: NodeProgress
  changeComposer?: (turn: NodeProgress, state: ComposerState) => void
  activity: Activity[]
  locked: boolean
  source: MentionSource & { workspace: Pick<Workspace, 'update' | 'projects'> }
  update: (node: Step, field?: 'title' | 'instruction') => void
  close: () => void
  remove?: () => void
  review?: ReactNode
  questions?: ReactNode
  start?: MouseEventHandler<HTMLButtonElement>
  retry?: () => void
}

function NodeActivity({ activity, children }: { activity: Activity[]; children: ReactNode }) {
  const [expanded, setExpanded] = useState(true)
  const id = useId()
  return (
    <section className="inspector-activity">
      <h3>
        <button type="button" aria-label="Toggle activity" aria-expanded={expanded} aria-controls={expanded ? id : undefined}
          onClick={() => setExpanded(!expanded)}>
          Activity <ChevronDown aria-hidden="true" />
        </button>
      </h3>
      {expanded && (
        <ActivityFeed id={id} activity={activity} className="activity-feed" role="log" aria-label="Activity" tabIndex={0}>
          {children}
        </ActivityFeed>
      )}
    </section>
  )
}

export function Inspector({ doc, node, event, activity, locked, source, changeComposer,
  update, close, remove, review, questions, start, retry }: InspectorProps) {
  const isStart = node.id === startNodeId(doc.graph)
  const name = node.title.trim() || (isStart ? 'Start Node' : 'Untitled node')
  const origin = source.canvasName(doc, source.workspace.documents) + ' · ' + name
  const latestAttempt = (canvas: Document) => canvas.usageAttempts?.findLast(attempt => attempt.nodeId === node.id)?.attemptId
  const attemptId = latestAttempt(doc)
  const resultOrigin = { canvasId: doc.id, nodeId: node.id, attemptId }
  const steerInput = useRef<HTMLTextAreaElement>(null)
  const submitted = useRef<{ button: HTMLButtonElement; attemptId?: string }>(null)

  useLayoutEffect(() => {
    const answer = submitted.current
    if (!answer) return
    // The button stays disabled until the question closes or the reply fails.
    if (answer.button.isConnected && answer.button.disabled && !doc.stopping) return
    submitted.current = null
    if (answer.attemptId === attemptId && document.activeElement === document.body) {
      steerInput.current?.focus({ preventScroll: true })
    }
  })

  async function saveNotes(notes: ResultNote[]) {
    if (!event?.output) return
    await window.graphit.saveResultNotes(doc.id, node.id, event.output, notes, attemptId)
    source.workspace.update(doc.id, current => {
      // A retry may have replaced this result while the write was in flight.
      const index = current.progress.findIndex(result => result.nodeId === node.id)
      const result = current.progress[index]
      if (!result || latestAttempt(current) !== attemptId || result.output !== event.output ||
        result.status !== event.status || (!attemptId && result !== event)) return current
      const updated = { ...result }
      if (notes.length) updated.resultNotes = notes
      else delete updated.resultNotes
      return { ...current, progress: current.progress.with(index, updated) }
    })
  }

  function updateDraft(field: 'title' | 'instruction', draft: Draft) {
    const updated = { ...node, [field]: draft.text }
    const mentions = { ...node.mentions }
    if (draft.mentions.length) mentions[field] = draft.mentions
    else delete mentions[field]
    if (mentions.title || mentions.instruction) updated.mentions = mentions
    else delete updated.mentions
    if (node.context?.detachedMentions) {
      updated.context = contextForMentions(node.context, [...(mentions.title ?? []), ...(mentions.instruction ?? [])])
      if (!updated.context) delete updated.context
    }
    update(field === 'instruction' ? appRestartAfterEdit(node, updated) : updated, field)
  }

  const options = { source, readOnly: locked, excludeNodeId: node.id }
  const title = useMentionPicker({
    ...options, draft: { text: node.title, mentions: node.mentions?.title ?? [] },
    update: draft => updateDraft('title', draft),
  })
  const instruction = useMentionPicker({
    ...options, draft: { text: node.instruction, mentions: node.mentions?.instruction ?? [] },
    update: draft => updateDraft('instruction', draft),
  })
  const tools = (
    <>
      {!node.additionOf && !node.pending && <GitButton canvasId={doc.id} nodeId={node.id} />}
      {!node.additionOf && !node.pending && <ComparisonButton projects={source.workspace.projects} projectId={doc.projectId} />}
      {!node.additionOf && !node.pending && <UsageButton doc={doc} nodeId={node.id} />}
      {!node.additionOf && <ContextEditor source={source} node={node} doc={doc} value={node.context}
        disabled={locked || !!review} onChange={context => {
          const updated = { ...node, context }
          if (!context) delete updated.context
          update(updated)
        }} />}
      {!node.additionOf && !node.pending && <WriteScopeEditor value={node.writeScope} disabled={locked}
        onChange={writeScope => {
          const updated = { ...node, writeScope }
          if (!writeScope) delete updated.writeScope
          update(updated)
        }} />}
      {!node.additionOf && !node.pending && <ModelSettingsButton projectId={source.projectId} value={node.modelSettings}
        disabled={locked} onChange={settings => update(chooseModel(node, settings))} />}
      {remove && <button onClick={remove} title="Delete node" aria-label="Delete node" disabled={locked} className="delete"><Trash2 /></button>}
    </>
  )
  const live = !node.additionOf && (!!questions || event?.status === 'running')
  const instructions = (
    <>
      {!live && !node.additionOf && (
        <>
          <label>Title
            <input autoFocus={!node.title && !node.instruction} placeholder="Untitled node" {...title.field} />
          </label>
          {title.list}
        </>
      )}
      {node.additionOf ? (
        <div className="output">{node.instruction}</div>
      ) : (
        <>
          <label>Instructions
            <textarea aria-label="Instructions" placeholder="What should Codex do?" {...instruction.field} />
          </label>
          {instruction.list}
          {!node.pending && !node.rejected && <AppRestartControl step={node} run={doc.run} disabled={locked}
            onChange={checked => update(setAppRestart(node, checked))} />}
        </>
      )}
    </>
  )
  const evidence = node.resultEvidence && !node.context?.excludeEvidence && <EvidenceQuote evidence={node.resultEvidence} />
  const details = (
    <>
      {evidence}
      <ChildNeedsEditor graph={doc.graph} node={node} locked={locked} update={update} />
      {review ?? ((retry || start) && <div className="node-actions">
        {retry && <button onClick={retry} disabled={locked} className="retry"><RotateCcw /> Retry node</button>}
        {start && <button onClick={start} disabled={locked}><Flag /> Set as Start Node</button>}
      </div>)}
    </>
  )
  const entries = activity.map(item => <ActivityEntry key={item.id} item={item} active={event?.status === 'running' && !questions}
    followUp={{ projectId: doc.projectId, source: origin }} />)
  if (live) {
    const Icon = isStart ? name.toLowerCase() === 'start node' ? Play : NotepadText : PanelTop
    const status = questions ? waitingLabel : 'Running'
    return (
      <aside className="node-inspector live" aria-label="Node">
        <div className="inspector-head">
          <span className="inspector-icon" aria-hidden="true"><Icon /></span>
          <h2 tabIndex={-1} aria-label={name}><textarea aria-label="Title" readOnly rows={1} value={name} /></h2>
          {!!(evidence || node.needs?.length || review || retry || start) && (
            <InspectorPopover label="More" icon={<Ellipsis />} className="inspector-details">
              {details}
            </InspectorPopover>
          )}
          <Close onClick={close} />
        </div>
        <div className="inspector-content">
          <div className="inspector-instructions">{instructions}</div>
          <section className={questions ? 'inspector-turn running waiting' : 'inspector-turn running'}
            onSubmit={({ target }) => {
              if (!questions || !(target instanceof HTMLFormElement) || !target.contains(document.activeElement)) return
              const button = target.querySelector<HTMLButtonElement>('button[type="submit"]:enabled')
              if (button) submitted.current = { button, attemptId }
            }}>
            <h3 aria-live="polite" aria-label={status}><Status event={event} waiting={!!questions} />{status}</h3>
            {questions || (event && changeComposer && (
              <ChatComposer {...source} input={steerInput} excludeNodeId={node.id} steerId={event.steerId}
                state={event.composer} change={state => changeComposer(event, state)} />
            ))}
            {event?.output && <div className="output">{event.output}</div>}
          </section>
          {activity.length > 0 && <NodeActivity activity={activity}>{entries}</NodeActivity>}
        </div>
        <div className="inspector-head inspector-tools">{tools}</div>
      </aside>
    )
  }
  return (
    <aside className="node-inspector" aria-label="Node">
      <div className="inspector-head">
        <h2 tabIndex={-1} className={node.additionOf ? 'output' : undefined}>{node.additionOf ? node.title : 'Node'}</h2>
        {tools}
        <Close onClick={close} />
      </div>
      {instructions}
      {!node.additionOf && details}
      {event && (
        <section aria-live="polite">
          <h3>
            <Status event={event} waiting={!!questions} decorative={event.status === 'stopped'} />
            {questions ? waitingLabel : event.status === 'failed' ? 'Error'
              : event.status === 'running' ? 'Running' : event.status === 'stopped' ? 'Stopped' : 'Output'}
          </h3>
          {event.status !== 'running' && event.composer?.error && (
            <div className="output composer-error" role="alert">{event.composer.error}{'\n'}{event.composer.text}</div>
          )}
          {event.output && (event.status === 'running' ? <div className="output">{event.output}</div> : (
            <ResultOutput key={attemptId ?? event.output} draftKey={event} projectId={doc.projectId} source={origin}
              extraAction={result => <>
                <PinResultButton {...result} origin={resultOrigin} />
                <BranchResultButton origin={resultOrigin} output={result.text} disabled={result.disabled} />
              </>}
              text={event.output} failed={event.status === 'failed'} plain={event.status === 'stopped'}
              notes={event.resultNotes} saveNotes={saveNotes} />
          ))}
        </section>
      )}
      {activity.length > 0 && (
        <section role="log">
          <h3>Activity</h3>
          {entries}
        </section>
      )}
    </aside>
  )
}
