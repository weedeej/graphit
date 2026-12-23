import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ReactFlowProvider, useReactFlow } from '@xyflow/react'
import {
  Check, ChevronDown, CircleAlert, FilePlus2, FolderGit2, LockKeyhole,
  PencilLine, Play, RotateCcw, Square, Trash2, X,
} from 'lucide-react'
import '@fontsource-variable/inter'
import '@xyflow/react/dist/style.css'
import './editor.css'
import { Canvas, fitOptions, sameEdge, Status } from './canvas'
import { executionOrder } from './plan'
import type { Access, Edge, Graph, Progress, Step } from './shared'

const example: Graph = {
  title: 'Workspace overview',
  nodes: [
    { id: 'files', x: 0, y: 128, title: 'Map the workspace',
      instruction: 'List the main files and directories in the selected folder. Skip generated files.' },
    { id: 'docs', x: 414, y: 0, title: 'Read the docs',
      instruction: 'Summarize any project documentation and development instructions you find.' },
    { id: 'structure', x: 414, y: 256, title: 'Inspect the structure',
      instruction: 'Explain how the main files fit together and where a newcomer could start.' },
    { id: 'overview', x: 828, y: 128, title: 'Write a brief',
      instruction: 'Combine the findings into a short overview for someone new to this folder. Reply here only.' },
  ],
  edges: [
    { source: 'files', target: 'docs' }, { source: 'files', target: 'structure' },
    { source: 'docs', target: 'overview' }, { source: 'structure', target: 'overview' },
  ],
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

type InspectorProps = {
  node: Step
  event?: Progress
  locked: boolean
  update: (field: 'title' | 'instruction', value: string) => void
  close: () => void
  remove: () => void
}

function Inspector({ node, event, locked, update, close, remove }: InspectorProps) {
  return (
    <aside>
      <div className="inspector-head">
        <h2>Node</h2>
        <button onClick={remove} title="Delete node" aria-label="Delete node" disabled={locked} className="delete"><Trash2 /></button>
        <button onClick={close} title="Close" aria-label="Close"><X /></button>
      </div>
      <label>Title
        <input
          autoFocus={!node.title && !node.instruction} value={node.title} readOnly={locked}
          onChange={(e) => update('title', e.target.value)} placeholder="Untitled node"
        />
      </label>
      <label>Instructions
        <textarea
          value={node.instruction} readOnly={locked}
          onChange={(e) => update('instruction', e.target.value)} placeholder="What should Codex do?"
        />
      </label>
      {event && (
        <section aria-live="polite">
          <h3><Status event={event} />{event.status === 'failed' ? 'Error' : event.status === 'stopped' ? 'Stopped' : 'Output'}</h3>
          {event.output && <div className="output">{event.output}</div>}
        </section>
      )}
    </aside>
  )
}

const modes = { 'read-only': 'Read-only', 'workspace-write': 'Workspace write' }
type History = { past: Graph[]; current: Graph; future: Graph[] }
type Selection = string | Edge | null

function Editor({ workspace: initialWorkspace, initial }: { workspace: string; initial: Graph }) {
  const [workspace, setWorkspace] = useState(initialWorkspace)
  const [choosing, setChoosing] = useState(false)
  const folderName = workspace.split(/[\\/]/).pop() || workspace || 'Choose folder'
  const [history, setHistory] = useState<History>({ past: [], current: initial, future: [] })
  const { past, current: graph, future } = history
  const [selection, select] = useState<Selection>(null)
  const [menu, setMenu] = useState<'graph' | 'access' | null>(null)
  const [access, setAccess] = useState<Access>('read-only')
  const [busy, setBusy] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [error, warn] = useState('')
  const [events, setEvents] = useState<Map<string, Progress>>(new Map())
  const [ran, setRan] = useState('')
  const lastField = useRef<string>(undefined)
  const saved = useRef(initial)
  const flow = useReactFlow()
  const selected = graph.nodes.find((n) => n.id === selection)
  const signature = JSON.stringify({
    ...graph, nodes: graph.nodes.map(({ id, title, instruction }) => ({ id, title, instruction })),
  })
  const results = signature === ran ? events : new Map<string, Progress>()
  const latest = [...results.values()].at(-1)

  useEffect(() => {
    if (saved.current === graph) return
    saved.current = graph
    window.graphit.save(graph).catch((e) => warn('Could not save the graph. ' + message(e)))
  }, [graph])

  useEffect(() => window.graphit.onProgress((event) => {
    setEvents((prev) => new Map(prev).set(event.nodeId, event))
  }), [])

  function edit(next: Graph, field?: string) {
    if (busy) return
    const merge = field && lastField.current === field
    lastField.current = field
    setHistory({ past: merge ? past : [...past, graph], current: next, future: [] })
    warn('')
  }

  function replace(next: Graph) {
    setMenu(null)
    const hasWork = (graph.nodes.length || graph.title) && JSON.stringify(graph) !== JSON.stringify(example)
    if (hasWork && !window.confirm('Replace the saved graph “' + (graph.title || 'Untitled graph') + '”?')) return
    select(null)
    edit(next)
    setAccess('read-only')
    requestAnimationFrame(() => {
      if (next.nodes.length) void flow.fitView(fitOptions)
      else void flow.setViewport({ x: 0, y: 0, zoom: 1 })
    })
  }

  function travel(back: boolean) {
    const next = back ? past.at(-1) : future.at(-1)
    if (!next || busy) return
    lastField.current = undefined
    select(null)
    warn('')
    setHistory({
      past: back ? past.slice(0, -1) : [...past, graph],
      current: next,
      future: back ? [...future, graph] : future.slice(0, -1),
    })
    if (!graph.nodes.length) requestAnimationFrame(() => void flow.fitView(fitOptions))
  }

  function remove() {
    if (!selection || busy) return
    edit({
      ...graph,
      nodes: graph.nodes.filter((n) => n.id !== selection),
      edges: graph.edges.filter((e) => typeof selection === 'string'
        ? e.source !== selection && e.target !== selection
        : !sameEdge(e, selection)),
    })
    select(null)
  }

  useEffect(() => {
    function key(event: KeyboardEvent) {
      if (event.key === 'Escape') {
        if (menu) setMenu(null)
        else if (error) warn('')
        else select(null)
        return
      }
      if (busy || event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement) return
      if ((event.ctrlKey || event.metaKey) && ['z', 'y'].includes(event.key.toLowerCase())) {
        event.preventDefault()
        travel(event.key.toLowerCase() === 'z' && !event.shiftKey)
      }
      if (event.key === 'Delete' || event.key === 'Backspace') remove()
    }
    function outside(event: PointerEvent) {
      if (event.target instanceof Element && !event.target.closest('.menu')) setMenu(null)
    }
    window.addEventListener('keydown', key)
    window.addEventListener('pointerdown', outside)
    return () => {
      window.removeEventListener('keydown', key)
      window.removeEventListener('pointerdown', outside)
    }
  })

  async function chooseWorkspace() {
    setMenu(null)
    setChoosing(true)
    try {
      const next = await window.graphit.chooseWorkspace()
      if (!next || next === workspace) return
      setWorkspace(next)
      setAccess('read-only')
      setRan('')
      setEvents(new Map())
      warn('')
    } catch (e) {
      warn(message(e))
    } finally {
      setChoosing(false)
    }
  }

  async function run() {
    const missing = executionOrder(graph).find((step) => !step.instruction.trim())
    if (missing) {
      select(missing.id)
      warn('Add instructions to this node before running.')
      return
    }
    warn('')
    select(null)
    setBusy(true)
    setEvents(new Map())
    setRan(signature)
    requestAnimationFrame(() => void flow.fitView(fitOptions))
    try {
      await window.graphit.run(graph, access)
    } catch (e) {
      warn(message(e))
    } finally {
      setStopping(false)
      setBusy(false)
    }
  }

  function stop() {
    setStopping(true)
    window.graphit.stop().catch((e) => {
      warn(message(e))
      setStopping(false)
    })
  }

  return (
    <main onBlur={() => { lastField.current = undefined }}>
      <header>
        <img src="./icon.svg" width="31" height="31" alt="" />
        <strong>Graphit</strong>
        <i />
        <input
          className="graph-title" aria-label="Graph title" placeholder="Untitled graph"
          value={graph.title} readOnly={busy}
          onChange={(e) => edit({ ...graph, title: e.target.value }, 'graph')}
          onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur() }}
        />
        <div className="menu">
          <button
            aria-label="Graph menu" aria-expanded={menu === 'graph'} disabled={busy}
            onClick={() => setMenu(menu === 'graph' ? null : 'graph')}
          ><ChevronDown /></button>
          {menu === 'graph' && (
            <div className="dropdown">
              <button onClick={() => replace({ title: '', nodes: [], edges: [] })}><FilePlus2 />New graph</button>
              <button onClick={() => replace(example)}><RotateCcw />Restore example</button>
            </div>
          )}
        </div>
        <div className="spacer" />
        <button
          className="workspace" title={workspace || 'Choose folder'}
          aria-label={workspace ? `Choose workspace folder, currently ${workspace}` : 'Choose folder'}
          disabled={busy || choosing} onClick={chooseWorkspace}
        >
          <FolderGit2 /><span>{folderName}</span><ChevronDown />
        </button>
        {latest && (
          <button
            className={'progress ' + latest.status} onClick={() => select(latest.nodeId)}
            title={latest.output && latest.status === 'failed' ? latest.output : 'Show node'}
          >
            <Status event={latest} />
            {latest.status === 'failed' ? 'Failed' : latest.status === 'stopped' ? 'Stopped' : results.size + ' / ' + graph.nodes.length}
          </button>
        )}
        <i />
        <div className="menu">
          <button
            className="access" aria-expanded={menu === 'access'} disabled={busy}
            onClick={() => setMenu(menu === 'access' ? null : 'access')}
          >
            {access === 'read-only' ? <LockKeyhole /> : <PencilLine />}{modes[access]}<ChevronDown />
          </button>
          {menu === 'access' && (
            <div className="dropdown right">
              {(Object.keys(modes) as Access[]).map((mode) => (
                <button key={mode} onClick={() => { setMenu(null); setAccess(mode) }}>
                  {modes[mode]}<span className="spacer" />{access === mode && <Check />}
                </button>
              ))}
            </div>
          )}
        </div>
        {busy
          ? <button className="run stop" disabled={stopping} onClick={stop}><Square fill="currentColor" />{stopping ? 'Stopping' : 'Stop'}</button>
          : <button className="run" disabled={choosing || !workspace || !graph.nodes.length} onClick={run}><Play fill="currentColor" />Run</button>}
      </header>
      <div className="workspace-body">
        <Canvas
          graph={graph} locked={busy} events={results} selection={selection}
          edit={edit} select={select} remove={remove} warn={warn}
          undo={!busy && past.length ? () => travel(true) : undefined}
          redo={!busy && future.length ? () => travel(false) : undefined}
        />
        {selected && (
          <Inspector
            key={selected.id} node={selected} event={results.get(selected.id)} locked={busy}
            close={() => select(null)} remove={remove}
            update={(field, value) => edit({
              ...graph, nodes: graph.nodes.map((node) => node.id === selected.id ? { ...node, [field]: value } : node),
            }, field + ':' + selected.id)}
          />
        )}
      </div>
      {error && (
        <div className="alert" role="alert">
          <CircleAlert />{error}<button title="Dismiss" aria-label="Dismiss" onClick={() => warn('')}><X /></button>
        </div>
      )}
    </main>
  )
}

const root = createRoot(document.getElementById('root')!)
window.graphit.load().then(({ workspace, graph }) => {
  const initial = graph ?? example
  executionOrder(initial)
  root.render(<ReactFlowProvider><Editor workspace={workspace} initial={initial} /></ReactFlowProvider>)
}).catch((e) => root.render(<div className="alert" role="alert">{message(e)}</div>))
