import { useEffect, useRef, useState } from 'react'
import {
  ChevronDown, ChevronRight, Folder, FolderOpen, FolderPlus, MessageCircleMore, PanelLeft, Plus, Workflow, X,
} from 'lucide-react'
import { Status } from './canvas'
import type { Document, Workspace } from './workspace'

export function folderName(folder: string) {
  return folder.split(/[\\/]/).pop() || folder || 'Choose folder'
}

export function canvasName(doc: Document, docs: Document[]) {
  if (doc.graph.title.trim()) return doc.graph.title.trim()
  const blank = docs.filter(other => other.projectId === doc.projectId && !other.graph.title.trim())
  const index = blank.indexOf(doc)
  return index > 0 ? 'Untitled canvas ' + (index + 1) : 'Untitled canvas'
}

function CanvasIcon({ doc }: { doc: Document }) {
  const event = doc.progress.find(p => p.status === 'running') ?? doc.progress.find(p => p.status === 'failed')
  return event ? <Status event={event} /> : <Workflow />
}

type NavigationProps = {
  workspace: Workspace
  visible: boolean
  toggle: () => void
  activate: (id: string) => void
  choose: (projectId?: string) => void
}

function SidebarToggle({ visible, toggle }: Pick<NavigationProps, 'visible' | 'toggle'>) {
  const label = visible ? 'Hide sidebar' : 'Show sidebar'
  return <button title={label} aria-label={label} onClick={toggle}><PanelLeft /></button>
}

export function Sidebar({ workspace, visible, toggle, activate, choose }: NavigationProps) {
  const { documents, projects, activeId, choosing } = workspace
  const [collapsed, setCollapsed] = useState(new Set<string>())
  const projectId = documents.find(doc => doc.id === activeId)?.projectId
  useEffect(() => {
    if (projectId) setCollapsed(prev => {
      if (!prev.has(projectId)) return prev
      const next = new Set(prev)
      next.delete(projectId)
      return next
    })
  }, [projectId, activeId])
  return (
    <>
      {visible && <div className="sidebar-scrim" onClick={toggle} />}
      <nav className="sidebar" aria-label="Projects" hidden={!visible}>
        <div className="brand">
          <img src="./icon.svg" width="24" height="24" alt="" />
          Graphit
          <div className="spacer" />
          <SidebarToggle visible={visible} toggle={toggle} />
        </div>
        <button className="new-project" onClick={() => choose()} disabled={choosing}>
          <FolderPlus /> New Project
        </button>
        <div className="project-list">
          {projects.map(project => {
            const { id, folder } = project
            const label = folderName(folder)
            const expanded = !collapsed.has(id)
            return (
              <div key={id} className="project-group">
                <div className="project-row">
                  <button
                    aria-expanded={expanded} title={folder} className="project-folder"
                    onClick={() => setCollapsed(previous => {
                      const next = new Set(previous)
                      if (expanded) next.add(id)
                      else next.delete(id)
                      return next
                    })}
                  >
                    {expanded ? <ChevronDown /> : <ChevronRight />}
                    {expanded ? <FolderOpen /> : <Folder />}
                    <span>{label}</span>
                  </button>
                  <button title="Quick Chat" aria-label={'Quick Chat for ' + label} disabled>
                    <MessageCircleMore />
                  </button>
                  <button title="Add canvas" aria-label={'Add canvas to ' + label} disabled={choosing} onClick={() => choose(id)}>
                    <Plus />
                  </button>
                </div>
                {expanded && <div className="project-canvases">
                  {documents.filter(doc => doc.projectId === id).map(doc => {
                    const name = canvasName(doc, documents)
                    return (
                      <button key={doc.id} title={name} aria-current={doc.id === activeId ? 'page' : undefined}
                        onClick={() => activate(doc.id)}>
                        <CanvasIcon doc={doc} /><span>{name}</span>
                      </button>
                    )
                  })}
                </div>}
              </div>
            )
          })}
        </div>
      </nav>
    </>
  )
}

export function Tabs({ workspace, visible, toggle, activate, choose }: NavigationProps) {
  const { tabs, documents, activeId, choosing, close } = workspace
  const current = documents.find(doc => doc.id === activeId)
  const list = useRef<HTMLDivElement>(null)
  useEffect(() => {
    list.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [activeId, visible])
  return (
    <div className="tabs-row">
      {!visible && <SidebarToggle visible={visible} toggle={toggle} />}
      <div className="tabs" role="tablist" aria-label="Open canvases" ref={list}
        onWheel={event => { if (!event.deltaX) event.currentTarget.scrollLeft += event.deltaY }}>
        {tabs.map((id, index) => {
          const doc = documents.find(d => d.id === id)!
          const name = canvasName(doc, documents)
          const folder = workspace.projects.find(p => p.id === doc.projectId)!.folder
          return (
            <div key={id} className={'tab' + (id === activeId ? ' active' : '')}
              onAuxClick={event => { if (event.button === 1) close(id) }}>
              <button
                role="tab" aria-selected={id === activeId} aria-label={name} title={name + '\n' + folder}
                tabIndex={id === activeId ? 0 : -1}
                onClick={() => activate(id)}
                onKeyDown={event => {
                  const key = event.key
                  const next = key === 'ArrowRight' ? (index + 1) % tabs.length
                    : key === 'ArrowLeft' ? (index - 1 + tabs.length) % tabs.length
                    : key === 'Home' ? 0 : key === 'End' ? tabs.length - 1 : undefined
                  if (next === undefined) return
                  event.preventDefault()
                  activate(tabs[next])
                  list.current?.querySelectorAll<HTMLButtonElement>('[role=tab]')[next]?.focus()
                }}
              >
                <CanvasIcon doc={doc} /><span>{name}</span>
              </button>
              <button className="close-tab" aria-label={'Close ' + name} title="Close tab" onClick={() => close(id)}>
                <X />
              </button>
            </div>
          )
        })}
      </div>
      {current && (
        <button className="add-tab" aria-label="Add canvas" title="Add canvas"
          disabled={choosing} onClick={() => choose(current.projectId)}>
          <Plus />
        </button>
      )}
    </div>
  )
}
