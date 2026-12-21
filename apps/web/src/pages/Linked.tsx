import { type FormEvent, useEffect, useState } from 'react'
import { type LinkedService, type LinkedServiceDetail, api, errorText } from '../api'
import { formatWhen } from '../format'
import * as I from '../icons'
import { Link, navigate } from '../router'
import { Confirm, Dialog, Field, Setting, useData } from '../ui'

const STATUS: Record<LinkedService['status'], { label: string; chip: string }> = {
  online: { label: 'Online', chip: 'ok' },
  error: { label: 'Not responding', chip: 'bad' },
  paused: { label: 'Off', chip: '' },
  unknown: { label: 'Not checked', chip: '' },
}

/** What an add-on's resources and types are called in the console. */
const OFFERS: Record<string, string> = { catalog: 'Catalogs', meta: 'Details', stream: 'Streams', subtitles: 'Subtitles' }
const TYPES: Record<string, string> = { movie: 'Films', series: 'Series', channel: 'Channels', tv: 'Live TV' }

const offers = (l: LinkedService) => (l.addon?.resources ?? []).map((r) => OFFERS[r]).filter(Boolean)
const typeNames = (types: string[]) => types.map((t) => TYPES[t] ?? t)

function StatusChip({ link }: { link: LinkedService }) {
  const s = STATUS[link.status]
  return <span className={`chip ${s.chip}`}>{s.label}</span>
}

