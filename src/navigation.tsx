import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import {
  ChevronDown, ChevronRight, CircleCheck, Folder, FolderOpen, FolderPlus, GitBranch, LoaderCircle, MessageCircleMore, Minus,
  PanelLeft, Plus, Settings, Workflow, X,
} from 'lucide-react'
import { ActivityEntry } from './activity-entry'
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
import {
  chatSelection, chooseModel, inheritedSelection, isAutomaticSelection, lastModelSettings, settingsForStep, taskPreferences,
} from './model-preferences'
import { ModelSettingsButton } from './model-settings'
import type { ContextLinks } from './node-context'
import { PinResultButton, ProjectPinsButton } from './pin-editor'
import { ProviderSettings } from './provider-settings'
import { ResultOutput } from './result-actions'
import { BranchResultButton } from './result-branch'
import { useChatSteeringTarget } from './selection-steering'
import { canvasName, hasPending, type Project } from './shared'
import { UsageButton } from './usage-inspector'
import { message, type Document, type Workspace } from './workspace'
import { WriteScopeEditor } from './write-scope-editor'

export function projectName({ folder, experiment }: Project, canvasTitle?: string) {
  if (experiment && experiment.checkout.branch !== canvasTitle) return experiment.checkout.branch
  return folder.split(/[\\/]/).pop() || folder || 'Choose folder'
}

function CanvasIcon({ doc, waiting }: { doc: Document; waiting: boolean }) {
  if (waiting) return <Status waiting />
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

function SidebarToggle({ visible, toggle, waiting }: Pick<NavigationProps, 'visible' | 'toggle'> & { waiting?: boolean }) {
  const label = visible ? 'Hide sidebar' : 'Show sidebar'
  return <button title={label} aria-label={label} aria-description={waiting ? waitingLabel : undefined}
    className={waiting ? 'waiting' : undefined} onClick={toggle}><PanelLeft /></button>
}

type Chat = { id: string; project: Project; restored?: LiveChat }

export function useChats({ projects, live }: DesktopSession) {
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
  }

  return { ...chats, expand, open, close }
}

type ChatProps = {
  chat: Chat
  input: RefObject<HTMLTextAreaElement | null>
  visible: boolean
  minimize: () => void
  onBranched: () => void
  close: () => void
  workspace: Workspace
}

