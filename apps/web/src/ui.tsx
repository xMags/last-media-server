import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { type Browse, type FolderCounts, type FolderOwner, api, errorText } from './api'
import { formatBytes, formatCount } from './format'
import * as I from './icons'

/** Loads data, reloads on demand, and optionally polls. Stale responses never overwrite newer ones. */
export function useData<T>(load: () => Promise<T>, deps: unknown[] = [], pollMs?: number) {
  const [data, setData] = useState<T | null>(null)
  const [error, setError] = useState<string | null>(null)
  const seq = useRef(0)
  const reload = useCallback(async () => {
    const mine = ++seq.current
    try {
      const value = await load()
      if (mine === seq.current) {
        setData(value)
        setError(null)
      }
    } catch (err) {
      if (mine === seq.current) setError(errorText(err))
    }
  }, deps)
  useEffect(() => {
    void reload()
    if (!pollMs) return
    const t = setInterval(() => void reload(), pollMs)
    return () => clearInterval(t)
  }, [reload, pollMs])
  return { data, error, reload }
}

/**
 * A centred dialog. While `busy` (a save in flight) it can't be closed, so the
 * answer isn't lost: a new key shown once, for instance.
 */
export function Dialog({ title, onClose, children, footer, wide, busy = false }: { title: string; onClose: () => void; children: ReactNode; footer?: ReactNode; wide?: boolean; busy?: boolean }) {
  const ref = useRef<HTMLDivElement>(null)
  // Read through refs, so the effect below runs once: re-running it on every render moved focus back to the first field.
  const close = useRef(onClose)
  close.current = onClose
  const busyRef = useRef(busy)
  busyRef.current = busy
  const tryClose = () => {
    if (!busyRef.current) close.current()
  }
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && !busyRef.current && close.current()
    window.addEventListener('keydown', onKey)
    ref.current?.querySelector<HTMLElement>('input, select, textarea, button.primary')?.focus()
    return () => window.removeEventListener('keydown', onKey)
  }, [])
  return (
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && tryClose()}>
      <div ref={ref} className={`dialog${wide ? ' wide' : ''}`} role="dialog" aria-modal="true" aria-label={title} aria-busy={busy || undefined}>
        <div className="dialog-head">
          <h2>{title}</h2>
          <button type="button" className="icon-btn" onClick={tryClose} disabled={busy} aria-label="Close"><I.Close /></button>
        </div>
        <div className="dialog-body">{children}</div>
        {footer && <div className="dialog-foot">{footer}</div>}
      </div>
    </div>
  )
}

/** A confirm dialog for destructive actions; the confirm button is red. */
export function Confirm({ title, text, action, onConfirm, onClose }: { title: string; text: ReactNode; action: string; onConfirm: () => Promise<void>; onClose: () => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const go = async () => {
    setBusy(true)
    try {
      await onConfirm()
      onClose()
    } catch (err) {
      setError(errorText(err))
      setBusy(false)
    }
  }
  return (
    <Dialog
      title={title}
      onClose={onClose}
      busy={busy}
      footer={<>
        <button type="button" className="btn" onClick={onClose} disabled={busy}>Cancel</button>
        <button type="button" className="btn danger" disabled={busy} onClick={go}>{action}</button>
      </>}
    >
      <div className="form">
        <div style={{ color: 'var(--text-2)' }}>{text}</div>
        {error && <div className="notice error">{error}</div>}
      </div>
    </Dialog>
  )
}

export function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const [done, setDone] = useState(false)
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text)
    } catch {
      // Clipboard needs a secure context; plain http on a LAN address falls back to a selection copy.
      const el = document.createElement('textarea')
      el.value = text
      document.body.append(el)
      el.select()
      document.execCommand('copy')
      el.remove()
    }
    setDone(true)
    setTimeout(() => setDone(false), 1500)
  }
  return (
    <button type="button" className="btn small" onClick={copy}>
      <I.Copy size={14} />
      {done ? 'Copied' : label}
    </button>
  )
}

export function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <label className="field">
      <span>{label}</span>
      {children}
      {hint && <small>{hint}</small>}
    </label>
  )
}

/** Browses folders inside the server's media folder and adds the chosen ones. */
/** A folder the owner ticked, with what it holds, for naming and typing a new library. */
export interface PickedFolder { path: string; name: string; counts: FolderCounts }

function countsText(c: FolderCounts): string {
  const more = c.complete ? '' : '+'
  const parts: string[] = []
  if (c.videos) parts.push(`${formatCount(c.videos)}${more} video${c.videos === 1 && !more ? '' : 's'}`)
  if (c.audio) parts.push(`${formatCount(c.audio)}${more} song${c.audio === 1 && !more ? '' : 's'}`)
  if (!parts.length) return c.complete ? 'No media' : 'Large folder'
  return `${parts.join(' · ')} · ${formatBytes(c.bytes)}${more}`
}

/**
 * Browses the server's media folder. Tick a folder to use it; open one with
 * its name or arrow; the path above goes back. `self` is the library being
 * edited, whose own folders stay pickable.
 */
