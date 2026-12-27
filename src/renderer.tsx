import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type SyntheticEvent } from 'react'
import { createRoot } from 'react-dom/client'
import { ReactFlowProvider, type Viewport } from '@xyflow/react'
import {
  Activity, Check, ChevronDown, CircleAlert, Ellipsis, FolderPlus, GitBranch, Play, RotateCcw, Square, X,
} from 'lucide-react'
import '@fontsource-variable/inter'
import '@xyflow/react/dist/style.css'
import './editor.css'
import './shell.css'
import { hasFailedRestart } from './app-restart'
import type { DesktopSession } from './background'
import { Canvas, sameEdge, Status, waitingLabel, type Selection } from './canvas'
import { CanvasCompletionAction } from './canvas-menu'
import { cardActivity } from './card-activity'
import { CodexPromptForm, promptInput } from './codex-dialog'
import { projectName, Sidebar, Tabs, useChats } from './navigation'
import { ActivityPanel, Inspector } from './panels'
import { progressAfterEdit, runOrder, startNodeId } from './plan'
import { SelectionSteering } from './selection-steering'
import {
  canvasName, example, hasPending, type Graph, type Progress, type Project, type RunMode, type Step,
} from './shared'
import { message, useWorkspace, type Document, type Workspace } from './workspace'

type EditorProps = {
  doc: Document
  project: Project
  workspace: Workspace
  choose: () => void
  viewports: Map<string, Viewport>
}

// A review action can be replaced by Run or Set as Start under the pointer.
// Ignore repeat clicks in that gesture while allowing keyboard activation.
function singleClick(action: () => void) {
  return (event: MouseEvent) => { if (event.detail <= 1) action() }
}

// The scheduler can be working on a child before it has a node result. Use
// this status only for the header, leaving the inspector and checkpoints alone.
function handoffProgress({ graph, run, busy }: Document, results: ReadonlyMap<string, Progress>): Progress | undefined {
  if (!run?.buildDecisions) return
  const completed = (id: string) => results.get(id)?.status === 'completed'
  if (run.status === 'stopped') {
    // Stop clears decisions. Only link a still-valid consumer whose parents finished.
    const consumers = new Set(run.graph.nodes.filter(n => n.needs?.some(need => need.kind !== 'source')).map(n => n.id))
    const stopped = (run.nodes ?? []).filter(({ nodeId, parents, status }) =>
      status !== 'stale' && consumers.has(nodeId) && !results.has(nodeId) && parents.every(completed) &&
      (typeof run.mode !== 'object' || run.mode.retry === nodeId))
    return progressAfterEdit(run.graph, graph, stopped.map(({ nodeId }) => ({ nodeId, status: 'stopped' })))[0]
  }
  if (busy && run.status === 'running') {
    const active = run.buildDecisions.find(d => d.state === 'building' || d.state === 'restarting' || d.state === 'confirmed')
    if (active) return { nodeId: active.childId, status: 'running' }
  }
  const failure = run.buildDecisions.find(d => d.state === 'failed')
  if (failure) return { nodeId: failure.childId, status: 'failed', output: failure.reason }
  if (busy && run.status === 'running') {
    const checking = run.buildDecisions.find(d => d.state !== 'satisfied' && d.need.producerIds.every(completed))
    if (checking) return { nodeId: checking.childId, status: 'running' }
  }
}

function HeaderProgress({ event, waiting, completed, total }: {
  event: Progress; waiting: boolean; completed: number; total: number
}) {
  if (event.status === 'failed' || event.status === 'stopped') {
    return <>
      <Status event={event} waiting={waiting} decorative />
      {event.status === 'failed' ? 'Failed' : 'Stopped'}
    </>
  }
  const label = waiting ? waitingLabel : event.status === 'completed' ? 'Completed' : 'In progress'
  return <>
    <span role="img" title={label} aria-label={label}>
      <svg className="progress-ring" viewBox="0 0 16 16" fill="none" strokeWidth="3" aria-hidden="true">
        <circle cx="8" cy="8" r="6.5" />
        <circle cx="8" cy="8" r="6.5" transform="rotate(-90 8 8)" pathLength="1"
          strokeOpacity={completed ? 1 : 0} strokeDasharray={completed === total ? undefined : 1}
          strokeDashoffset={total ? 1 - completed / total : 1} />
      </svg>
    </span>
    <span className="progress-count">{completed}<span> / </span><span>{total}</span></span>
  </>
}

function focusInspector() {
  const heading = document.querySelector<HTMLElement>('.node-inspector .inspector-head > h2')
  heading?.focus()
  return !!heading && document.activeElement === heading
}

