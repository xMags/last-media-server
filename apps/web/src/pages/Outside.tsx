import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react'
import { type OutsideCheckResult, type OutsideMode, type OutsideView, api, errorText } from '../api'
import * as I from '../icons'
import { Confirm, CopyButton, useData } from '../ui'

const CLOUDFLARE_DASHBOARD = 'https://dash.cloudflare.com/'

const TUNNEL_STATE: Record<OutsideView['tunnel']['state'], { label: string; tone: string }> = {
  off: { label: 'Off', tone: 'idle' },
  starting: { label: 'Connecting', tone: 'warn' },
  connected: { label: 'Connected', tone: 'ok' },
  retrying: { label: 'Not connected', tone: 'bad' },
  failed: { label: "Can't start", tone: 'bad' },
}

/** A domain this console was opened at, when it looks like one (not localhost or a bare address). */
export function domainHere(): string | null {
  const host = window.location.hostname
  if (!host.includes('.') || /^[\d.]+$/.test(host) || host.includes(':') || host.endsWith('.local')) return null
  return window.location.origin
}

const bare = (url: string) => url.replace(/^https?:\/\//, '')
const domainOf = (typed: string) => typed.trim().replace(/^https?:\/\//, '').replace(/[/?#].*$/, '').toLowerCase()

function Status({ tone, label }: { tone: string; label: string }) {
  return <span className={`svc-status ${tone}`}><span className="svc-dot" aria-hidden="true" />{label}</span>
}

/** Extra help a step keeps folded away until it is needed. */
function More({ children }: { children: ReactNode }) {
  return (
    <details className="more">
      <summary><span className="more-chevron" aria-hidden="true"><I.Up size={12} /></span>If something doesn't match</summary>
      <ul>{children}</ul>
    </details>
  )
}

/** What a way in that isn't chosen still keeps, so the owner sees switching only paused it. */
function pausedNote(view: OutsideView, way: OutsideMode): string | null {
  if (way === 'off' || way === view.mode) return null
  const address = bare(view.saved[way])
  if (way === 'tunnel' && view.tunnel.tokenSet) return address ? `Paused · ${address}` : 'Paused'
  if (way === 'proxy' && address) return `Paused · ${address}`
  return null
}

function ModeChoice({ view, onPick }: { view: OutsideView; onPick: (m: OutsideMode) => void }) {
  const choices: Array<{ value: OutsideMode; title: string; text: string; recommended?: boolean }> = [
    { value: 'tunnel', title: 'Cloudflare Tunnel', text: 'No router changes. Needs a domain on Cloudflare, which may limit streaming of large videos.', recommended: true },
    { value: 'proxy', title: 'My own reverse proxy', text: 'Your router forwards ports 80 and 443 to Caddy or Nginx.' },
    { value: 'off', title: 'Home network only', text: 'Apps reach this server only at home.' },
  ]
  return (
    <div className="choice-grid" role="radiogroup" aria-label="How this server is reached">
      {choices.map((c) => {
        const note = pausedNote(view, c.value)
        return (
          <button key={c.value} type="button" role="radio" aria-checked={view.mode === c.value} className="choice" onClick={() => onPick(c.value)}>
            <span className="choice-head">
              <span className="choice-radio" aria-hidden="true" />
              <span className="choice-title">{c.title}</span>
              {c.recommended && <span className="chip accent">Recommended</span>}
            </span>
            <span className="choice-text">{c.text}</span>
            {note && <span className="choice-note">{note}</span>}
          </button>
        )
      })}
    </div>
  )
}

function TokenForm({ view, onSaved }: { view: OutsideView; onSaved: (v: OutsideView) => void }) {
  const [token, setToken] = useState('')
  const [editing, setEditing] = useState(!view.tunnel.tokenSet)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [removing, setRemoving] = useState(false)
  useEffect(() => setEditing(!view.tunnel.tokenSet), [view.tunnel.tokenSet])

  const save = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    try {
      onSaved(await api<OutsideView>('/outside/tunnel', { method: 'PUT', body: { token: token.trim() } }))
      setToken('')
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  if (!editing) {
    return (
      <div className="row" style={{ gap: 10 }}>
        <span className="muted">Saved · <span className="mono">tunnel {view.tunnel.tunnelId?.slice(0, 8)}</span></span>
        <span style={{ marginLeft: 'auto' }} className="row">
          <button type="button" className="btn small" onClick={() => setEditing(true)}>Replace</button>
          <button type="button" className="link-btn danger" onClick={() => setRemoving(true)}>Remove</button>
        </span>
        {removing && (
          <Confirm title="Remove tunnel" text="The tunnel stops and this server is no longer reachable at its domain. The tunnel stays in your Cloudflare account." action="Remove tunnel"
            onConfirm={async () => onSaved(await api<OutsideView>('/outside/tunnel', { method: 'DELETE' }))} onClose={() => setRemoving(false)} />
        )}
      </div>
    )
  }
  return (
    <form className="form" style={{ gap: 8 }} onSubmit={save}>
      <textarea className="input mono token-input" value={token} onChange={(e) => setToken(e.target.value)} rows={3} spellCheck={false} autoComplete="off"
        placeholder="cloudflared service install eyJhIjoi…" aria-label="Tunnel command or token" required />
      {error && <div className="notice error" role="alert">{error}</div>}
      <div className="row" style={{ justifyContent: 'flex-end' }}>
        {view.tunnel.tokenSet && <button type="button" className="btn" onClick={() => setEditing(false)}>Cancel</button>}
        <button type="submit" className="btn primary" disabled={busy || !token.trim()}>{busy ? 'Saving…' : 'Save and connect'}</button>
      </div>
    </form>
  )
}

/** The last step: proves the address reaches this server, then hands it to the apps. */
function CheckStep({ view, address, setAddress, onChanged, withField }: {
  view: OutsideView
  address: string
  setAddress: (a: string) => void
  onChanged: (v: OutsideView) => void
  /** The tunnel's domain is typed here; the proxy's was typed in its first step. */
  withField: boolean
}) {
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<OutsideCheckResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const domain = domainOf(address)
  const waiting = view.mode === 'tunnel' && view.tunnel.tokenSet && view.tunnel.state !== 'connected'

  const check = async (e: FormEvent) => {
    e.preventDefault()
    setBusy(true)
    setError(null)
    setResult(null)
    try {
      const res = await api<{ result: OutsideCheckResult; view: OutsideView }>('/outside/check', { body: { address: domain } })
      setResult(res.result)
      onChanged(res.view)
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <form className="form" style={{ gap: 8 }} onSubmit={check}>
      <div className="guide-text">
        {waiting ? <>Wait for the tunnel to show <b>Connected</b>, then check your address.</> : <>The server calls itself through the internet to make sure your address really reaches it.</>}
      </div>
      <div className="row" style={{ gap: 8 }}>
        {withField ? (
          <input id="outside-address" className="input mono" style={{ flex: 1 }} value={address} onChange={(e) => setAddress(e.target.value)} placeholder="media.example.com"
            inputMode="url" autoComplete="off" spellCheck={false} maxLength={512} aria-label="Your address" />
        ) : (
          <span className="mono" style={{ flex: 1, fontSize: 12.5, color: domain ? 'var(--text-1)' : 'var(--text-4)' }}>{domain || 'Enter your domain in step 1'}</span>
        )}
        <button type="submit" className="btn primary" disabled={busy || !domain}>{busy ? 'Checking…' : 'Check and use'}</button>
      </div>
      {result && !result.ok && <div className="notice error" role="alert">{result.message}</div>}
      {error && <div className="notice error" role="alert">{error}</div>}
    </form>
  )
}

interface GuideProps {
  view: OutsideView
  address: string
  setAddress: (a: string) => void
  onChanged: (v: OutsideView) => void
  /** Whether the last step (the check) is shown: not once an address works, unless it is being changed. */
  showCheck: boolean
}

function TunnelSteps({ view, address, setAddress, onChanged, showCheck }: GuideProps) {
  const service = `localhost:${view.port}`
  const serviceUrl = `http://${service}`
  return (
    <ol className="guide">
      <li>
        <div className="guide-title">Create a tunnel</div>
        <div className="guide-text">
          In the <a href={CLOUDFLARE_DASHBOARD} target="_blank" rel="noopener noreferrer">Cloudflare dashboard <I.External size={12} /></a>, go to <b>Networking</b>, then <b>Tunnels</b>, and create a <b>Cloudflared</b> tunnel.
        </div>
      </li>
      <li>
        <div className="guide-title">Paste its install command</div>
        <div className="guide-text">Copy any of the commands Cloudflare shows. This server takes the token from it and runs the tunnel itself.</div>
        <TokenForm view={view} onSaved={onChanged} />
        {view.tunnel.error && <div className="notice error" role="status">{view.tunnel.error}</div>}
      </li>
      <li>
        <div className="guide-title">Add a route</div>
        <div className="guide-text">Open the tunnel, select <b>Add route</b>, then <b>Published application</b>, and fill it in:</div>
        <dl className="cf-fields">
          <dt>Subdomain</dt>
          <dd><span className="mono">media</span><span className="muted">or any name</span></dd>
          <dt>Domain</dt>
          <dd className="muted">Your domain</dd>
          <dt>Service URL</dt>
          <dd><span className="mono">{serviceUrl}</span><CopyButton text={serviceUrl} /></dd>
        </dl>
        <More>
          <li>If the form has a separate Type box, pick HTTP and enter {service} as the URL.</li>
          <li>Use one name in front of your domain. A longer one such as media.home.example.com needs a paid certificate.</li>
          <li>Don't put a Cloudflare Access login in front of it. Your apps sign in to this server themselves.</li>
        </More>
      </li>
      {showCheck && (
        <li>
          <div className="guide-title">Check your address</div>
          <CheckStep view={view} address={address} setAddress={setAddress} onChanged={onChanged} withField />
        </li>
      )}
    </ol>
  )
}

type ProxyPlace = 'docker' | 'host' | 'other'

/**
 * The port a proxy outside the container reaches this server on. Docker may
 * publish the server on another port than it listens on, so the port the
 * console was opened at wins; opened at a domain (no port), the server's own.
 */
function publishedPort(listening: number): number {
  return Number(window.location.port) || listening
}

/** Where the proxy reaches this server from, which decides the address in its configuration. */
function upstreamFor(place: ProxyPlace, port: number): string {
  if (place === 'docker') return `host.docker.internal:${port}`
  if (place === 'host') return `localhost:${port}`
  // The console's own address is a good guess only when it is a home-network one.
  const host = window.location.hostname
  const lan = (/^\d{1,3}(\.\d{1,3}){3}$/.test(host) && !host.startsWith('127.')) || host.endsWith('.local')
  return `${lan ? host : '<this computer\'s address>'}:${port}`
}

function ProxySteps({ view, address, setAddress, onChanged, showCheck }: GuideProps) {
  const [kind, setKind] = useState<'caddy' | 'nginx'>('caddy')
  const [place, setPlace] = useState<ProxyPlace>('docker')
  const typed = domainOf(address)
  const domain = typed || 'media.example.com'
  const sub = typed.split('.').length > 2 ? typed.split('.')[0] : 'media'
  const upstream = upstreamFor(place, publishedPort(view.port))
  const snippets = {
    caddy: `${domain} {\n\treverse_proxy ${upstream}\n}`,
    nginx: `server {\n    listen 80;\n    server_name ${domain};\n\n    location / {\n        proxy_pass http://${upstream};\n        proxy_set_header Host $host;\n        proxy_set_header X-Forwarded-Proto $scheme;\n        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;\n        proxy_buffering off;\n    }\n}`,
  }
  return (
    <ol className="guide">
      <li>
        <div className="guide-title">Your domain</div>
        <input id="outside-address" className="input mono" value={address} onChange={(e) => setAddress(e.target.value)} placeholder="media.example.com"
          inputMode="url" autoComplete="off" spellCheck={false} maxLength={512} aria-label="Your domain" />
      </li>
      <li>
        <div className="guide-title">Point it at your home</div>
        <div className="guide-text">Add this record where your domain's DNS is managed:</div>
        <dl className="cf-fields">
          <dt>Type</dt>
          <dd className="mono">A</dd>
          <dt>Name</dt>
          <dd className="mono">{sub}</dd>
          <dt>Value</dt>
          <dd className="muted">Your home's public IP address</dd>
          <dt>Proxy</dt>
          <dd className="muted">DNS only, if it's on Cloudflare</dd>
        </dl>
        <More>
          <li>To see your public IP address, search "what is my IP" on a device at home.</li>
          <li>If that address changes now and then, the record needs a dynamic DNS updater. The Cloudflare Tunnel avoids this.</li>
        </More>
      </li>
      <li>
        <div className="guide-title">Open ports 80 and 443</div>
        <div className="guide-text">In your router's <b>Port forwarding</b> settings, send TCP ports 80 and 443 to the computer that runs your proxy. Don't forward port {view.port} itself: the server should only be reached through the proxy.</div>
        <More>
          <li>Port 80 lets the proxy get its HTTPS certificate; 443 is what your apps use.</li>
          <li>The server believes what your proxy says about each visitor's address, as long as the request comes from your home network. Reached directly from the internet, it couldn't tell a visitor from the proxy.</li>
          <li>If your router's internet address differs from your public IP, your provider shares it between homes and ports can't be opened. Use the Cloudflare Tunnel instead.</li>
        </More>
      </li>
      <li>
        <div className="guide-title">Add it to your proxy</div>
        <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
          <span className="guide-text">Your proxy runs on</span>
          <div className="segmented small stack-narrow" role="group" aria-label="Where the proxy runs">
            <button type="button" aria-pressed={place === 'docker'} onClick={() => setPlace('docker')}>This computer, in Docker</button>
            <button type="button" aria-pressed={place === 'host'} onClick={() => setPlace('host')}>This computer</button>
            <button type="button" aria-pressed={place === 'other'} onClick={() => setPlace('other')}>Another computer</button>
          </div>
        </div>
        <div className="snippet">
          <div className="snippet-head">
            <div className="segmented small" role="group" aria-label="Proxy">
              <button type="button" aria-pressed={kind === 'caddy'} onClick={() => setKind('caddy')}>Caddy</button>
              <button type="button" aria-pressed={kind === 'nginx'} onClick={() => setKind('nginx')}>Nginx</button>
            </div>
            <CopyButton text={snippets[kind]} />
          </div>
          <pre className="snippet-body">{snippets[kind]}</pre>
        </div>
        <div className="guide-text">
          {kind === 'caddy'
            ? <>Add it to your Caddyfile and reload Caddy. It gets the HTTPS certificate by itself.</>
            : <>Add it as a site, reload Nginx, then run <span className="mono">certbot --nginx -d {domain}</span> for HTTPS.</>}
        </div>
        <More>
          {kind === 'caddy' && <li>Caddy in Docker reloads with <span className="mono">docker exec &lt;container&gt; caddy reload --config /etc/caddy/Caddyfile</span>.</li>}
          {place === 'docker' && <li>If the proxy can't find host.docker.internal (usual on Linux), add <span className="mono">extra_hosts: ["host.docker.internal:host-gateway"]</span> to its compose service and recreate it.</li>}
          {place === 'other' && <li>Replace &lt;this computer's address&gt; with this computer's home network address, for example 192.168.1.20.</li>}
          <li>A new DNS record can take a few minutes to be seen everywhere.</li>
        </More>
      </li>
      {showCheck && (
        <li>
          <div className="guide-title">Check your address</div>
          <CheckStep view={view} address={address} setAddress={setAddress} onChanged={onChanged} withField={false} />
        </li>
      )}
    </ol>
  )
}

/** The working address, once one is checked: what apps get, with the guide folded away below it. */
function AddressBox({ view, onChanged, onChange }: { view: OutsideView; onChanged: (v: OutsideView) => void; onChange: () => void }) {
  const [busy, setBusy] = useState(false)
  const [forgetting, setForgetting] = useState(false)
  const [result, setResult] = useState<OutsideCheckResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const tunnelDown = view.mode === 'tunnel' && view.tunnel.state !== 'connected'
  const state = tunnelDown ? TUNNEL_STATE[view.tunnel.state] : { label: 'Working', tone: 'ok' }

  const checkAgain = async () => {
    setBusy(true)
    setError(null)
    setResult(null)
    try {
      const res = await api<{ result: OutsideCheckResult; view: OutsideView }>('/outside/check', { body: { address: view.outsideUrl } })
      setResult(res.result)
      onChanged(res.view)
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  return (
    <section className="box">
      <div className="box-head">
        <h2>Your address</h2>
        <Status tone={state.tone} label={state.label} />
      </div>
      <dl className="dl">
        <dt>Address</dt>
        <dd className="row" style={{ gap: 8 }}><span className="mono" style={{ fontSize: 12.5 }}>{view.outsideUrl}</span><CopyButton text={view.outsideUrl} /></dd>
        <dt>Halo</dt>
        <dd className="row" style={{ gap: 8 }}><span className="mono" style={{ fontSize: 12.5 }}>{view.outsideUrl}/halo</span><CopyButton text={`${view.outsideUrl}/halo`} /></dd>
        <dt>Last Music Player</dt>
        <dd className="row" style={{ gap: 8 }}><span className="mono" style={{ fontSize: 12.5 }}>{view.outsideUrl}/music</span><CopyButton text={`${view.outsideUrl}/music`} /></dd>
      </dl>
      {(result || error || view.tunnel.error) && (
        <div className="box-body">
          {result?.ok && <div className="notice ok" role="status">It works. Your apps get this address, and Halo can sign in with it from anywhere.</div>}
          {result && !result.ok && <div className="notice error" role="alert">{result.message}</div>}
          {error && <div className="notice error" role="alert">{error}</div>}
          {!result && !error && view.mode === 'tunnel' && view.tunnel.error && <div className="notice error" role="status">{view.tunnel.error}</div>}
        </div>
      )}
      <div className="box-foot end">
        <button type="button" className="link-btn danger" disabled={busy} onClick={() => setForgetting(true)}>Forget</button>
        <button type="button" className="btn" onClick={onChange}>Change</button>
        <button type="button" className="btn primary" disabled={busy} onClick={() => void checkAgain()}><I.Refresh size={14} />{busy ? 'Checking…' : 'Check again'}</button>
      </div>
      {forgetting && (
        <Confirm
          title="Forget this address?"
          text={<>Apps stop being given <span className="mono">{view.outsideUrl}</span> until you check an address again. Your {view.mode === 'tunnel' ? 'tunnel' : 'proxy'} setup is kept.</>}
          action="Forget address"
          onConfirm={async () => onChanged(await api<OutsideView>('/outside/address', { method: 'DELETE' }))}
          onClose={() => setForgetting(false)}
        />
      )}
    </section>
  )
}

/** On a link here, asks for the domain the console is open at to be filled in. Never the address itself: a link could name anyone's. */
export const FILL_IN_DOMAIN_HERE = 'here'

export function OutsidePage() {
  const prefill = new URLSearchParams(window.location.search).has(FILL_IN_DOMAIN_HERE) ? (domainHere() ?? '') : ''
  const [view, setView] = useState<OutsideView | null>(null)
  const [address, setAddress] = useState(prefill)
  const [error, setError] = useState<string | null>(null)
  /** Set up already: the guide stays folded unless opened, or the address is being changed. */
  const [open, setOpen] = useState(false)
  const [changing, setChanging] = useState(false)
  const watching = view?.mode === 'tunnel' && view.tunnel.tokenSet
  /** When this page last changed the view itself: a poll sent before then carries the old state. */
  const localAt = useRef(0)
  const live = useData(async () => {
    const started = performance.now()
    return { view: await api<OutsideView>('/outside'), started }
  }, [], watching ? 3_000 : undefined)
  useEffect(() => {
    if (live.data && live.data.started >= localAt.current) setView(live.data.view)
  }, [live.data])
  // Start the domain field from the address already in use, once.
  const savedUrl = view?.outsideUrl ?? ''
  useEffect(() => {
    if (savedUrl) setAddress((a) => a || bare(savedUrl))
  }, [savedUrl])

  const update = (v: OutsideView) => {
    localAt.current = performance.now()
    setView(v)
    if (v.outsideUrl !== view?.outsideUrl) {
      setChanging(false)
      setOpen(false)
    }
  }

  const pick = async (mode: OutsideMode) => {
    if (mode === view?.mode) return
    setError(null)
    setChanging(false)
    setOpen(false)
    try {
      const v = await api<OutsideView>('/outside/mode', { method: 'PUT', body: { mode } })
      localAt.current = performance.now()
      setView(v)
      // Keep a half-typed domain when the other way in has no address yet.
      setAddress((a) => (v.outsideUrl ? bare(v.outsideUrl) : a))
    } catch (err) {
      setError(errorText(err))
    }
  }

  const working = !!view?.outsideUrl && !changing
  const guideOpen = !working || open
  const title = view?.mode === 'tunnel' ? 'Cloudflare Tunnel' : 'Your own reverse proxy'

  return (
    <>
      <header className="page-head">
        <h1>Outside access</h1>
        <p>Reach this server from anywhere at your own domain, with HTTPS.</p>
      </header>
      {(live.error || error) && <div className="notice error" role="alert">{live.error ?? error}</div>}
      {view && (
        <>
          <section className="box">
            <h2>How it's reached</h2>
            <div className="box-body"><ModeChoice view={view} onPick={(m) => void pick(m)} /></div>
          </section>
          {view.mode !== 'off' && working && (
            <AddressBox view={view} onChanged={update} onChange={() => { setChanging(true); requestAnimationFrame(() => document.getElementById('outside-address')?.focus()) }} />
          )}
          {view.mode !== 'off' && (
            <section className="box">
              <div className={`box-head${guideOpen ? '' : ' solo'}`}>
                {working ? (
                  <button type="button" className="disclosure" aria-expanded={guideOpen} onClick={() => setOpen(!open)}>
                    <span className="more-chevron" aria-hidden="true"><I.Up size={14} /></span>Setup steps · {title}
                  </button>
                ) : (
                  <h2>{title}</h2>
                )}
                {view.mode === 'tunnel' && view.tunnel.tokenSet && !working && <Status {...TUNNEL_STATE[view.tunnel.state]} />}
                {changing && <button type="button" className="btn small" onClick={() => setChanging(false)}>Cancel</button>}
              </div>
              {guideOpen && (view.mode === 'tunnel'
                ? <TunnelSteps view={view} address={address} setAddress={setAddress} onChanged={update} showCheck={!working} />
                : <ProxySteps view={view} address={address} setAddress={setAddress} onChanged={update} showCheck={!working} />)}
            </section>
          )}
        </>
      )}
    </>
  )
}
