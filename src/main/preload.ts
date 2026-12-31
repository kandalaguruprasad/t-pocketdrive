import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { METHODS, type AppState } from '../shared.ts'

const api = Object.fromEntries(METHODS.map((m) => [m, async (...args: unknown[]) => {
  const r = await ipcRenderer.invoke('api', m, args)
  if (r.error !== undefined) throw new Error(r.error)
  return r.value
}]))

contextBridge.exposeInMainWorld('api', api)
contextBridge.exposeInMainWorld('host', {
  onState: (fn: (s: AppState) => void) => { ipcRenderer.on('state', (_e, s) => fn(s)) },
  pathOf: (f: File) => webUtils.getPathForFile(f),
})