function Editor({ doc, project, workspace, choose, viewports }: EditorProps) {
  const { folder } = project
  const { update, warn, error, choosing, changeGraph } = workspace
  const { graph, id, busy, past, future, selection, progress, activity, activityScope, usageAttempts, stopping } = doc
  const pending = hasPending(graph)
  const locked = busy || doc.reviewing
  const structureLocked = locked || pending
  const [menu, setMenu] = useState(false)
  const lastField = useRef<string>(undefined)
  const lastGesture = useRef<number>(undefined)
  const [fitRequest, setFitRequest] = useState(0)
  const selected = graph.nodes.find(node => node.id === selection)
  const order = useMemo(() => runOrder(graph), [graph])
  const results = useMemo(() => new Map(progress.map(p => [p.nodeId, p])), [progress])
  const liveActivity = useMemo(() => cardActivity({ activity, activityScope, progress, usageAttempts, run: doc.run }),
    [activity, activityScope, progress, usageAttempts, doc.run])
  const completed = order.filter(node => results.get(node.id)?.status === 'completed').length
  const restartFailed = hasFailedRestart(doc.run)
  const resumable = (!!progress.length && completed < order.length) || restartFailed
  const prompts = workspace.prompts.filter(request => request.canvasId === id)
  const waiting = (nodeId: string) => prompts.some(request => request.nodeId === nodeId)
  const questions = (nodeId: string, view: 'card' | 'inspector' = 'card') => {
    let hasQuestion = false
    const requests = prompts.filter(request => {
      if (request.nodeId !== nodeId) return false
      if (view === 'card' || !promptInput(request.prompt).question) return true
      if (hasQuestion) return false
      hasQuestion = true
      return true
    })
    return requests.length ? requests.map(request => (
      <CodexPromptForm key={request.attemptId + ':' + request.id} request={request} view={view}
        answerPrompt={workspace.answerPrompt} stop={() => workspace.stop(id)} stopping={stopping} />
    )) : null
  }
  const current = progress.find(p => waiting(p.nodeId)) ?? progress.find(p => p.status === 'running') ?? progress.find(p => p.status === 'failed')
    ?? progress.find(p => p.status === 'stopped') ?? handoffProgress(doc, results) ?? progress.at(-1)
  const title = canvasName(doc, workspace.documents)
  const activityOpen = doc.showActivity && !selected
  const activityToggle = useRef<HTMLButtonElement>(null)
  const fromActivity = useRef(false)
  const select = useCallback((next: Selection) => {
    // Keep the graph under the pointer throughout a marquee, including gaps between cards.
    const marquee = next instanceof Set
    update(id, prev => ({ ...prev, selection: marquee && !next.size ? null : next, showActivity: marquee && prev.showActivity }))
  }, [id, update])

  function closeActivity() {
    select(null)
    activityToggle.current?.focus()
  }

  function openActivityNode(nodeId: string) {
    fromActivity.current = true
    select(nodeId)
  }

  useLayoutEffect(() => {
    if (fromActivity.current) {
      fromActivity.current = false
      if (!focusInspector()) activityToggle.current?.focus()
    }
  }, [activityOpen])

  function fit() {
    viewports.delete(id)
    setFitRequest(value => value + 1)
  }

  function interact(event: SyntheticEvent) {
    if (event.target instanceof Element && event.target.closest('.workspace')) return
    // Coalesce repeated input, especially wheel events, within the same second.
    const second = Math.floor(Date.now() / 1000)
    if (lastGesture.current === second) return
    lastGesture.current = second
    workspace.interact(id)
  }

  function edit(next: Graph, field?: string) {
    if (locked) return
    const merge = field && lastField.current === field
    lastField.current = field
    changeGraph(doc, next, { past: merge ? past : [...past, graph], future: [] })
  }

  function restore() {
    setMenu(false)
    if (!window.confirm('Replace “' + title + '” with the example?')) return
    select(null)
    edit(example)
    fit()
  }

  function travel(back: boolean) {
    const next = back ? past.at(-1) : future.at(-1)
    if (!next || locked) return
    lastField.current = undefined
    select(null)
    changeGraph(doc, next, {
      past: back ? past.slice(0, -1) : [...past, graph],
      future: back ? [...future, graph] : future.slice(0, -1),
    })
    if (!graph.nodes.length) fit()
  }

  function remove() {
    if (!selection || structureLocked) return
    const target = typeof selection === 'string' ? new Set([selection])
      : selection instanceof Set ? new Set(selection) : selection
    if (target instanceof Set) {
      for (const node of graph.nodes) {
        if (node.additionOf && target.has(node.additionOf)) target.add(node.id)
      }
    }
    const next = {
      ...graph,
      nodes: target instanceof Set ? graph.nodes.filter(n => !target.has(n.id)) : graph.nodes,
      edges: graph.edges.filter(e => target instanceof Set
        ? !target.has(e.source) && !target.has(e.target)
        : !sameEdge(e, target)),
    }
    const child = next.nodes.find(node => node.needs?.some(need => target instanceof Set
      ? need.producerIds.some(id => target.has(id))
      : node.id === target.target && need.producerIds.includes(target.source)))
    if (child) {
      select(child.id)
      warn('Update this node’s needs before removing the producer or its connection.')
      return
    }
    if (next.startId && target instanceof Set && target.has(next.startId)) delete next.startId
    edit(next)
    select(null)
  }

  useEffect(() => {
    function key(event: KeyboardEvent) {
      if (event.defaultPrevented || event.target instanceof Element
        && event.target.closest('input, textarea, select, dialog, [contenteditable], nav, [role=tablist]')) return
      if (event.key === 'Escape') {
        if (menu) setMenu(false)
        else if (error) warn('')
        else if (activityOpen) closeActivity()
        else select(null)
        return
      }
      if (locked) return
      if ((event.ctrlKey || event.metaKey) && ['z', 'y'].includes(event.key.toLowerCase())) {
        event.preventDefault()
        travel(event.key.toLowerCase() === 'z' && !event.shiftKey)
      }
      // A blocked removal opens the dependent. Holding the key must not delete it.
      if (!event.repeat && (event.key === 'Delete' || event.key === 'Backspace')) remove()
    }
    function outside(event: PointerEvent) {
      if (event.target instanceof Element && !event.target.closest('.menu')) setMenu(false)
    }
    window.addEventListener('keydown', key)
    window.addEventListener('pointerdown', outside)
    return () => {
      window.removeEventListener('keydown', key)
      window.removeEventListener('pointerdown', outside)
    }
  })

  function run(mode: RunMode) {
    if (structureLocked) return
    const missing = order.find(step => !step.instruction.trim() && (typeof mode === 'string' || step.id === mode.retry))
    if (missing) {
      select(missing.id)
      warn('Add instructions to this node before running.')
      return
    }
    void workspace.run(doc, mode)
    fit()
  }

  function dismissAddition(nodeId: string) {
    update(id, prev => {
      const unread = new Set(prev.unread)
      unread.delete(nodeId)
      return { ...prev, unread }
    })
  }

  function reviewActions(node?: Step) {
    const scope = node ? 'node' : 'canvas'
    return (
      <div className="review-actions">
        {!node?.rejected && (
          <button className="reject" disabled={locked} onClick={singleClick(() => workspace.review(doc, 'reject', node?.id))}>
            <X />Reject {scope}
          </button>
        )}
        <button className="run" disabled={locked} onClick={singleClick(() => workspace.review(doc, 'accept', node?.id))}>
          <Check />Accept {scope}
        </button>
      </div>
    )
  }

  const canRun = !structureLocked && !choosing && !!folder && !!order.length
  return (
    <div className="canvas-page" onBlur={() => { lastField.current = undefined }}
      onPointerDownCapture={interact} onWheelCapture={interact}
      onClickCapture={event => {
        // Saving the restart choice records this interaction. A capture-phase
        // render here would reset the keyboard toggle before React's onChange.
        if (event.detail === 0 && !(event.target instanceof Element && event.target.closest('.app-restart-control'))) interact(event)
      }}>
      <header>
        <button className="workspace" title={folder || 'Choose folder'} disabled={choosing} onClick={choose}
          aria-label={folder ? 'Choose workspace folder, currently ' + folder : 'Choose folder'}>
          {project.experiment && <GitBranch />}<span>{projectName(project, title)}</span><ChevronDown />
        </button>
        <span className="path-separator" aria-hidden="true">/</span>
        <input className="graph-title" aria-label="Canvas title" placeholder={title} value={graph.title}
          readOnly={structureLocked} onChange={event => edit({ ...graph, title: event.target.value }, 'title')}
          onKeyDown={event => { if (event.key === 'Enter' || event.key === 'Escape') event.currentTarget.blur() }}
        />
        {pending ? <span className="pending-badge">Pending</span> : <div className="menu">
          <button aria-label="Canvas menu" aria-expanded={menu} onClick={() => setMenu(!menu)} disabled={locked}>
            <Ellipsis />
          </button>
          {menu && <div className="dropdown">
            <CanvasCompletionAction doc={doc} workspace={workspace} close={() => setMenu(false)} />
            <button onClick={restore}><RotateCcw />Restore example</button>
          </div>}
        </div>}
        <div className="spacer" />
        {current && (
          <button className={'progress ' + current.status} onClick={() => select(current.nodeId)}
            title={current.output && current.status === 'failed' ? current.output : 'Show node'}>
            <HeaderProgress event={current} waiting={waiting(current.nodeId)} completed={completed} total={order.length} />
          </button>
        )}
        {!pending && <>
          <button ref={activityToggle} title="Activity" aria-label="Activity" aria-pressed={activityOpen} className="activity-toggle"
            disabled={!busy && !progress.length && !doc.activity.length}
            onClick={() => update(id, prev => ({ ...prev, selection: null, showActivity: !activityOpen }))}>
            <Activity /><span>Activity</span>
          </button>
          <i />
        </>}
        {pending ? reviewActions() : busy ? (
          <button className="run stop" disabled={stopping} onClick={() => workspace.stop(id)}>
            <Square fill="currentColor" />{stopping ? 'Stopping' : 'Stop'}
          </button>
        ) : (
          <>
            {resumable && <button aria-label="Run" title="Run from Start Node" className="restart" disabled={!canRun}
              onClick={singleClick(() => run('run'))}><RotateCcw /></button>}
            <button className="run" disabled={!canRun} onClick={singleClick(() => run(resumable ? 'resume' : 'run'))}>
              <Play fill="currentColor" />{resumable ? 'Resume' : 'Run'}
            </button>
          </>
        )}
      </header>
      <div className="workspace-body">
        <Canvas projectId={doc.projectId} graph={graph} run={doc.run} locked={structureLocked} events={results} selection={selection}
          groups={doc.groups} onGroupsChange={groups => workspace.changeGroups(doc, groups)}
          buildDecisions={doc.run?.buildDecisions} unread={doc.unread} dismissAddition={dismissAddition} waiting={waiting} questions={questions}
          liveActivity={liveActivity} initialViewport={viewports.get(id)} fitRequest={fitRequest}
          onViewportChange={viewport => viewport ? viewports.set(id, viewport) : viewports.delete(id)}
          edit={edit} select={select} remove={remove} warn={warn}
          undo={!locked && past.length ? () => travel(true) : undefined}
          redo={!locked && future.length ? () => travel(false) : undefined}
        />
        {selected && (
          <Inspector key={selected.id} doc={doc} node={selected} event={results.get(selected.id)} locked={locked || !!selected.pending}
            questions={waiting(selected.id) && <div className="node-prompts">{questions(selected.id, 'inspector')}</div>}
            review={selected.pending || selected.rejected ? reviewActions(selected) : undefined}
            source={{ workspace, projectId: doc.projectId, canvasName }}
            changeComposer={busy && !stopping
              ? (turn, state) => workspace.changeComposer(id, turn, state) : undefined}
            activity={doc.activity.filter(item => item.nodeId === selected.id)}
            close={() => select(null)} remove={pending ? undefined : remove}
            start={!pending && startNodeId(graph) !== selected.id
              ? singleClick(() => edit({ ...graph, startId: selected.id })) : undefined}
            retry={!restartFailed && results.has(selected.id) ? () => run({ retry: selected.id }) : undefined}
            update={(updated, field) => {
              const nodes = graph.nodes.map(node => node === selected ? updated : node)
              edit({ ...graph, nodes }, field && field + ':' + selected.id)
            }}
          />
        )}
        {activityOpen && <ActivityPanel doc={doc} title={title} results={results} waiting={waiting}
          select={openActivityNode} close={closeActivity} />}
      </div>
    </div>
  )
}

