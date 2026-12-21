import { type FormEvent, type ReactNode, useEffect, useState } from 'react'
import { type Settings, type SsoConfig, api, errorText } from '../api'
import { Secret } from '../keyDetails'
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

/** How linking the owner's account ended, keyed by the code the server puts in `?sso_link=`. */
const LINK_OUTCOMES: Record<string, { ok: boolean; text: string }> = {
  linked: { ok: true, text: 'Your account is linked. In Halo, choose Use your own server, then Single sign-on.' },
  disabled: { ok: false, text: 'Single sign-on is turned off. Turn it on and save first.' },
  provider_unreachable: { ok: false, text: "Can't reach the sign-in provider right now. Try again in a minute." },
  provider_refused: { ok: false, text: "The sign-in provider didn't confirm who you are. Try again." },
  cancelled: { ok: false, text: 'Linking was cancelled.' },
  expired: { ok: false, text: 'That took too long or started in another browser. Try again.' },
  account_in_use: { ok: false, text: 'That account is already linked to a member. Use another account, or unlink it from the member first.' },
}

/** Reads and clears `?sso_link=` once, so a reload doesn't show it again. */
function takeLinkOutcome(): { ok: boolean; text: string } | null {
  const params = new URLSearchParams(window.location.search)
  const code = params.get('sso_link')
  if (!code) return null
  window.history.replaceState(null, '', window.location.pathname)
  return LINK_OUTCOMES[code] ?? { ok: false, text: "Linking didn't work. Try again." }
}

/** The owner's own provider account, so the owner can sign in to Halo like a member. */
function OwnerLink({ config, onChanged }: { config: SsoConfig; onChanged: () => void }) {
  const [error, setError] = useState<string | null>(null)
  const unlink = async () => {
    setError(null)
    try {
      await api('/sso/link', { method: 'DELETE' })
      onChanged()
    } catch (err) {
      setError(errorText(err))
    }
  }
  const { linked, email } = config.ownerLink
  const hint = linked
    ? `Linked${email ? ` to ${email}` : ''}. Sign in to Halo with Single sign-on. The console keeps your password.`
    : `Link your ${config.label} account to sign in to Halo with it. The console keeps your password.`
  return (
    <Setting label="Your Halo sign-in" hint={error ? <span role="alert" style={{ color: 'var(--danger)' }}>{error}</span> : hint}>
      {linked
        ? <button type="button" className="btn" onClick={unlink}>Unlink</button>
        : <a className="btn" href="/api/sso/start?link=owner">Link account</a>}
    </Setting>
  )
}

