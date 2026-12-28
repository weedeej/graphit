export type GitTarget = { canvasId: string; nodeId: string } | { chatId: string; projectId: string }

export type GitUpdate =
  | { kind: 'review'; target: GitTarget; file: GitReviewFile; review: GitReview }
  | { kind: 'checkout'; root: string; path?: string }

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

export type GitStageAction = { kind: 'stage' | 'unstage'; revision: string; hunk?: number }

export type GitCommitPick = { path: string; hunks?: number[]; revision: string }

export type GitCommitRequest = Pick<GitRepository, 'root' | 'branch' | 'head'> & { picks: GitCommitPick[] }

export type GitCommitPreview = {
  files: { path: string; revision: string; hunks: { line: number; header: string }[] }[]
  diff: string
  revision: string
}

export type GitCommitAction = { revision: string; message: string }

export type GitReview = {
  revision: string
  diff: string
  changes: { id: string; start: number; end: number; accepted?: boolean }[]
  comments: { line: number; text: string }[]
  staging?: { hunks: number[] }
  conflict?: string
  clean?: boolean
}

export function gitReviewKey({ root, path, group }: GitReviewFile) {
  return JSON.stringify([root, path, group])
}
