import { type FormEvent, useEffect, useState } from 'react'
import { type Settings, api, errorText } from '../api'
import { Field, useData } from '../ui'

function Saved({ at }: { at: number | null }) {
  return at ? <span className="muted" role="status">Saved</span> : null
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
      <div className="box-body form" style={{ maxWidth: 560 }}>
        <Field label="Server name" hint="Shown in apps as the name of this source.">
          <input className="input" value={serverName} onChange={(e) => setServerName(e.target.value)} maxLength={64} required />
        </Field>
        <Field label="Outside address" hint="The address that reaches this server from outside your home, through your own domain, reverse proxy or tunnel. Leave empty for home network only.">
          <input className="input mono" value={outsideUrl} onChange={(e) => setOutsideUrl(e.target.value)} placeholder="https://media.example.com" inputMode="url" />
        </Field>
        <div className="field">
          <label className="check"><input type="checkbox" checked={behindProxy} onChange={(e) => setBehindProxy(e.target.checked)} />Behind a reverse proxy or tunnel</label>
          <span className="muted" style={{ paddingLeft: 26 }}>Turn on if outside visitors reach this server through a proxy or tunnel on your network. Sign-in limits then count each visitor separately instead of all together. Leave off otherwise.</span>
        </div>
        {error && <div className="notice error" role="alert">{error}</div>}
        <div className="row"><button type="submit" className="btn primary">Save</button><Saved at={savedAt} /></div>
      </div>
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
      <div className="box-body form" style={{ maxWidth: 560 }}>
        <label className="check"><input type="checkbox" checked={watch} onChange={(e) => setWatch(e.target.checked)} />Scan when files in a library folder change</label>
        <Field label="Full rescan" hint="Catches changes on network drives that don't report them.">
          <select className="select" value={hours} onChange={(e) => setHours(e.target.value)}>
            <option value="0">Never</option>
            <option value="1">Every hour</option>
            <option value="6">Every 6 hours</option>
            <option value="12">Every 12 hours</option>
            <option value="24">Every day</option>
            <option value="168">Every week</option>
          </select>
        </Field>
        {error && <div className="notice error" role="alert">{error}</div>}
        <div className="row"><button type="submit" className="btn primary">Save</button><Saved at={savedAt} /></div>
      </div>
    </form>
  )
}

function PasswordBox() {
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
      <div className="box-body form" style={{ maxWidth: 560 }}>
        <Field label="Current password"><input className="input" type="password" value={current} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" required /></Field>
        <Field label="New password" hint="At least 8 characters. Other signed-in browsers are signed out."><input className="input" type="password" value={next} onChange={(e) => setNext(e.target.value)} autoComplete="new-password" minLength={8} required /></Field>
        <Field label="New password again"><input className="input" type="password" value={again} onChange={(e) => setAgain(e.target.value)} autoComplete="new-password" required /></Field>
        {error && <div className="notice error" role="alert">{error}</div>}
        <div className="row"><button type="submit" className="btn primary">Change password</button><Saved at={savedAt} /></div>
      </div>
    </form>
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
      {data && (
        <div key={key} className="form" style={{ gap: 20 }}>
          <ServerBox settings={data} onSaved={reload} />
          <ScanningBox settings={data} onSaved={reload} />
          <PasswordBox />
          <section className="box">
            <h2>Container</h2>
            <dl className="dl">
              <dt>Media folder</dt><dd className="mono" style={{ fontSize: 12.5 }}>{data.mediaRoot}</dd>
              <dt>Port</dt><dd className="mono" style={{ fontSize: 12.5 }}>{data.port}</dd>
            </dl>
          </section>
        </div>
      )}
    </>
  )
}
