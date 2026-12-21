import { type FormEvent, type ReactNode, useEffect, useState } from 'react'
import { type Settings, api, errorText } from '../api'
import { useServerStatus } from '../serverStatus'
import { type ThemeChoice, setThemeChoice, themeChoice } from '../theme'
import { useData } from '../ui'

function Saved({ at }: { at: number | null }) {
  return at ? <span className="muted" role="status">Saved</span> : null
}

/** One settings row: what it is on the left, the control on the right. */
function Setting({ label, hint, htmlFor, children }: { label: string; hint?: ReactNode; htmlFor?: string; children: ReactNode }) {
  return (
    <div className="setting">
      <div className="setting-text">
        {htmlFor ? <label htmlFor={htmlFor} style={{ fontWeight: 500 }}>{label}</label> : <span>{label}</span>}
        {hint && <small>{hint}</small>}
      </div>
      <div className="setting-control">{children}</div>
    </div>
  )
}

function Footer({ error, savedAt, children }: { error: string | null; savedAt: number | null; children: ReactNode }) {
  return (
    <div className="box-foot">
      {children}
      <Saved at={savedAt} />
      {error && <span role="alert" style={{ color: 'var(--danger)', marginLeft: 'auto' }}>{error}</span>}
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

function ServerBox({ settings, onSaved }: { settings: Settings; onSaved: () => void }) {
  const [serverName, setServerName] = useState(settings.serverName)
  const [outsideUrl, setOutsideUrl] = useState(settings.outsideUrl)
  const [behindProxy, setBehindProxy] = useState(settings.behindProxy)
  const [error, setError] = useState<string | null>(null)
  const [savedAt, setSavedAt] = useState<number | null>(null)

  const save = async (e: FormEvent) => {
    e.preventDefault()
    setError(null)
    try {
      await api('/settings', { method: 'PATCH', body: { serverName, outsideUrl: outsideUrl.trim(), behindProxy } })
      setSavedAt(Date.now())
      onSaved()
    } catch (err) {
      setError(errorText(err))
    }
  }

  return (
    <form className="box" onSubmit={save}>
      <h2>Server</h2>
      <Setting label="Server name" hint="Shown in apps as the name of this source." htmlFor="s-name">
        <input id="s-name" className="input" value={serverName} onChange={(e) => setServerName(e.target.value)} maxLength={64} required />
      </Setting>
      <Setting label="Outside address" hint="Reaches this server from outside your home. Leave empty for home network only." htmlFor="s-outside">
        <input id="s-outside" className="input mono" value={outsideUrl} onChange={(e) => setOutsideUrl(e.target.value)} placeholder="https://media.example.com" inputMode="url" />
      </Setting>
      <Setting label="Behind a reverse proxy or tunnel" hint="Counts sign-in attempts per visitor instead of all together. Turn on only when a proxy on your network forwards requests here." htmlFor="s-proxy">
        <input id="s-proxy" type="checkbox" role="switch" className="switch" checked={behindProxy} onChange={(e) => setBehindProxy(e.target.checked)} />
      </Setting>
      <Footer error={error} savedAt={savedAt}><button type="submit" className="btn primary">Save</button></Footer>
    </form>
  )
}

function ScanningBox({ settings, onSaved }: { settings: Settings; onSaved: () => void }) {
  const [watch, setWatch] = useState(settings.watchFolders)
  const [hours, setHours] = useState(String(settings.rescanHours))
  const [error, setError] = useState<string | null>(null)
  const [savedAt, setSavedAt] = useState<number | null>(null)

  const save = async (e: FormEvent) => {
    e.preventDefault()
    setError(null)
    try {
      await api('/settings', { method: 'PATCH', body: { watchFolders: watch, rescanHours: Number(hours) } })
      setSavedAt(Date.now())
      onSaved()
    } catch (err) {
      setError(errorText(err))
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
      <Footer error={error} savedAt={savedAt}><button type="submit" className="btn primary">Save</button></Footer>
    </form>
  )
}

export function PasswordBox() {
  const [current, setCurrent] = useState('')
  const [next, setNext] = useState('')
  const [again, setAgain] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [savedAt, setSavedAt] = useState<number | null>(null)

  const save = async (e: FormEvent) => {
    e.preventDefault()
    setError(null)
    if (next !== again) return setError("The new passwords don't match.")
    try {
      await api('/auth/password', { body: { current, next } })
      setCurrent(''); setNext(''); setAgain('')
      setSavedAt(Date.now())
    } catch (err) {
      setError(errorText(err))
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
      <Footer error={error} savedAt={savedAt}><button type="submit" className="btn primary">Change password</button></Footer>
    </form>
  )
}

function AboutBox({ settings }: { settings: Settings }) {
  const status = useServerStatus()
  return (
    <section className="box">
      <h2>About this server</h2>
      <dl className="dl">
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
  const { data, error, reload } = useData(() => api<Settings>('/settings'))
  const [key, setKey] = useState(0)
  // Re-mount the forms when fresh settings arrive after a save elsewhere.
  useEffect(() => setKey((k) => k + 1), [data])

  return (
    <>
      <header className="page-head"><h1>Settings</h1></header>
      {error && <div className="notice error">{error}</div>}
      <AppearanceBox />
      {data && (
        <div key={key} className="form" style={{ gap: 20 }}>
          <ServerBox settings={data} onSaved={reload} />
          <ScanningBox settings={data} onSaved={reload} />
          <PasswordBox />
          <AboutBox settings={data} />

        </div>
      )}
    </>
  )
}
