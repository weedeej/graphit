import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron'
import type { Graphit, Progress, PromptRequest } from './shared'

async function invoke<T>(channel: string, ...args: unknown[]): Promise<T> {
  const result = await ipcRenderer.invoke(channel, ...args)
  if (result.error !== undefined) throw new Error(result.error)
  return result.value
}

const graphit: Graphit = {
  load: () => invoke('load'),
  chooseWorkspace: () => invoke('choose-workspace'),
  save: (graph) => invoke('save', graph),
  run: (graph) => invoke('run', graph),
  stop: () => invoke('stop'),
  answerPrompt: (id, answer) => invoke('answer-prompt', id, answer),
  onPrompt(callback) {
    const receive = (_event: IpcRendererEvent, request: PromptRequest | null) => callback(request)
    ipcRenderer.on('prompt', receive)
    return () => ipcRenderer.removeListener('prompt', receive)
  },
  onProgress(callback) {
    const receive = (_event: IpcRendererEvent, progress: Progress) => callback(progress)
    ipcRenderer.on('progress', receive)
    return () => ipcRenderer.removeListener('progress', receive)
  },
}

contextBridge.exposeInMainWorld('graphit', graphit)
