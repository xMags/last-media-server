import { type ReactNode, useState } from 'react'
import { type KeyApp, type Settings, type User, api } from '../api'
import * as I from '../icons'
import { Link } from '../router'
import { useData } from '../ui'
import { NewKeyDialog } from './Users'

function Addresses({ here, outside, path }: { here: string; outside: string; path: ReactNode }) {
  return (
    <dl className="dl" style={{ border: '1px solid var(--border)', borderRadius: 8 }}>
      <dt>On this network</dt>
      <dd className="mono" style={{ fontSize: 12.5 }}>{here}{path}</dd>
      <dt>From outside</dt>
      <dd>
        {outside ? (
          <span className="mono" style={{ fontSize: 12.5 }}>{outside.replace(/\/+$/, '')}{path}</span>
        ) : (
          <span className="row" style={{ gap: 10 }}><span style={{ color: 'var(--text-3)' }}>Set an outside address first</span><Link to="/settings">Settings</Link></span>
        )}
      </dd>
    </dl>
  )
}

function AppBox({ title, steps, app, onCreate, canCreate, children }: { title: string; steps: ReactNode[]; app: string; onCreate: () => void; canCreate: boolean; children?: ReactNode }) {
  return (
    <section className="box">
      <div className="box-head"><h2>{title}</h2><span className="chip ok">Ready</span></div>
      <div className="box-body form">
        <ol style={{ margin: 0, paddingLeft: 20, display: 'flex', flexDirection: 'column', gap: 8, color: 'var(--text-2)' }}>
          {steps.map((s, i) => <li key={i}>{s}</li>)}
        </ol>
        <div className="row"><button type="button" className="btn primary" onClick={onCreate} disabled={!canCreate}><I.Plus size={15} />Create a {app} key</button></div>
        {children}
      </div>
    </section>
  )
}

export function ConnectPage() {
  const { data: settings } = useData(() => api<Settings>('/settings'))
  const users = useData(() => api<User[]>('/users'))
  const [creating, setCreating] = useState<KeyApp | null>(null)
  const here = window.location.origin
  const outside = settings?.outsideUrl ?? ''
  const key = <span style={{ color: 'var(--text-4)' }}>&lt;key&gt;</span>
  const canCreate = !!users.data?.length

  return (
    <>
      <header className="page-head">
        <h1>Connect apps</h1>
        <p>Each app signs in with its own key, so you can revoke one device without touching the others. A key is shown once, when it's made.</p>
      </header>

      <AppBox
        title="Halo"
        app="Halo"
        canCreate={canCreate}
        onCreate={() => setCreating('halo')}
        steps={['Create a key for Halo and copy its add-on address.', 'In Halo, open add-ons and paste the address.', 'Film and TV libraries appear as catalogues, and your files show up as a source on matching titles.']}
      >
        <Addresses here={here} outside={outside} path={<>/addon/{key}/manifest.json</>} />
        <div className="muted">When signed in to a Halo account, Halo can only add addresses reachable from the internet. Without an account, an address on your home network works.</div>
      </AppBox>

      <AppBox
        title="Last Music Player"
        app="Last Music Player"
        canCreate={canCreate}
        onCreate={() => setCreating('lmp')}
        steps={['Create a key for Last Music Player.', 'In the Player, open Settings and choose API key as the source.', 'Under Provider connection, paste the server address as the Provider URL, and the key as the API key.']}
      >
        <Addresses here={here} outside={outside} path="" />
      </AppBox>

      <AppBox
        title="Subsonic apps"
        app="Subsonic"
        canCreate={canCreate}
        onCreate={() => setCreating('subsonic')}
        steps={['Create a Subsonic key for the person who will use the app.', 'In the app, add a server with the address below.', "Sign in with the person's name as the username and the key as the password."]}
      >
        <Addresses here={here} outside={outside} path="" />
        <div className="muted">Works with apps that speak the Subsonic or OpenSubsonic protocol. Files play as they are: nothing is converted.</div>
      </AppBox>

      {creating && users.data && <NewKeyDialog users={users.data} initialApp={creating} onClose={() => setCreating(null)} onSaved={() => undefined} />}
    </>
  )
}
