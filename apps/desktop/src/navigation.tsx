import { Fragment, useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import {
  ChevronDown, ChevronRight, ChevronUp, CircleAlert, CircleCheck, CircleQuestionMark, Folder, FolderOpen, FolderPlus,
  GitBranch, LoaderCircle, MessageCircleMore, Minus, PanelLeft, PanelLeftClose, Pin, Plus, Settings, Workflow, X,
} from 'lucide-react'
import { ActivityDuration } from './activity-duration'
import { ActivityEntry, ActivityFeed } from './activity-entry'
import { AgentReply } from './agent-reply'
import { applyChatProgress, type ChatTurn, type DesktopSession, type LiveChat } from './background'
import { Status, waitingLabel } from './canvas'
import { useCanvasMenu } from './canvas-menu'
import type { Draft } from './canvas-mentions'
import { ChatComposer, type ComposerState } from './chat-composer'
import { CodexPromptForm } from './codex-dialog'
import { ComparisonButton } from './comparison-view'
import { ContextEditor, contextForMentions } from './context-editor'
import { GitButton } from './git-inspector'
import { interactionTime, minute } from './interaction-time'
import { chatModelSettings, rememberChatSettings, resolveModelSettings } from './model-preferences'
import { ModelSettingsButton } from './model-settings'
import { ProjectPinsButton } from './pin-editor'
import { sameModelSettings } from './plan'
import { ProviderSettings } from './provider-settings'
import { ResultOutput } from './result-actions'
import { BranchResultButton } from './result-branch'
import { useChatSteeringTarget } from './selection-steering'
import type { useSetupTour } from './setup-tour'
import { canvasName, hasPending, projectName, type ChatSessionEvent, type ModelSettings, type Project } from './shared'
import { sidebarProgress } from './sidebar-progress'
import { useTabShortcuts } from './tab-shortcuts'
import { UsageButton } from './usage-inspector'
import { message, type Document, type Workspace } from './workspace'
import './sidebar.css'
import './quick-chat.css'

function CanvasIcon({ doc, waiting, completed }: { doc: Document; waiting: boolean; completed?: boolean }) {
  if (waiting) return <Status waiting />
  const event = doc.progress.find(p => p.status === 'running') ?? doc.progress.find(p => p.status === 'failed')
  return event ? <Status event={event} /> : completed ? <CircleCheck /> : <Workflow />
}

type NavigationProps = {
  workspace: Workspace
  visible: boolean
  openSettings: () => void
  tour: ReturnType<typeof useSetupTour>
  toggle: () => void
  activate: (id: string) => void
  choose: (projectId?: string) => void
}

function SidebarToggle({ visible, toggle, waiting, ref }: Pick<NavigationProps, 'visible' | 'toggle'> & {
  waiting?: boolean; ref?: React.Ref<HTMLButtonElement>
}) {
  const label = visible ? 'Hide sidebar' : 'Show sidebar'
  return <button ref={ref} id={visible ? 'hide-sidebar' : 'show-sidebar'} title={label} aria-label={label}
    aria-description={waiting ? waitingLabel : undefined} className={waiting ? 'waiting' : undefined} onClick={toggle}>
    {visible ? <PanelLeftClose /> : <PanelLeft />}
  </button>
}

export function useSettings({ activeId, documents, projects, autoCompleteDays, setAutoCompleteDays,
  setModelPreference, forgetProviderPreferences }: Workspace, onConnected?: (connection: string) => void) {
  const [target, setTarget] = useState<{ projectId?: string }>()
  function openSettings() {
    setTarget({ projectId: documents.find(doc => doc.id === activeId)?.projectId })
  }
  const close = () => setTarget(undefined)
  const dialog = target && <ProviderSettings close={close}
    onConnected={onConnected && (connection => { onConnected(connection); close() })}
    projects={projects} project={projects.find(project => project.id === target.projectId)}
    setModelPreference={setModelPreference} forgetProviderPreferences={forgetProviderPreferences}
    autoCompleteDays={autoCompleteDays} setAutoCompleteDays={setAutoCompleteDays} />
  return { openSettings, dialog }
}

type ChatStatus = { needsInput?: boolean; registration?: 'ready' | 'failed' }
type Chat = ChatStatus & { id: string; project: Project; restored?: LiveChat }

export function useChats({ projects, live }: DesktopSession, showSidebar: () => void) {
  const [chats, setChats] = useState<{ list: Chat[]; expandedId?: string }>(() => ({
    list: live?.chats.map(chat => {
      const project = projects.find(p => p.id === chat.projectId)!
      const steerId = live.steers.find(({ target }) => 'chatId' in target && target.chatId === chat.id)?.steerId
      const turn = chat.turns.at(-1)
      const turns = turn?.status === 'waiting' ? chat.turns.with(-1, { ...turn, steerId }) : chat.turns
      return { id: chat.id, project, restored: { ...chat, turns } }
    }) ?? [],
  }))

  function open(project: Project) {
    const id = crypto.randomUUID()
    setChats(({ list }) => {
      const existing = list.find(chat => chat.project.id === project.id)
      if (existing) return { list, expandedId: existing.id }
      return { list: [...list, { id, project }], expandedId: id }
    })
  }

  function expand(expandedId?: string) {
    setChats(({ list }) => ({ list, expandedId }))
  }

  function close(id: string) {
    setChats(({ list, expandedId }) => ({
      list: list.filter(chat => chat.id !== id),
      expandedId: expandedId === id ? undefined : expandedId,
    }))
    // Closing waits for the desktop. Don't move focus if the user has already moved on.
    const chat = chats.list.find(item => item.id === id)
    const active = document.activeElement
    if (chat && (active === document.body || document.getElementById('quick-chat-' + id)?.contains(active))) {
      document.getElementById('project-chat-' + chat.project.id)?.focus()
    }
  }

  const receive = useEffectEvent((event: ChatSessionEvent) => {
    if (event.kind === 'close') return close(event.chatId)
    const { project, chat: restored } = event
    const { id } = restored
    // The next IPC event can already contain progress or the final reply.
    // Mount the panel and install its turn listeners before accepting that event.
    flushSync(() => {
      if (event.kind === 'open') showSidebar()
      setChats(({ list, expandedId }) => {
        if (event.kind === 'start') {
          return { list: list.map(chat => chat.id === id ? { ...chat, restored } : chat), expandedId }
        }
        if (list.some(chat => chat.id === id)) return { list, expandedId: id }
        const others = list.filter(chat => chat.project.id !== project.id)
        return { list: [...others, { id, project, restored }], expandedId: id }
      })
    })
    if (event.kind === 'open') focusChat(document.getElementById('quick-chat-' + id))
  })
  useLayoutEffect(() => window.graphit.onChatSession?.(event => receive(event)), [])

  const updateStatus = useCallback((id: string, status: ChatStatus) => {
    setChats(previous => ({
      ...previous, list: previous.list.map(chat => chat.id === id ? { ...chat, ...status } : chat),
    }))
  }, [])

  return { ...chats, expand, open, close, updateStatus }
}

type ChatProps = {
  chat: Chat
  updateStatus: ReturnType<typeof useChats>['updateStatus']
  onReady?: () => void
  visible: boolean
  minimize: () => void
  onBranched: () => void
  close: () => void
  workspace: Workspace
}

function focusChat(panel: HTMLElement | null) {
  const form = panel?.querySelector('.chat-composer, .chat-prompts form')
  const field = form?.querySelector<HTMLElement>('.message-field textarea, .answer-choice[aria-pressed=true]:enabled')
    ?? form?.querySelector<HTMLElement>('textarea, input, select, .answer-choice:enabled')
  field?.focus()
  return field === document.activeElement
}

function QuickChat({ chat, visible, minimize, onBranched, close: dismiss, workspace, updateStatus, onReady }: ChatProps) {
  const { id, project, restored, registration } = chat
  const { warn } = workspace
  const label = projectName(project)
  const [turns, setTurns] = useState<ChatTurn[]>(restored?.turns ?? [])
  const [closing, setClosing] = useState(false)
  const [composer, setComposer] = useState<ComposerState>({ text: '', mentions: [] })
  const preferences = workspace.projects.find(p => p.id === project.id)?.modelPreferences
  const defaults = resolveModelSettings({ kind: 'quickChat', preferences })
  // A live chat owns its unsent choice, including an explicit return to Codex config.
  const sharedSettings = typeof window.graphit.setChatModelSettings === 'function'
  const [settings, setSettings] = useState(() => sharedSettings
    ? restored ? restored.settings : defaults
    : chatModelSettings(project.id, restored, restored?.turns.length ? undefined : defaults))
  const [submitted, setSubmitted] = useState(restored?.submitted)
  const [context, setContext] = useState(() => contextForMentions(restored?.submitted?.context, []))
  const editedContext = useRef(false)
  const snapshot = useRef(restored)
  const current = turns.at(-1)
  const waiting = current?.status === 'waiting'
  const retryOnFailure = useRef(waiting || current?.status === 'error')
  const attempt = current?.usageAttempts?.at(-1)
  const liveAttempt = waiting && (!attempt || attempt.status === 'running')
  const prompts = !liveAttempt ? noPrompts : workspace.prompts.filter(request => {
    if (request.chatId !== id) return false
    if (attempt) return request.attemptId === attempt.attemptId
    // A new message can start before the previous prompt's withdrawal arrives.
    return !turns.some(turn => turn.usageAttempts?.some(a => a.attemptId === request.attemptId))
  })
  // The sidebar and its hidden toggle should announce only questions this chat can answer.
  const needsInput = prompts.length > 0
  useLayoutEffect(() => {
    if (needsInput !== !!chat.needsInput) updateStatus(id, { needsInput })
  }, [id, needsInput, chat.needsInput, updateStatus])
  const running = waiting && !prompts.length
  const steerId = running && liveAttempt && !closing ? current.steerId : undefined
  useChatSteeringTarget(project.id, id, steerId, submitted?.context)
  const runningTool = running && current.activity.findLast(item => item.kind === 'tool' && item.status === 'running')
  const waitingStatus = { role: 'status', 'aria-label': 'Waiting for reply' }
  const panel = useRef<HTMLElement>(null)
  const wasVisible = useRef(false)
  const follow = useRef(true)

  async function close() {
    if (closing) return
    setClosing(true)
    try {
      await window.graphit.closeChat(id)
      dismiss()
    } catch (e) {
      setClosing(false)
      warn(message(e))
    }
  }

  useLayoutEffect(() => {
    if (restored || registration) return
    let active = true
    window.graphit.openChat?.(id, project.id).then(() => {
      if (active) updateStatus(id, { registration: 'ready' })
    }, e => {
      if (!active) return
      updateStatus(id, { registration: 'failed' })
      warn(message(e))
    })
    return () => { active = false }
  }, [id, project.id, restored, registration, updateStatus, warn])

  useLayoutEffect(() => {
    if (!restored || restored === snapshot.current) return
    snapshot.current = restored
    setTurns(restored.turns)
    setSettings(restored.settings)
    setSubmitted(restored.submitted)
    // Keep the local follow-up separate from the message sent by another client.
    retryOnFailure.current = !composer.text && !editedContext.current
    if (retryOnFailure.current) setContext(contextForMentions(restored.submitted?.context, []))
  }, [restored, composer.text])

  useLayoutEffect(() => window.graphit.onSettingsChanged?.(change => {
    if (change.kind === 'model' && 'chatId' in change.target &&
      change.target.chatId === id && change.target.projectId === project.id) setSettings(change.settings)
  }), [id, project.id])

  useLayoutEffect(() => window.graphit.onResultNotesChanged?.((origin, output, notes) => {
    if (!('chatId' in origin) || origin.chatId !== id || origin.projectId !== project.id) return
    setTurns(prev => {
      const index = origin.turn - 1
      const turn = prev[index]
      if (!turn || turn.usageAttempts?.at(-1)?.attemptId !== origin.attemptId || turn.reply !== output) return prev
      return prev.with(index, { ...turn, resultNotes: notes })
    })
  }), [id, project.id])

  function changeSettings(next?: ModelSettings) {
    const choice = next ?? defaults
    setSettings(choice)
    if (!sharedSettings) return rememberChatSettings(project.id, id, choice)
    window.graphit.setChatModelSettings(id, project.id, choice).catch(e => {
      setSettings(current => current === choice ? settings : current)
      warn(message(e))
    })
  }

  // A newly mounted panel can still be waiting for the desktop to register the chat.
  const ready = (restored || registration === 'ready') && !waiting && !closing && !composer.pending ? onReady : undefined
  useLayoutEffect(() => {
    // A question replaces the composer. Leave focus alone if the user moved elsewhere.
    if (visible && (ready || !wasVisible.current || document.activeElement === document.body)) {
      if (focusChat(panel.current)) ready?.()
    }
    wasVisible.current = visible
  }, [visible, ready, prompts.length, prompts[0]?.attemptId, prompts[0]?.id])

  const followLatest = useCallback(() => {
    if (!visible || !follow.current) return
    const log = panel.current?.querySelector('.chat-messages')
    if (log) log.scrollTop = log.scrollHeight
  }, [visible])

  // A chat can also grow from messages, streaming replies and result previews.
  useLayoutEffect(followLatest, [turns, followLatest])

  useLayoutEffect(() => {
    function update(change: (turn: ChatTurn) => ChatTurn) {
      setTurns(prev => {
        const turn = prev.at(-1)
        return turn?.status === 'waiting' ? prev.with(-1, change(turn)) : prev
      })
    }

    const unsubscribeSteer = window.graphit.onSteerReady?.((target, steerId) => {
      if ('chatId' in target && target.chatId === id) update(turn => ({ ...turn, steerId }))
    })
    const unsubscribe = window.graphit.onChatProgress((event, chatId) => {
      if (chatId !== id) return
      if (event.kind === 'steer' && !event.sender) follow.current = true
      update(turn => {
        const next = applyChatProgress(turn, event)
        // A handoff starts a fresh attempt within the same chat message.
        if (next.usageAttempts?.at(-1)?.attemptId !== turn.usageAttempts?.at(-1)?.attemptId) {
          return { ...next, steerId: undefined }
        }
        return next
      })
    })
    return () => {
      unsubscribe()
      unsubscribeSteer?.()
    }
  }, [id])

  function finish(index: number, status: 'completed' | 'error', reply: string) {
    setTurns(prev => prev.with(index, { ...prev[index], reply, status }))
  }

  // Restore the exact submission only if the user hasn't started a follow-up.
  useLayoutEffect(() => {
    if (current?.status !== 'error' || !submitted || !retryOnFailure.current) return
    retryOnFailure.current = false
    setComposer(submitted.draft)
    setContext(submitted.context)
  }, [current?.status, submitted])

  // A previous window or an external client owns the send promise for this turn.
  useLayoutEffect(() => {
    if (!waiting || turns.length !== restored?.turns.length) return
    return window.graphit.onChatEnded?.((chatId, status, reply) => {
      if (chatId === id) finish(turns.length - 1, status, reply)
    })
  }, [id, waiting, turns.length, restored])

  async function send(draft: Draft) {
    follow.current = true
    retryOnFailure.current = true
    editedContext.current = false
    const index = turns.length
    const text = draft.text.trim()
    setSubmitted({ draft, context })
    setTurns(prev => [...prev, { text, activity: [], reply: '', status: 'waiting' }])
    try {
      const reply = await window.graphit.sendChat(id, project.id, draft.text, settings, draft.mentions, context)
      if (snapshot.current === restored) finish(index, 'completed', reply)
    } catch (e) {
      if (snapshot.current === restored) finish(index, 'error', message(e))
      else if (snapshot.current?.turns.length === index + 1 && retryOnFailure.current) {
        // Another client submitted first, taking this turn's place.
        retryOnFailure.current = false
        setComposer(draft)
        setContext(context)
        warn(message(e))
      }
    }
  }

  return (
    <section ref={panel} id={'quick-chat-' + id} className="quick-chat" aria-label={'Quick Chat for ' + label} hidden={!visible}>
      <div className="inspector-head">
        {prompts.length ? <Status waiting /> : <MessageCircleMore />}
        <h2 title={project.folder}>{label}</h2>
        {visible && <GitButton chatId={id} projectId={project.id} />}
        {visible && <ComparisonButton projects={workspace.projects} projectId={project.id} />}
        {visible && <UsageButton turns={turns} />}
        {visible && <ContextEditor source={{ workspace, projectId: project.id, canvasName }}
          draft={waiting ? submitted?.draft : composer} value={waiting ? submitted?.context : context}
          onChange={next => { editedContext.current = true; setContext(next) }} disabled={waiting} />}
        {visible && <ModelSettingsButton projectId={project.id} value={settings} disabled={waiting}
          inherited={sameModelSettings(settings, defaults)} onChange={changeSettings} />}
        <button title="Minimize chat" aria-label="Minimize chat" onClick={minimize}><Minus /></button>
        <button title="Close chat" aria-label="Close chat" disabled={closing} onClick={close}><X /></button>
      </div>
      <ActivityFeed activity={current?.activity ?? noActivity} className="chat-messages activity-feed"
        role="log" aria-label="Activity" tabIndex={0}
        onScroll={event => {
          const element = event.currentTarget
          if (visible) follow.current = element.scrollTop + element.clientHeight >= element.scrollHeight - 1
        }}
      >
        {turns.map((turn, index) => {
          const { text, activity, reply, status, resultNotes } = turn
          const source = 'Quick Chat · Turn ' + (index + 1)
          const origin = { projectId: project.id, chatId: id, turn: index + 1, attemptId: turn.usageAttempts?.at(-1)?.attemptId }
          return (
            <Fragment key={index}>
              <div className="chat-turn">
                <div className="output user">{text}</div>
                <ActivityDuration timing={turn} active={status === 'waiting'} variant="source" />
              </div>
              {activity.map(item => (
                <div key={item.id} className="activity-item" {...(item === runningTool && waitingStatus)}>
                  <ActivityEntry item={item} active={status === 'waiting' && running} live={status === 'waiting'}
                    followUp={item.status === 'failed' ? { projectId: project.id, source } : undefined} />
                </div>
              ))}
              {reply && (status === 'waiting' ? <div className="output agent"><AgentReply text={reply} /></div> : (
                <ResultOutput projectId={project.id} source={source} text={reply} failed={status === 'error'}
                  showThumbnail={status === 'completed'} onThumbnailReady={followLatest}
                  extraAction={({ disabled }) => (
                    <BranchResultButton origin={origin} output={reply} disabled={disabled} onBranched={onBranched} />
                  )}
                  className={status === 'error' ? 'error' : 'agent'} notes={resultNotes} saveNotes={async notes => {
                    await window.graphit.saveChatResultNotes?.(id, index, reply, notes)
                    setTurns(prev => prev.with(index, { ...prev[index], resultNotes: notes }))
                  }} />
              ))}
            </Fragment>
          )
        })}
        {running && !runningTool && <span className="status running" {...waitingStatus}><LoaderCircle /></span>}
      </ActivityFeed>
      {prompts.length ? (
        <div className="chat-prompts">
          {prompts.map(request => <CodexPromptForm key={request.attemptId + ':' + request.id} request={request}
            answerPrompt={workspace.answerPrompt} stop={close} stopping={closing} />)}
        </div>
      ) : (
        <ChatComposer workspace={workspace} projectId={project.id}
          canvasName={canvasName} state={closing ? { ...composer, pending: true } : composer} change={draft => {
            if (waiting) retryOnFailure.current = false
            setComposer(draft)
            if (context?.detachedMentions) setContext(contextForMentions(context, draft.mentions))
          }}
          send={waiting ? undefined : send} steerId={steerId} />
      )}
    </section>
  )
}

type SidebarProps = NavigationProps & { chats: ReturnType<typeof useChats>; hideOverlay: (target?: 'inspector') => void }

const noActivity: ChatTurn['activity'] = []
const noPrompts: Workspace['prompts'] = []
const taskStates = {
  waiting: { Icon: CircleQuestionMark, suffix: ' needs input' },
  running: { Icon: LoaderCircle, suffix: ' running' },
  failed: { Icon: CircleAlert, suffix: ' failed' },
}

type CanvasProgressProps = {
  doc: Document
  prompts: Workspace['prompts']
  trigger: ReturnType<typeof useCanvasMenu>['trigger']
  select?: (nodeId: string) => void
}

function CanvasProgress({ doc, prompts, trigger, select }: CanvasProgressProps) {
  const { completed, total, lines } = useMemo(() => sidebarProgress(doc, prompts),
    [doc.id, doc.graph, doc.progress, prompts])
  if (!total && !lines.length) return null
  return (
    <div className="canvas-progress">
      {total > 0 && <b className="canvas-count">{completed}/{total}</b>}
      {lines.map(({ nodeId, kind, text }, index) => {
        const state = kind === 'result' || kind === 'next' ? undefined : taskStates[kind]
        const title = text + (state?.suffix ?? '')
        const className = 'canvas-task ' + kind
        const content = <>
          {index > 0 && state && <state.Icon />}
          <span>{text}</span>{state && <span className="task-suffix">{state.suffix}</span>}
        </>
        return select ? (
          <button key={nodeId} className={className} title={title} aria-label={state ? title : 'Select ' + title}
            aria-pressed={doc.selection === nodeId} {...trigger(doc.id)} onClick={() => select(nodeId)}>
            {content}
          </button>
        ) : <span key={nodeId} className={className} title={title}>{content}</span>
      })}
    </div>
  )
}

// Each chat also has a launcher in its project row. Keep only whole shortcuts in
// the fixed footer, prioritizing the current chat and those waiting for input.
function useChatShortcuts({ list, expandedId }: SidebarProps['chats'], visible: boolean) {
  const projects = useRef<HTMLDivElement>(null)
  const entries = useRef<HTMLDivElement>(null)
  const [capacity, setCapacity] = useState(1)
  const [focusedId, setFocusedId] = useState<string>()
  useLayoutEffect(() => {
    const region = projects.current
    const container = entries.current
    if (!visible || !region || !container) return
    const update = () => {
      const height = container.querySelector('button')?.offsetHeight
      // Share the room left after the fixed controls, returning any spare space to the list.
      const available = region.clientHeight + container.clientHeight
      if (height) setCapacity(Math.max(1, Math.floor(available / 2 / height)))
    }
    const observer = new ResizeObserver(update)
    observer.observe(region)
    observer.observe(container)
    update()
    return () => observer.disconnect()
  }, [list.length, visible])

  const priority = (chat: Chat) => chat.id === expandedId ? 0 : chat.id === focusedId ? 1 : chat.needsInput ? 2 : 3
  const shown = new Set(list.toSorted((a, b) => priority(a) - priority(b)).slice(0, capacity))
  return { projects, entries, list: list.filter(chat => shown.has(chat)), setFocusedId }
}

export function Sidebar({ workspace, visible, toggle, activate, choose, chats, hideOverlay, openSettings, tour }: SidebarProps) {
  const { documents, projects, activeId, choosing, prompts } = workspace
  const [collapsed, setCollapsed] = useState(new Set<string>())
  const [showCompleted, setShowCompleted] = useState(false)
  const completed = documents.filter(doc => doc.completed)
  const { trigger, menu } = useCanvasMenu(workspace)
  const [now, setNow] = useState(() => new Date())
  const chatEntry = useRef<HTMLButtonElement>(null)
  const shortcuts = useChatShortcuts(chats, visible)
  useEffect(() => {
    if (!visible) return
    const refresh = () => setNow(new Date())
    refresh()
    const timer = window.setInterval(refresh, minute)
    return () => window.clearInterval(timer)
  }, [visible])

  const projectId = documents.find(doc => doc.id === activeId && !doc.completed)?.projectId
  useEffect(() => {
    if (projectId) setCollapsed(prev => {
      if (!prev.has(projectId)) return prev
      const next = new Set(prev)
      next.delete(projectId)
      return next
    })
  }, [projectId, activeId])

  const waiting = (doc: Document) => prompts.some(request => request.canvasId === doc.id)
  const hiddenCompletedQuestion = !showCompleted && completed.some(waiting)

  function canvasRow(doc: Document) {
    const name = canvasName(doc, documents)
    const folder = doc.completed && projects.find(project => project.id === doc.projectId)?.folder
    const active = doc.id === activeId
    const pending = hasPending(doc.graph)
    const question = waiting(doc)
    const time = visible ? interactionTime(doc.lastInteractedAt, now) : undefined
    const description = [pending && 'Pending', question && waitingLabel, time?.description].filter(Boolean).join(', ')
    return (
      <div key={doc.id} role="group" aria-label={name}
        onFocus={event => {
          if (event.target.matches(':focus-visible')) event.currentTarget.scrollIntoView({ block: 'nearest' })
        }}
        className={'canvas-entry' + (active ? ' active' : '') + (doc.completed ? ' completed' : '')}>
        <button className="canvas-link" title={folder ? name + '\n' + folder : name} aria-label={name}
          aria-current={active ? 'page' : undefined}
          aria-description={description || undefined}
          {...trigger(doc.id)} onClick={() => activate(doc.id)}>
          <CanvasIcon doc={doc} waiting={question} completed={doc.completed} />
          <span className="canvas-name">{name}</span>
          {pending ? <span className="pending-badge" aria-hidden="true">Pending</span>
            : time && <time dateTime={time.dateTime} aria-hidden="true">{time.label}</time>}
        </button>
        <CanvasProgress doc={doc} prompts={question ? prompts : noPrompts} trigger={trigger}
          select={active ? nodeId => {
            workspace.interact(doc.id)
            workspace.update(doc.id, prev => ({ ...prev, selection: nodeId, showActivity: false }))
            hideOverlay('inspector')
          } : undefined} />
      </div>
    )
  }

  return (
    <>
      {visible && <div className="sidebar-scrim" onClick={toggle} />}
      <nav className="sidebar" aria-label="Projects" hidden={!visible}>
        <div className="brand">
          <img className="brand-mark" src="./icon.svg" width="36" height="36" alt="" />
          Graphit
          <div className="spacer" />
          <SidebarToggle visible toggle={toggle} />
        </div>
        <button ref={visible ? tour?.folder : undefined} className="new-project" aria-haspopup="dialog"
          onClick={() => choose()} disabled={choosing}>
          <FolderPlus /> New Project
        </button>
        <div className="project-list" role="region" aria-label="Projects and Completed" tabIndex={0} ref={shortcuts.projects}>
          {projects.map(project => {
            const { id, folder } = project
            const label = projectName(project)
            const expanded = !collapsed.has(id)
            const chat = chats.list.find(item => item.project.id === id)
            const chatWaiting = chat?.needsInput
            const canvases = documents.filter(doc => doc.projectId === id)
            const active = canvases.filter(doc => !doc.completed)
            const hiddenQuestion = !expanded && active.some(waiting)
            return (
              <div key={id} className="project-group">
                <div className="project-row">
                  <button
                    aria-expanded={expanded} title={folder} className="project-folder"
                    aria-description={hiddenQuestion ? waitingLabel : undefined}
                    onClick={() => setCollapsed(previous => {
                      const next = new Set(previous)
                      if (expanded) next.add(id)
                      else next.delete(id)
                      return next
                    })}
                  >
                    {expanded ? <ChevronDown /> : <ChevronRight />}
                    {hiddenQuestion ? <Status waiting /> : project.experiment ? <GitBranch /> : expanded ? <FolderOpen /> : <Folder />}
                    <span>{label}</span>
                  </button>
                  <ProjectPinsButton projectId={id} title={'Project pins for ' + label} canvases={canvases} />
                  <button id={'project-chat-' + id} title="Quick Chat" aria-label={'Quick Chat for ' + label}
                    ref={visible && tour?.result?.projectId === id ? tour.guideChat : undefined}
                    aria-description={chatWaiting ? waitingLabel : undefined}
                    aria-pressed={!!chat} disabled={!folder}
                    onClick={() => {
                      if (chat?.registration === 'failed') chats.updateStatus(chat.id, { registration: undefined })
                      if (chat && chat.id === chats.expandedId) focusChat(document.getElementById('quick-chat-' + chat.id))
                      else chats.open(project)
                    }}>
                    {chatWaiting ? <Status waiting /> : <MessageCircleMore />}
                  </button>
                  <button id={'project-add-' + id} title="Add canvas" aria-label={'Add canvas to ' + label}
                    ref={visible && tour?.project?.projectId === id ? tour.addCanvas : undefined}
                    disabled={choosing} onClick={() => choose(id)}>
                    <Plus />
                  </button>
                </div>
                {expanded && <div className="project-canvases">{active.map(canvasRow)}</div>}
              </div>
            )
          })}
          <div className="project-group completed" role="group" aria-label="Completed">
            <div className="project-row">
              <button className="project-folder" aria-expanded={showCompleted}
                aria-description={hiddenCompletedQuestion ? waitingLabel : undefined}
                onClick={() => setShowCompleted(!showCompleted)}>
                {showCompleted ? <ChevronDown /> : <ChevronRight />}
                {hiddenCompletedQuestion ? <Status waiting /> : <CircleCheck />}
                <span>Completed</span>
              </button>
            </div>
            {showCompleted && <div className="project-canvases">{completed.map(canvasRow)}</div>}
          </div>
        </div>
        {menu}
        <footer className="sidebar-footer">
          {chats.list.length > 0 && (
            <div className="chat-entry" ref={shortcuts.entries}>
              {shortcuts.list.map(({ id, project, needsInput: waiting }) => {
                const expanded = id === chats.expandedId
                const label = projectName(project)
                return (
                  <button key={id} ref={expanded ? chatEntry : undefined} title={project.folder} aria-label={'Chat for ' + label}
                    onFocus={() => shortcuts.setFocusedId(id)} onBlur={() => shortcuts.setFocusedId(undefined)}
                    aria-expanded={expanded} aria-controls={'quick-chat-' + id}
                    aria-description={waiting ? waitingLabel : undefined}
                    onClick={() => chats.expand(expanded ? undefined : id)}>
                    {waiting ? <Status waiting /> : <MessageCircleMore />}<span>{label}</span>
                    {expanded ? <ChevronDown /> : <ChevronUp />}
                  </button>
                )
              })}
            </div>
          )}
          <button ref={visible ? tour?.settings : undefined} className="sidebar-settings" aria-haspopup="dialog" onClick={openSettings}>
            <Settings /> Settings
          </button>
        </footer>
      </nav>
      {chats.list.map(chat => <QuickChat key={chat.id} chat={chat} updateStatus={chats.updateStatus}
        onReady={tour?.result?.projectId === chat.project.id ? tour.onChatReady : undefined}
        visible={visible && chat.id === chats.expandedId}
        minimize={() => {
          chats.expand(undefined)
          chatEntry.current?.focus()
        }}
        onBranched={() => {
          chats.expand(undefined)
          hideOverlay()
        }}
        close={() => chats.close(chat.id)} workspace={workspace} />)}
    </>
  )
}

type TabsProps = Omit<SidebarProps, 'hideOverlay'> & { closeTab: (id: string) => void }

export function Tabs({ workspace, visible, toggle, activate, choose, chats, closeTab, openSettings, tour }: TabsProps) {
  useTabShortcuts(workspace, activate, choose, closeTab)
  const { trigger, menu } = useCanvasMenu(workspace, 'tab')
  const { tabs, pinnedTabs, documents, activeId, choosing, close } = workspace
  const current = documents.find(doc => doc.id === activeId)
  const list = useRef<HTMLDivElement>(null)
  const [dragging, setDragging] = useState<string>()
  const [destination, setDestination] = useState<number>()
  const source = dragging ? tabs.indexOf(dragging) : -1

  function finishDrag() {
    setDragging(undefined)
    setDestination(undefined)
  }

  function dropIndex(x: number) {
    const items = list.current!.children
    // Hovering a sibling moves into its slot. Keep the insertion line on
    // the same side of the pin boundary as the source, even past either end.
    const first = source < pinnedTabs.length ? 0 : pinnedTabs.length
    const last = source < pinnedTabs.length ? pinnedTabs.length - 1 : tabs.length - 1
    for (let i = first; i < last; i++) {
      if (x < items[i].getBoundingClientRect().right) return i
    }
    return last
  }

  return (
    <div className="tabs-row"
      onDragOver={event => {
        if (source < 0) return
        event.preventDefault()
        event.dataTransfer.dropEffect = 'move'
        setDestination(dropIndex(event.clientX))
      }}
      onDragLeave={event => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDestination(undefined)
      }}
      onDrop={event => {
        if (!dragging || source < 0) return
        event.preventDefault()
        const to = dropIndex(event.clientX)
        finishDrag()
        if (source !== to) workspace.moveTab(dragging, to)
      }}>
      {!visible && <SidebarToggle visible={visible} toggle={toggle} ref={tour?.guideChat}
        waiting={chats.list.some(chat => chat.needsInput) ||
          workspace.prompts.some(request => request.canvasId !== undefined && !tabs.includes(request.canvasId))} />}
      <div className="tabs" role="tablist" aria-label="Open canvases" ref={list}>
        {tabs.map((id, index) => {
          const doc = documents.find(d => d.id === id)!
          const name = canvasName(doc, documents)
          const pending = hasPending(doc.graph)
          const waiting = workspace.prompts.some(request => request.canvasId === id)
          const pinned = pinnedTabs.includes(id)
          const description = [pinned && 'Pinned', pending && 'Pending', waiting && waitingLabel].filter(Boolean).join(', ')
          const folder = workspace.projects.find(p => p.id === doc.projectId)!.folder
          const marker = index !== destination || source === destination ? undefined : index < source ? 'before' : 'after'
          return (
            <div key={id} className={'tab' + (id === activeId ? ' active' : '')}
              data-name={name} data-drop={marker} data-dragging={dragging === id || undefined}
              onAuxClick={event => { if (event.button === 1) close(id) }}>
              <div className="tab-body">
                <button
                  role="tab" aria-selected={id === activeId} aria-label={name} title={name + '\n' + folder}
                  aria-description={description || undefined}
                  tabIndex={id === activeId ? 0 : -1}
                  {...trigger(id)}
                  draggable
                  onDragStart={event => {
                    event.dataTransfer.effectAllowed = 'move'
                    setDragging(id)
                  }}
                  onDragEnd={finishDrag}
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
                  {pinned && <Pin />}
                  <CanvasIcon doc={doc} waiting={waiting} /><span className="tab-title">{name}</span>
                  {pending && <span className="pending-badge">Pending</span>}
                </button>
                <button className="close-tab" aria-label={'Close ' + name} title="Close tab"
                  {...trigger(id)} onClick={() => closeTab(id)}>
                  <X />
                </button>
              </div>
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
      <div className="spacer" />
      {!visible && <button ref={tour?.settings} title="Settings" aria-label="Settings" aria-haspopup="dialog" onClick={openSettings}>
        <Settings />
      </button>}
      {menu}
    </div>
  )
}
