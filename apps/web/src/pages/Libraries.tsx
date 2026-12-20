import { type FormEvent, useState } from 'react'
import { type Library, api, errorText } from '../api'
import { KIND_LABEL, formatBytes, formatCount, formatWhen } from '../format'
import * as I from '../icons'
import { Confirm, Dialog, Field, FolderPicker, useData } from '../ui'
import { ScanBar } from './Overview'

function ScanState({ lib }: { lib: Library }) {
  if (lib.scan === 'queued') return <span className="chip">Waiting</span>
  if (lib.scan) {
    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 120 }}>
        <span className="chip accent" style={{ alignSelf: 'flex-start' }}>{lib.scan.phase === 'metadata' ? 'Fetching details' : 'Scanning'}</span>
        <ScanBar done={lib.scan.done} total={lib.scan.total} />
      </div>
    )
  }
  if (lib.lastScanError) return <span className="chip bad" title={lib.lastScanError}>Problem</span>
  if (!lib.lastScanAt) return <span className="chip">Not scanned</span>
  return <span className="chip ok">Ready</span>
}

function LibraryDialog({ lib, onClose, onSaved }: { lib?: Library; onClose: () => void; onSaved: () => void }) {
  const [name, setName] = useState(lib?.name ?? '')
  const [kind, setKind] = useState<Library['kind']>(lib?.kind ?? 'movies')
  const [folders, setFolders] = useState<string[]>(lib?.folders ?? [])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const submit = async (e?: FormEvent) => {
    e?.preventDefault()
    if (!folders.length) return setError('Add at least one folder.')
    setBusy(true)
    try {
      if (lib) await api(`/libraries/${lib.id}`, { method: 'PATCH', body: { name, folders } })
      else await api('/libraries', { body: { name, kind, folders } })
      onSaved()
      onClose()
    } catch (err) {
      setError(errorText(err))
      setBusy(false)
    }
  }

  return (
    <Dialog
      title={lib ? 'Edit library' : 'Add library'}
      onClose={onClose}
      wide
      footer={<>
        <button type="button" className="btn" onClick={onClose}>Cancel</button>
        <button type="button" className="btn primary" disabled={busy || !name.trim()} onClick={() => submit()}>{lib ? 'Save' : 'Add and scan'}</button>
      </>}
    >
      <form className="form" onSubmit={submit}>
        <Field label="Name">
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} maxLength={64} placeholder="Films" required />
        </Field>
        {!lib && (
          <div className="field">
            <span>Type</span>
            <div className="segmented" role="group" aria-label="Library type">
              {/* Music joins this list when music scanning lands. */}
              {(['movies', 'shows'] as const).map((k) => (
                <button key={k} type="button" aria-pressed={kind === k} onClick={() => setKind(k)}>{KIND_LABEL[k]}</button>
              ))}
            </div>
          </div>
        )}
        <div className="field">
          <span>Folders</span>
          <FolderPicker value={folders} onChange={setFolders} />
        </div>
        {error && <div className="notice error" role="alert">{error}</div>}
      </form>
    </Dialog>
  )
}

export function LibrariesPage() {
  const { data, error, reload } = useData(() => api<Library[]>('/libraries'), [], 2500)
  const [editing, setEditing] = useState<Library | 'new' | null>(null)
  const [removing, setRemoving] = useState<Library | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  const act = async (fn: () => Promise<unknown>) => {
    setActionError(null)
    try {
      await fn()
      void reload()
    } catch (err) {
      setActionError(errorText(err))
    }
  }

  return (
    <>
      <header className="page-head">
        <h1>Libraries</h1>
        <button type="button" className="btn primary" onClick={() => setEditing('new')}><I.Plus size={15} />Add library</button>
      </header>
      {(error || actionError) && <div className="notice error">{actionError ?? error}</div>}

      <section className="box">
        {data && data.length === 0 ? (
          <div className="empty">
            No libraries yet. Add one to pick folders from the server's media folder.
          </div>
        ) : (
          <div className="table-wrap">
            <table className="t" style={{ minWidth: 820 }}>
              <thead><tr>
                <th scope="col" style={{ width: '24%' }}>Library</th>
                <th scope="col">Folders</th>
                <th scope="col">Items</th>
                <th scope="col">Size</th>
                <th scope="col">Status</th>
                <th scope="col">Last scan</th>
                <th scope="col"><span className="sr-only">Actions</span></th>
              </tr></thead>
              <tbody>
                {data?.map((lib) => (
                  <tr key={lib.id}>
                    <th scope="row">
                      <div>{lib.name}</div>
                      <div className="muted" style={{ fontSize: 12, fontWeight: 400 }}>{KIND_LABEL[lib.kind]}</div>
                    </th>
                    <td>{lib.folders.map((f) => <div key={f} className="path">{f}</div>)}</td>
                    <td className="num">
                      {formatCount(lib.titles)} {lib.kind === 'shows' ? 'shows' : 'titles'}
                      <div className="muted">{formatCount(lib.files)} files</div>
                    </td>
                    <td className="num">{formatBytes(lib.bytes)}</td>
                    <td>
                      <ScanState lib={lib} />
                      {lib.lastScanError && !lib.scan && <div className="muted" style={{ fontSize: 12, marginTop: 4 }}>{lib.lastScanError}</div>}
                      {lib.unmatched > 0 && !lib.scan && <div style={{ fontSize: 12, marginTop: 4, color: 'var(--warn-ink)' }}>{lib.unmatched} need attention</div>}
                    </td>
                    <td>{formatWhen(lib.lastScanAt)}</td>
                    <td className="actions">
                      {lib.scan ? (
                        <button type="button" className="link-btn danger" onClick={() => act(() => api(`/libraries/${lib.id}/scan`, { method: 'DELETE' }))}>Stop scan</button>
                      ) : (
                        <button type="button" className="link-btn" onClick={() => act(() => api(`/libraries/${lib.id}/scan`, { method: 'POST' }))}>Scan</button>
                      )}
                      <button type="button" className="link-btn" onClick={() => setEditing(lib)}>Edit</button>
                      <button type="button" className="link-btn danger" onClick={() => setRemoving(lib)}>Remove</button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>

      {editing && <LibraryDialog lib={editing === 'new' ? undefined : editing} onClose={() => setEditing(null)} onSaved={reload} />}
      {removing && (
        <Confirm
          title="Remove library"
          text={<>Remove <b>{removing.name}</b> from the server? Apps stop seeing it. The files in its folders are not touched.</>}
          action="Remove library"
          onConfirm={async () => { await api(`/libraries/${removing.id}`, { method: 'DELETE' }); void reload() }}
          onClose={() => setRemoving(null)}
        />
      )}
    </>
  )
}
