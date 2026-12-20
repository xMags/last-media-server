import { type FormEvent, useState } from 'react'
import { type AccessKey, type KeyApp, type Library, type Settings, type User, api, errorText } from '../api'
import { APP_LABEL, formatDay, formatWhen } from '../format'
import * as I from '../icons'
import { Confirm, CopyButton, Dialog, Field, useData } from '../ui'

function UserDialog({ user, libraries, onClose, onSaved }: { user?: User; libraries: Library[]; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(user?.name ?? '')
  const [all, setAll] = useState(user?.allLibraries ?? true)
  const [picked, setPicked] = useState<string[]>(user?.libraryIds ?? [])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const isOwner = user?.role === 'owner'

  const submit = async (e?: FormEvent) => {
    e?.preventDefault()
    setBusy(true)
    try {
      const body = isOwner ? { name } : { name, allLibraries: all, libraryIds: all ? [] : picked }
      if (user) await api(`/users/${user.id}`, { method: 'PATCH', body })
      else await api('/users', { body })
      onSaved()
      onClose()
    } catch (err) {
      setError(errorText(err))
      setBusy(false)
    }
  }

  return (
    <Dialog
      title={user ? 'Edit user' : 'Add user'}
      onClose={onClose}
      footer={<>
        <button type="button" className="btn" onClick={onClose}>Cancel</button>
        <button type="button" className="btn primary" disabled={busy || !name.trim()} onClick={() => submit()}>{user ? 'Save' : 'Add user'}</button>
      </>}
    >
      <form className="form" onSubmit={submit}>
        <Field label="Name"><input className="input" value={name} onChange={(e) => setName(e.target.value)} maxLength={64} required /></Field>
        {isOwner ? (
          <div className="muted">The owner always sees every library.</div>
        ) : (
          <div className="field">
            <span>Libraries</span>
            <label className="check"><input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} />Every library, including new ones</label>
            {!all && (
              <div className="folder-list" style={{ paddingLeft: 26 }}>
                {libraries.length === 0 && <span className="muted">No libraries yet.</span>}
                {libraries.map((l) => (
                  <label key={l.id} className="check">
                    <input type="checkbox" checked={picked.includes(l.id)} onChange={(e) => setPicked(e.target.checked ? [...picked, l.id] : picked.filter((x) => x !== l.id))} />
                    {l.name}
                  </label>
                ))}
              </div>
            )}
          </div>
        )}
        {error && <div className="notice error" role="alert">{error}</div>}
      </form>
    </Dialog>
  )
}

