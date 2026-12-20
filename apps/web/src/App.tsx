import { useCallback, useEffect, useState } from 'react'
import { type Me, SIGNED_OUT_EVENT, api } from './api'
import { Shell } from './Shell'
import { InvitePage, SignIn, Setup } from './pages/Auth'
import { MinePage } from './pages/Mine'

/** Invite links: /invite/<32 random bytes, base64url>. */
const INVITE_PATH = /^\/invite\/([A-Za-z0-9_-]{43})\/?$/

type State = { kind: 'loading' } | { kind: 'offline' } | { kind: 'setup' } | { kind: 'signin' } | { kind: 'in'; me: Me }

export function App() {
  const [state, setState] = useState<State>({ kind: 'loading' })

  const check = useCallback(async () => {
    try {
      const { claimed } = await api<{ claimed: boolean }>('/setup')
      if (!claimed) return setState({ kind: 'setup' })
      try {
        setState({ kind: 'in', me: await api<Me>('/auth/me') })
      } catch {
        setState({ kind: 'signin' })
      }
    } catch {
      setState({ kind: 'offline' })
    }
  }, [])

  useEffect(() => {
    void check()
    const out = () => setState({ kind: 'signin' })
    window.addEventListener(SIGNED_OUT_EVENT, out)
    return () => window.removeEventListener(SIGNED_OUT_EVENT, out)
  }, [check])

  const invite = INVITE_PATH.exec(window.location.pathname)
  if (invite?.[1]) return <InvitePage token={invite[1]} />

  switch (state.kind) {
    case 'loading':
      return null
    case 'offline':
      return (
        <div className="auth">
          <div className="auth-card">
            <header><h1>Can't reach the server</h1><p>Check that the container is running, then try again.</p></header>
            <button type="button" className="btn primary" onClick={check}>Try again</button>
          </div>
        </div>
      )
    case 'setup':
      return <Setup onDone={(me) => setState({ kind: 'in', me })} />
    case 'signin':
      return <SignIn onDone={(me) => setState({ kind: 'in', me })} />
    case 'in':
      if (state.me.role === 'member') return <MinePage onSignOut={() => setState({ kind: 'signin' })} />
      return <Shell me={state.me} onSignOut={() => setState({ kind: 'signin' })} />
  }
}
