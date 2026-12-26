import { useLayoutEffect, useRef, type MouseEventHandler, type ReactNode } from 'react'
import { Check, CircleAlert, Flag, LoaderCircle, RotateCcw, SquareTerminal, Trash2, X } from 'lucide-react'
import { AgentReply } from './agent-reply'
import { Status, waitingLabel } from './canvas'
import type { Draft } from './canvas-mentions'
import { ChatComposer, type ComposerState } from './chat-composer'
import { ChildNeedsEditor } from './child-needs-editor'
import { ComparisonButton } from './comparison-view'
import { ContextEditor, contextForMentions } from './context-editor'
import { GitButton } from './git-inspector'
import { useMentionPicker, type MentionSource } from './mention-picker'
import { ModelSettingsButton } from './model-settings'
import { PinResultButton } from './pin-editor'
import { startNodeId } from './plan'
import { EvidenceQuote, FailedCheckAction, ResultOutput } from './result-actions'
import { BranchResultButton } from './result-branch'
import type { ResultNote } from './result-evidence'
import type { Activity, Progress, Step } from './shared'
import { UsageButton } from './usage-inspector'
import type { Document, NodeProgress, Workspace } from './workspace'
import { WriteScopeEditor } from './write-scope-editor'

function Close({ onClick }: { onClick: () => void }) {
  return <button onClick={onClick} title="Close" aria-label="Close"><X /></button>
}

type ActivityEntryProps = {
  item: Omit<Activity, 'nodeId'>
  active: boolean
  projectId: string
  source: string
}

export function ActivityEntry({ item, active, projectId, source }: ActivityEntryProps) {
  if (item.kind === 'commentary') return <div className="output commentary"><AgentReply text={item.text} /></div>
  if (item.kind === 'steer') return (
    <div className={item.sender ? 'output steer' : 'output steer user'}>
      <strong>{item.sender ? 'Message from ' + item.sender : 'You steered'}</strong>
      <span>{item.text}</span>
    </div>
  )
  return (
    <>
      <div className="tool-entry">
        <SquareTerminal />
        <span className="output">{item.text}</span>
        {active && item.status === 'running' && <LoaderCircle aria-label="Running" />}
        {item.status === 'completed' && <Check aria-label="Completed" />}
        {item.status === 'failed' && <CircleAlert aria-label="Failed" />}
      </div>
      {item.status === 'failed' && <FailedCheckAction projectId={projectId} source={source} text={item.text} draftKey={item} />}
    </>
  )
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
  const feed = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const { activity, progress, graph } = doc
  useLayoutEffect(() => {
    const element = feed.current
    if (element && follow.current) element.scrollTop = element.scrollHeight
  }, [activity, progress])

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
      <div ref={feed} className="activity-feed" role="log"
        onScroll={event => {
          const element = event.currentTarget
          follow.current = element.scrollTop + element.clientHeight >= element.scrollHeight - 1
        }}
      >
        {activity.map((item, index) => (
          <div className="activity-item" key={JSON.stringify([item.nodeId, item.id])}>
            {item.nodeId !== activity[index - 1]?.nodeId && link(item.nodeId)}
            <ActivityEntry item={item} active={results.get(item.nodeId)?.status === 'running' && !waiting(item.nodeId)}
              projectId={doc.projectId} source={canvasTitle + ' · ' + nodeName(item.nodeId)} />
          </div>
        ))}
        {progress.filter(event => !logged.has(event.nodeId)).map(event => link(event.nodeId))}
      </div>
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

export function Inspector({ doc, node, event, activity, locked, source, changeComposer,
  update, close, remove, review, questions, start, retry }: InspectorProps) {
  const name = node.title.trim() || (node.id === startNodeId(doc.graph) ? 'Start Node' : 'Untitled node')
  const origin = source.canvasName(doc, source.workspace.documents) + ' · ' + name
  const latestAttempt = (canvas: Document) => canvas.usageAttempts?.findLast(attempt => attempt.nodeId === node.id)?.attemptId
  const attemptId = latestAttempt(doc)
  const resultOrigin = { canvasId: doc.id, nodeId: node.id, attemptId }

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
    update(updated, field)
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
  return (
    <aside className="node-inspector" aria-label="Node">
      <div className="inspector-head">
        {node.additionOf ? <h2 className="output">{node.title}</h2> : <h2>Node</h2>}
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
          disabled={locked} onChange={modelSettings => {
            const updated = { ...node, modelSettings }
            delete updated.inheritedModelSettings
            if (!modelSettings) delete updated.modelSettings
            update(updated)
          }} />}
        {remove && <button onClick={remove} title="Delete node" aria-label="Delete node" disabled={locked} className="delete"><Trash2 /></button>}
        <Close onClick={close} />
      </div>
      {node.additionOf ? (
        <div className="output">{node.instruction}</div>
      ) : (
        <>
          <label>Title
            <input autoFocus={!node.title && !node.instruction} placeholder="Untitled node" {...title.field} />
          </label>
          {title.list}
          {questions}
          <label>Instructions
            <textarea aria-label="Instructions" placeholder="What should Codex do?" {...instruction.field} />
          </label>
          {instruction.list}
          {node.resultEvidence && !node.context?.excludeEvidence && <EvidenceQuote evidence={node.resultEvidence} />}
          <ChildNeedsEditor graph={doc.graph} node={node} locked={locked} update={update} />
          {review ?? ((retry || start) && <div className="node-actions">
            {retry && <button onClick={retry} disabled={locked} className="retry"><RotateCcw /> Retry node</button>}
            {start && <button onClick={start} disabled={locked}><Flag /> Set as Start Node</button>}
          </div>)}
        </>
      )}
      {event && (
        <section aria-live="polite">
          <h3><Status event={event} waiting={!!questions} />{questions ? waitingLabel : event.status === 'failed' ? 'Error'
            : event.status === 'running' ? 'Running' : event.status === 'stopped' ? 'Stopped' : 'Output'}</h3>
          {event.status === 'running' && changeComposer && !questions && (
            <ChatComposer {...source} excludeNodeId={node.id} steerId={event.steerId}
              state={event.composer} change={state => changeComposer(event, state)} />
          )}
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
          {activity.map(item => <ActivityEntry key={item.id} item={item} active={event?.status === 'running' && !questions}
            projectId={doc.projectId} source={origin} />)}
        </section>
      )}
    </aside>
  )
}