function QuickChat({ chat, input, visible, minimize, onBranched, close: dismiss, workspace }: ChatProps) {
  const { id, project, restored } = chat
  const { warn } = workspace
  const label = projectName(project)
  const [turns, setTurns] = useState<ChatTurn[]>(restored?.turns ?? [])
  const [composer, setComposer] = useState<ComposerState>()
  const [selection, setSelection] = useState(() =>
    restored ? chatSelection(restored) : inheritedSelection(lastModelSettings(project.id)))
  const [writeScope, setWriteScope] = useState(restored?.writeScope)
  const [submitted, setSubmitted] = useState(restored?.submitted)
  const [context, setContext] = useState(() => contextForMentions(restored?.submitted?.context, []))
  const current = turns.at(-1)
  const waiting = current?.status === 'waiting'
  const prompts = workspace.prompts.filter(request => request.chatId === id)
  const running = waiting && !prompts.length
  useChatSteeringTarget(project.id, id, running ? current.steerId : undefined, submitted?.context)
  const runningTool = running && current.activity.findLast(item => item.kind === 'tool' && item.status === 'running')
  const waitingStatus = { role: 'status', 'aria-label': 'Waiting for reply' }
  const log = useRef<HTMLDivElement>(null)
  const follow = useRef(true)

  function close() {
    window.graphit.closeChat(id).catch(e => warn(message(e)))
    dismiss()
  }

  useLayoutEffect(() => {
    if (visible) input.current?.focus()
  }, [visible, input])

  const followLatest = useCallback(() => {
    const element = log.current!
    if (visible && follow.current) element.scrollTop = element.scrollHeight
  }, [visible])

  useLayoutEffect(() => {
    const resize = new ResizeObserver(followLatest)
    resize.observe(log.current!)
    return () => resize.disconnect()
  }, [followLatest])

  useLayoutEffect(followLatest, [turns, followLatest])

  useEffect(() => {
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
      update(turn => applyChatProgress(turn, event))
    })
    return () => {
      unsubscribe()
      unsubscribeSteer?.()
    }
  }, [id])

  function finish(index: number, status: 'completed' | 'error', reply: string) {
    setTurns(prev => prev.with(index, { ...prev[index], reply, status }))
  }

  // The previous window owned the send promise for this turn.
  useEffect(() => {
    if (!waiting || turns.length !== restored?.turns.length) return
    return window.graphit.onChatEnded?.((chatId, status, reply) => {
      if (chatId === id) finish(turns.length - 1, status, reply)
    })
  }, [id, waiting, turns.length, restored])

  async function send(draft: Draft) {
    follow.current = true
    const index = turns.length
    const text = draft.text.trim()
    setSubmitted({ draft, context })
    setTurns(prev => [...prev, { text, activity: [], reply: '', status: 'waiting' }])
    try {
      const preferences = isAutomaticSelection(selection) ? taskPreferences(project.id) : undefined
      const defaults = selection.inheritedModelSettings ?? undefined
      // Keep the first turn's match for follow-ups until the developer resets it.
      const continuing = index && selection.inheritedModelSettings !== undefined
      const settings = continuing ? selection.modelSettings : settingsForStep(selection, text, preferences)
      if (preferences && !continuing) setSelection(chatSelection({ settings, defaults, manual: false }))
      const options: [string[]?, ContextLinks?] = context ? [writeScope, context] : writeScope ? [writeScope] : []
      const reply = await window.graphit.sendChat(id, project.id, draft.text, settings, draft.mentions,
        preferences, defaults, ...options)
      finish(index, 'completed', reply)
    } catch (e) {
      const reply = turns.length ? 'Chat ended. ' + message(e) : message(e)
      finish(index, 'error', reply)
    }
  }

  return (
    <section id={'quick-chat-' + id} className="quick-chat" aria-label={'Quick Chat for ' + label} hidden={!visible}>
      <div className="inspector-head">
        {prompts.length ? <Status waiting /> : <MessageCircleMore />}
        <h2 title={project.folder}>{label}</h2>
        {visible && <GitButton chatId={id} projectId={project.id} />}
        {visible && <ComparisonButton projects={workspace.projects} projectId={project.id} />}
        {visible && <UsageButton turns={turns} />}
        {visible && <ContextEditor source={{ workspace, projectId: project.id, canvasName }}
          draft={waiting ? submitted?.draft : composer} value={waiting ? submitted?.context : context}
          onChange={setContext} disabled={waiting} />}
        {visible && <WriteScopeEditor value={writeScope} onChange={setWriteScope} disabled={waiting} />}
        {visible && <ModelSettingsButton projectId={project.id} value={selection.modelSettings}
          onChange={value => setSelection(chooseModel(selection, value))} disabled={waiting} />}
        <button title="Minimize chat" aria-label="Minimize chat" onClick={minimize}><Minus /></button>
        <button title="Close chat" aria-label="Close chat" onClick={close}><X /></button>
      </div>
      <div className="chat-messages" role="log" ref={log}
        onScroll={event => {
          const element = event.currentTarget
          if (visible) follow.current = element.scrollTop + element.clientHeight >= element.scrollHeight - 1
        }}
      >
        {turns.map(({ text, activity, reply, status, resultNotes }, index) => {
          const source = 'Quick Chat · Turn ' + (index + 1)
          const origin = { chatId: id, turn: index + 1, attemptId: turns[index].usageAttempts?.at(-1)?.attemptId }
          return (
            <Fragment key={index}>
              <div className="output user">{text}</div>
              {activity.map(item => (
                <div key={item.id} {...(item === runningTool && waitingStatus)}>
                  <ActivityEntry item={item} active={status === 'waiting' && running} followUp={{ projectId: project.id, source }} />
                </div>
              ))}
              {reply && (status === 'waiting' ? <div className="output agent"><AgentReply text={reply} /></div> : (
                <ResultOutput projectId={project.id} source={source} text={reply} failed={status === 'error'}
                  showThumbnail={status === 'completed'} onThumbnailReady={followLatest}
                  extraAction={result => <>
                    {status === 'completed' && <PinResultButton {...result} origin={origin} />}
                    <BranchResultButton origin={{ ...origin, projectId: project.id }} output={reply}
                      disabled={result.disabled} onBranched={onBranched} />
                  </>}
                  className={status === 'error' ? 'error' : 'agent'} notes={resultNotes} saveNotes={async notes => {
                    await window.graphit.saveChatResultNotes?.(id, index, reply, notes)
                    setTurns(prev => prev.with(index, { ...prev[index], resultNotes: notes }))
                  }} />
              ))}
            </Fragment>
          )
        })}
        {running && !runningTool && <span className="status running" {...waitingStatus}><LoaderCircle /></span>}
      </div>
      {prompts.length ? (
        <div className="chat-prompts">
          {prompts.map(request => <CodexPromptForm key={request.attemptId + ':' + request.id} request={request}
            answerPrompt={workspace.answerPrompt} stop={close} stopping={false} />)}
        </div>
      ) : (
        <ChatComposer input={visible ? input : undefined} workspace={workspace} projectId={project.id}
          canvasName={canvasName} state={composer} change={draft => {
            setComposer(draft)
            if (context?.detachedMentions) setContext(contextForMentions(context, draft.mentions))
          }}
          send={waiting ? undefined : send} steerId={waiting ? current.steerId : undefined} />
      )}
    </section>
  )
}

