import { type FormEvent, useEffect, useState } from 'react'
import { type LinkedService, type LinkedServiceDetail, api, errorText } from '../api'
import { formatWhen } from '../format'
import * as I from '../icons'
import { Link, navigate } from '../router'
import { Confirm, Dialog, Field, Setting, useData } from '../ui'

const STATUS: Record<LinkedService['status'], { label: string; tone: string }> = {
  online: { label: 'Online', tone: 'ok' },
  error: { label: 'Not responding', tone: 'bad' },
  paused: { label: 'Off', tone: 'idle' },
  unknown: { label: 'Not checked', tone: 'idle' },
}

/** What an add-on's resources and types are called in the console. */
const OFFERS: Record<string, string> = { catalog: 'Catalogs', meta: 'Details', stream: 'Streams', subtitles: 'Subtitles' }
const TYPES: Record<string, string> = { movie: 'Films', series: 'Series', channel: 'Channels', tv: 'Live TV' }

const offers = (l: LinkedService) => (l.addon?.resources ?? []).map((r) => OFFERS[r]).filter(Boolean)
const typeNames = (types: string[]) => types.map((t) => TYPES[t] ?? t)

function StatusChip({ link }: { link: LinkedService }) {
  const s = STATUS[link.status]
  return <span className={`svc-status ${s.tone}`}><span className="svc-dot" aria-hidden="true" />{s.label}</span>
}