/** The add-on's own logo, or its first letter when it has none or the image fails. */
function Logo({ link, size }: { link: LinkedService; size: number }) {
  const [failed, setFailed] = useState(false)
  const src = link.addon?.logo
  const style = { width: size, height: size, fontSize: Math.round(size * 0.42) }
  if (src && !failed) {
    return <img className="svc-logo" src={src} alt="" style={style} referrerPolicy="no-referrer" loading="lazy" onError={() => setFailed(true)} />
  }
  return (
    <span className="svc-logo svc-logo-empty" style={style} aria-hidden="true">
      {link.kind === 'provider' ? <I.Share size={Math.round(size * 0.45)} /> : (link.name.trim()[0] ?? '?').toUpperCase()}
    </span>
  )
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

function ServiceCard({ link, first, last, onToggle, onMove }: { link: LinkedService; first: boolean; last: boolean; onToggle: (on: boolean) => void; onMove: (by: -1 | 1) => void }) {
  const what = link.kind === 'addon' ? offers(link) : ['Music']
  const catalogs = link.addon?.catalogs.length ?? 0
  return (
    <article className={`svc-card${link.enabled ? '' : ' off'}`}>
      <div className="svc-card-top">
        <Logo link={link} size={44} />
        <div className="svc-card-title">
          <Link to={`/linked/${link.id}`} className="svc-name">{link.name}</Link>
          <span className="svc-offers">{what.join(' · ') || 'Not read yet'}</span>
          {link.addon?.version && <span className="svc-meta">v{link.addon.version}</span>}
        </div>
        <input type="checkbox" role="switch" className="switch" checked={link.enabled} aria-label={`Use ${link.name}`} onChange={(e) => onToggle(e.target.checked)} />
      </div>
      <div className="svc-card-foot">
        <StatusChip link={link} />
        {link.kind === 'addon' && catalogs > 0 && <span className="svc-note">{link.hideCatalogs ? 'Off Home' : `${catalogs} ${catalogs === 1 ? 'catalog' : 'catalogs'}`}</span>}
        <span className="svc-order">
          <button type="button" className="icon-btn" disabled={first} aria-label={`Move ${link.name} up`} title="Move up" onClick={() => onMove(-1)}><I.Up size={16} /></button>
          <button type="button" className="icon-btn" disabled={last} aria-label={`Move ${link.name} down`} title="Move down" onClick={() => onMove(1)}><I.Down size={16} /></button>
        </span>
      </div>
    </article>
  )
}

export function LinkedPage() {
  const links = useData(() => api<LinkedService[]>('/links'))
  const [list, setList] = useState<LinkedService[] | null>(null)
  const [adding, setAdding] = useState(false)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => setList(links.data), [links.data])

  const act = async (fn: () => Promise<unknown>) => {
    setError(null)
    try {
      await fn()
    } catch (err) {
      setError(errorText(err))
    }
    await links.reload()
  }

  const move = (group: LinkedService[], link: LinkedService, by: -1 | 1) => {
    const ids = group.map((l) => l.id)
    const at = ids.indexOf(link.id)
    const to = at + by
    if (to < 0 || to >= ids.length) return
    ;[ids[at], ids[to]] = [ids[to]!, ids[at]!]
    // Shown at once; the server's answer confirms it, or the reload puts it back.
    setList((current) => current && [...current.filter((l) => l.kind !== link.kind), ...ids.map((id) => group.find((l) => l.id === id)!)])
    void act(() => api('/links/order', { method: 'PUT', body: { ids } }))
  }

  const groups: Array<{ kind: LinkedService['kind']; title: string; hint: string }> = [
    { kind: 'addon', title: 'Video add-ons', hint: 'Asked in this order. Their catalogues appear as rows in Halo in the same order.' },
    { kind: 'provider', title: 'Music providers', hint: 'Their songs appear in Last Music Player next to yours.' },
  ]

  return (
    <>
      <header className="page-head">
        <h1>Linked services</h1>
        <button type="button" className="btn primary" onClick={() => setAdding(true)}><I.Plus size={15} />Link a service</button>
        <p>Results from these services appear next to your own files. They play straight from the service; nothing passes through this server.</p>
      </header>
      {(links.error || error) && <div className="notice error" role="alert">{links.error ?? error}</div>}

      {list && list.length === 0 && (
        <section className="box"><div className="empty">Nothing linked yet. Link a video add-on to pass its catalogues, details, streams and subtitles on to Halo, or another music provider to add its songs to Last Music Player.</div></section>
      )}

      {list && groups.map(({ kind, title, hint }) => {
        const group = list.filter((l) => l.kind === kind)
        if (group.length === 0) return null
        return (
          <section key={kind} className="svc-group" aria-label={title}>
            <div className="svc-group-head">
              <h2>{title}</h2>
              <span className="muted">{hint}</span>
            </div>
            <div className="svc-grid">
              {group.map((l, i) => (
                <ServiceCard key={l.id} link={l} first={i === 0} last={i === group.length - 1}
                  onToggle={(on) => act(() => api(`/links/${l.id}`, { method: 'PATCH', body: { enabled: on } }))}
                  onMove={(by) => move(group, l, by)} />
              ))}
            </div>
          </section>
        )
      })}

      {adding && <LinkDialog onClose={() => setAdding(false)} onSaved={() => void links.reload()} />}
    </>
  )
}

/** Changes the address (add-ons, after changing their settings) or the key (music providers). The server checks it first. */
function ChangeDialog({ link, onClose, onSaved }: { link: LinkedServiceDetail; onClose: () => void; onSaved: () => void }) {
  const addon = link.kind === 'addon'
  const [url, setUrl] = useState('')
  const [token, setToken] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const ready = addon ? url.trim() !== '' : url.trim() !== '' || token.trim() !== ''

  const submit = async (e?: FormEvent) => {
    e?.preventDefault()
    if (!ready) return
    setBusy(true)
    setError(null)
    try {
      await api(`/links/${link.id}`, { method: 'PATCH', body: { ...(url.trim() && { url: url.trim() }), ...(!addon && token.trim() && { token: token.trim() }) } })
      onSaved()
      onClose()
    } catch (err) {
      setError(errorText(err))
      setBusy(false)
    }
  }

  return (
    <Dialog
      title={addon ? 'Change address' : 'Change address or key'}
      onClose={onClose}
      footer={<>
        <button type="button" className="btn" onClick={onClose}>Cancel</button>
        <button type="button" className="btn primary" disabled={busy || !ready} onClick={() => submit()}>{busy ? 'Checking…' : 'Save'}</button>
      </>}
    >
      <form className="form" onSubmit={submit}>
        <Field label={addon ? 'New manifest address' : 'New address'} hint={addon ? 'Paste the link the add-on gave you after you changed its settings.' : 'Leave empty to keep the current one.'}>
          <input className="input mono" type="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder={addon ? 'https://…/manifest.json' : 'https://…'} maxLength={2048} autoFocus />
        </Field>
        {!addon && (
          <Field label="New key" hint={link.hasToken ? 'Leave empty to keep the current key.' : 'Only if the service asks for one.'}>
            <input className="input mono" type="password" value={token} onChange={(e) => setToken(e.target.value)} maxLength={1024} autoComplete="off" />
          </Field>
        )}
        {error && <div className="notice error" role="alert">{error}</div>}
      </form>
    </Dialog>
  )
}

