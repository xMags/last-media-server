import { type FormEvent, useState } from 'react'
import { type AttentionItem, type MetaCandidate, api, errorText } from '../api'
import { baseName } from '../format'
import * as I from '../icons'
import { Dialog, Field, useData } from '../ui'

function FixDialog({ item, onClose, onSaved }: { item: AttentionItem; onClose: () => void; onSaved: () => void }) {
  const isShow = item.library.kind === 'shows'
  const [q, setQ] = useState(item.guess?.name ?? baseName(item.path).replace(/\.[^.]+$/, '').replace(/[._]+/g, ' '))
  const [results, setResults] = useState<MetaCandidate[] | null>(null)
  const [picked, setPicked] = useState<string>('')
  const [season, setSeason] = useState(String(item.guess?.season ?? 1))
  const [episode, setEpisode] = useState(item.guess?.episode !== null && item.guess?.episode !== undefined ? String(item.guess.episode) : '')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)

  const search = async (e?: FormEvent) => {
    e?.preventDefault()
    setError(null)
    const text = q.trim()
    // An IMDb id pasted straight in skips the search.
    if (/^tt\d{5,10}$/.test(text)) {
      setPicked(text)
      setResults([])
      return
    }
    try {
      setResults(await api<MetaCandidate[]>(`/metadata/search?type=${isShow ? 'show' : 'movie'}&q=${encodeURIComponent(text)}`))
    } catch (err) {
      setError(errorText(err))
    }
  }

  const save = async () => {
    if (!picked) return setError('Pick a result first.')
    const body: Record<string, unknown> = { imdbId: picked }
    if (isShow) {
      const s = Number(season)
      const ep = Number(episode)
      if (!Number.isInteger(s) || s < 0 || !Number.isInteger(ep) || ep < 0 || episode === '') return setError('Enter the season and episode numbers.')
      body.season = s
      body.episode = ep
    }
    setBusy(true)
    try {
      await api(`/attention/${item.id}/match`, { body })
      onSaved()
      onClose()
    } catch (err) {
      setError(errorText(err))
      setBusy(false)
    }
  }

  return (
    <Dialog
      title="Fix match"
      onClose={onClose}
      busy={busy}
      wide
      footer={<>
        <button type="button" className="btn" onClick={onClose} disabled={busy}>Cancel</button>
        <button type="button" className="btn primary" disabled={busy || !picked} onClick={save}>Save match</button>
      </>}
    >
      <div className="form">
        <div className="path">{item.path}</div>
        <form className="row" onSubmit={search} style={{ flexWrap: 'nowrap' }}>
          <input className="input" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Title, or an IMDb id like tt1254207" aria-label="Search the catalogue" />
          <button type="submit" className="btn"><I.Search size={15} />Search</button>
        </form>
        {results && results.length === 0 && !picked && <div className="muted">No results. Try a shorter title, or paste the IMDb id.</div>}
        {picked && results?.length === 0 && <div className="notice ok">Using <span className="mono">{picked}</span>.</div>}
        {results && results.length > 0 && (
          <div className="picker"><div className="picker-list" style={{ maxHeight: 260 }}>
            {results.map((r) => (
              <button key={r.imdbId} type="button" className="picker-item" aria-pressed={picked === r.imdbId} onClick={() => setPicked(r.imdbId)} style={picked === r.imdbId ? { background: 'var(--accent-tint)', color: 'var(--text-1)' } : undefined}>
                {r.poster ? <img src={r.poster} alt="" width={28} height={42} style={{ objectFit: 'cover', borderRadius: 3, flex: 'none' }} referrerPolicy="no-referrer" /> : <span style={{ width: 28, height: 42, borderRadius: 3, background: 'var(--track)', flex: 'none' }} />}
                <span style={{ flex: 1 }}>{r.name}{r.year ? ` (${r.year})` : ''}</span>
                <span className="mono muted" style={{ fontSize: 12 }}>{r.imdbId}</span>
              </button>
            ))}
          </div></div>
        )}
        {isShow && (
          <div className="row" style={{ flexWrap: 'nowrap' }}>
            <Field label="Season"><input className="input mono" inputMode="numeric" value={season} onChange={(e) => setSeason(e.target.value)} /></Field>
            <Field label="Episode"><input className="input mono" inputMode="numeric" value={episode} onChange={(e) => setEpisode(e.target.value)} /></Field>
          </div>
        )}
        {error && <div className="notice error" role="alert">{error}</div>}
      </div>
    </Dialog>
  )
}

export function AttentionPage() {
  const [view, setView] = useState<'open' | 'ignored'>('open')
  const loaded = useData(async () => ({ view, items: await api<AttentionItem[]>(`/attention${view === 'ignored' ? '?status=ignored' : ''}`) }), [view])
  const { error, reload } = loaded
  // Rows belong to the list they were fetched for: after switching, the old list isn't shown with the new list's buttons.
  const data = loaded.data?.view === view ? loaded.data.items : null
  const [fixing, setFixing] = useState<AttentionItem | null>(null)
  const [actionError, setActionError] = useState<string | null>(null)

  const act = async (path: string) => {
    setActionError(null)
    try {
      await api(path, { method: 'POST' })
      void reload()
    } catch (err) {
      setActionError(errorText(err))
    }
  }

  return (
    <>
      <header className="page-head">
        <h1>Needs attention</h1>
        <div className="segmented" role="group" aria-label="Show">
          <button type="button" aria-pressed={view === 'open'} onClick={() => setView('open')}>To fix</button>
          <button type="button" aria-pressed={view === 'ignored'} onClick={() => setView('ignored')}>Ignored</button>
        </div>
        <p>Files the server couldn't identify. Fix a match to give them the right name, poster and details.</p>
      </header>
      {(error || actionError) && <div className="notice error">{actionError ?? error}</div>}
      <section className="box">
        {data && data.length === 0 ? (
          <div className="empty">{view === 'open' ? 'Nothing to fix.' : 'No ignored files.'}</div>
        ) : (
          <div className="table-wrap">
            <table className="t" style={{ minWidth: 760 }}>
              <thead><tr><th scope="col" style={{ width: '46%' }}>File</th><th scope="col">Library</th><th scope="col">Problem</th><th scope="col"><span className="sr-only">Actions</span></th></tr></thead>
              <tbody>
                {data?.map((item) => (
                  <tr key={item.id}>
                    <th scope="row">
                      <div>{baseName(item.path)}</div>
                      <div className="path">{item.path}</div>
                    </th>
                    <td>{item.library.name}</td>
                    <td>{item.problem ? <span className="chip warn">{item.problem}</span> : <span className="muted">·</span>}</td>
                    <td className="actions">
                      {view === 'open' ? (
                        <>
                          <button type="button" className="link-btn" onClick={() => setFixing(item)}>Fix match</button>
                          <button type="button" className="link-btn" onClick={() => act(`/attention/${item.id}/ignore`)}>Ignore</button>
                        </>
                      ) : (
                        <button type="button" className="link-btn" onClick={() => act(`/attention/${item.id}/unignore`)}>Stop ignoring</button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
      {fixing && <FixDialog item={fixing} onClose={() => setFixing(null)} onSaved={reload} />}
    </>
  )
}
