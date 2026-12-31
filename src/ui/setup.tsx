import { useState, type FormEvent, type ReactNode } from 'react'
import type { AppState } from '../shared.ts'
import { api, say } from './util.ts'

function Form({ children, action, label, disabled }: { children: ReactNode; action: () => Promise<void>; label: string; disabled?: boolean }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true); setError('')
    try { await action() } catch (x) { setError(say(x)) }
    setBusy(false)
  }
  return (
    <form onSubmit={submit}>
      {children}
      {error && <p className="error" role="alert">{error}</p>}
      <button className="main" disabled={busy || disabled}>{busy ? 'One moment…' : label}</button>
    </form>
  )
}

function KeyScreen() {
  const [id, setId] = useState(''), [hash, setHash] = useState('')
  return <>
    <h1>Add your Telegram key</h1>
    <p className="soft">This lets the app talk to Telegram directly. It is encrypted on this laptop and only sent to Telegram.</p>
    <ol>
      <li>Open <button type="button" className="link" onClick={() => api.openKeyPage()}>my.telegram.org</button> and sign in.</li>
      <li>Under Development Tools, create an app.</li>
      <li>Copy the two values into the boxes below.</li>
    </ol>
    <Form label="Continue" disabled={!id || !hash} action={() => api.saveKey(id, hash)}>
      <label className="field">api_id<input type="text" inputMode="numeric" autoFocus value={id} onChange={(e) => setId(e.target.value)} /></label>
      <label className="field">api_hash<input type="password" autoComplete="off" value={hash} onChange={(e) => setHash(e.target.value)} /></label>
    </Form>
  </>
}

function StayCheck({ on, set }: { on: boolean; set: (b: boolean) => void }) {
  return <label className="check"><input type="checkbox" checked={on} onChange={(e) => set(e.target.checked)} />
    <span>Stay unlocked on this laptop<br /><span className="soft">Your drive opens by itself when Windows starts. Anyone using your Windows account can open your files.</span></span></label>
}

function CreateScreen() {
  const [a, setA] = useState(''), [b, setB] = useState(''), [stay, setStay] = useState(true), [sure, setSure] = useState(false)
  const problem = a && a.length < 10 ? 'Use at least 10 characters.' : b && a !== b ? 'The two passwords are different.' : ''
  return <>
    <h1>Choose an encryption password</h1>
    <p className="soft">Your files and their names are locked with it before they leave this laptop. A few random words work well.</p>
    <Form label="Create my drive" disabled={a.length < 10 || a !== b || !sure} action={() => api.createDrive(a, stay)}>
      <label className="field">Password<input type="password" autoFocus autoComplete="new-password" value={a} onChange={(e) => setA(e.target.value)} /></label>
      <label className="field">Password again<input type="password" autoComplete="new-password" value={b} onChange={(e) => setB(e.target.value)} /></label>
      {problem && <p className="error">{problem}</p>}
      <div className="note"><b>There is no “forgot password”.</b> Without it, nobody can open your files again, including you.
        <label className="check" style={{ margin: '9px 0 0' }}><input type="checkbox" checked={sure} onChange={(e) => setSure(e.target.checked)} /><span>I saved this password somewhere safe</span></label></div>
      <StayCheck on={stay} set={setStay} />
    </Form>
  </>
}

function UnlockScreen() {
  const [p, setP] = useState(''), [stay, setStay] = useState(true)
  return <>
    <h1>Unlock your drive</h1>
    <Form label="Unlock" disabled={!p} action={() => api.unlock(p, stay)}>
      <label className="field">Encryption password<input type="password" autoFocus autoComplete="current-password" value={p} onChange={(e) => setP(e.target.value)} /></label>
      <StayCheck on={stay} set={setStay} />
    </Form>
  </>
}

function TelegramPassword({ wrong }: { wrong: boolean }) {
  const [p, setP] = useState('')
  return <>
    <h1>Telegram two-step password</h1>
    <p className="soft">Your Telegram account has an extra password. It goes straight to Telegram and is not saved.</p>
    {wrong && <p className="error" role="alert">Telegram says that password is not right. Try again.</p>}
    <Form label="Sign in" disabled={!p} action={() => api.telegramPassword(p)}>
      <label className="field">Telegram password<input type="password" autoFocus autoComplete="off" value={p} onChange={(e) => setP(e.target.value)} /></label>
    </Form>
  </>
}

export function Setup({ s }: { s: AppState }) {
  const screen = () => {
    switch (s.phase) {
      case 'key': return <KeyScreen />
      case 'create': return <CreateScreen />
      case 'locked': return <UnlockScreen />
      case 'telegram-password': return <TelegramPassword key={String(s.wrongPassword)} wrong={s.wrongPassword} />
      case 'login': return <>
        <h1>Sign in with your phone</h1>
        <img className="qr" src={s.qr} alt="QR code for signing in to Telegram" />
        <ol><li>Open Telegram on your phone.</li><li>Go to Settings, then Devices.</li><li>Tap Link Desktop Device and scan this code.</li></ol>
        <button className="link" onClick={() => api.changeKey()}>Use a different Telegram key</button>
      </>
      case 'problem': return <>
        <h1>That did not work</h1>
        <p role="alert">{s.message}</p>
        <div className="row"><button className="main" onClick={() => api.retry()}>Try again</button><button onClick={() => api.changeKey()}>Change Telegram key</button></div>
      </>
      default: return <div role="status"><div className="spin" /><b>{s.message || 'Starting…'}</b>
        {!s.online && s.phase === 'connecting' && <p className="soft">Waiting for an internet connection to Telegram.</p>}</div>
    }
  }
  return <main className="setup"><div className="card">{screen()}</div></main>
}
