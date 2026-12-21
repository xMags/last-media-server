import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react'
import { type Browse, api, errorText } from './api'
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

export function Dialog({ title, onClose, children, footer, wide }: { title: string; onClose: () => void; children: ReactNode; footer?: ReactNode; wide?: boolean }) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && onClose()
    window.addEventListener('keydown', onKey)
    ref.current?.querySelector<HTMLElement>('input, select, textarea, button.primary')?.focus()
    return () => window.removeEventListener('keydown', onKey)
  }, [onClose])
  return (
    <div className="scrim" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={ref} className={`dialog${wide ? ' wide' : ''}`} role="dialog" aria-modal="true" aria-label={title}>
        <div className="dialog-head">
          <h2>{title}</h2>
          <button type="button" className="icon-btn" onClick={onClose} aria-label="Close"><I.Close /></button>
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
      footer={<>
        <button type="button" className="btn" onClick={onClose}>Cancel</button>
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
export function FolderPicker({ value, onChange }: { value: string[]; onChange: (folders: string[]) => void }) {
  const [at, setAt] = useState<string | null>(null)
  const { data, error } = useData(() => api<Browse>(`/browse${at ? `?path=${encodeURIComponent(at)}` : ''}`), [at])
  const add = (p: string) => !value.includes(p) && onChange([...value, p])
  return (
    <div className="form" style={{ gap: 10 }}>
      {value.length > 0 && (
        <div className="folder-list">
          {value.map((f) => (
            <div key={f} className="folder-row">
              <I.Folder size={14} />
              <span className="path">{f}</span>
              <button type="button" className="icon-btn" aria-label={`Remove ${f}`} onClick={() => onChange(value.filter((x) => x !== f))}><I.Close size={14} /></button>
            </div>
          ))}
        </div>
      )}
      <div className="picker">
        <div className="picker-path">
          <button type="button" className="icon-btn" disabled={!data?.parent} onClick={() => setAt(data?.parent ?? null)} aria-label="Up one folder"><I.Up size={14} /></button>
          <span className="path" style={{ flex: 1 }}>{data?.path ?? '…'}</span>
          {data && <button type="button" className="btn small" onClick={() => add(data.path)} disabled={value.includes(data.path)}>Add this folder</button>}
        </div>
        <div className="picker-list">
          {error && <div className="empty">{error}</div>}
          {data && data.folders.length === 0 && <div className="empty">No folders inside.</div>}
          {data?.folders.map((f) => (
            <button key={f.path} type="button" className="picker-item" onClick={() => setAt(f.path)}>
              <I.Folder size={14} />
              {f.name}
            </button>
          ))}
        </div>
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
