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
import type { DesktopSession } from './background'
import { Canvas, Status, waitingLabel, type Selection, type SubagentSelection } from './canvas'
import { CanvasCompletionAction } from './canvas-menu'
import { cardActivity, cardSubagents } from './card-activity'
import { CodexPromptForm, promptInput } from './codex-dialog'
import { editGraph, RequiredProducerError } from './graph-edits'
import { CanvasModelSettingsButton } from './model-settings'
import { Sidebar, Tabs, useChats, useSettings } from './navigation'
import { ActivityPanel, Inspector } from './panels'
import { canResume, retryAfterModelChange, runOrder, startNodeId } from './plan'
import { SelectionSteering } from './selection-steering'
import { useSetupTour } from './setup-tour'
import {
  canvasName, hasPending, projectName, type Graph, type Progress, type Project, type RunMode, type Step,
} from './shared'
import { SubagentInspector } from './subagent-inspector'
import { message, useWorkspace, type Document, type Workspace } from './workspace'

type EditorProps = {
  doc: Document
  project: Project
  workspace: Workspace
  choose: () => void
  viewports: Map<string, Viewport>
  tour: ReturnType<typeof useSetupTour>
}

// A review action can be replaced by Run or Set as Start under the pointer.
// Ignore repeat clicks in that gesture while allowing keyboard activation.
function singleClick(action: () => void) {
  return (event: MouseEvent) => { if (event.detail <= 1) action() }
}

