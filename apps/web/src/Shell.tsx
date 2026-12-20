import { useEffect, useState } from 'react'
import { type Me, type Overview, api } from './api'
import * as I from './icons'
import { AttentionPage } from './pages/Attention'
import { ConnectPage } from './pages/Connect'
import { LibrariesPage } from './pages/Libraries'
import { LinkedPage } from './pages/Linked'
import { OverviewPage } from './pages/Overview'
import { SettingsPage } from './pages/Settings'
import { UsersPage } from './pages/Users'
import { Link, usePath } from './router'
import { useData } from './ui'

const PAGES = {
  '/': OverviewPage,
  '/libraries': LibrariesPage,
  '/attention': AttentionPage,
  '/users': UsersPage,
  '/connect': ConnectPage,
  '/linked': LinkedPage,
  '/settings': SettingsPage,
} as const

/** Pages of forms and text sit in a centred column; table pages keep the full width. */
const NARROW = new Set<string>(['/connect', '/settings'])

export function Shell({ me, onSignOut }: { me: Me; onSignOut: () => void }) {
  const path = usePath()
  const Page = PAGES[path as keyof typeof PAGES] ?? OverviewPage
  // The sidebar count and the online dot come from one light poll.
  const { data: overview, error } = useData(() => api<Overview>('/overview'), [], 10_000)
  const [offline, setOffline] = useState(false)
  useEffect(() => setOffline(error !== null && overview !== null), [error, overview])

  const signOut = async () => {
    await api('/auth/logout', { method: 'POST' }).catch(() => undefined)
    onSignOut()
  }
  const nav = (to: keyof typeof PAGES, label: string, icon: React.ReactNode, extra?: React.ReactNode) => (
    <Link to={to} aria-current={(PAGES[path as keyof typeof PAGES] ? path : '/') === to ? 'page' : undefined}>
      {icon}
      <span style={{ flex: 1 }}>{label}</span>
      {extra}
    </Link>
  )
  const attention = overview?.totals.attention ?? 0

  return (
    <>
      {offline && <div className="offline" role="status">Can't reach the server. Changes won't save until it's back.</div>}
      <div className="shell">
        <nav className="nav" aria-label="Main">
          <div className="nav-brand"><I.Logo />Last Media Server</div>
          <div className="nav-group">Library</div>
          {nav('/', 'Overview', <I.Grid />)}
          {nav('/libraries', 'Libraries', <I.Folder />)}
          {nav('/attention', 'Needs attention', <I.Alert />, attention > 0 ? <span className="chip warn">{attention}</span> : null)}
          <div className="nav-group">Access</div>
          {nav('/users', 'Users and keys', <I.Users />)}
          {nav('/connect', 'Connect apps', <I.Link />)}
          <div className="nav-group">Server</div>
          {nav('/linked', 'Linked services', <I.Share />)}
          {nav('/settings', 'Settings', <I.Sliders />)}
          <div className="nav-foot">
            <div className="row" style={{ gap: 8, fontSize: 12.5, color: 'var(--text-3)' }}>
              <span className={`dot${offline ? ' off' : ''}`} />
              {offline ? 'Offline' : 'Online'}
              <span className="mono" style={{ marginLeft: 'auto', fontSize: 12, color: 'var(--text-5)' }}>{overview ? `v${overview.version}` : ''}</span>
            </div>
            <div className="row" style={{ gap: 10, flexWrap: 'nowrap' }}>
              <span className="avatar">{me.name.slice(0, 1).toUpperCase()}</span>
              <span style={{ display: 'flex', flexDirection: 'column', flex: 1, minWidth: 0 }}>
                <span style={{ fontSize: 13, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis' }}>{me.name}</span>
                <span style={{ fontSize: 12, color: 'var(--text-5)' }}>Owner</span>
              </span>
              <button type="button" className="link-btn danger" onClick={signOut}>Sign out</button>
            </div>
          </div>
        </nav>
        <main className={NARROW.has(path) ? 'page narrow' : 'page'}>
          <Page />
        </main>
      </div>
    </>
  )
}
