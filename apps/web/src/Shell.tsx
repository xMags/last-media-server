import { useEffect, useState } from 'react'
import { type Me, type Overview, api } from './api'
import * as I from './icons'
import { AttentionPage } from './pages/Attention'
import { ConnectPage } from './pages/Connect'
import { LibrariesPage } from './pages/Libraries'
import { LinkedDetailPage, LinkedPage } from './pages/Linked'
import { OverviewPage } from './pages/Overview'
import { SettingsPage } from './pages/Settings'
import { UsersPage } from './pages/Users'
import { Link, usePath } from './router'
import { ServerStatusContext } from './serverStatus'
import { useData } from './ui'

const PAGES = {
  '/': OverviewPage,
  '/libraries': LibrariesPage,
  '/attention': AttentionPage,
  '/users': UsersPage,
  '/connect': ConnectPage,
  '/addons': LinkedPage,
  '/settings': SettingsPage,
} as const

/** Pages of forms and text sit in a centred column; table pages keep the full width. */
const NARROW = new Set<string>(['/connect', '/settings'])

/** A page of one add-on: `/addons/<public id>`. */
const LINKED_DETAIL = /^\/addons\/([A-Za-z0-9_-]{1,64})$/

export function Shell({ me, onSignOut }: { me: Me; onSignOut: () => void }) {
  const path = usePath()
  // The page was called Linked services; old bookmarks land on its new address.
  useEffect(() => {
    if (path === '/linked' || path.startsWith('/linked/')) {
      window.history.replaceState(null, '', path.replace(/^\/linked/, '/addons'))
      window.dispatchEvent(new PopStateEvent('popstate'))
    }
  }, [path])
  const linkedId = LINKED_DETAIL.exec(path)?.[1]
  // A detail page belongs to its list in the sidebar.
  const section = linkedId ? '/addons' : path
  const Page = PAGES[path as keyof typeof PAGES] ?? OverviewPage
  // The sidebar count, the offline banner and the status on Settings come from one light poll.
  const { data: overview, error } = useData(() => api<Overview>('/overview'), [], 10_000)
  const [offline, setOffline] = useState(false)
  useEffect(() => setOffline(error !== null && overview !== null), [error, overview])

  const signOut = async () => {
    await api('/auth/logout', { method: 'POST' }).catch(() => undefined)
    onSignOut()
  }
  const nav = (to: keyof typeof PAGES, label: string, icon: React.ReactNode, extra?: React.ReactNode) => (
    <Link to={to} aria-current={(PAGES[section as keyof typeof PAGES] ? section : '/') === to ? 'page' : undefined}>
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
          {nav('/addons', 'Add-ons', <I.Blocks />)}
          {nav('/settings', 'Settings', <I.Sliders />)}
          <div className="nav-foot">
            <div className="row" style={{ gap: 10, flexWrap: 'nowrap' }}>
              <span className="avatar"><I.User size={16} /></span>
              <span style={{ display: 'flex', flexDirection: 'column', flex: 1, minWidth: 0 }}>
                <span style={{ fontSize: 13, fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis' }}>{me.name}</span>
                <span style={{ fontSize: 12, color: 'var(--text-5)' }}>Owner</span>
              </span>
              <button type="button" className="link-btn danger" onClick={signOut}>Sign out</button>
            </div>
          </div>
        </nav>
        <main className={NARROW.has(path) || linkedId ? 'page narrow' : 'page'}>
          <ServerStatusContext.Provider value={{ online: !offline, version: overview?.version ?? null }}>
            {linkedId ? <LinkedDetailPage key={linkedId} id={linkedId} /> : <Page />}
          </ServerStatusContext.Provider>
        </main>
      </div>
    </>
  )
}