export function NewKeyDialog({ users, initialApp = 'halo', onClose, onSaved }: { users: User[]; initialApp?: KeyApp; onClose: () => void; onSaved: () => void }) {
  const [userId, setUserId] = useState(users[0]?.id ?? '')
  const [app, setApp] = useState<KeyApp>(initialApp)
  const { data: settings } = useData(() => api<Settings>('/settings'))
  const [label, setLabel] = useState('')
  const [created, setCreated] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const submit = async () => {
    setBusy(true)
    try {
      const res = await api<AccessKey & { key: string }>('/keys', { body: { userId, app, label: label.trim() || APP_LABEL[app] } })
      setCreated(res.key)
      onSaved()
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  if (created) {
    const addon = (origin: string) => `${origin.replace(/\/+$/, '')}/addon/${created}/manifest.json`
    return (
      <Dialog title="Key created" onClose={onClose} footer={<button type="button" className="btn primary" onClick={onClose}>Done</button>}>
        <div className="form">
          <div>Copy it now. The server keeps only a fingerprint, so this is the only time it's shown.</div>
          <div className="secret"><span>{created}</span><CopyButton text={created} /></div>
          {(app === 'halo' || app === 'any') && (
            <>
              <Field label="Halo add-on address" hint="Paste it into Halo's add-ons. Works on this network.">
                <div className="secret"><span>{addon(window.location.origin)}</span><CopyButton text={addon(window.location.origin)} /></div>
              </Field>
              {settings?.outsideUrl && (
                <Field label="From outside your home">
                  <div className="secret"><span>{addon(settings.outsideUrl)}</span><CopyButton text={addon(settings.outsideUrl)} /></div>
                </Field>
              )}
            </>
          )}
          {app === 'lmp' && (
            <Field label="Provider address" hint="In Last Music Player's Settings, choose API key, then paste this as the Provider URL and the key as the API key.">
              <div className="secret"><span>{settings?.outsideUrl || window.location.origin}</span><CopyButton text={settings?.outsideUrl || window.location.origin} /></div>
            </Field>
          )}
          {app === 'subsonic' && (
            <>
              <Field label="Server">
                <div className="secret"><span>{settings?.outsideUrl || window.location.origin}</span><CopyButton text={settings?.outsideUrl || window.location.origin} /></div>
              </Field>
              <Field label="Username" hint="Sign in to the app with this name and the key as the password.">
                <div className="secret"><span>{users.find((u) => u.id === userId)?.name}</span><CopyButton text={users.find((u) => u.id === userId)?.name ?? ''} /></div>
              </Field>
            </>
          )}
        </div>
      </Dialog>
    )
  }

  return (
    <Dialog
      title="New key"
      onClose={onClose}
      footer={<>
        <button type="button" className="btn" onClick={onClose}>Cancel</button>
        <button type="button" className="btn primary" disabled={busy || !userId} onClick={submit}>Create key</button>
      </>}
    >
      <div className="form">
        <Field label="For">
          <select className="select" value={userId} onChange={(e) => setUserId(e.target.value)}>
            {users.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
          </select>
        </Field>
        <Field label="App">
          <select className="select" value={app} onChange={(e) => setApp(e.target.value as KeyApp)}>
            {(Object.keys(APP_LABEL) as KeyApp[]).map((a) => <option key={a} value={a}>{APP_LABEL[a]}</option>)}
          </select>
        </Field>
        <Field label="Label" hint="So you can tell keys apart, e.g. Living room TV.">
          <input className="input" value={label} onChange={(e) => setLabel(e.target.value)} maxLength={64} placeholder={APP_LABEL[app]} />
        </Field>
        {error && <div className="notice error" role="alert">{error}</div>}
      </div>
    </Dialog>
  )
}

export function UsersPage() {
  const users = useData(() => api<User[]>('/users'))
  const keys = useData(() => api<AccessKey[]>('/keys'))
  const libs = useData(() => api<Library[]>('/libraries'))
  const [editing, setEditing] = useState<User | 'new' | null>(null)
  const [removing, setRemoving] = useState<User | null>(null)
  const [newKey, setNewKey] = useState(false)
  const [revoking, setRevoking] = useState<AccessKey | null>(null)
  const reloadAll = () => { void users.reload(); void keys.reload() }
  const libName = (id: string) => libs.data?.find((l) => l.id === id)?.name

  return (
    <>
      <header className="page-head">
        <h1>Users and keys</h1>
        <button type="button" className="btn" onClick={() => setEditing('new')}><I.Plus size={15} />Add user</button>
        <button type="button" className="btn primary" onClick={() => setNewKey(true)} disabled={!users.data?.length}><I.Plus size={15} />New key</button>
      </header>
      {(users.error || keys.error) && <div className="notice error">{users.error ?? keys.error}</div>}

      <section className="box">
        <h2>Users</h2>
        <div className="table-wrap">
          <table className="t" style={{ minWidth: 680 }}>
            <thead><tr><th scope="col" style={{ width: '26%' }}>Name</th><th scope="col">Libraries</th><th scope="col">Keys</th><th scope="col">Last active</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
            <tbody>
              {users.data?.map((u) => (
                <tr key={u.id}>
                  <th scope="row">{u.name} {u.role === 'owner' && <span className="chip accent" style={{ marginLeft: 6 }}>Owner</span>}</th>
                  <td>{u.allLibraries ? 'All' : u.libraryIds.map(libName).filter(Boolean).join(' · ') || <span className="muted">None</span>}</td>
                  <td className="num">{u.keyCount}</td>
                  <td>{formatDay(u.lastActiveAt)}</td>
                  <td className="actions">
                    <button type="button" className="link-btn" onClick={() => setEditing(u)}>Edit</button>
                    {u.role !== 'owner' && <button type="button" className="link-btn danger" onClick={() => setRemoving(u)}>Remove</button>}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="box">
        <h2>Keys</h2>
        {keys.data && keys.data.length === 0 ? (
          <div className="empty">No keys yet. Create one for each app or device that should reach this server.</div>
        ) : (
          <div className="table-wrap">
            <table className="t" style={{ minWidth: 760 }}>
              <thead><tr><th scope="col" style={{ width: '24%' }}>Label</th><th scope="col">User</th><th scope="col">App</th><th scope="col">Key</th><th scope="col">Created</th><th scope="col">Last used</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
              <tbody>
                {keys.data?.map((k) => (
                  <tr key={k.id}>
                    <th scope="row">{k.label}</th>
                    <td>{k.user.name}</td>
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
      </section>

      {editing && <UserDialog user={editing === 'new' ? undefined : editing} libraries={libs.data ?? []} onClose={() => setEditing(null)} onSaved={reloadAll} />}
      {newKey && users.data && <NewKeyDialog users={users.data} onClose={() => setNewKey(false)} onSaved={reloadAll} />}
      {removing && (
        <Confirm title="Remove user" text={<>Remove <b>{removing.name}</b>? Their keys stop working straight away.</>} action="Remove user"
          onConfirm={async () => { await api(`/users/${removing.id}`, { method: 'DELETE' }); reloadAll() }} onClose={() => setRemoving(null)} />
      )}
      {revoking && (
        <Confirm title="Revoke key" text={<>Revoke <b>{revoking.label}</b>? Apps using it, and any links it handed out, stop working straight away.</>} action="Revoke key"
          onConfirm={async () => { await api(`/keys/${revoking.id}`, { method: 'DELETE' }); reloadAll() }} onClose={() => setRevoking(null)} />
      )}
    </>
  )
}
