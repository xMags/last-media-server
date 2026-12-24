import { type ReactNode, useState } from 'react'
import { type KeyApp, type Settings, type User, api } from '../api'
import * as I from '../icons'
import { Link } from '../router'
import { CopyButton, useData } from '../ui'
import { NewKeyDialog } from './Users'

function Address({ value }: { value: string }) {
  return (
    <span className="row" style={{ gap: 8, flexWrap: 'nowrap' }}>
      <span className="mono" style={{ fontSize: 12.5, minWidth: 0, overflowWrap: 'anywhere' }}>{value}</span>
      <CopyButton text={value} />
    </span>
  )
}

function AppBox({ title, steps, keyLabel, onCreate, canCreate, children }: { title: string; steps: ReactNode[]; keyLabel: string; onCreate: () => void; canCreate: boolean; children?: ReactNode }) {
  return (
    <section className="box">
      <h2>{title}</h2>
      <div className="box-body form">
        <ol className="steps">{steps.map((s, i) => <li key={i}>{s}</li>)}</ol>
        {children}
      </div>
      <div className="box-foot end">
        <button type="button" className="btn primary" onClick={onCreate} disabled={!canCreate}><I.Plus size={15} />{keyLabel}</button>
      </div>
    </section>
  )
}

export function ConnectPage() {
  const { data: settings } = useData(() => api<Settings>('/settings'))
  const users = useData(() => api<User[]>('/users'))
  const [creating, setCreating] = useState<KeyApp | null>(null)
  const here = window.location.origin
  const outside = (settings?.outsideUrl ?? '').replace(/\/+$/, '')
  const canCreate = !!users.data?.length

  return (
    <>
      <header className="page-head">
        <h1>Connect apps</h1>
        <p>Each app signs in with its own key, so you can revoke one device without touching the others. A key is shown once, when it's made.</p>
      </header>

      <section className="box">
        <h2>Server address</h2>
        <dl className="dl">
          <dt>On this network</dt>
          <dd><Address value={here} /></dd>
          <dt>From outside</dt>
          <dd>
            {outside ? <Address value={outside} /> : (
              <span className="row" style={{ gap: 10 }}><span style={{ color: 'var(--text-3)' }}>Not set</span><Link to="/outside">Set up outside access</Link></span>
            )}
          </dd>
        </dl>
      </section>

      <AppBox
        title="Halo"
        keyLabel="Create a Halo key"
        canCreate={canCreate}
        onCreate={() => setCreating('halo')}
        steps={[
          <>In Halo, choose <b>Use your own server</b> and enter <span className="mono">{outside || here}/halo</span>.</>,
          'Choose Continue, then sign in with your name and password on this server.',
          'Your libraries, add-ons, watch history and settings stay on this server for every device you sign in on.',
        ]}
      >
        <div className="muted">
          Rather not sign in? Create a Halo key instead and paste its add-on address into Halo's add-ons.
        </div>
      </AppBox>

      <AppBox
        title="Last Music Player"
        keyLabel="Create a Last Music Player key"
        canCreate={canCreate}
        onCreate={() => setCreating('lmp')}
        steps={[
          <>In the Player, choose <b>Sign in with your own server</b> and enter <span className="mono">{outside || here}/music</span>.</>,
          'Sign in with your name and password on this server.',
          'Your likes, playlists and history stay on this server for every device you sign in on.',
        ]}
      >
        <div className="muted">
          Rather not sign in? Create a key instead. In the Player's Settings choose API key as the source, then paste the same address and the key.
        </div>
        <div className="muted">
          To use this server as a playback addon, create a key and add it on the Player's Addons page with the address <span className="mono">{outside || here}/player</span>.
        </div>
      </AppBox>

      <AppBox
        title="Subsonic apps"
        keyLabel="Create a Subsonic key"
        canCreate={canCreate}
        onCreate={() => setCreating('subsonic')}
        steps={['Create a Subsonic key for the person who will use the app.', 'In the app, add a server with the server address.', "Sign in with the person's name as the username and the key as the password."]}
      >
        <div className="muted">Works with apps that speak the Subsonic or OpenSubsonic protocol. Files play as they are; nothing is converted.</div>
      </AppBox>

      {creating && users.data && <NewKeyDialog users={users.data} initialApp={creating} onClose={() => setCreating(null)} onSaved={() => undefined} />}
    </>
  )
}
