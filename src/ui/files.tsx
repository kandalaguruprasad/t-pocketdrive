import { useCallback, useEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent, type MouseEvent, type ReactNode } from 'react'
import type { Transfer } from '../core/drive.ts'
import { NAME, type AppState, type FolderChoice, type Item, type Listing, type View } from '../shared.ts'
import { Backup } from './backup.tsx'
import { Thumb } from './thumbs.tsx'
import { api, bytes, count, date, say } from './util.ts'

const ROOT = 'root'
const DRAG = 'application/x-t-pocketdrive'

function Icon({ kind }: { kind: 'folder' | 'file' | 'bin' | 'backup' }) {
  const d = { folder: 'M3 6.5A1.5 1.5 0 0 1 4.5 5h4l2 2.5h9A1.5 1.5 0 0 1 21 9v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18z', file: 'M6 3h8l4.5 4.5V21H6zM14 3v4.5h4.5', backup: 'M12 19V8.5m0 0L8 12.5m4-4 4 4M5 5h14', bin: 'M4 6.5h16M9 6V4h6v2M6 6.5 7 20h10l1-13.5M10 10v6.5M14 10v6.5' }[kind]
  return <svg className={'ico ' + kind} viewBox="0 0 24 24" fill={kind === 'folder' ? 'currentColor' : 'none'} stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" strokeLinecap="round" aria-hidden="true"><path d={d} /></svg>
}

function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null)
  useEffect(() => { ref.current!.showModal() }, [])
  return <dialog ref={ref} onClose={onClose} aria-label={title}><h2>{title}</h2>{children}</dialog>
}

type Ask =
  | { kind: 'name'; title: string; label: string; start: string; go: (name: string) => Promise<void> }
  | { kind: 'move'; ids: string[] }
  | { kind: 'sure'; title: string; text: string; label: string; go: () => Promise<void> }

function NameDialog({ ask, close }: { ask: Extract<Ask, { kind: 'name' }>; close: () => void }) {
  const [name, setName] = useState(ask.start), [error, setError] = useState('')
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => { const dot = ask.start.lastIndexOf('.'); input.current!.focus(); input.current!.setSelectionRange(0, dot > 0 ? dot : ask.start.length) }, [ask.start])
  return <Dialog title={ask.title} onClose={close}>
    <form onSubmit={async (e) => { e.preventDefault(); try { await ask.go(name); close() } catch (x) { setError(say(x)) } }}>
      <input ref={input} type="text" aria-label="Name" value={name} onChange={(e) => setName(e.target.value)} />
      {error && <p className="error" role="alert" style={{ marginTop: 9 }}>{error}</p>}
      <div className="row"><button type="button" onClick={close}>Cancel</button><button className="main" disabled={!name.trim()}>{ask.label}</button></div>
    </form>
  </Dialog>
}

function MoveDialog({ ids, move, close }: { ids: string[]; move: (ids: string[], to: string) => Promise<void>; close: () => void }) {
  const [all, setAll] = useState<FolderChoice[]>([]), [to, setTo] = useState('')
  useEffect(() => { void api.folders(ids).then(setAll) }, [ids])
  return <Dialog title={`Move ${count(ids.length, 'item')} to…`} onClose={close}>
    <div className="tree">{all.map((f) => <button key={f.id} aria-pressed={to === f.id} style={{ paddingLeft: 10 + f.depth * 18 }} onClick={() => setTo(f.id)}><Icon kind="folder" />{f.name}</button>)}</div>
    <div className="row"><button onClick={close}>Cancel</button><button className="main" disabled={!to} onClick={() => { void move(ids, to); close() }}>Move here</button></div>
  </Dialog>
}

const WORDS: Record<Transfer['status'], string> = { queued: 'Waiting', running: '', done: 'Done', failed: 'Failed', cancelled: 'Cancelled' }

