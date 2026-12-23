import { useCallback, useEffect, useMemo, useRef, useState, type SyntheticEvent } from 'react'
import { createRoot } from 'react-dom/client'
import { ReactFlowProvider, type Viewport } from '@xyflow/react'
import {
  Activity, ChevronDown, CircleAlert, Ellipsis, FolderGit2, FolderPlus, Play, RotateCcw, Square, X,
} from 'lucide-react'
import '@fontsource-variable/inter'
import '@xyflow/react/dist/style.css'
import './editor.css'
import './shell.css'
import { Canvas, sameEdge, Status, type Selection } from './canvas'
import { CodexDialog } from './codex-dialog'
import { canvasName, folderName, Sidebar, Tabs, useChats } from './navigation'
import { ActivityPanel, Inspector } from './panels'
import { runOrder, startNodeId } from './plan'
import { example, type Graph, type Library, type RunMode } from './shared'
import { message, useWorkspace, type Document, type Workspace } from './workspace'

type EditorProps = {
  doc: Document
  folder: string
  workspace: Workspace
  choose: () => void
  viewports: Map<string, Viewport>
}

function Editor({ doc, folder, workspace, choose, viewports }: EditorProps) {
  const { update, warn, error, choosing, changeGraph } = workspace
  const { graph, id, busy, past, future, selection, progress, stopping } = doc
  const [menu, setMenu] = useState(false)
  const lastField = useRef<string>(undefined)
  const lastGesture = useRef<number>(undefined)
  const [fitRequest, setFitRequest] = useState(0)
  const selected = graph.nodes.find(node => node.id === selection)
  const order = useMemo(() => runOrder(graph), [graph])
  const results = useMemo(() => new Map(progress.map(p => [p.nodeId, p])), [progress])
  const completed = order.filter(node => results.get(node.id)?.status === 'completed').length
  const resumable = !!progress.length && completed < order.length
  const current = progress.find(p => p.status === 'running') ?? progress.find(p => p.status === 'failed')
    ?? progress.find(p => p.status === 'stopped') ?? progress.at(-1)
  const title = canvasName(doc, workspace.documents)
  const activityOpen = doc.showActivity && !selected
  const select = useCallback((next: Selection) => {
    update(id, prev => ({ ...prev, selection: next, showActivity: false }))
  }, [id, update])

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
    if (busy) return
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
    if (!next || busy) return
    lastField.current = undefined
    select(null)
    changeGraph(doc, next, {
      past: back ? past.slice(0, -1) : [...past, graph],
      future: back ? [...future, graph] : future.slice(0, -1),
    })
    if (!graph.nodes.length) fit()
  }

  function remove() {
    if (!selection || busy) return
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
    if (next.startId && target instanceof Set && target.has(next.startId)) delete next.startId
    edit(next)
    select(null)
  }

  useEffect(() => {
    function key(event: KeyboardEvent) {
      if (event.defaultPrevented || workspace.request || event.target instanceof Element
        && event.target.closest('input, textarea, select, dialog, [contenteditable], nav, [role=tablist]')) return
      if (event.key === 'Escape') {
        if (menu) setMenu(false)
        else if (error) warn('')
        else select(null)
        return
      }
      if (busy) return
      if ((event.ctrlKey || event.metaKey) && ['z', 'y'].includes(event.key.toLowerCase())) {
        event.preventDefault()
        travel(event.key.toLowerCase() === 'z' && !event.shiftKey)
      }
      if (event.key === 'Delete' || event.key === 'Backspace') remove()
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

  const canRun = !choosing && !!folder && !!order.length
  return (
    <div className="canvas-page" onBlur={() => { lastField.current = undefined }}
      onPointerDownCapture={interact} onWheelCapture={interact}
      onClickCapture={event => { if (event.detail === 0) interact(event) }}>
      <header>
        <button className="workspace" title={folder || 'Choose folder'} disabled={choosing} onClick={choose}
          aria-label={folder ? 'Choose workspace folder, currently ' + folder : 'Choose folder'}>
          <FolderGit2 /><span>{folderName(folder)}</span><ChevronDown />
        </button>
        <span className="path-separator" aria-hidden="true">/</span>
        <input className="graph-title" aria-label="Canvas title" placeholder={title} value={graph.title}
          readOnly={busy} onChange={event => edit({ ...graph, title: event.target.value }, 'title')}
          onKeyDown={event => { if (event.key === 'Enter' || event.key === 'Escape') event.currentTarget.blur() }}
        />
        <div className="menu">
          <button aria-label="Canvas menu" aria-expanded={menu} onClick={() => setMenu(!menu)} disabled={busy}>
            <Ellipsis />
          </button>
          {menu && <div className="dropdown">
            <button onClick={restore}><RotateCcw />Restore example</button>
          </div>}
        </div>
        <div className="spacer" />
        {current && (
          <button className={'progress ' + current.status} onClick={() => select(current.nodeId)}
            title={current.output && current.status === 'failed' ? current.output : 'Show node'}>
            <Status event={current} />
            {current.status === 'failed' ? 'Failed' : current.status === 'stopped' ? 'Stopped' : completed + ' / ' + order.length}
          </button>
        )}
        <button title="Activity" aria-label="Activity" aria-pressed={activityOpen} className="activity-toggle"
          disabled={!busy && !progress.length && !doc.activity.length}
          onClick={() => update(id, prev => ({ ...prev, selection: null, showActivity: !activityOpen }))}>
          <Activity /><span>Activity</span>
        </button>
        <i />
        {busy ? (
          <button className="run stop" disabled={stopping} onClick={() => workspace.stop(id)}>
            <Square fill="currentColor" />{stopping ? 'Stopping' : 'Stop'}
          </button>
        ) : (
          <>
            {resumable && <button aria-label="Run" title="Run from Start Node" className="restart" disabled={!canRun}
              onClick={() => run('run')}><RotateCcw /></button>}
            <button className="run" disabled={!canRun} onClick={() => run(resumable ? 'resume' : 'run')}>
              <Play fill="currentColor" />{resumable ? 'Resume' : 'Run'}
            </button>
          </>
        )}
      </header>
      <div className="workspace-body">
        <Canvas graph={graph} locked={busy} events={results} selection={selection}
          unread={doc.unread} dismissAddition={dismissAddition}
          initialViewport={viewports.get(id)} fitRequest={fitRequest}
          onViewportChange={viewport => viewport ? viewports.set(id, viewport) : viewports.delete(id)}
          edit={edit} select={select} remove={remove} warn={warn}
          undo={!busy && past.length ? () => travel(true) : undefined}
          redo={!busy && future.length ? () => travel(false) : undefined}
        />
        {selected && (
          <Inspector key={selected.id} node={selected} event={results.get(selected.id)} locked={busy}
            source={{ workspace, projectId: doc.projectId, canvasName }}
            activity={doc.activity.filter(item => item.nodeId === selected.id)}
            close={() => select(null)} remove={remove}
            start={startNodeId(graph) !== selected.id ? () => edit({ ...graph, startId: selected.id }) : undefined}
            retry={results.has(selected.id) ? () => run({ retry: selected.id }) : undefined}
            update={(field, draft) => {
              const updated = { ...selected, [field]: draft.text }
              const mentions = { ...selected.mentions }
              if (draft.mentions.length) mentions[field] = draft.mentions
              else delete mentions[field]
              if (mentions.title || mentions.instruction) updated.mentions = mentions
              else delete updated.mentions
              const nodes = graph.nodes.map(node => node === selected ? updated : node)
              edit({ ...graph, nodes }, field + ':' + selected.id)
            }}
          />
        )}
        {activityOpen && <ActivityPanel doc={doc} results={results} select={select} close={() => select(null)} />}
      </div>
    </div>
  )
}

const compact = matchMedia('(max-width: 1000px)')

function App({ initial }: { initial: Library }) {
  const workspace = useWorkspace(initial)
  const { projects, documents, activeId, request, error, warn } = workspace
  const doc = documents.find(d => d.id === activeId)
  const project = projects.find(p => p.id === doc?.projectId)
  const viewports = useRef(new Map<string, Viewport>())
  const [visible, setVisible] = useState(!compact.matches)
  const chats = useChats()

  useEffect(() => {
    const adapt = () => setVisible(!compact.matches)
    compact.addEventListener('change', adapt)
    return () => compact.removeEventListener('change', adapt)
  }, [])

  const hideOverlay = () => { if (compact.matches) setVisible(false) }
  function activate(id: string) {
    workspace.interact(id)
    workspace.open(id)
    hideOverlay()
  }
  async function choose(id?: string) {
    if (await workspace.choose(id)) hideOverlay()
  }
  const navigation = { workspace, visible, activate, choose, toggle: () => setVisible(prev => !prev) }

  return (
    <main className="workbench" onKeyDown={event => {
      if (event.key === 'Escape' && compact.matches && visible) {
        event.preventDefault()
        setVisible(false)
      }
      if (event.target instanceof Element && event.target.closest('.quick-chat, .chat-entry')) event.stopPropagation()
    }}>
      <Sidebar {...navigation} chats={chats} />
      <div className="work-area">
        <Tabs {...navigation} />
        {doc && project ? (
          <ReactFlowProvider key={doc.id}>
            <Editor workspace={workspace} doc={doc} folder={project.folder}
              choose={() => choose()} viewports={viewports.current} />
          </ReactFlowProvider>
        ) : (
          <div className="no-tabs">
            <img src="./icon.svg" height="48" width="48" alt="Graphit" />
            <button onClick={() => choose()} disabled={workspace.choosing}><FolderPlus /> New Project</button>
          </div>
        )}
      </div>
      {request && (request.canvasId !== undefined || chats.list.some(chat => chat.id === request.chatId)) && (
        <CodexDialog key={request.id} request={request}
          stop={() => request.canvasId !== undefined ? workspace.stop(request.canvasId) : chats.close(request.chatId)}
          stopping={!!documents.find(d => d.id === request.canvasId)?.stopping} />
      )}
      {error && (
        <div className="alert" role="alert">
          <CircleAlert />{error}<button title="Dismiss" aria-label="Dismiss" onClick={() => warn('')}><X /></button>
        </div>
      )}
    </main>
  )
}

const root = createRoot(document.getElementById('root')!)
window.graphit.load().then(initial => {
  root.render(<App initial={initial} />)
}).catch(e => root.render(<div className="alert" role="alert">{message(e)}</div>))
