import { useState } from 'react'
import { type AccessKey, type KeyApp, type MyPage, api, errorText } from '../api'
import { APP_LABEL, formatDay, formatWhen } from '../format'
import * as I from '../icons'
import { KeyDetails, Secret } from '../keyDetails'
import { Confirm, Dialog, Field, useData } from '../ui'
import { PasswordBox } from './Settings'

function NewMyKeyDialog({ page, onClose, onSaved }: { page: MyPage; onClose: () => void; onSaved: () => void }) {
  const [app, setApp] = useState<KeyApp>('halo')
  const [label, setLabel] = useState('')
  const [created, setCreated] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const submit = async () => {
    setBusy(true)
    try {
      const res = await api<AccessKey & { key: string }>('/me/keys', { body: { app, label: label.trim() || APP_LABEL[app] } })
      setCreated(res.key)
      onSaved()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  if (created) {
    return (
      <Dialog title="Key created" onClose={onClose} footer={<button type="button" className="btn primary" onClick={onClose}>Done</button>}>
        <KeyDetails keyValue={created} app={app} username={page.name} outsideUrl={page.outsideUrl} />
      </Dialog>
    )
  }

  return (
    <Dialog
      title="New key"
      onClose={onClose}
      busy={busy}
      footer={<>
        <button type="button" className="btn" onClick={onClose} disabled={busy}>Cancel</button>
        <button type="button" className="btn primary" disabled={busy} onClick={submit}>Create key</button>
      </>}
    >
      <div className="form">
        <Field label="App">
          <select className="select" value={app} onChange={(e) => setApp(e.target.value as KeyApp)}>
            {(Object.keys(APP_LABEL) as KeyApp[]).map((a) => <option key={a} value={a}>{APP_LABEL[a]}</option>)}
          </select>
        </Field>
        <Field label="Label" hint="So you can tell keys apart, e.g. Phone or Living room TV.">
          <input className="input" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={64} placeholder={APP_LABEL[app]} />
        </Field>
        {error && <div className="notice error" role="alert">{error}</div>}
      </div>
    </Dialog>
  )
}

/** A member's whole console: their own keys and how to use them. */
export function MinePage({ onSignOut }: { onSignOut: () => void }) {
  const { data, error, reload } = useData(() => api<MyPage>('/me'))
  const [creating, setCreating] = useState(false)
  const [revoking, setRevoking] = useState<AccessKey | null>(null)

  const signOut = async () => {
    await api('/auth/logout', { method: 'POST' }).catch(() => undefined)
    onSignOut()
  }

  const atLimit = !!data && data.keys.length >= data.keyLimit

  return (
    <div className="member">
      <header className="member-bar">
        <span className="nav-brand" style={{ padding: 0 }}><I.Logo />{data?.serverName ?? 'Last Media Server'}</span>
        <span className="row" style={{ gap: 10, marginLeft: 'auto', flexWrap: 'nowrap' }}>
          <span className="avatar"><I.User size={16} /></span>
          <span style={{ fontWeight: 600 }}>{data?.name}</span>
          <button type="button" className="link-btn danger" onClick={signOut}>Sign out</button>
        </span>
      </header>
      <main className="page narrow">
        <header className="page-head">
          <h1>Your apps</h1>
          <button type="button" className="btn primary" onClick={() => setCreating(true)} disabled={!data || atLimit}><I.Plus size={15} />New key</button>
          <p>Make a key for each app or device you use with this server. A key is shown once, when it's made. Revoke one to cut off that device.</p>
        </header>
        {error && <div className="notice error">{error}</div>}

        {data && (
          <>
            <section className="box">
              <h2>Server address</h2>
              <dl className="dl">
                {data.outsideUrl && <><dt>From anywhere</dt><dd><Secret value={data.outsideUrl.replace(/\/+$/, '')} /></dd></>}
                <dt>{data.outsideUrl ? 'At home' : 'Address'}</dt>
                <dd><Secret value={window.location.origin} /></dd>
              </dl>
            </section>

            <section className="box">
              <h2>Your keys</h2>
              {data.keys.length === 0 ? (
                <div className="empty">No keys yet. Make one for the first app you want to use.</div>
              ) : (
                <div className="table-wrap">
                  <table className="t" style={{ minWidth: 600 }}>
                    <thead><tr><th scope="col" style={{ width: '30%' }}>Label</th><th scope="col">App</th><th scope="col">Key</th><th scope="col">Created</th><th scope="col">Last used</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
                    <tbody>
                      {data.keys.map((k) => (
                        <tr key={k.id}>
                          <th scope="row">{k.label}</th>
                          <td>{APP_LABEL[k.app]}</td>
                          <td className="num">lms_••••{k.last4}</td>
                          <td>{formatDay(k.createdAt)}</td>
                          <td>{formatWhen(k.lastUsedAt)}</td>
                          <td className="actions"><button type="button" className="link-btn danger" onClick={() => setRevoking(k)}>Revoke</button></td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              {atLimit && <div className="box-foot muted">You've reached {data.keyLimit} keys. Revoke one you no longer use to make another.</div>}
            </section>

            <section className="box">
              <h2>Using a key</h2>
              <div className="box-body">
                <ol className="steps">
                  <li><b>Halo:</b> choose Use your own server, enter the server address, then sign in with your name <span className="mono">{data.name}</span> and your password. No key needed.</li>
                  <li><b>Last Music Player:</b> choose Sign in with your own server, enter the server address followed by <span className="mono">/music</span>, then sign in with your name <span className="mono">{data.name}</span> and your password. No key needed.</li>
                  <li><b>Subsonic apps:</b> add a server with the address, your name <span className="mono">{data.name}</span> as the username, and the key as the password.</li>
                </ol>
              </div>
            </section>

            <PasswordBox />
          </>
        )}
      </main>

      {creating && data && <NewMyKeyDialog page={data} onClose={() => setCreating(false)} onSaved={reload} />}
      {revoking && (
        <Confirm title="Revoke key" text={<>Revoke <b>{revoking.label}</b>? The app using it stops working straight away.</>} action="Revoke key"
          onConfirm={async () => { await api(`/me/keys/${revoking.id}`, { method: 'DELETE' }); void reload() }} onClose={() => setRevoking(null)} />
      )}
    </div>
  )
}