function Transfers({ shown, work }: { shown: Transfer[]; work: AppState['work'] }) {
  if (!work.all) return null
  return <section className="moves" aria-label="Transfers">
    <header><b>{work.active ? `${count(work.active, 'transfer')} left` : work.failed ? `${count(work.failed, 'transfer')} failed` : 'All transfers finished'}</b>
      {work.active < work.all && <button onClick={() => api.clearFinished()}>Clear finished</button>}</header>
    <ul>{shown.map((t) => <li key={t.id}>
      <div title={t.name}>{t.kind === 'upload' ? '↑ ' : '↓ '}{t.name}{t.error && <><br /><small className="error" title={t.error}>{t.error}</small></>}</div>
      <div className="status">{t.status === 'running' ? <><progress value={t.done} max={t.size || 1} aria-label={t.name} />{bytes(t.done)} of {bytes(t.size)}</> : WORDS[t.status]}</div>
      <div>{t.status === 'running' || t.status === 'queued' ? <button onClick={() => api.cancel(t.id)}>Cancel</button> : !t.fromDrive && (t.status === 'failed' || t.status === 'cancelled') ? <button onClick={() => api.retryTransfer(t.id)}>Try again</button> : null}</div>
    </li>)}</ul>
  </section>
}

function Letter({ s, run }: { s: AppState; run: (f: () => Promise<unknown>) => void }) {
  const l = s.letter
  if (!l.enabled) return <div className="letter" />
  if (l.status === 'on') return <section className="letter" aria-label="Drive in File Explorer">
    <b>{l.letter} is ready</b>
    <span className="soft">{l.waiting ? `${count(l.waiting, 'file')} there still uploading` : 'Your files are in File Explorer.'}</span>
    <div className="row"><button className="link" onClick={() => run(() => api.openLetter())}>Open {l.letter}</button></div>
  </section>
  return <section className="letter" aria-label="Drive in File Explorer">
    <b>File Explorer</b>
    {l.needs === 'winfsp' ? <span className="soft">Your drive appears here once the free tool WinFsp is installed. <button className="link" onClick={() => run(() => api.openWinFspPage())}>Get WinFsp</button></span>
      : l.needs === 'rclone' ? <span className="soft">rclone is missing. Run “npm run get-tools” once.</span>
        : l.error ? <span className="error" role="alert">{l.error} Trying again…</span>
          : <span className="soft" role="status">{l.status === 'stopping' ? 'Closing your drive…' : l.waiting ? `Uploading ${count(l.waiting, 'file')} saved earlier…` : 'Getting your drive ready…'}</span>}
  </section>
}

type SortKey = 'name' | 'size' | 'mtime'

