import { type FormEvent, useState } from 'react'
import { type Me, api, errorText } from '../api'
import { Logo } from '../icons'
import { navigate } from '../router'
import { Field } from '../ui'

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

export function SignIn({ onDone }: { onDone: (me: Me) => void }) {
  const [name, setName] = useState('')
  const [password, setPassword] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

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
        <Field label="Name">
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} autoComplete="username" required autoFocus />
        </Field>
        <Field label="Password">
          <input className="input" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="current-password" required />
        </Field>
        {error && <div className="notice error" role="alert">{error}</div>}
        <button type="submit" className="btn primary" disabled={busy}>Sign in</button>
      </form>
    </div>
  )
}