function SsoBox({ config, onSaved }: { config: SsoConfig; onSaved: () => void }) {
  const [enabled, setEnabled] = useState(config.enabled)
  const [issuer, setIssuer] = useState(config.issuer)
  const [clientId, setClientId] = useState(config.clientId)
  const [clientSecret, setClientSecret] = useState('')
  const [label, setLabel] = useState(config.label)
  const [haloClientId, setHaloClientId] = useState(config.haloClientId)
  const [error, setError] = useState<string | null>(null)
  const [savedAt, setSavedAt] = useState<number | null>(null)
  const [busy, setBusy] = useState(false)
  const unlinksEveryone = config.issuer !== '' && issuer.trim() !== config.issuer

  const save = async (e: FormEvent) => {
    e.preventDefault()
    setError(null)
    setBusy(true)
    try {
      // An empty secret field keeps the saved secret.
      const body = { enabled, issuer: issuer.trim(), clientId: clientId.trim(), label: label.trim(), haloClientId: haloClientId.trim(), ...(clientSecret && { clientSecret }) }
      await api('/sso/config', { method: 'PUT', body })
      setClientSecret('')
      setSavedAt(Date.now())
      onSaved()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="box" onSubmit={save}>
      <h2>Single sign-on</h2>
      <Setting label="Let invited people sign in" hint="Members sign in with your OpenID Connect provider through an invite link, and manage their own keys. You keep signing in with your password." htmlFor="sso-on">
        <input id="sso-on" type="checkbox" role="switch" className="switch" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
      </Setting>
      <Setting
        label="Provider address"
        hint={unlinksEveryone ? <span style={{ color: 'var(--warn-ink)' }}>A new address unlinks every member; they'll need new invites.</span> : 'The issuer address your provider shows for this app.'}
        htmlFor="sso-issuer"
      >
        <input id="sso-issuer" className="input mono" value={issuer} onChange={(e) => setIssuer(e.target.value)} placeholder="https://auth.example.com" inputMode="url" spellCheck={false} />
      </Setting>
      <Setting label="Client ID" htmlFor="sso-client">
        <input id="sso-client" className="input mono" value={clientId} onChange={(e) => setClientId(e.target.value)} spellCheck={false} autoComplete="off" />
      </Setting>
      <Setting label="Client secret" hint={config.clientSecretSet ? 'Saved. Leave empty to keep it.' : 'Leave empty if the provider gave you none.'} htmlFor="sso-secret">
        <input id="sso-secret" className="input mono" type="password" value={clientSecret} onChange={(e) => setClientSecret(e.target.value)} placeholder={config.clientSecretSet ? '••••••••' : ''} autoComplete="new-password" />
      </Setting>
      <Setting label="Button name" hint={`The sign-in button reads "Sign in with ${label.trim() || '…'}".`} htmlFor="sso-label">
        <input id="sso-label" className="input" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={40} required />
      </Setting>
      <div className="setting">
        <div className="setting-text">
          <span>Return address</span>
          <small>Add {config.redirectUris.length > 1 ? 'these' : 'this'} to your provider as the redirect address.</small>
        </div>
        <div className="setting-control" style={{ flexDirection: 'column', gap: 6 }}>
          {config.redirectUris.map((u) => <Secret key={u} value={u} />)}
        </div>
      </div>
      <Setting label="Halo client ID" hint="A public client at your provider for the Halo app, so members can sign in to Halo with this server. Leave empty to turn it off." htmlFor="sso-halo">
        <input id="sso-halo" className="input mono" value={haloClientId} onChange={(e) => setHaloClientId(e.target.value)} spellCheck={false} autoComplete="off" />
      </Setting>
      {config.haloClientId && (
        <div className="setting">
          <div className="setting-text">
            <span>Halo</span>
            <small>Enter the first address in Halo under Use your own server. Add the second to the Halo client as its redirect address.</small>
          </div>
          <div className="setting-control" style={{ flexDirection: 'column', gap: 6 }}>
            <Secret value={config.haloAddress} />
            <Secret value={config.haloRedirectUri} />
          </div>
        </div>
      )}
      {config.enabled && config.haloClientId && <OwnerLink config={config} onChanged={onSaved} />}
      <Footer error={error} savedAt={savedAt}><button type="submit" className="btn primary" disabled={busy}>{busy && enabled ? 'Checking provider…' : 'Save'}</button></Footer>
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
      <Setting label="Current password" htmlFor="p-current">
        <input id="p-current" className="input" type="password" value={current} onChange={(e) => setCurrent(e.target.value)} autoComplete="current-password" required />
      </Setting>
      <Setting label="New password" hint="At least 8 characters. Other signed-in browsers are signed out." htmlFor="p-next">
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

function SsoSection() {
  const { data, error, reload } = useData(() => api<SsoConfig>('/sso/config'))
  const [key, setKey] = useState(0)
  const [outcome] = useState(takeLinkOutcome)
  useEffect(() => setKey((k) => k + 1), [data])
  if (error) return <div className="notice error">{error}</div>
  return (
    <>
      {outcome && <div className={`notice ${outcome.ok ? 'ok' : 'error'}`} role="status">{outcome.text}</div>}
      {data && <SsoBox key={key} config={data} onSaved={reload} />}
    </>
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
          <SsoSection />
          <ScanningBox settings={data} onSaved={reload} />
          <PasswordBox />
          <AboutBox settings={data} />

        </div>
      )}
    </>
  )
}
