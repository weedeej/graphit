export type GitTarget = { canvasId: string; nodeId: string } | { chatId: string; projectId: string }

export type GitGroup = 'staged' | 'unstaged' | 'untracked' | 'conflicted'

export type GitChange = {
  path: string
  originalPath?: string
  status: string
  group: GitGroup
  reportedEdit: boolean
}

export type GitRepository = {
  root: string
  branch: string | null
  head: string | null
  changes: GitChange[]
}

export type GitFileRequest = {
  root: string
  branch?: string | null
  head?: string | null
  path: string
  group: GitGroup
  view: 'diff' | 'history'
}