/** The service's logo; a plain mark when it has none or the image doesn't load. */
function Logo({ src, kind, size }: { src: string | null; kind: LinkedService['kind']; size: number }) {
  const [failed, setFailed] = useState(false)
  useEffect(() => setFailed(false), [src])
  const style = { width: size, height: size }
  if (src && !failed) {
    return <img className="svc-logo" src={src} alt="" style={style} referrerPolicy="no-referrer" loading="lazy" onError={() => setFailed(true)} />
  }
  const Mark = kind === 'provider' ? I.Music : I.Blocks
  return <span className="svc-logo svc-logo-empty" style={style} aria-hidden="true"><Mark size={Math.round(size * 0.5)} /></span>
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
      title="Add an add-on"
      onClose={onClose}
      busy={busy}
      footer={<>
        <button type="button" className="btn" onClick={onClose} disabled={busy}>Cancel</button>
        <button type="button" className="btn primary" disabled={busy || !url.trim()} onClick={() => submit()}>{busy ? 'Checking…' : 'Add add-on'}</button>
      </>}
    >
      <form className="form" onSubmit={submit}>
        <Field label="Address" hint="A video add-on's manifest address, or the address of a music provider server.">
          <input className="input mono" type="url" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://…/manifest.json" maxLength={2048} required autoFocus />
        </Field>
        <Field label="Key" hint="Only if the service asks for one. Apps are sent to the service with this key, so anyone you give a key to can see it: use one made for sharing.">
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

/**
 * One group's table. Rows are reordered by dragging their handle, or with the
 * arrow keys while the handle has focus. `onOrder` gets every id of the group.
 */
function ServiceTable({ group, pending, onToggle, onOrder }: { group: LinkedService[]; pending: ReadonlySet<string>; onToggle: (link: LinkedService, on: boolean) => void; onOrder: (ids: string[]) => void }) {
  const [dragging, setDragging] = useState<string | null>(null)
  const [over, setOver] = useState<string | null>(null)
  const addons = group[0]?.kind === 'addon'

  const reorder = (id: string, toIndex: number) => {
    const ids = group.map((l) => l.id).filter((x) => x !== id)
    ids.splice(Math.max(0, Math.min(toIndex, ids.length)), 0, id)
    if (ids.join() !== group.map((l) => l.id).join()) onOrder(ids)
  }

  const drop = (targetId: string) => {
    if (dragging && dragging !== targetId) {
      // Dropped on a row: it takes that row's place, moving the rest along.
      reorder(dragging, group.findIndex((l) => l.id === targetId))
    }
    setDragging(null)
    setOver(null)
  }

  return (
    <div className="box">
      <div className="table-wrap">
        <table className="t svc-table" style={{ minWidth: 760 }}>
          <thead>
            <tr>
              <th scope="col" style={{ width: 36 }}><span className="sr-only">Order</span></th>
              <th scope="col">Add-on</th>
              <th scope="col">{addons ? 'Offers' : 'Kind'}</th>
              {addons && <th scope="col">Catalogs</th>}
              <th scope="col">Status</th>
              <th scope="col" style={{ width: 64 }}>On</th>
            </tr>
          </thead>
          <tbody>
            {group.map((l, i) => {
              const catalogs = l.addon?.catalogs.length ?? 0
              return (
                <tr key={l.id}
                  className={[l.enabled ? '' : 'off', dragging === l.id ? 'dragging' : '', over === l.id && dragging !== l.id ? 'drop-target' : ''].filter(Boolean).join(' ')}
                  draggable={dragging === l.id}
                  onDragStart={(e) => { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', l.name) }}
                  onDragOver={(e) => { if (dragging) { e.preventDefault(); setOver(l.id) } }}
                  onDrop={(e) => { e.preventDefault(); drop(l.id) }}
                  onDragEnd={() => { setDragging(null); setOver(null) }}
                >
                  <td className="svc-handle-cell">
                    <button type="button" className="svc-handle" aria-label={`Move ${l.name}. Use the up and down arrow keys.`} title="Drag to reorder"
                      onPointerDown={() => setDragging(l.id)}
                      onPointerUp={() => setDragging(null)}
                      onKeyDown={(e) => {
                        if (e.key === 'ArrowUp' && i > 0) { e.preventDefault(); reorder(l.id, i - 1) }
                        if (e.key === 'ArrowDown' && i < group.length - 1) { e.preventDefault(); reorder(l.id, i + 1) }
                      }}>
                      <I.Grip size={16} />
                    </button>
                  </td>
                  <th scope="row">
                    <span className="svc-cell">
                      <Logo src={l.logo} kind={l.kind} size={38} />
                      <span className="svc-cell-text">
                        <Link to={`/addons/${l.id}`} className="svc-name">{l.name}</Link>
                        <span className="svc-meta">{l.addon?.version ? `v${l.addon.version}` : l.address}</span>
                      </span>
                    </span>
                  </th>
                  <td>
                    {addons
                      ? (offers(l).length ? <span className="svc-tags">{offers(l).map((o) => <span key={o} className="svc-tag">{o}</span>)}</span> : <span className="muted">Not read yet</span>)
                      : <span className="svc-tags"><span className="svc-tag">Music</span></span>}
                  </td>
                  {addons && <td className="num">{catalogs === 0 ? <span className="muted">None</span> : l.hideCatalogs ? <span className="muted">{catalogs} · off Home</span> : catalogs}</td>}
                  <td><StatusChip link={l} /></td>
                  <td><input type="checkbox" role="switch" className="switch" checked={l.enabled} disabled={pending.has(l.id)} aria-label={`Use ${l.name}`} onChange={(e) => onToggle(l, e.target.checked)} /></td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </div>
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

  /** Add-ons whose switch was flipped and not yet saved: their switch waits, so two flips can't cross. */
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set())
  const toggle = async (l: LinkedService, on: boolean) => {
    setPending((p) => new Set(p).add(l.id))
    await act(() => api(`/links/${l.id}`, { method: 'PATCH', body: { enabled: on } }))
    setPending((p) => {
      const next = new Set(p)
      next.delete(l.id)
      return next
    })
  }

  const order = (kind: LinkedService['kind'], ids: string[]) => {
    // Shown at once; the server's answer confirms it, or the reload puts it back.
    setList((current) => current && [...current.filter((l) => l.kind !== kind), ...ids.map((id) => current.find((l) => l.id === id)!)])
    void act(() => api('/links/order', { method: 'PUT', body: { ids } }))
  }

  const groups: Array<{ kind: LinkedService['kind']; title: string; hint: string }> = [
    { kind: 'addon', title: 'Video add-ons', hint: 'Asked in this order. Their catalogues appear as rows in Halo in the same order.' },
    { kind: 'provider', title: 'Music providers', hint: 'Their songs appear in Last Music Player next to yours.' },
  ]

  return (
    <>
      <header className="page-head">
        <h1>Add-ons</h1>
        <button type="button" className="btn primary" onClick={() => setAdding(true)}><I.Plus size={15} />Add add-on</button>
        <p>Results from these add-ons appear next to your own files, for everyone. Videos play straight from the add-on unless you turn on Play through this server. Music always plays through it.</p>
      </header>
      {(links.error || error) && <div className="notice error" role="alert">{links.error ?? error}</div>}

      {list && list.length === 0 && (
        <section className="box"><div className="empty">No add-ons yet. Add a video add-on to pass its catalogues, details, streams and subtitles on to Halo, or a music provider to add its songs to Last Music Player.</div></section>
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
            <ServiceTable group={group} pending={pending} onOrder={(ids) => order(kind, ids)} onToggle={(l, on) => void toggle(l, on)} />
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
      busy={busy}
      footer={<>
        <button type="button" className="btn" onClick={onClose} disabled={busy}>Cancel</button>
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

function LogoSetting({ link, onSaved }: { link: LinkedServiceDetail; onSaved: () => void }) {
  const [value, setValue] = useState(link.customLogo ? (link.logo ?? '') : '')
  const [error, setError] = useState<string | null>(null)
  useEffect(() => setValue(link.customLogo ? (link.logo ?? '') : ''), [link.logo, link.customLogo])
  const changed = value.trim() !== (link.customLogo ? link.logo : '') && value.trim() !== ''

  const save = async (logo: string) => {
    setError(null)
    try {
      await api(`/links/${link.id}`, { method: 'PATCH', body: { logo } })
      onSaved()
    } catch (err) {
      setError(errorText(err))
    }
  }

  const ownLogo = link.addon?.logo
  const hint = error
    ? <span role="alert" style={{ color: 'var(--danger)' }}>{error}</span>
    : link.customLogo
      ? <>Your own image. <button type="button" className="link-btn" style={{ padding: 0 }} onClick={() => void save('')}>{ownLogo ? "Use the add-on's logo" : 'Remove'}</button></>
      : ownLogo ? 'The add-on provides one. Paste an image address to use another.' : "It doesn't provide one. Paste an image address to give it one, also in Halo."
  return (
    <Setting label="Logo" hint={hint} htmlFor="svc-logo">
      <form className="row" style={{ gap: 8, flexWrap: 'nowrap', width: '100%' }} onSubmit={(e) => { e.preventDefault(); if (changed) void save(value.trim()) }}>
        <input id="svc-logo" className="input mono" style={{ flex: 1, minWidth: 0 }} type="url" value={value} onChange={(e) => setValue(e.target.value)} placeholder="https://…/logo.png" maxLength={2048} />
        <button type="submit" className="btn" disabled={!changed}>Save</button>
      </form>
    </Setting>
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
  const [saving, setSaving] = useState(false)

  const patch = async (body: Record<string, unknown>) => {
    setActionError(null)
    setSaving(true)
    try {
      await api(`/links/${id}`, { method: 'PATCH', body })
    } catch (err) {
      setActionError(errorText(err))
    }
    await reload()
    setSaving(false)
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

  const back = <Link to="/addons" className="back-link"><I.Back size={15} />Add-ons</Link>

  // A failed first load replaces the page; a failed refresh keeps what is shown and says so.
  if (!link) return error ? <>{back}<div className="notice error" role="alert">{error}</div></> : back

  const addon = link.kind === 'addon'
  const facts = link.addon
  const catalogs = facts?.catalogs ?? []
  const hasMedia = facts?.resources.some((resource) => resource === 'stream' || resource === 'subtitles') ?? false

  return (
    <>
      {back}
      <header className="svc-head">
        <Logo src={link.logo} kind={link.kind} size={64} />
        <div className="svc-head-text">
          <h1>{link.name}</h1>
          <span className="svc-meta">{[addon ? 'Video add-on' : 'Music provider', facts?.version && `Version ${facts.version}`].filter(Boolean).join(' · ')}</span>
        </div>
        <StatusChip link={link} />
      </header>
      {(actionError ?? error) && <div className="notice error" role="alert">{actionError ?? error}</div>}

      <section className="box">
        <h2>Settings</h2>
        <Setting label="Use this add-on" hint={link.enabled ? 'On for everyone using this server.' : 'Off: apps get nothing from it.'} htmlFor="svc-on">
          <input id="svc-on" type="checkbox" role="switch" className="switch" checked={link.enabled} disabled={saving} onChange={(e) => void patch({ enabled: e.target.checked })} />
        </Setting>
        {addon && catalogs.length > 0 && (
          <Setting label="Show on Home" hint={link.hideCatalogs ? 'Its catalogues stay off Home in Halo for everyone. Streams, details and subtitles still come from it.' : 'Its catalogues appear as rows on Home in Halo.'} htmlFor="svc-home">
            <input id="svc-home" type="checkbox" role="switch" className="switch" checked={!link.hideCatalogs} disabled={saving} onChange={(e) => void patch({ hideCatalogs: !e.target.checked })} />
          </Setting>
        )}
        {hasMedia && (
          <Setting label="Play through this server" hint={link.relayed ? "Apps never see its links. Its videos use this server's internet connection." : 'Videos play straight from the add-on. Turn on if its address has a personal key: apps can see that key in its links.'} htmlFor="svc-relay">
            <input id="svc-relay" type="checkbox" role="switch" className="switch" checked={link.relayed} disabled={saving} onChange={(e) => void patch({ relayed: e.target.checked })} />
          </Setting>
        )}
        <NameSetting link={link} onSaved={reload} />
        <LogoSetting link={link} onSaved={reload} />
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
          {!addon && <><dt>Key</dt><dd>{link.hasToken ? 'Saved, encrypted. Its music plays through this server, so apps never see the key.' : <span className="muted">None</span>}</dd></>}
          <dt>Last answered</dt>
          <dd>
            {link.lastError ? <span style={{ color: 'var(--danger-ink)' }}>{link.lastError}</span> : link.lastCheckAt ? formatWhen(link.lastCheckAt) : <span className="muted">Not checked yet</span>}
          </dd>
        </dl>
      </section>

      <section className="box">
        <Setting label="Remove this add-on" hint="Its results stop appearing in your apps. To bring it back you need its address again.">
          <button type="button" className="btn danger" onClick={() => setRemoving(true)}><I.Trash size={14} />Remove</button>
        </Setting>
      </section>

      {changing && <ChangeDialog link={link} onClose={() => setChanging(false)} onSaved={() => void reload()} />}
      {removing && (
        <Confirm title="Remove add-on" text={<>Remove <b>{link.name}</b>? Its results stop appearing in your apps.</>} action="Remove add-on"
          onConfirm={async () => { await api(`/links/${link.id}`, { method: 'DELETE' }); navigate('/addons') }} onClose={() => setRemoving(false)} />
      )}
    </>
  )
}
