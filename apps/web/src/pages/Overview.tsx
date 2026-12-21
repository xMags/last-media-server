import { useState } from 'react'
import { type Library, type Overview, type Settings, api, errorText } from '../api'
import { formatBytes, formatCount, formatDay } from '../format'
import * as I from '../icons'
import { Link } from '../router'
import { useData } from '../ui'

export function ScanBar({ done, total }: { done: number; total: number | null }) {
  const pct = total ? Math.min(100, Math.round((done / Math.max(total, 1)) * 100)) : null
  return (
    <div className={`bar${pct === null ? ' indeterminate' : ''}`} role="progressbar" aria-label="Scan progress" aria-valuenow={pct ?? undefined} aria-valuemin={0} aria-valuemax={100}>
      <div style={pct === null ? undefined : { width: `${pct}%` }} />
    </div>
  )
}

export function OverviewPage() {
  const { data, error, reload } = useData(() => api<Overview>('/overview'), [], 3000)
  const { data: settings } = useData(() => api<Settings>('/settings'))

  const [starting, setStarting] = useState(false)
  const [scanError, setScanError] = useState<string | null>(null)

  const scanAll = async () => {
    setStarting(true)
    setScanError(null)
    try {
      const libs = await api<Library[]>('/libraries')
      // Each library on its own, so one that can't start doesn't stop the rest.
      const results = await Promise.allSettled(libs.map((l) => api(`/libraries/${l.id}/scan`, { method: 'POST' })))
      const failed = results.flatMap((r, i) => (r.status === 'rejected' ? [`${libs[i]!.name}: ${errorText(r.reason)}`] : []))
      if (failed.length) setScanError(`Couldn't start every scan. ${failed.join(' ')}`)
    } catch (err) {
      setScanError(errorText(err))
    } finally {
      setStarting(false)
      void reload()
    }
  }

  if (!data) return error ? <div className="notice error">{error}</div> : null
  const t = data.totals
  const run = data.scan.running

  return (
    <>
      <header className="page-head">
        <h1>Overview</h1>
        <button type="button" className="btn" disabled={starting} onClick={() => void scanAll()}><I.Refresh size={15} />{starting ? 'Starting…' : 'Scan all libraries'}</button>
      </header>
      {scanError && <div className="notice error" role="alert">{scanError}</div>}

      <section className="box stats" aria-label="Library totals">
        <div className="stat"><span className="label">Films</span><span className="stat-value">{formatCount(t.films)}</span></div>
        <div className="stat"><span className="label">Shows</span><span className="stat-value">{formatCount(t.shows)}</span><span className="stat-sub">{formatCount(t.episodes)} episodes</span></div>
        <div className="stat"><span className="label">Albums</span><span className="stat-value">{formatCount(t.albums)}</span><span className="stat-sub">{formatCount(t.tracks)} tracks</span></div>
        <div className="stat"><span className="label">Storage</span><span className="stat-value">{formatBytes(t.bytes)}</span></div>
        <div className="stat"><span className="label">Users</span><span className="stat-value">{formatCount(t.users)}</span><span className="stat-sub">{t.activeToday} active today</span></div>
      </section>

      <div className="grid-2">
        <section className="box">
          <h2>Activity</h2>
          {run ? (
            <div className="box-body form" style={{ gap: 10 }}>
              <div className="row" style={{ alignItems: 'baseline' }}>
                <span style={{ fontWeight: 600 }}>{run.phase === 'metadata' ? `Fetching details for ${run.libraryName}` : `Scanning ${run.libraryName}`}</span>
                <span className="mono" style={{ marginLeft: 'auto', fontSize: 12, color: 'var(--text-3)' }}>
                  {run.total ? `${formatCount(run.done)} of ${formatCount(run.total)}` : `${formatCount(run.done)} files`}
                </span>
              </div>
              <ScanBar done={run.done} total={run.total} />
              {data.scan.queued.length > 0 && <span className="muted">{data.scan.queued.length} more waiting</span>}
            </div>
          ) : (
            <div className="box-body muted">No scan running.</div>
          )}
          {t.attention > 0 && (
            <div className="box-body" style={{ borderTop: '1px solid var(--border)' }}>
              <Link to="/attention">{t.attention} {t.attention === 1 ? 'file needs' : 'files need'} attention</Link>
            </div>
          )}
        </section>

        <section className="box">
          <h2>Server</h2>
          <dl className="dl">
            <dt>This address</dt>
            <dd className="mono" style={{ fontSize: 12.5 }}>{window.location.origin}</dd>
            <dt>Outside address</dt>
            <dd>{settings?.outsideUrl ? <span className="mono" style={{ fontSize: 12.5 }}>{settings.outsideUrl}</span> : <span className="row" style={{ gap: 10 }}><span style={{ color: 'var(--text-3)' }}>Not set</span><Link to="/outside">Set up</Link></span>}</dd>
            <dt>Version</dt>
            <dd className="mono" style={{ fontSize: 12.5 }}>{data.version}</dd>
          </dl>
        </section>
      </div>

      <section className="box">
        <h2>Recently added</h2>
        {data.recent.length === 0 ? (
          <div className="empty">Nothing yet. <Link to="/libraries">Add a library</Link> to start.</div>
        ) : (
          <div className="table-wrap">
            <table className="t" style={{ minWidth: 640 }}>
              <thead><tr><th scope="col" style={{ width: '40%' }}>Title</th><th scope="col">Library</th><th scope="col">Quality</th><th scope="col">Size</th><th scope="col">Added</th></tr></thead>
              <tbody>
                {data.recent.map((r) => (
                  <tr key={r.id}>
                    <th scope="row">{r.title}</th>
                    <td>{r.library}</td>
                    <td className="num">{r.quality ?? '·'}</td>
                    <td className="num">{formatBytes(r.bytes)}</td>
                    <td>{formatDay(r.addedAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </>
  )
}
