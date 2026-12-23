import { type FormEvent, type ReactNode, useState } from 'react'
import { type Settings, api, errorText } from '../api'
import { useServerStatus } from '../serverStatus'
import { type ThemeChoice, setThemeChoice, themeChoice } from '../theme'
import { Link } from '../router'
import { Confirm, Setting, useData } from '../ui'
import * as I from '../icons'

const TMDB_KEY_PAGE = 'https://www.themoviedb.org/settings/api'
const TMDB_KEY_REFUSED = 'TMDB no longer accepts the saved key. Paste a new one.'

function Saved({ at }: { at: number | null }) {
  return at ? <span className="muted" role="status">Saved</span> : null
}

function Footer({ error, savedAt, children }: { error: string | null; savedAt: number | null; children: ReactNode }) {
  return (
    <div className="box-foot">
      {error && <span role="alert" style={{ color: 'var(--danger)' }}>{error}</span>}
      <span style={{ marginLeft: 'auto' }}><Saved at={savedAt} /></span>
      {children}
    </div>
  )
}

function AppearanceBox() {
  const [choice, setChoice] = useState<ThemeChoice>(themeChoice())
  const pick = (c: ThemeChoice) => {
    setChoice(c)
    setThemeChoice(c)
  }
  const options: Array<[ThemeChoice, string]> = [['system', 'System'], ['light', 'Light'], ['dark', 'Dark']]
  return (
    <section className="box">
      <h2>Appearance</h2>
      <Setting label="Theme" hint="Saved in this browser.">
        <div className="segmented" role="group" aria-label="Theme">
          {options.map(([value, text]) => (
            <button key={value} type="button" aria-pressed={choice === value} onClick={() => pick(value)}>{text}</button>
          ))}
        </div>
      </Setting>
    </section>
  )
}

