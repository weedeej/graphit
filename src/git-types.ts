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

export type GitReviewFile = Required<Omit<GitFileRequest, 'view'>>

export type GitReviewAction = { revision: string } & (
  { kind: 'accept' | 'reject'; ids: string[] } | { kind: 'comment'; line: number; text: string }
)

export type GitReview = {
  revision: string
  diff: string
  changes: { id: string; start: number; end: number; accepted?: boolean }[]
  comments: { line: number; text: string }[]
  conflict?: string
  clean?: boolean
}

export function gitReviewKey({ root, path, group }: GitReviewFile) {
  return JSON.stringify([root, path, group])
}
