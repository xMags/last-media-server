import { type FormEvent, useState } from 'react'
import { type InviteInfo, type Me, type SsoStatus, api, errorText } from '../api'
import { Logo } from '../icons'
import { navigate } from '../router'
import { Field, useData } from '../ui'

function Brand() {
  return (
    <div className="row" style={{ gap: 10 }}>
      <Logo />
      <span style={{ fontSize: 14, fontWeight: 600 }}>Last Media Server</span>
    </div>
  )
}

export function Setup({ onDone }: { onDone: (me: Me) => void }) {
  const [code, setCode] = useState('')
  const [name, setName] = useState('')
  const [password, setPassword] = useState('')
  const [again, setAgain] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    if (password !== again) return setError("The passwords don't match.")
    setBusy(true)
    setError(null)
    try {
      const me = await api<Me>('/setup/claim', { body: { code, name, password } })
      navigate('/libraries')
      onDone(me)
    } catch (err) {
      setError(errorText(err))
      setBusy(false)
    }
  }

  return (
    <div className="auth">
      <form className="auth-card" onSubmit={submit}>
        <Brand />
        <header>
          <h1>Set up your server</h1>
          <p>Enter the setup code from the server's log, then choose the owner's name and password.</p>
        </header>
        <Field label="Setup code" hint={<>Shown by <span className="mono">docker logs last-media-server</span></>}>
          <input className="input code-input" value={code} onChange={(e) => setCode(e.target.value)} placeholder="XXXX-XXXX" autoComplete="off" spellCheck={false} required autoFocus />
        </Field>
        <Field label="Your name">
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} autoComplete="username" maxLength={64} required />
        </Field>
        <Field label="Password" hint="At least 8 characters.">
          <input className="input" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" minLength={8} maxLength={256} required />
        </Field>
        <Field label="Password again">
          <input className="input" type="password" value={again} onChange={(e) => setAgain(e.target.value)} autoComplete="new-password" required />
        </Field>
        {error && <div className="notice error" role="alert">{error}</div>}
        <button type="submit" className="btn primary" disabled={busy}>Create owner</button>
      </form>
    </div>
  )
}

/** Why a single sign-on attempt ended, keyed by the code the server puts in `?sso_error=`. */
const SSO_ERRORS: Record<string, string> = {
  disabled: 'Single sign-on is turned off on this server.',
  invite_invalid: 'This invite has expired or was already used. Ask the owner for a new one.',
  provider_unreachable: "Can't reach the sign-in provider right now. Try again in a minute.",
  provider_refused: "The sign-in provider didn't confirm who you are. Try again.",
  cancelled: 'Sign-in was cancelled.',
  expired: 'That sign-in took too long or started in another browser. Try again.',
  not_invited: "That account hasn't been invited to this server. Ask the owner for an invite link.",
  account_in_use: 'That account is already linked to someone else on this server.',
  owner_password: 'The owner signs in here with a password. Your linked account is for apps.',
}

/** Reads and clears `?sso_error=` once, so a reload doesn't show it again. */
function takeSsoError(): string | null {
  const params = new URLSearchParams(window.location.search)
  const code = params.get('sso_error')
  if (!code) return null
  window.history.replaceState(null, '', window.location.pathname)
  return SSO_ERRORS[code] ?? "Sign-in didn't work. Try again."
}

export function SignIn({ onDone }: { onDone: (me: Me) => void }) {
  const [name, setName] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(takeSsoError)
  const [busy, setBusy] = useState(false)
  const { data: sso } = useData(() => api<SsoStatus>('/sso'))

  const submit = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      onDone(await api<Me>('/auth/login', { body: { name, password } }))
    } catch (err) {
      setError(errorText(err))
      setBusy(false)
    }
  }

  return (
    <div className="auth">
      <form className="auth-card" onSubmit={submit}>
        <Brand />
        <header><h1>Sign in</h1></header>
        {error && <div className="notice error" role="alert">{error}</div>}
        {sso?.enabled && (
          <>
            <a className="btn primary" href="/api/sso/start">Sign in with {sso.label}</a>
            <div className="divider"><span>Owner</span></div>
          </>
        )}
        <Field label="Name">
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} autoComplete="username" required autoFocus={!sso?.enabled} />
        </Field>
        <Field label="Password">
          <input className="input" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required />
        </Field>
        <button type="submit" className={sso?.enabled ? 'btn' : 'btn primary'} disabled={busy}>Sign in</button>
      </form>
    </div>
  )
}

/** Where an invite link lands: says who it's for, then hands over to the provider. */
export function InvitePage({ token }: { token: string }) {
  const { data, error } = useData(() => api<InviteInfo>(`/sso/invite/${token}`))
  if (!data && !error) return null

  let body
  if (!data) {
    body = (
      <header>
        <h1>This invite can't be used</h1>
        <p>It has expired or was already used. Ask the owner for a new link.</p>
      </header>
    )
  } else if (!data.enabled) {
    body = (
      <header>
        <h1>Sign-in is turned off</h1>
        <p>{data.serverName} isn't accepting single sign-on right now. Ask the owner.</p>
      </header>
    )
  } else {
    body = (
      <>
        <header>
          <h1>You're invited</h1>
          <p>
            {data.serverName} invites you as <b style={{ color: 'var(--text-1)' }}>{data.name}</b>. Sign in with {data.label} to link your
            account. After that you sign in with it and set up your own apps.
          </p>
        </header>
        <a className="btn primary" href={`/api/sso/start?invite=${encodeURIComponent(token)}`}>Sign in with {data.label}</a>
      </>
    )
  }

  return (
    <div className="auth">
      <div className="auth-card">
        <Brand />
        {body}
      </div>
    </div>
  )
}