/** Catalogue names grouped by what they list, since an add-on often has one of each name for films and for series. */
function CatalogList({ catalogs }: { catalogs: Array<{ type: string; name: string }> }) {
  const byType = new Map<string, string[]>()
  for (const c of catalogs) byType.set(c.type, [...(byType.get(c.type) ?? []), c.name])
  return (
    <div className="svc-catalogs">
      {[...byType].map(([type, names]) => (
        <div key={type}><span className="svc-catalogs-type">{TYPES[type] ?? type}</span>{names.join(' · ')}</div>
      ))}
    </div>
  )
}

function NameSetting({ link, onSaved }: { link: LinkedServiceDetail; onSaved: () => void }) {
  const [name, setName] = useState(link.name)
  const [error, setError] = useState<string | null>(null)
  useEffect(() => setName(link.name), [link.name])
  const changed = name.trim() !== '' && name.trim() !== link.name

  const save = async (e: FormEvent) => {
    e.preventDefault()
    if (!changed) return
    setError(null)
    try {
      await api(`/links/${link.id}`, { method: 'PATCH', body: { name: name.trim() } })
      onSaved()
    } catch (err) {
      setError(errorText(err))
    }
  }

  return (
    <Setting label="Name" hint={error ? <span role="alert" style={{ color: 'var(--danger)' }}>{error}</span> : 'Shown on its streams in apps.'} htmlFor="svc-name">
      <form className="row" style={{ gap: 8, flexWrap: 'nowrap', width: '100%' }} onSubmit={save}>
        <input id="svc-name" className="input" style={{ flex: 1, minWidth: 0 }} value={name} onChange={(e) => setName(e.target.value)} maxLength={64} required />
        <button type="submit" className="btn" disabled={!changed}>Save</button>
      </form>
    </Setting>
  )
}

