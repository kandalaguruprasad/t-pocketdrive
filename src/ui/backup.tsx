import { useState } from 'react'
import type { AppState } from '../shared.ts'
import { api, count, date } from './util.ts'

export function Backup({ s, run, show, sure }: { s: AppState; run: (f: () => Promise<unknown>) => void; show: (folder: string) => void; sure: (title: string, text: string, label: string, go: () => Promise<void>) => void }) {
  const list = s.backup.folders
  const [busy, setBusy] = useState(false)
  const add = () => { setBusy(true); run(() => api.addBackup().finally(() => setBusy(false))) }
  return <>
    <div className="top"><button className="main" disabled={busy} onClick={add}>Add folder</button>{list.length > 0 && <button onClick={() => run(() => api.backUpNow())}>Check now</button>}</div>
    <div className="crumbs"><b className="title">Backup</b></div>
    <div className="list pad">
      <p>Folders you add here are copied to your drive, and again whenever something in them changes. This works in one direction: if you delete a file on this computer, its copy stays in your drive.</p>
      {s.backup.error && <p className="error" role="alert">{s.backup.error} Trying again soon.</p>}
      {!list.length ? <div className="empty"><b>No folders yet</b>Choose a folder with things you would not want to lose, like Documents or Pictures.</div>
        : <ul className="backups">{list.map((b) => {
          const name = b.path.split(/[\\/]/).at(-1)
          return <li key={b.path}>
            <div className="what"><b>{name}</b><small title={b.path}>{b.path}</small>
              <span role="status" className={b.state === 'missing' ? 'error' : 'soft'}>{b.state === 'missing' ? 'This folder cannot be found right now. The backup goes on when it is back.'
                : b.state === 'saving' ? `${count(b.left, 'file')} still to copy` : b.state === 'checking' ? 'Looking for changes…' : `Everything is copied. Last checked ${date(b.last)}.`}</span>
              {b.failed > 0 && <details><summary>{count(b.failed, 'file')} could not be copied</summary><ul>{b.problems.map((p) => <li key={p.file}>{p.file}: {p.why}</li>)}</ul>{b.failed > b.problems.length && <p>And {b.failed - b.problems.length} more.</p>}<p>The app tries again every hour.</p></details>}
              {b.online > 0 && <span className="soft">{count(b.online, 'file')} skipped, because OneDrive keeps {b.online === 1 ? 'it' : 'them'} online only.</span>}
            </div>
            <div className="row">{b.target && <button onClick={() => show(b.target)}>Show copies</button>}
              <button className="bad" onClick={() => sure('Stop this backup?', `“${name}” will no longer be copied. The copies already in your drive stay there.`, 'Stop backup', () => api.removeBackup(b.path))}>Stop</button></div>
          </li>
        })}</ul>}
    </div>
  </>
}