const compact = matchMedia('(max-width: 1000px)')

function focusCurrentCanvas() {
  document.querySelector<HTMLElement>('.tabs [aria-selected=true], .no-tabs button')?.focus()
}

// Chromium can send Tab out of the document at either boundary. Include an expanded chat
// and any visible dismissal button in the overlay's normal tab order.
function wrapSidebarFocus(event: React.KeyboardEvent<HTMLElement>) {
  const first = document.getElementById('hide-sidebar')
  const controls = event.currentTarget.querySelectorAll<HTMLElement>(
    '.sidebar-settings, .quick-chat:not([hidden]) :is(button, input, textarea, select, a[href], [tabindex]), .alert button',
  )
  const last = [...controls].findLast(el =>
    el.tabIndex >= 0 && !el.matches(':disabled') && !el.closest('[inert]') && el.checkVisibility())
  if (event.target !== (event.shiftKey ? first : last)) return
  event.preventDefault()
  const target = event.shiftKey ? last : first
  target?.focus()
}

function App({ initial }: { initial: DesktopSession }) {
  const workspace = useWorkspace(initial)
  const { projects, documents, activeId, error, warn } = workspace
  const doc = documents.find(d => d.id === activeId)
  const project = projects.find(p => p.id === doc?.projectId)
  const viewports = useRef(new Map<string, Viewport>())
  const [sidebar, setSidebar] = useState<'hidden' | 'docked' | 'overlay'>(compact.matches ? 'hidden' : 'docked')
  const visible = sidebar !== 'hidden'
  const overlay = sidebar === 'overlay'
  const chats = useChats(initial)
  // Navigation can replace the focused button or temporarily disable it while choosing a folder.
  const afterNavigation = useRef<() => void>(null)
  useLayoutEffect(() => {
    const focus = afterNavigation.current
    afterNavigation.current = null
    focus?.()
  })

  // Release events queued since the snapshot only after both sets of listeners mount.
  useEffect(() => {
    window.graphit.connected?.().catch(e => warn(message(e)))
  }, [warn])

  useEffect(() => {
    function adapt() {
      if (compact.matches && document.activeElement?.closest('.sidebar, .quick-chat')) {
        afterNavigation.current = () => document.getElementById('show-sidebar')?.focus()
      } else if (!compact.matches && document.activeElement?.id === 'show-sidebar') {
        afterNavigation.current = () => document.getElementById('hide-sidebar')?.focus()
      }
      setSidebar(compact.matches ? 'hidden' : 'docked')
    }
    compact.addEventListener('change', adapt)
    return () => compact.removeEventListener('change', adapt)
  }, [])

  function toggle() {
    setSidebar(visible ? 'hidden' : compact.matches ? 'overlay' : 'docked')
    afterNavigation.current = () => document.getElementById(visible ? 'show-sidebar' : 'hide-sidebar')?.focus()
  }
  function hideOverlay(target?: 'inspector') {
    if (!overlay) return
    setSidebar('hidden')
    afterNavigation.current = target === 'inspector' ? focusInspector : focusCurrentCanvas
  }
  function activate(id: string) {
    workspace.interact(id)
    workspace.open(id)
    hideOverlay()
  }
  async function choose(id?: string) {
    const opener = document.activeElement
    if (await workspace.choose(id)) {
      hideOverlay()
      afterNavigation.current = focusCurrentCanvas
    } else if (opener instanceof HTMLElement) {
      afterNavigation.current = () => { if (document.activeElement === document.body) opener.focus() }
    }
  }
  function closeTab(id: string) {
    workspace.close(id)
    afterNavigation.current = focusCurrentCanvas
  }
  const navigation = { workspace, visible, activate, choose, toggle, chats }

  const workbench = (
    <main className="workbench" onKeyDown={event => {
      if (event.key === 'Tab' && overlay && !event.defaultPrevented && !event.ctrlKey && !event.altKey && !event.metaKey) {
        wrapSidebarFocus(event)
      }
      if (event.key === 'Escape' && overlay && !event.defaultPrevented) {
        event.preventDefault()
        toggle()
      }
      if (event.target instanceof Element && event.target.closest('.quick-chat, .chat-entry')) event.stopPropagation()
    }}>
      <Sidebar {...navigation} hideOverlay={hideOverlay} />
      <div className="work-area" inert={overlay}>
        <Tabs {...navigation} closeTab={closeTab} />
        {doc && project ? (
          <ReactFlowProvider key={doc.id}>
            <Editor workspace={workspace} doc={doc} project={project}
              choose={() => choose()} viewports={viewports.current} />
          </ReactFlowProvider>
        ) : (
          <div className="no-tabs">
            <img src="./icon.svg" height="48" width="48" alt="Graphit" />
            <button onClick={() => choose()} disabled={workspace.choosing}><FolderPlus /> New Project</button>
          </div>
        )}
      </div>
      {error && (
        <div className="alert" role="alert">
          <CircleAlert />{error}<button title="Dismiss" aria-label="Dismiss" onClick={() => warn('')}><X /></button>
        </div>
      )}
    </main>
  )
  return <SelectionSteering workspace={workspace}>{workbench}</SelectionSteering>
}

const root = createRoot(document.getElementById('root')!)
const session = window.graphit.connect?.() ?? window.graphit.load()
session.then(initial => {
  root.render(<App initial={initial} />)
}).catch(e => root.render(<div className="alert" role="alert">{message(e)}</div>))
