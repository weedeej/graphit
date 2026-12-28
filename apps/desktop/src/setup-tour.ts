import { useCallback, useLayoutEffect, useState } from 'react'
import { driver } from 'driver.js'
import type { Workspace } from './workspace'
import 'driver.js/dist/driver.css'
import './setup-tour.css'

type Step =
  | { kind: 'settings' }
  | { kind: 'folder'; connection: string }
  | { kind: 'project'; connection: string; projectId: string }
  | { kind: 'canvas'; connection: string; projectId: string; canvasId: string }

const titles = {
  settings: 'Open Settings to connect Codex or a provider',
  folder: 'Choose a project folder',
  project: 'Add a canvas',
}

export function useSetupTour({ projects, documents, activeId, tabs }: Workspace) {
  const empty = !projects.length && !documents.length
  const [step, setStep] = useState<Step | undefined>(() => empty ? { kind: 'settings' } : undefined)
  const [createdId, setCreatedId] = useState<string>()

  // Only the Add canvas reply supplies a candidate. Check the committed tab once,
  // so selecting a different canvas later cannot finish an interrupted attempt.
  useLayoutEffect(() => {
    if (!createdId) return
    setCreatedId(undefined)
    if (step?.kind === 'project' && createdId === activeId && tabs.includes(createdId) &&
      documents.some(doc => doc.id === createdId && doc.projectId === step.projectId)) {
      setStep({ ...step, kind: 'canvas', canvasId: createdId })
    }
  }, [createdId, step, activeId, tabs, documents])

  // Attach to just the visible button. React detaches the ref before a dialog opens
  // or navigation switches layouts, removing Driver's overlay and keyboard handlers.
  const highlight = useCallback((element: HTMLButtonElement | null) => {
    if (!element || !step || step.kind === 'canvas') return
    const guide = driver({
      animate: false,
      focus: 'element',
      overlayColor: 'var(--midnight)',
      overlayOpacity: .4,
      stagePadding: 4,
      stageRadius: 8,
      allowKeyboardControl: false,
      allowedElements: step.kind === 'settings' ? undefined : '.workbench > .alert',
      onDestroyed: (_, __, { reason }) => {
        element.removeAttribute('aria-describedby')
        if (reason !== 'api') setStep(undefined)
      },
    })
    guide.highlight({
      element,
      popover: {
        title: titles[step.kind],
        popoverClass: 'setup-tour',
        side: element.closest('.sidebar') ? 'right' : 'bottom',
        align: 'center',
        showButtons: ['close'],
        closeBtnLabel: 'Dismiss tour',
        onPopoverRender: ({ wrapper, title }) => {
          wrapper.setAttribute('role', 'group')
          wrapper.removeAttribute('aria-describedby')
          element.setAttribute('aria-describedby', title.id)
        },
      },
    })

    // Driver listens on keyup, which can also be the release of Escape from Settings.
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape') return
      event.preventDefault()
      setStep(undefined)
    }
    window.addEventListener('keydown', escape, true)
    return () => {
      window.removeEventListener('keydown', escape, true)
      guide.destroy()
    }
  }, [step])

  if (step?.kind === 'canvas') return { canvas: step }
  if (step?.kind === 'project') return {
    project: step,
    addCanvas: highlight,
    onCanvasCreated: (canvasId: string) => setCreatedId(canvasId),
  }
  if (!empty || !step) return
  return {
    settings: step.kind === 'settings' ? highlight : undefined,
    folder: step.kind === 'folder' ? highlight : undefined,
    onConnected: step.kind === 'settings' ? (connection: string) => setStep({ kind: 'folder', connection }) : undefined,
    onProjectChosen: step.kind === 'folder'
      ? (projectId: string) => setStep({ kind: 'project', connection: step.connection, projectId })
      : undefined,
  }
}
