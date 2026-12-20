import { type FormEvent, useState } from 'react'
import { type LinkedService, api, errorText } from '../api'
import { formatWhen } from '../format'
import * as I from '../icons'
import { Confirm, Dialog, Field, useData } from '../ui'

const KIND_LABEL: Record<LinkedService['kind'], string> = { addon: 'Video add-on', provider: 'Music provider' }

const STATUS: Record<LinkedService['status'], { label: string; chip: string }> = {
  online: { label: 'Online', chip: 'ok' },
  error: { label: 'Not responding', chip: 'bad' },
  paused: { label: 'Paused', chip: '' },
  unknown: { label: 'Not checked', chip: '' },
}

function LinkDialog({ onClose, onSaved }: { onClose: () => void; onSaved: () => void }) {
  const [url, setUrl] = useState('')
  const [token, setToken] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const submit = async (e?: FormEvent) => {
    e?.preventDefault()
    setBusy(true)
    setError(null)
    try {
      await api('/links', { body: { url: url.trim(), ...(token.trim() && { token: token.trim() }) } })
      onSaved()
      onClose()
    } catch (err) {
      setError(errorText(err))
      setBusy(false)
    }
  }

  return (
    <Dialog
      title="Link a service"
      onClose={onClose}
      footer={<>
        <button type="button" className="btn" onClick={onClose}>Cancel</button>
        <button type="button" className="btn primary" disabled={busy || !url.trim()} onClick={() => submit()}>{busy ? 'Checking…' : 'Link service'}</button>
      </>}
    >
      <form className="form" onSubmit={submit}>
        <Field label="Address" hint="A video add-on's manifest address, or the address of a music provider server.">
          <input className="input mono" type="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…/manifest.json" maxLength={2048} required autoFocus />
        </Field>
        <Field label="Key" hint="Only if the service asks for one.">
          <input className="input mono" type="password" value={token} onChange={(e) => setToken(e.target.value)} maxLength={1024} autoComplete="off" />
        </Field>
        <div className="muted">
          The server checks the address before saving it. A music provider's key is stored encrypted, but apps playing its music are sent to it with that key, so anyone with a key to this server can see it.
        </div>
        {error && <div className="notice error" role="alert">{error}</div>}
      </form>
    </Dialog>
  )
}

export function LinkedPage() {
  const links = useData(() => api<LinkedService[]>('/links'))
  const [adding, setAdding] = useState(false)
  const [removing, setRemoving] = useState<LinkedService | null>(null)
  const [testing, setTesting] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const act = async (fn: () => Promise<unknown>) => {
    setError(null)
    try {
      await fn()
    } catch (err) {
      setError(errorText(err))
    }
    await links.reload()
  }

  const test = (l: LinkedService) =>
    act(async () => {
      setTesting(l.id)
      try {
        await api(`/links/${l.id}/test`, { method: 'POST' })
      } finally {
        setTesting(null)
      }
    })

  return (
    <>
      <header className="page-head">
        <h1>Linked services</h1>
        <button type="button" className="btn primary" onClick={() => setAdding(true)}><I.Plus size={15} />Link a service</button>
        <p>Results from these services appear next to your own files. They play straight from the service; nothing passes through this server.</p>
      </header>
      {(links.error || error) && <div className="notice error" role="alert">{links.error ?? error}</div>}

      <section className="box">
        {links.data && links.data.length === 0 ? (
          <div className="empty">Nothing linked yet. Link a video add-on to pass its catalogues, details, streams and subtitles on to Halo, or another music provider to add its songs to Last Music Player.</div>
        ) : (
          <div className="table-wrap">
            <table className="t" style={{ minWidth: 900 }}>
              <thead><tr>
                <th scope="col" style={{ width: '18%' }}>Name</th>
                <th scope="col" style={{ width: '13%' }}>Kind</th>
                <th scope="col" style={{ width: '31%' }}>Address</th>
                <th scope="col" style={{ width: '16%' }}>Status</th>
                <th scope="col" style={{ width: '9%' }}>Enabled</th>
                <th scope="col"><span className="sr-only">Actions</span></th>
              </tr></thead>
              <tbody>
                {links.data?.map((l) => (
                  <tr key={l.id}>
                    <th scope="row">{l.name}</th>
                    <td>{KIND_LABEL[l.kind]}</td>
                    <td className="mono" style={{ fontSize: 12, wordBreak: 'break-all' }}>{l.address}</td>
                    <td>
                      <span className={`chip ${STATUS[l.status].chip}`} title={l.lastError ?? (l.lastCheckAt ? `Answered ${formatWhen(l.lastCheckAt)}` : undefined)}>{STATUS[l.status].label}</span>
                      {l.status === 'error' && l.lastError && <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>{l.lastError}</div>}
                    </td>
                    <td>
                      <input type="checkbox" checked={l.enabled} aria-label={`${l.name} enabled`} style={{ width: 16, height: 16, accentColor: 'var(--accent)' }}
                        onChange={(e) => act(() => api(`/links/${l.id}`, { method: 'PATCH', body: { enabled: e.target.checked } }))} />
                    </td>
                    <td className="actions">
                      <button type="button" className="link-btn" disabled={testing === l.id} onClick={() => test(l)}>{testing === l.id ? 'Testing…' : 'Test'}</button>
                      <button type="button" className="link-btn danger" onClick={() => setRemoving(l)}>Remove</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {adding && <LinkDialog onClose={() => setAdding(false)} onSaved={() => void links.reload()} />}
      {removing && (
        <Confirm title="Remove service" text={<>Remove <b>{removing.name}</b>? Its results stop appearing in your apps.</>} action="Remove service"
          onConfirm={async () => { await api(`/links/${removing.id}`, { method: 'DELETE' }); await links.reload() }} onClose={() => setRemoving(null)} />
      )}
    </>
  )
}