export function Files({ s }: { s: AppState }) {
  const [folder, setFolder] = useState(ROOT)
  const [page, setPage] = useState<'files' | 'bin' | 'backup'>('files')
  const bin = page === 'bin'
  const [tiles, setTiles] = useState(localStorage.getItem('tiles') === '1')
  const [text, setText] = useState('')
  const [data, setData] = useState<Listing>({ items: [], path: [] })
  const [picked, setPicked] = useState<Set<string>>(new Set())
  const [anchor, setAnchor] = useState('')
  const [sort, setSort] = useState<{ key: SortKey; up: boolean }>({ key: 'name', up: true })
  const [ask, setAsk] = useState<Ask | null>(null)
  const [toast, setToast] = useState<{ text: string; undo?: () => void } | null>(null)
  const [over, setOver] = useState('')
  const view: View = useMemo(() => (bin ? { kind: 'bin' } : text.trim() ? { kind: 'search', text } : { kind: 'folder', id: folder }), [bin, text, folder])

  useEffect(() => {
    let old = false
    api.list(view).then((l) => { if (old) return; if (l.missing) setFolder(ROOT); else setData(l) }).catch(() => {})
    return () => { old = true }
  }, [view, s.rev])
  useEffect(() => { setPicked(new Set()); setAnchor(''); setRows(500) }, [view])
  useEffect(() => { if (!toast) return; const t = setTimeout(() => setToast(null), 7000); return () => clearTimeout(t) }, [toast])

  const items = useMemo(() => {
    const dir = sort.up ? 1 : -1
    return [...data.items].sort((a, b) => (a.kind !== b.kind ? (a.kind === 'folder' ? -1 : 1) : dir * (sort.key === 'name' ? 0 : a[sort.key] - b[sort.key]) || dir * a.name.localeCompare(b.name, undefined, { numeric: true })))
  }, [data, sort])
  /** Drawing thousands of rows is slow, so long folders start with a part. */
  const [rows, setRows] = useState(500)
  const chosen = items.filter((i) => picked.has(i.id))
  const ids = chosen.map((i) => i.id)

  const run = useCallback(async (f: () => Promise<unknown>) => { try { await f() } catch (e) { setToast({ text: say(e) }) } }, [])
  const skippedNote = (l: string[]) => { if (l.length) setToast({ text: `Skipped ${count(l.length, 'shortcut or special file', 'shortcuts or special files')}.` }) }
  const open = (i: Item) => { if (bin) return; if (i.kind === 'folder') { setText(''); setFolder(i.id) } else void run(() => api.download([i.id])) }
  const trash = (list: string[]) => run(async () => { await api.trash(list); setPicked(new Set()); setToast({ text: `Moved ${count(list.length, 'item')} to the recycle bin.`, undo: () => void run(() => api.restore(list)) }) })
  const move = (list: string[], to: string) => run(async () => { await api.move(list, to); setPicked(new Set()) })
  const rename = (i: Item) => setAsk({ kind: 'name', title: 'Rename', label: 'Rename', start: i.name, go: (n) => api.rename(i.id, n) })
  const purge = (list: string[]) => setAsk({ kind: 'sure', title: 'Delete for good?', text: `${count(list.length, 'item')} will be erased from your drive and from Telegram. This cannot be undone.`, label: 'Delete for good', go: () => api.purge(list) })

  const click = (e: MouseEvent, i: Item) => {
    const next = new Set(e.ctrlKey ? picked : [])
    if (e.shiftKey && anchor) {
      const [a, b] = [items.findIndex((x) => x.id === anchor), items.findIndex((x) => x.id === i.id)].sort((x, y) => x - y)
      for (const x of items.slice(Math.max(a, 0), b + 1)) next.add(x.id)
    } else { if (next.has(i.id)) next.delete(i.id); else next.add(i.id); setAnchor(i.id) }
    setPicked(next)
  }
  const key = (e: KeyboardEvent, i: Item) => {
    const row = e.currentTarget as HTMLElement
    if (e.key === 'Enter') open(i)
    else if (e.key === ' ') { e.preventDefault(); setPicked((p) => { const n = new Set(p); if (n.has(i.id)) n.delete(i.id); else n.add(i.id); return n }) }
    else if (/^Arrow/.test(e.key)) {
      e.preventDefault()
      const on = e.key === 'ArrowDown' || e.key === 'ArrowRight', step = (x: HTMLElement) => (on ? x.nextElementSibling : x.previousElementSibling) as HTMLElement | null
      let to = step(row)
      // With pictures, up and down go to the same column of the next line.
      if (tiles && (e.key === 'ArrowDown' || e.key === 'ArrowUp')) while (to && to.offsetLeft !== row.offsetLeft) to = step(to)
      to?.focus()
    }
    else if (e.key === 'a' && e.ctrlKey) { e.preventDefault(); setPicked(new Set(items.map((x) => x.id))) }
    else if (e.key === 'F2' && !bin) rename(i)
    else if (e.key === 'Delete') { const l = picked.has(i.id) ? ids : [i.id]; if (bin) purge(l); else void trash(l) }
  }

  // Dragging: files from Windows are uploaded, items from the list are moved.
  const target = (id: string) => ({
    onDragOver: (e: DragEvent) => { e.preventDefault(); e.stopPropagation(); if (id !== folder || e.dataTransfer.types.includes('Files')) setOver(id) },
    onDragLeave: () => setOver((o) => (o === id ? '' : o)),
    onDrop: (e: DragEvent) => {
      e.preventDefault(); e.stopPropagation(); setOver('')
      const inside = e.dataTransfer.getData(DRAG)
      const paths = [...e.dataTransfer.files].map((f) => window.host.pathOf(f)).filter(Boolean)
      if (inside) { const list = JSON.parse(inside) as string[]; if (!list.includes(id)) void move(list, id) }
      else if (paths.length) void run(async () => skippedNote(await api.upload(paths, id)))
    },
  })
  const drag = (e: DragEvent, i: Item) => { e.dataTransfer.setData(DRAG, JSON.stringify(picked.has(i.id) ? ids : [i.id])); e.dataTransfer.effectAllowed = 'move' }
  const head = (k: SortKey, label: string, cls = '') => <th className={cls} aria-sort={sort.key === k ? (sort.up ? 'ascending' : 'descending') : 'none'}><button onClick={() => setSort({ key: k, up: sort.key === k ? !sort.up : k === 'name' })}>{label}{sort.key === k ? (sort.up ? ' ↑' : ' ↓') : ''}</button></th>
  const pick = (what: 'files' | 'folder') => run(async () => skippedNote(await api.pickAndUpload(what, folder)))
  const busy = s.work.active > 0
  const plain = view.kind === 'folder'
  /** Some files exist only on this laptop so far. */
  const sending = s.letter.waiting > 0 || s.transfers.some((t) => t.kind === 'upload' && (t.status === 'running' || t.status === 'queued')) || s.backup.folders.some((b) => b.left > 0)

  return <div className="app">
    <aside className="side">
      <div className="brand">{NAME}</div>
      <nav>
        <button aria-current={page === 'files' ? 'page' : undefined} onClick={() => { setPage('files'); setText(''); setFolder(ROOT) }}><Icon kind="folder" />My files</button>
        <button aria-current={page === 'backup' ? 'page' : undefined} onClick={() => { setPage('backup'); setText('') }}><Icon kind="backup" />Backup</button>
        <button aria-current={bin ? 'page' : undefined} onClick={() => { setPage('bin'); setText('') }}><Icon kind="bin" />Recycle bin</button>
      </nav>
      <Letter s={s} run={(f) => void run(f)} />
      <div className="foot">
        <div>{count(s.stats.files, 'file')}, {bytes(s.stats.bytes)}</div>
        <div className={s.sync.error ? 'error' : 'soft'} role="status" title={s.sync.error}>{s.sync.error ? 'Saved on this laptop. Could not reach Telegram, trying again.' : !s.online ? 'Offline. Waiting for Telegram.' : sending ? 'Still uploading. Not everything is saved yet.' : s.sync.unsaved ? 'Saving…' : 'Everything is saved'}</div>
        {s.demo ? <div className="soft">Practice mode: files stay on this laptop.</div> : <div className="soft">{s.account}</div>}
        <div className="row">
          <button className="link" onClick={() => (s.letter.waiting && s.letter.status === 'on' ? setAsk({ kind: 'sure', title: 'Lock now?', text: `${count(s.letter.waiting, 'file')} saved to ${s.letter.letter} still uploading. If you lock now, unencrypted copies stay on this laptop until you unlock again.`, label: 'Lock anyway', go: () => api.lock() }) : run(() => api.lock()))}>Lock</button>
          {!s.demo && <button className="link" onClick={() => setAsk({ kind: 'sure', title: 'Sign out of Telegram?', text: `Your files stay in Telegram. To open them again, you need to sign in and enter your encryption password.${busy ? ' Transfers in progress will stop.' : ''}`, label: 'Sign out', go: () => api.signOut() })}>Sign out</button>}
        </div>
      </div>
    </aside>

    <main className="body" {...(plain && page === 'files' ? target(folder) : {})}>
      {page === 'backup' ? <Backup s={s} run={(f) => void run(f)} show={(id) => { setPage('files'); setFolder(id) }} sure={(title, t, label, go) => setAsk({ kind: 'sure', title, text: t, label, go })} /> : <>
      <div className="top">
        {/* Selecting swaps the buttons in place. The list must never shift, or a double-click hits the wrong row. */}
        {chosen.length > 0 ? <><b className="picked">{count(chosen.length, 'item')} selected</b>
          {bin ? <><button onClick={() => run(async () => { await api.restore(ids); setPicked(new Set()) })}>Restore</button><button className="bad" onClick={() => purge(ids)}>Delete for good</button></>
            : <><button onClick={() => run(() => api.download(ids))}>Download</button>{chosen.length === 1 && <button onClick={() => rename(chosen[0])}>Rename</button>}<button onClick={() => setAsk({ kind: 'move', ids })}>Move</button><button className="bad" onClick={() => trash(ids)}>Delete</button></>}
          <button className="link" onClick={() => setPicked(new Set())}>Clear</button></> : <>
        {!bin && <><button className="main" onClick={() => pick('files')}>Upload files</button><button onClick={() => pick('folder')}>Upload folder</button>
          <button onClick={() => setAsk({ kind: 'name', title: 'New folder', label: 'Create', start: '', go: (n) => api.newFolder(folder, n) })}>New folder</button>
          <input className="find" type="search" placeholder="Search all files" aria-label="Search all files" value={text} onChange={(e) => setText(e.target.value)} /></>}
        {bin && items.length > 0 && <button className="bad" onClick={() => purge(items.map((i) => i.id))}>Empty recycle bin</button>}</>}
      </div>
      <div className="crumbs">
        {plain ? [{ id: ROOT, name: 'My files' }, ...data.path].map((p, n) => <span key={p.id}>{n > 0 && <span className="soft">›</span>}<button className={over === p.id && p.id !== folder ? 'over' : ''} {...target(p.id)} onClick={() => setFolder(p.id)}>{p.name}</button></span>)
          : <b className="title">{bin ? 'Recycle bin' : `Results for “${text.trim()}”`}</b>}
        <button className="link flip" aria-pressed={tiles} onClick={() => { localStorage.setItem('tiles', tiles ? '0' : '1'); setTiles(!tiles) }}>{tiles ? 'Show as list' : 'Show pictures'}</button>
      </div>
      <div className="list" onClick={(e) => { if (e.target === e.currentTarget) setPicked(new Set()) }}>
        {items.length === 0 ? <div className="empty">{bin ? <><b>The recycle bin is empty</b>Deleted files wait here until you erase them.</> : text.trim() ? <><b>Nothing found</b>Try a shorter part of the name.</> : <><b>This folder is empty</b>Drop files here, or use Upload files.</>}</div>
          : <table className={tiles ? 'tiles' : ''}><thead><tr>{head('name', 'Name')}{head('size', 'Size', 'w-size')}{head('mtime', 'Changed', 'w-date')}</tr></thead>
            <tbody>{items.slice(0, rows).map((i) => <tr key={i.id} tabIndex={0} aria-selected={picked.has(i.id)} className={over === i.id ? 'over' : ''} draggable={!bin} onDragStart={(e) => drag(e, i)} {...(i.kind === 'folder' && !bin ? target(i.id) : {})} onClick={(e) => click(e, i)} onDoubleClick={() => open(i)} onKeyDown={(e) => key(e, i)}>
              <td title={i.name}><div className="name">{i.pic ? <Thumb id={i.id}><Icon kind="file" /></Thumb> : tiles ? <span className="pic"><Icon kind={i.kind} /></span> : <Icon kind={i.kind} />}<span>{i.name}{!plain && <small>{i.where ? `My files › ${i.where}` : 'My files'}</small>}</span></div></td>
              <td className="w-size">{i.kind === 'file' ? bytes(i.size) : ''}</td><td className="w-date">{date(i.mtime)}</td>
            </tr>)}</tbody></table>}
        {items.length > rows && <div className="more"><button onClick={() => setRows(rows + 2000)}>Show more ({(items.length - rows).toLocaleString()} left)</button></div>}
      </div>
      </>}
      <Transfers shown={s.transfers} work={s.work} />
      {over === folder && plain && page === 'files' && <div className="drop">Drop here to upload</div>}
      {toast && <div className="toast" role="status">{toast.text}{toast.undo && <button onClick={() => { toast.undo!(); setToast(null) }}>Undo</button>}</div>}
    </main>
    {ask?.kind === 'name' && <NameDialog ask={ask} close={() => setAsk(null)} />}
    {ask?.kind === 'move' && <MoveDialog ids={ask.ids} move={move} close={() => setAsk(null)} />}
    {ask?.kind === 'sure' && <Dialog title={ask.title} onClose={() => setAsk(null)}><p>{ask.text}</p><div className="row"><button onClick={() => setAsk(null)}>Cancel</button><button className="main" onClick={() => { void run(ask.go); setAsk(null) }}>{ask.label}</button></div></Dialog>}
  </div>
}
