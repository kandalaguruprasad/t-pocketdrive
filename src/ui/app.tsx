import { useEffect, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { AppState } from '../shared.ts'
import { Files } from './files.tsx'
import { Setup } from './setup.tsx'
import { api } from './util.ts'

function App() {
  const [s, set] = useState<AppState | null>(null)
  useEffect(() => { window.host.onState(set); void api.getState().then(set) }, [])
  if (!s) return null
  return s.phase === 'ready' ? <Files s={s} /> : <Setup s={s} />
}
// Dropping a file anywhere else must not open it in the window.
for (const e of ['dragover', 'drop']) window.addEventListener(e, (x) => x.preventDefault())
createRoot(document.getElementById('root')!).render(<App />)
