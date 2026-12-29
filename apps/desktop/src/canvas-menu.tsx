import { useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react'
import { ArrowRightToLine, CircleCheck, CopyX, ListX, Pin, PinOff, RotateCcw } from 'lucide-react'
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

function TabActions({ doc: { id }, workspace, close }: ActionProps) {
  const { tabs, pinnedTabs } = workspace
  const pinned = pinnedTabs.includes(id)
  const unpinned = tabs.slice(pinnedTabs.length)
  return <>
    <button role="menuitem" onClick={() => { close(); workspace.pinTab(id) }}>
      {pinned ? <><PinOff />Unpin Tab</> : <><Pin />Pin Tab</>}
    </button>
    <hr />
    <button role="menuitem" disabled={!unpinned.some(other => other !== id)}
      onClick={() => { close(); workspace.closeTabs(id, 'others') }}>
      <CopyX />Close Others
    </button>
    <button role="menuitem" disabled={!unpinned.length || tabs.at(-1) === id}
      onClick={() => { close(); workspace.closeTabs(id, 'right') }}>
      <ArrowRightToLine />Close to the Right
    </button>
    <button role="menuitem" disabled={!unpinned.length}
      onClick={() => { close(); workspace.closeTabs(id, 'unpinned') }}>
      <ListX />Close All Unpinned
    </button>
  </>
}

export function useCanvasMenu(workspace: Workspace, scope: 'canvas' | 'tab' = 'canvas') {
  const [anchor, setAnchor] = useState<Anchor>()
  const panel = useRef<HTMLDivElement>(null)
  const restore = useRef<HTMLButtonElement>(null)
  const doc = anchor && workspace.documents.find(item => item.id === anchor.id)

  useLayoutEffect(() => {
    // Pinning can move the focused tab. A bulk close can remove it entirely.
    if (restore.current) {
      const button = restore.current.isConnected ? restore.current
        : document.querySelector<HTMLElement>('.tabs [aria-selected=true], .no-tabs button')
      restore.current = null
      button?.focus()
    }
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
  }, [anchor, doc?.completed, scope === 'tab' && anchor && workspace.tabs.includes(anchor.id)])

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
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setAnchor(undefined) }}
      onKeyDown={event => {
        event.stopPropagation()
        if (event.key === 'Escape') {
          event.preventDefault()
          setAnchor(undefined)
          anchor.button.focus()
          return
        }
        const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:enabled')]
        const index = items.indexOf(event.target as HTMLButtonElement)
        const next = event.key === 'ArrowDown' ? (index + 1) % items.length
          : event.key === 'ArrowUp' ? (index - 1 + items.length) % items.length
          : event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : undefined
        if (next === undefined) return
        event.preventDefault()
        items[next].focus()
      }}>
      <CanvasCompletionAction role="menuitem" doc={doc} workspace={workspace} close={() => {
        setAnchor(undefined)
        // Sidebar rows move between lists. Tabs stay in place.
        const group = anchor.button.closest('.project-group')
        const target = group?.querySelector<HTMLButtonElement>('.project-folder') ?? anchor.button
        target.focus()
      }} />
      {scope === 'tab' && <TabActions doc={doc} workspace={workspace} close={() => {
        restore.current = anchor.button
        setAnchor(undefined)
      }} />}
    </div>
  )
  return { trigger, menu }
}
