import { useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react'
import { CircleCheck, RotateCcw } from 'lucide-react'
import { canvasName } from './shared'
import type { Document, Workspace } from './workspace'

type ActionProps = {
  doc: Document
  workspace: Workspace
  close: () => void
  role?: 'menuitem'
}

export function CanvasCompletionAction({ doc, workspace, close, role }: ActionProps) {
  return (
    <button role={role} onClick={() => {
      close()
      void workspace.setCanvasCompleted(doc.id, !doc.completed)
    }}>
      {doc.completed ? <><RotateCcw />Mark as active</> : <><CircleCheck />Mark as done</>}
    </button>
  )
}

type Anchor = { id: string; button: HTMLButtonElement; x: number; y: number }

export function useCanvasMenu(workspace: Workspace) {
  const [anchor, setAnchor] = useState<Anchor>()
  const panel = useRef<HTMLDivElement>(null)
  const doc = anchor && workspace.documents.find(item => item.id === anchor.id)

  useLayoutEffect(() => {
    const menu = panel.current
    if (!anchor || !menu) return
    if (!anchor.button.isConnected) {
      setAnchor(undefined)
      return
    }
    menu.showPopover()
    menu.style.left = Math.max(0, Math.min(anchor.x, innerWidth - menu.offsetWidth)) + 'px'
    menu.style.top = Math.max(0, Math.min(anchor.y, innerHeight - menu.offsetHeight)) + 'px'
    menu.querySelector('button')?.focus({ preventScroll: true })
    const dismiss = () => setAnchor(undefined)
    window.addEventListener('resize', dismiss)
    window.addEventListener('scroll', dismiss, true)
    return () => {
      window.removeEventListener('resize', dismiss)
      window.removeEventListener('scroll', dismiss, true)
    }
  }, [anchor, doc?.completed])

  function trigger(id: string) {
    return {
      'aria-haspopup': 'menu' as const,
      onContextMenu(event: MouseEvent<HTMLButtonElement>) {
        event.preventDefault()
        setAnchor({ id, button: event.currentTarget, x: event.clientX, y: event.clientY })
      },
      onKeyDownCapture(event: KeyboardEvent<HTMLButtonElement>) {
        if (event.key !== 'ContextMenu' && !(event.shiftKey && event.key === 'F10')) return
        event.preventDefault()
        const { left, bottom } = event.currentTarget.getBoundingClientRect()
        setAnchor({ id, button: event.currentTarget, x: left, y: bottom })
      },
    }
  }

  const menu = anchor && doc && (
    <div ref={panel} role="menu" aria-label={canvasName(doc, workspace.documents)} className="dropdown canvas-context-menu"
      popover="auto" onToggle={event => { if (event.newState === 'closed') setAnchor(undefined) }}
      onBlur={() => setAnchor(undefined)}
      onKeyDown={event => {
        event.stopPropagation()
        if (event.key === 'Escape') {
          event.preventDefault()
          setAnchor(undefined)
          anchor.button.focus()
        }
      }}>
      <CanvasCompletionAction role="menuitem" doc={doc} workspace={workspace} close={() => {
        setAnchor(undefined)
        // Sidebar rows move between lists. Tabs stay in place.
        const group = anchor.button.closest('.project-group')
        const target = group?.querySelector<HTMLButtonElement>('.project-folder') ?? anchor.button
        target.focus()
      }} />
    </div>
  )
  return { trigger, menu }
}