function ServerBox({ settings }: { settings: Settings }) {
  const [serverName, setServerName] = useState(settings.serverName)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [savedAt, setSavedAt] = useState<number | null>(null)

  const save = async (e: FormEvent) => {
    e.preventDefault()
    setError(null)
    setBusy(true)
    try {
      const saved = await api<Settings>('/settings', { method: 'PATCH', body: { serverName } })
      setServerName(saved.serverName)
      setSavedAt(Date.now())
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="box" onSubmit={save}>
      <h2>Server</h2>
      <Setting label="Server name" hint="Shown in apps as the name of this source." htmlFor="s-name">
        <input id="s-name" className="input" value={serverName} onChange={(e) => setServerName(e.target.value)} maxLength={64} required />
      </Setting>
      <Setting label="Outside access" hint={settings.outsideUrl ? <span className="mono">{settings.outsideUrl}</span> : 'Home network only.'}>
        <Link to="/outside" className="btn">{settings.outsideUrl ? 'Manage' : 'Set up'}</Link>
      </Setting>
      <Footer error={error} savedAt={savedAt}><button type="submit" className="btn primary" disabled={busy}>{busy ? 'Saving…' : 'Save'}</button></Footer>
    </form>
  )
}

function ScanningBox({ settings }: { settings: Settings }) {
  const [watch, setWatch] = useState(settings.watchFolders)
  const [hours, setHours] = useState(String(settings.rescanHours))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [savedAt, setSavedAt] = useState<number | null>(null)

  const save = async (e: FormEvent) => {
    e.preventDefault()
    setError(null)
    setBusy(true)
    try {
      const saved = await api<Settings>('/settings', { method: 'PATCH', body: { watchFolders: watch, rescanHours: Number(hours) } })
      setWatch(saved.watchFolders)
      setHours(String(saved.rescanHours))
      setSavedAt(Date.now())
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="box" onSubmit={save}>
      <h2>Scanning</h2>
      <Setting label="Scan when files change" hint="Picks up new and removed files in library folders straight away." htmlFor="s-watch">
        <input id="s-watch" type="checkbox" role="switch" className="switch" checked={watch} onChange={(e) => setWatch(e.target.checked)} />
      </Setting>
      <Setting label="Full rescan" hint="Catches changes on network drives that don't report them." htmlFor="s-rescan">
        <select id="s-rescan" className="select" value={hours} onChange={(e) => setHours(e.target.value)}>
          <option value="0">Never</option>
          <option value="1">Every hour</option>
          <option value="6">Every 6 hours</option>
          <option value="12">Every 12 hours</option>
          <option value="24">Every day</option>
          <option value="168">Every week</option>
        </select>
      </Setting>
      <Footer error={error} savedAt={savedAt}><button type="submit" className="btn primary" disabled={busy}>{busy ? 'Saving…' : 'Save'}</button></Footer>
    </form>
  )
}

function PeopleSearchBox({ settings }: { settings: Settings }) {
  const [status, setStatus] = useState(settings.tmdbKey)
  const [replacing, setReplacing] = useState(false)

  if (status === 'working' && !replacing) {
    return <SavedTmdbKey onReplace={() => setReplacing(true)} onRemoved={setStatus} />
  }
  return (
    <TmdbKeyForm
      status={status}
      onCancel={replacing ? () => setReplacing(false) : undefined}
      onSaved={(next) => {
        setStatus(next)
        setReplacing(false)
      }}
    />
  )
}

function SavedTmdbKey({ onReplace, onRemoved }: { onReplace: () => void; onRemoved: (status: Settings['tmdbKey']) => void }) {
  const [removing, setRemoving] = useState(false)
  const remove = async () => {
    const saved = await api<Settings>('/settings/tmdb-key', { method: 'DELETE' })
    onRemoved(saved.tmdbKey)
  }

  return (
    <section className="box">
      <h2>People search in Halo</h2>
      <Setting label="TMDB key" hint="Finds actors and directors, and opens IMDb links.">
        <span className="row" style={{ gap: 10 }}>
          <span className="chip ok"><span className="dot" />Working</span>
          <button type="button" className="btn small" onClick={onReplace}>Replace</button>
          <button type="button" className="link-btn danger" onClick={() => setRemoving(true)}>Remove</button>
        </span>
      </Setting>
      {removing && (
        <Confirm title="Remove TMDB key" text="People search and IMDb links stop working in Halo for everyone on this server." action="Remove key"
          onConfirm={remove} onClose={() => setRemoving(false)} />
      )}
    </section>
  )
}

function TmdbKeyForm({ status, onSaved, onCancel }: { status: Settings['tmdbKey']; onSaved: (status: Settings['tmdbKey']) => void; onCancel?: () => void }) {
  const [key, setKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(status === 'refused' ? TMDB_KEY_REFUSED : null)

  const save = async (e: FormEvent) => {
    e.preventDefault()
    setError(null)
    setBusy(true)
    try {
      const saved = await api<Settings>('/settings/tmdb-key', { method: 'PUT', body: { key: key.trim() } })
      onSaved(saved.tmdbKey)
    } catch (err) {
      setError(errorText(err))
      setBusy(false)
    }
  }

  const hint = (
    <>
      Finds actors and directors, and opens IMDb links.{' '}
      <a href={TMDB_KEY_PAGE} target="_blank" rel="noopener noreferrer">Get a free key <I.External size={12} /></a>
    </>
  )
  return (
    <form className="box" onSubmit={save}>
      <h2>People search in Halo</h2>
      <Setting label="TMDB key" hint={hint} htmlFor="s-tmdb">
        <input id="s-tmdb" className="input" type="password" value={key} onChange={(e) => setKey(e.target.value)} placeholder="Paste your key" autoComplete="off" required />
      </Setting>
      <Footer error={error} savedAt={null}>
        {onCancel && <button type="button" className="btn" onClick={onCancel} disabled={busy}>Cancel</button>}
        <button type="submit" className="btn primary" disabled={busy}>{busy ? 'Checking…' : 'Save'}</button>
      </Footer>
    </form>
  )
}

export function PasswordBox() {
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [again, setAgain] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [savedAt, setSavedAt] = useState<number | null>(null)

  const save = async (e: FormEvent) => {
    e.preventDefault()
    setError(null)
    if (next !== again) return setError("The new passwords don't match.")
    setBusy(true)
    try {
      await api('/auth/password', { body: { current, next } })
      setCurrent(''); setNext(''); setAgain('')
      setSavedAt(Date.now())
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="box" onSubmit={save}>
      <h2>Your password</h2>
      <Setting label="Current password" htmlFor="p-current">
        <input id="p-current" className="input" type="password" value={current} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" required />
      </Setting>
      <Setting label="New password" hint="At least 8 characters. Other browsers and apps signed in with your account are signed out." htmlFor="p-next">
        <input id="p-next" className="input" type="password" value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" minLength={8} required />
      </Setting>
      <Setting label="New password again" htmlFor="p-again">
        <input id="p-again" className="input" type="password" value={again} onChange={(e) => setAgain(e.target.value)} autoComplete="new-password" required />
      </Setting>
      <Footer error={error} savedAt={savedAt}><button type="submit" className="btn primary" disabled={busy}>{busy ? 'Changing…' : 'Change password'}</button></Footer>
    </form>
  )
}

function AboutBox({ settings }: { settings: Settings }) {
  const status = useServerStatus()
  return (
    <section className="box">
      <h2>About this server</h2>
      <dl className="dl dl-end">
        <dt>Status</dt>
        <dd>{status.online ? <span className="chip ok"><span className="dot" />Online</span> : <span className="chip bad"><span className="dot off" />Can't reach</span>}</dd>
        <dt>Version</dt><dd className="mono" style={{ fontSize: 12.5 }}>{status.version ?? '·'}</dd>
        <dt>Media folder</dt><dd className="mono" style={{ fontSize: 12.5 }}>{settings.mediaRoot}</dd>
        <dt>Port</dt><dd className="mono" style={{ fontSize: 12.5 }}>{settings.port}</dd>
      </dl>
    </section>
  )
}

export function SettingsPage() {
  // Loaded once; each box then keeps its own fields from its own save, so saving one
  // never wipes what is being typed in another.
  const { data, error } = useData(() => api<Settings>('/settings'))

  return (
    <>
      <header className="page-head"><h1>Settings</h1></header>
      {error && <div className="notice error">{error}</div>}
      <AppearanceBox />
      {data && (
        <div className="form" style={{ gap: 20 }}>
          <ServerBox settings={data} />
          <ScanningBox settings={data} />
          <PeopleSearchBox settings={data} />
          <PasswordBox />
          <AboutBox settings={data} />

        </div>
      )}
    </>
  )
}