export function FolderPicker({ value, onChange, self, onFirstPick }: { value: string[]; onChange: (folders: string[]) => void; self?: string; onFirstPick?: (picked: PickedFolder) => void }) {
  const [at, setAt] = useState<string | null>(null)
  const [data, setData] = useState<Browse | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const seq = useRef(0)
  useEffect(() => {
    const mine = ++seq.current
    setLoading(true)
    api<Browse>(`/browse${at ? `?path=${encodeURIComponent(at)}` : ''}`)
      .then((b) => mine === seq.current && (setData(b), setError(null)))
      .catch((err) => mine === seq.current && setError(errorText(err)))
      .finally(() => mine === seq.current && setLoading(false))
  }, [at])

  const rel = (p: string) => (data && p.startsWith(data.root) ? p.slice(data.root.length).replace(/^[\\/]+/, '') : p) || 'Media'
  /** A chip shows the last two folders of a long path; the full path is its tooltip. */
  const short = (p: string) => {
    const parts = rel(p).split(/[\\/]/)
    return parts.length > 2 ? `…/${parts.slice(-2).join('/')}` : parts.join('/')
  }
  /** Why a folder can't be ticked, or null when it can. */
  const lockedBy = (f: { library: FolderOwner | null; holds: string[] }) => {
    if (f.library && f.library.id !== self) return `In ${f.library.name}`
    if (f.holds.some((id) => id !== self)) return 'Holds a library'
    return null
  }
  const toggle = (path: string, name: string, counts: FolderCounts, on: boolean) => {
    if (!on) return onChange(value.filter((x) => x !== path))
    // A folder inside a picked one, or holding one, would be scanned twice: the newer pick wins.
    const inside = (outer: string, inner: string) => inner === outer || inner.startsWith(outer.endsWith('/') ? outer : `${outer}/`)
    const kept = value.filter((x) => !inside(x, path) && !inside(path, x))
    if (!value.length) onFirstPick?.({ path, name, counts })
    onChange([...kept, path])
  }

  const row = (f: { name: string; path: string; library: FolderOwner | null; holds: string[] } & FolderCounts, opts: { here?: boolean; hasFolders?: boolean }) => {
    const locked = lockedBy(f)
    const empty = f.complete && !f.videos && !f.audio
    const on = value.includes(f.path)
    const label = opts.here ? 'This folder' : f.name
    return (
      <div key={f.path} className={`fb-row${opts.here ? ' here' : ''}${empty || locked ? ' muted' : ''}${opts.hasFolders ? ' openable' : ''}`}
        onClick={(e) => opts.hasFolders && !(e.target as HTMLElement).closest('.fb-check') && setAt(f.path)}>
        <label className="fb-check" onClick={(e) => e.stopPropagation()}>
          <input type="checkbox" checked={on} disabled={!on && (!!locked || empty)} onChange={(e) => toggle(f.path, opts.here ? (data?.crumbs.at(-1)?.name ?? f.name) : f.name, f, e.target.checked)} aria-label={`Use ${opts.here ? 'this folder' : f.name}`} />
        </label>
        <I.Folder size={16} />
        <span className="fb-name" title={f.name}>{label}</span>
        <span className="fb-meta">{locked && <span className="fb-tag">{locked}</span>}{countsText(f)}</span>
        {opts.hasFolders
          ? <button type="button" className="fb-open" onClick={(e) => { e.stopPropagation(); setAt(f.path) }} aria-label={`Open ${f.name}`}><I.Next size={16} /></button>
          : <span />}
      </div>
    )
  }

  return (
    <div className="fb">
      <nav className="fb-crumbs" aria-label="Folder path">
        {(data?.crumbs ?? [{ name: 'Media', path: '' }]).map((c, i, all) => (
          <span key={c.path || i} className="fb-crumb">
            {i > 0 && <span className="fb-sep" aria-hidden="true">/</span>}
            <button type="button" onClick={() => setAt(c.path)} aria-current={i === all.length - 1 ? 'page' : undefined} disabled={i === all.length - 1}>{c.name}</button>
          </span>
        ))}
        {loading && <span className="fb-loading">Counting…</span>}
      </nav>
      <div className={`fb-list${loading && data ? ' stale' : ''}`}>
        {error && <div className="empty">{error}</div>}
        {!data && !error && Array.from({ length: 4 }, (_, i) => <div key={i} className="fb-row skeleton"><span /><span /><span className="bar" /><span /><span /></div>)}
        {data && data.parent !== null && row({ name: data.crumbs.at(-1)?.name ?? '', path: data.path, ...data.here }, { here: true })}
        {data?.folders.map((f) => row(f, { hasFolders: f.hasFolders }))}
        {data && !error && data.folders.length === 0 && data.parent === null && (
          <div className="empty">The media folder is empty. Mount your drives or media folders into the container to pick them here.</div>
        )}
      </div>
      <div className="fb-foot">
        {value.length
          ? value.map((p) => (
            <span key={p} className="fb-pick" title={rel(p)}>
              <span>{short(p)}</span>
              <button type="button" onClick={() => onChange(value.filter((x) => x !== p))} aria-label={`Remove ${rel(p)}`}><I.Close size={12} /></button>
            </span>
          ))
          : <span>Tick the folders that hold this library.</span>}
      </div>
    </div>
  )
}

/** One settings row: what it is on the left, the control on the right. */
export function Setting({ label, hint, htmlFor, children }: { label: string; hint?: ReactNode; htmlFor?: string; children: ReactNode }) {
  return (
    <div className="setting">
      <div className="setting-text">
        {htmlFor ? <label htmlFor={htmlFor} style={{ fontWeight: 500 }}>{label}</label> : <span>{label}</span>}
        {hint && <small>{hint}</small>}
      </div>
      <div className="setting-control">{children}</div>
    </div>
  )
}
