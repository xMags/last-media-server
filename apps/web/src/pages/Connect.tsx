import { useState } from 'react'
import { type Settings, type User, api } from '../api'
import * as I from '../icons'
import { Link } from '../router'
import { useData } from '../ui'
import { NewKeyDialog } from './Users'

export function ConnectPage() {
  const { data: settings } = useData(() => api<Settings>('/settings'))
  const users = useData(() => api<User[]>('/users'))
  const [creating, setCreating] = useState(false)
  const here = window.location.origin

  return (
    <>
      <header className="page-head">
        <h1>Connect apps</h1>
        <p>Each app signs in with its own key, so you can revoke one device without touching the others.</p>
      </header>

      <section className="box">
        <div className="box-head">
          <h2>Halo</h2>
          <span className="chip ok">Ready</span>
        </div>
        <div className="box-body form">
          <ol style={{ margin: 0, paddingLeft: 20, display: 'flex', flexDirection: 'column', gap: 8, color: 'var(--text-2)' }}>
            <li>Create a key for Halo. Its add-on address is shown once, when the key is made.</li>
            <li>In Halo, open add-ons and paste the address.</li>
            <li>Your libraries appear as catalogues, and your files show up as a source on matching titles.</li>
          </ol>
          <div className="row">
            <button type="button" className="btn primary" onClick={() => setCreating(true)} disabled={!users.data?.length}><I.Plus size={15} />Create a Halo key</button>
          </div>
          <dl className="dl" style={{ border: '1px solid var(--border)', borderRadius: 8 }}>
            <dt>On this network</dt>
            <dd className="mono" style={{ fontSize: 12.5 }}>{here}/addon/<span style={{ color: 'var(--text-4)' }}>&lt;key&gt;</span>/manifest.json</dd>
            <dt>From outside</dt>
            <dd>
              {settings?.outsideUrl ? (
                <span className="mono" style={{ fontSize: 12.5 }}>{settings.outsideUrl.replace(/\/+$/, '')}/addon/<span style={{ color: 'var(--text-4)' }}>&lt;key&gt;</span>/manifest.json</span>
              ) : (
                <span className="row" style={{ gap: 10 }}><span style={{ color: 'var(--text-3)' }}>Set an outside address first</span><Link to="/settings">Settings</Link></span>
              )}
            </dd>
          </dl>
          <div className="muted">When signed in to a Halo account, Halo can only add addresses reachable from the internet. Without an account, an address on your home network works.</div>
        </div>
      </section>

      <section className="box">
        <div className="box-head">
          <h2>Last Music Player</h2>
          <span className="chip">Coming next</span>
        </div>
        <div className="box-body muted">Music libraries and the Last Music Player connection arrive in the next version.</div>
      </section>

      <section className="box">
        <div className="box-head">
          <h2>Subsonic apps</h2>
          <span className="chip">Planned</span>
        </div>
        <div className="box-body muted">Connections for Subsonic-compatible music apps come after music support.</div>
      </section>

      {creating && users.data && <NewKeyDialog users={users.data} initialApp="halo" onClose={() => setCreating(false)} onSaved={() => undefined} />}
    </>
  )
}