export function LinkedDetailPage({ id }: { id: string }) {
  const { data: link, error, reload } = useData(() => api<LinkedServiceDetail>(`/links/${id}`), [id])
  const [actionError, setActionError] = useState<string | null>(null)
  const [changing, setChanging] = useState(false)
  const [removing, setRemoving] = useState(false)
  const [testing, setTesting] = useState(false)

  const patch = async (body: Record<string, unknown>) => {
    setActionError(null)
    try {
      await api(`/links/${id}`, { method: 'PATCH', body })
    } catch (err) {
      setActionError(errorText(err))
    }
    await reload()
  }

  const test = async () => {
    setTesting(true)
    setActionError(null)
    try {
      await api(`/links/${id}/test`, { method: 'POST' })
    } catch (err) {
      setActionError(errorText(err))
    } finally {
      setTesting(false)
    }
    await reload()
  }

  const back = <Link to="/linked" className="back-link"><I.Back size={15} />Linked services</Link>

  if (error) return <>{back}<div className="notice error" role="alert">{error}</div></>
  if (!link) return back

  const addon = link.kind === 'addon'
  const facts = link.addon
  const catalogs = facts?.catalogs ?? []

  return (
    <>
      {back}
      <header className="svc-head">
        <Logo link={link} size={56} />
        <div className="svc-head-text">
          <h1>{link.name}</h1>
          <span className="svc-meta">{[addon ? 'Video add-on' : 'Music provider', facts?.version && `Version ${facts.version}`].filter(Boolean).join(' · ')}</span>
        </div>
        <StatusChip link={link} />
      </header>
      {actionError && <div className="notice error" role="alert">{actionError}</div>}

      <section className="box">
        <h2>Settings</h2>
        <Setting label="Use this service" hint={link.enabled ? 'On for everyone using this server.' : 'Off: apps get nothing from it.'} htmlFor="svc-on">
          <input id="svc-on" type="checkbox" role="switch" className="switch" checked={link.enabled} onChange={(e) => void patch({ enabled: e.target.checked })} />
        </Setting>
        {addon && catalogs.length > 0 && (
          <Setting label="Show on Home" hint={link.hideCatalogs ? 'Its catalogues stay off Home in Halo for everyone. Streams, details and subtitles still come from it.' : 'Its catalogues appear as rows on Home in Halo.'} htmlFor="svc-home">
            <input id="svc-home" type="checkbox" role="switch" className="switch" checked={!link.hideCatalogs} onChange={(e) => void patch({ hideCatalogs: !e.target.checked })} />
          </Setting>
        )}
        <NameSetting link={link} onSaved={reload} />
        <Setting label="Address" hint={<span className="mono" style={{ overflowWrap: 'anywhere' }}>{link.address}</span>}>
          <span className="row" style={{ gap: 8, justifyContent: 'flex-end' }}>
            {link.configureUrl && (
              <a className="btn" href={link.configureUrl} target="_blank" rel="noopener noreferrer"><I.External size={14} />Configure</a>
            )}
            <button type="button" className="btn" onClick={() => setChanging(true)}>{addon ? 'Change address' : 'Change'}</button>
          </span>
        </Setting>
      </section>

      <section className="box">
        <div className="box-head">
          <h2>About</h2>
          <button type="button" className="btn small" disabled={testing} onClick={test}><I.Refresh size={14} />{testing ? 'Checking…' : 'Check now'}</button>
        </div>
        <dl className="dl">
          {facts?.description && <><dt>From its developer</dt><dd>{facts.description}</dd></>}
          {facts && facts.types.length > 0 && <><dt>For</dt><dd>{typeNames(facts.types).join(' · ')}</dd></>}
          {addon && <><dt>Offers</dt><dd>{offers(link).join(' · ') || <span className="muted">Not read yet</span>}</dd></>}
          {catalogs.length > 0 && <><dt>Catalogs</dt><dd><CatalogList catalogs={catalogs} /></dd></>}
          {!addon && <><dt>Key</dt><dd>{link.hasToken ? 'Saved, encrypted' : <span className="muted">None</span>}</dd></>}
          <dt>Last answered</dt>
          <dd>
            {link.lastError ? <span style={{ color: 'var(--danger-ink)' }}>{link.lastError}</span> : link.lastCheckAt ? formatWhen(link.lastCheckAt) : <span className="muted">Not checked yet</span>}
          </dd>
        </dl>
      </section>

      <section className="box">
        <Setting label="Remove this service" hint="Its results stop appearing in your apps. To bring it back you need its address again.">
          <button type="button" className="btn danger" onClick={() => setRemoving(true)}><I.Trash size={14} />Remove</button>
        </Setting>
      </section>

      {changing && <ChangeDialog link={link} onClose={() => setChanging(false)} onSaved={() => void reload()} />}
      {removing && (
        <Confirm title="Remove service" text={<>Remove <b>{link.name}</b>? Its results stop appearing in your apps.</>} action="Remove service"
          onConfirm={async () => { await api(`/links/${link.id}`, { method: 'DELETE' }); navigate('/linked') }} onClose={() => setRemoving(false)} />
      )}
    </>
  )
}