type SidebarProps = NavigationProps & { chats: ReturnType<typeof useChats>; hideOverlay: () => void }

export function Sidebar({ workspace, visible, toggle, activate, choose, chats, hideOverlay }: SidebarProps) {
  const { documents, projects, activeId, choosing, prompts } = workspace
  const [collapsed, setCollapsed] = useState(new Set<string>())
  const [showCompleted, setShowCompleted] = useState(false)
  const completed = documents.filter(doc => doc.completed)
  const { trigger, menu } = useCanvasMenu(workspace)
  const [now, setNow] = useState(() => new Date())
  const chatInput = useRef<HTMLTextAreaElement>(null)
  const chatEntry = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (!visible) return
    const refresh = () => setNow(new Date())
    refresh()
    const timer = window.setInterval(refresh, minute)
    return () => window.clearInterval(timer)
  }, [visible])

  useLayoutEffect(() => {
    if (visible) chatEntry.current?.scrollIntoView({ block: 'nearest' })
  }, [chats.expandedId, visible])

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
    const pending = hasPending(doc.graph)
    const question = waiting(doc)
    const time = visible ? interactionTime(doc.lastInteractedAt, now) : undefined
    return (
      <button key={doc.id} title={folder ? name + '\n' + folder : name} aria-current={doc.id === activeId ? 'page' : undefined}
        aria-description={pending ? 'Pending' : question ? waitingLabel : time?.description}
        {...trigger(doc.id)} onClick={() => activate(doc.id)}>
        <CanvasIcon doc={doc} waiting={question} /><span>{name}</span>
        {pending ? <span className="pending-badge" aria-hidden="true">Pending</span>
          : time && <time dateTime={time.dateTime} aria-hidden="true">{time.label}</time>}
      </button>
    )
  }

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
            const label = projectName(project)
            const expanded = !collapsed.has(id)
            const chat = chats.list.find(item => item.project.id === id)
            const chatWaiting = chat && prompts.some(request => request.chatId === chat.id)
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
                  <button title="Quick Chat" aria-label={'Quick Chat for ' + label}
                    aria-description={chatWaiting ? waitingLabel : undefined}
                    aria-pressed={!!chat}
                    onClick={() => {
                      if (chat && chat.id === chats.expandedId) chatInput.current?.focus()
                      else chats.open(project)
                    }}>
                    {chatWaiting ? <Status waiting /> : <MessageCircleMore />}
                  </button>
                  <button title="Add canvas" aria-label={'Add canvas to ' + label} disabled={choosing} onClick={() => choose(id)}>
                    <Plus />
                  </button>
                </div>
                {expanded && <div className="project-canvases">{active.map(canvasRow)}</div>}
              </div>
            )
          })}
          <div className="project-group" role="group" aria-label="Completed">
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
        {chats.list.length > 0 && (
          <div className="chat-entry">
            {chats.list.map(({ id, project }) => {
              const expanded = id === chats.expandedId
              const label = projectName(project)
              const waiting = prompts.some(request => request.chatId === id)
              return (
                <button key={id} ref={expanded ? chatEntry : undefined} title={project.folder} aria-label={'Chat for ' + label}
                  aria-expanded={expanded} aria-controls={'quick-chat-' + id}
                  aria-description={waiting ? waitingLabel : undefined}
                  onClick={() => chats.expand(expanded ? undefined : id)}>
                  {waiting ? <Status waiting /> : <MessageCircleMore />}<span>{label}</span>
                </button>
              )
            })}
          </div>
        )}
      </nav>
      {chats.list.map(chat => <QuickChat key={chat.id} chat={chat} input={chatInput}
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

export function Tabs({ workspace, visible, toggle, activate, choose }: NavigationProps) {
  const [settings, setSettings] = useState(false)
  const { trigger, menu } = useCanvasMenu(workspace)
  const { tabs, documents, activeId, choosing, close } = workspace
  const current = documents.find(doc => doc.id === activeId)
  const list = useRef<HTMLDivElement>(null)
  useEffect(() => {
    list.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [activeId, visible])
  return (
    <div className="tabs-row">
      {!visible && <SidebarToggle visible={visible} toggle={toggle}
        waiting={workspace.prompts.some(request => !request.canvasId || !tabs.includes(request.canvasId))} />}
      <div className="tabs" role="tablist" aria-label="Open canvases" ref={list}
        onWheel={event => { if (!event.deltaX) event.currentTarget.scrollLeft += event.deltaY }}>
        {tabs.map((id, index) => {
          const doc = documents.find(d => d.id === id)!
          const name = canvasName(doc, documents)
          const pending = hasPending(doc.graph)
          const waiting = workspace.prompts.some(request => request.canvasId === id)
          const folder = workspace.projects.find(p => p.id === doc.projectId)!.folder
          return (
            <div key={id} className={'tab' + (id === activeId ? ' active' : '')}
              onAuxClick={event => { if (event.button === 1) close(id) }}>
              <button
                role="tab" aria-selected={id === activeId} aria-label={name} title={name + '\n' + folder}
                aria-description={pending ? 'Pending' : waiting ? waitingLabel : undefined}
                tabIndex={id === activeId ? 0 : -1}
                {...trigger(id)}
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
                <CanvasIcon doc={doc} waiting={waiting} /><span>{name}</span>
                {pending && <span className="pending-badge">Pending</span>}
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
      <div className="spacer" />
      <button title="Settings" aria-label="Settings" aria-haspopup="dialog" onClick={() => setSettings(true)}>
        <Settings />
      </button>
      {menu}
      {settings && <ProviderSettings close={() => setSettings(false)}
        autoCompleteDays={workspace.autoCompleteDays} setAutoCompleteDays={workspace.setAutoCompleteDays} />}
    </div>
  )
}