// The scheduler can be working on a child before it has a node result. Use
// this status only for the header, leaving the inspector and checkpoints alone.
function handoffProgress({ run, busy }: Document, results: ReadonlyMap<string, Progress>): Progress | undefined {
  if (!run?.buildDecisions) return
  const completed = (id: string) => results.get(id)?.status === 'completed'
  if (run.status === 'stopped') {
    // Stop clears decisions. Only link a still-valid consumer whose parents finished.
    const consumers = new Set(run.graph.nodes.filter(n => n.needs?.some(need => need.kind !== 'source')).map(n => n.id))
    const stopped = (run.nodes ?? []).find(({ nodeId, parents, status }) =>
      status !== 'stale' && consumers.has(nodeId) && !results.has(nodeId) && parents.every(completed) &&
      (typeof run.mode !== 'object' || run.mode.retry === nodeId))
    if (stopped) return { nodeId: stopped.nodeId, status: 'stopped' }
    return
  }
  if (busy && run.status === 'running') {
    const active = run.buildDecisions.find(d => d.state === 'building' || d.state === 'restarting' || d.state === 'confirmed')
    if (active) return { nodeId: active.childId, status: 'running' }
  }
  const failure = run.buildDecisions.find(d => d.state === 'failed')
  if (failure) return { nodeId: failure.childId, status: 'failed', output: failure.reason }
  if (busy && run.status === 'running') {
    const checking = run.buildDecisions.find(d =>
      d.state !== 'declared' && d.state !== 'satisfied' && d.need.producerIds.every(completed))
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
  const heading = document.querySelector<HTMLElement>(':is(.node-inspector, .subagent-inspector) .inspector-head > h2')
  heading?.focus()
  return !!heading && document.activeElement === heading
}

function Editor({ doc, project, workspace, choose, viewports, tour }: EditorProps) {
  const { folder } = project
  const { update, warn, error, choosing } = workspace
  const { graph, id, busy, past, future, selection, progress, activity, activityScope, usageAttempts, stopping } = doc
  const pending = hasPending(graph)
  const locked = busy || doc.reviewing
  const structureLocked = locked || pending
  const [menu, setMenu] = useState(false)
  const lastField = useRef<{ field: string; graph: Graph }>(undefined)
  const lastGesture = useRef<number>(undefined)
  const [fitRequest, setFitRequest] = useState(0)
  const selected = graph.nodes.find(node => node.id === selection)
  const order = useMemo(() => runOrder(graph), [graph])
  const results = useMemo(() => new Map(progress.map(p => [p.nodeId, p])), [progress])
  const previousLogs = useRef<ReturnType<typeof cardActivity>>(null)
  const { liveActivity, subagents } = useMemo(() => {
    const history = { activity, activityScope, progress, usageAttempts, run: doc.run }
    const liveActivity = cardActivity(history)
    // Regrouping the canvas history creates fresh arrays. Preserve unchanged
    // logs so streaming on one card doesn't re-render or measure its siblings.
    for (const [id, entries] of liveActivity) {
      const prior = previousLogs.current?.get(id)
      if (prior && prior.length === entries.length && entries.every((item, i) => item === prior[i])) {
        liveActivity.set(id, prior)
      }
    }
    return { liveActivity, subagents: cardSubagents(history) }
  }, [activity, activityScope, progress, usageAttempts, doc.run])
  useLayoutEffect(() => { previousLogs.current = liveActivity }, [liveActivity])
  // Resolve the target against each live snapshot. A missing worker must never
  // turn into a sibling with the same name, or fall back to the parent's list.
  const [target, setSubagentSelection] = useState<SubagentSelection>(null)
  const agents = target && !selection && !doc.showActivity && graph.nodes.some(node => node.id === target.nodeId)
    ? subagents.get(target.nodeId) : undefined
  const inspectedAgent = target?.key ? agents?.find(agent => agent.key === target.key) : undefined
  const subagentSelection = agents && (!target?.key || inspectedAgent) ? target : null
  useEffect(() => {
    if (target && !subagentSelection) setSubagentSelection(null)
  }, [target, subagentSelection])
  const completed = order.filter(node => results.get(node.id)?.status === 'completed').length
  const resumable = canResume(order, results)
  const prompts = workspace.prompts.filter(request => request.canvasId === id)
  const start = startNodeId(graph)
  const guided = tour?.canvas?.canvasId === id && tour.canvas.projectId === doc.projectId ? tour : undefined
  const stage = guided?.canvas?.stage
  const guideNodeId = guided?.canvas?.nodeId
  const guideAdd = (stage === 'start' || stage === 'add') && !guideNodeId
  const guideInputs = (stage === 'first' || stage === 'second') && guideNodeId === selected?.id
  const highlight = guided?.guideRun
  const attachGuide = useCallback((element: HTMLElement | null) => highlight?.(element, resumable), [highlight, resumable])
  const guide = !structureLocked && !prompts.length && highlight ? attachGuide : undefined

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
  const fromPanel = useRef(false)
  const select = useCallback((next: Selection) => {
    setSubagentSelection(null)
    // Keep the graph under the pointer throughout a marquee, including gaps between cards.
    const marquee = next instanceof Set
    update(id, prev => ({ ...prev, selection: marquee && !next.size ? null : next, showActivity: marquee && prev.showActivity }))
  }, [id, update])

  function selectSubagent(next: SubagentSelection) {
    if (selection || activityOpen) select(null)
    setSubagentSelection(next)
  }

  function closeSubagent() {
    const trigger = document.querySelector<HTMLElement>('.subagent-row [aria-controls="subagent-inspector"]')
    trigger?.focus({ preventScroll: true })
    setSubagentSelection(null)
  }

  // Reopen the matching task when returning to a step. If the user closes
  // the inspector afterwards, keep the guide on the card until they reopen it.
  useLayoutEffect(() => {
    if (guideNodeId) select(guideNodeId)
  }, [stage, guideNodeId, select])

  function closeActivity() {
    select(null)
    activityToggle.current?.focus()
  }

  function openActivityNode(nodeId: string) {
    fromPanel.current = true
    select(nodeId)
  }

  useLayoutEffect(() => {
    if (fromPanel.current) {
      fromPanel.current = false
      if (!focusInspector()) activityToggle.current?.focus()
    }
  }, [activityOpen, subagentSelection])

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
    const merge = !!field && lastField.current?.field === field && lastField.current.graph === graph
    lastField.current = field ? { field, graph: next } : undefined
    workspace.editGraph(doc, next, merge)
  }

  function travel(back: boolean) {
    if (!workspace.travel(doc, back)) return
    lastField.current = undefined
    if (!subagentSelection) select(null)
    if (!graph.nodes.length) fit()
  }

  function remove() {
    if (!selection || structureLocked) return
    try {
      const target = typeof selection === 'string' ? new Set([selection]) : selection
      const next = editGraph(graph, doc.groups, target instanceof Set
        ? { kind: 'remove', nodeIds: [...target] } : { kind: 'disconnect', ...target })
      edit(next.graph)
      select(null)
    } catch (error) {
      if (error instanceof RequiredProducerError) select(error.childId)
      warn(message(error))
    }
  }

  useEffect(() => {
    function key(event: KeyboardEvent) {
      if (event.defaultPrevented || event.target instanceof Element
        && event.target.closest('input, textarea, select, dialog, [contenteditable], nav, [role=tablist]')) return
      if (event.key === 'Escape') {
        if (menu) setMenu(false)
        else if (error) warn('')
        else if (activityOpen) closeActivity()
        else if (subagentSelection) closeSubagent()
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
    void workspace.run(doc, mode, guided?.onRunCompleted)
    if (guided && start) select(typeof mode === 'string' ? start : mode.retry)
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
      onClickCapture={event => { if (event.detail === 0) interact(event) }}>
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
            onClick={() => {
              setSubagentSelection(null)
              update(id, prev => ({ ...prev, selection: null, showActivity: !activityOpen }))
            }}>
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
            <button ref={stage === 'run' ? guide : undefined}
              className="run" disabled={!canRun} onClick={singleClick(() => run(resumable ? 'resume' : 'run'))}>
              <Play fill="currentColor" />{resumable ? 'Resume' : 'Run'}
            </button>
          </>
        )}
      </header>
      <div className="workspace-body">
        <Canvas projectId={doc.projectId} graph={graph} locked={structureLocked} events={results} selection={selection}
          guideAddNode={guideAdd ? guide : undefined}
          guideNode={guide && guideNodeId && !guideInputs ? { id: guideNodeId, ref: guide } : undefined}
          groups={doc.groups} onGroupsChange={groups => workspace.changeGroups(doc, groups)}
          modelControl={<CanvasModelSettingsButton projectId={doc.projectId} value={graph.modelSettings}
            disabled={locked} onChange={settings => workspace.setCanvasModel(doc, settings)} />}
          buildDecisions={doc.run?.buildDecisions} unread={doc.unread} dismissAddition={dismissAddition} waiting={waiting} questions={questions}
          liveActivity={liveActivity} initialViewport={viewports.get(id)} fitRequest={fitRequest}
          subagents={subagents} subagentSelection={subagentSelection} selectSubagent={selectSubagent}
          onViewportChange={viewport => viewport ? viewports.set(id, viewport) : viewports.delete(id)}
          edit={edit} select={select} remove={remove} warn={warn}
          undo={!locked && past.length ? () => travel(true) : undefined}
          redo={!locked && future.length ? () => travel(false) : undefined}
        />
        {selected && (
          <Inspector key={selected.id} doc={doc} node={selected} event={results.get(selected.id)} locked={locked || !!selected.pending}
            guideInstructions={guideInputs && guide && guided?.onNodeEdited ? { ref: guide, onEdited: guided.onNodeEdited } : undefined}
            revealOutput={tour?.result?.canvasId === id && tour.result.dispatchId === doc.run?.dispatchId &&
              tour.result.nodeId === selected.id}
            questions={waiting(selected.id) && <div className="node-prompts">{questions(selected.id, 'inspector')}</div>}
            review={selected.pending || selected.rejected ? reviewActions(selected) : undefined}
            source={{ workspace, projectId: doc.projectId, canvasName }}
            changeComposer={busy && !stopping
              ? (turn, state) => workspace.changeComposer(id, turn, state) : undefined}
            activity={doc.activity.filter(item => item.nodeId === selected.id)}
            close={() => select(null)} remove={pending ? undefined : remove}
            start={!pending && start !== selected.id
              ? singleClick(() => edit(editGraph(graph, doc.groups, { kind: 'start', nodeId: selected.id }).graph)) : undefined}
            retry={folder && (results.has(selected.id) || retryAfterModelChange(doc.run, selected.id))
              ? () => run({ retry: selected.id }) : undefined}
            update={(updated, field) => {
              const nodes = graph.nodes.map(node => node === selected ? updated : node)
              edit({ ...graph, nodes }, field && field + ':' + selected.id)
            }}
          />
        )}
        {activityOpen && <ActivityPanel doc={doc} title={title} results={results} waiting={waiting}
          select={openActivityNode} close={closeActivity} />}
        {subagentSelection && agents && (
          <SubagentInspector key={inspectedAgent?.key ?? subagentSelection.nodeId}
            agents={agents} selected={inspectedAgent} close={closeSubagent}
            select={({ key }) => {
              fromPanel.current = true
              selectSubagent({ nodeId: subagentSelection.nodeId, key })
            }} />
        )}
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
  const [sidebar, setSidebar] = useState<'hidden' | 'docked' | 'overlay'>(compact.matches ? 'hidden' : 'docked')
  const showSidebar = useCallback(() => setSidebar(compact.matches ? 'overlay' : 'docked'), [])
  const hideTourOverlay = useCallback(() => setSidebar(current => current === 'overlay' ? 'hidden' : current), [])
  const workspace = useWorkspace(initial, showSidebar)
  const setup = useSetupTour(workspace, showSidebar, hideTourOverlay)
  const { projects, documents, activeId, error, warn } = workspace
  const doc = documents.find(d => d.id === activeId)
  const project = projects.find(p => p.id === doc?.projectId)
  const viewports = useRef(new Map<string, Viewport>())
  const visible = sidebar !== 'hidden'
  const overlay = sidebar === 'overlay'
  const chats = useChats(initial, showSidebar)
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
      if (compact.matches && (setup?.project || (setup?.folder && activeId))) return setSidebar('overlay')
      if (compact.matches && document.activeElement?.closest('.sidebar, .quick-chat')) {
        afterNavigation.current = () => document.getElementById('show-sidebar')?.focus()
      } else if (!compact.matches && !setup?.result && document.activeElement?.id === 'show-sidebar') {
        afterNavigation.current = () => document.getElementById('hide-sidebar')?.focus()
      }
      setSidebar(compact.matches ? 'hidden' : 'docked')
    }
    compact.addEventListener('change', adapt)
    return () => compact.removeEventListener('change', adapt)
  }, [setup?.project, setup?.folder, setup?.result, activeId])

  function toggle() {
    setSidebar(visible ? 'hidden' : compact.matches ? 'overlay' : 'docked')
    // When revealing the sidebar, let the tour focus the launcher or the ready chat.
    if (!visible && setup?.result) return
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
  async function choose(id?: string, recoverProjectId?: string) {
    const opener = document.activeElement
    const result = await workspace.choose({ projectId: id, empty: setup?.project && setup.project.projectId === id, recoverProjectId })
    if (result?.canvas) {
      if (setup?.project) {
        const { projectId } = setup.project
        if (result.project || result.interrupted || id !== projectId) {
          afterNavigation.current = () => document.getElementById('project-add-' + projectId)?.focus()
          return
        }
        setup.onCanvasCreated(result.canvas.id)
      }
      hideOverlay()
      afterNavigation.current = focusCurrentCanvas
    } else if (result?.project) {
      const projectId = result.project.id
      setup?.onProjectChosen?.(projectId)
      afterNavigation.current = () => document.getElementById('project-add-' + projectId)?.focus()
    } else if (opener instanceof HTMLElement) {
      afterNavigation.current = () => { if (document.activeElement === document.body) opener.focus() }
    }
  }
  function closeTab(id: string) {
    workspace.close(id)
    afterNavigation.current = focusCurrentCanvas
  }
  const { openSettings, dialog } = useSettings(workspace, setup?.onConnected)
  const tour = dialog || (workspace.choosing && !setup?.project) ? undefined : setup
  const navigation = { workspace, visible, activate, choose, toggle, chats, openSettings, tour }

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
            <Editor workspace={workspace} doc={doc} project={project} tour={overlay ? undefined : tour}
              choose={() => project.folder ? choose() : choose(undefined, project.id)} viewports={viewports.current} />
          </ReactFlowProvider>
        ) : (
          <div className="no-tabs">
            <img src="./icon.svg" height="48" width="48" alt="Graphit" />
            <button ref={visible ? undefined : tour?.folder} aria-haspopup="dialog" onClick={() => choose()} disabled={workspace.choosing}>
              <FolderPlus /> New Project
            </button>
          </div>
        )}
      </div>
      {dialog}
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
