import { type FormEvent, useEffect, useState } from 'react'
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

function Status({ tone, label }: { tone: string; label: string }) {
  return <span className={`svc-status ${tone}`}><span className="svc-dot" aria-hidden="true" />{label}</span>
}

/** What a way in that isn't chosen still keeps, so the owner sees switching only paused it. */
function pausedNote(view: OutsideView, way: OutsideMode): string | null {
  if (way === 'off' || way === view.mode) return null
  const address = view.saved[way].replace(/^https?:\/\//, '')
  if (way === 'tunnel' && view.tunnel.tokenSet) return address ? `Paused. Keeps its tunnel and ${address}.` : 'Paused. Keeps its tunnel.'
  if (way === 'proxy' && address) return `Paused. Keeps ${address}.`
  return null
}

function ModeChoice({ view, onPick }: { view: OutsideView; onPick: (m: OutsideMode) => void }) {
  const mode = view.mode
  const choices: Array<{ value: OutsideMode; title: string; text: string; tag?: string }> = [
    { value: 'tunnel', title: 'Cloudflare Tunnel', text: 'Works on any internet connection. No router changes. Needs a free Cloudflare account and a domain on Cloudflare.', tag: 'Recommended' },
    { value: 'proxy', title: 'My own reverse proxy', text: 'For a home with a public IP address: your router forwards ports 80 and 443 to a proxy such as Caddy or Nginx.', tag: 'Advanced' },
    { value: 'off', title: 'Home network only', text: 'Apps reach this server only on your home network.' },
  ]
  return (
    <div className="choice-grid" role="radiogroup" aria-label="How this server is reached">
      {choices.map((c) => (
        <button key={c.value} type="button" role="radio" aria-checked={mode === c.value} className="choice" onClick={() => onPick(c.value)}>
          <span className="choice-head">
            <span className="choice-radio" aria-hidden="true" />
            <span className="choice-title">{c.title}</span>
            {c.tag && <span className={`chip ${c.tag === 'Recommended' ? 'accent' : ''}`}>{c.tag}</span>}
          </span>
          <span className="choice-text">{c.text}</span>
          {pausedNote(view, c.value) && <span className="choice-note">{pausedNote(view, c.value)}</span>}
        </button>
      ))}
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
        <span className="chip ok">Saved</span>
        <span className="muted mono" style={{ fontSize: 12 }}>Tunnel {view.tunnel.tunnelId?.slice(0, 8)}…</span>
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

function TunnelBox({ view, onChanged }: { view: OutsideView; onChanged: (v: OutsideView) => void }) {
  const state = TUNNEL_STATE[view.tunnel.state]
  const service = `localhost:${view.port}`
  const serviceUrl = `http://${service}`
  return (
    <section className="box">
      <div className="box-head">
        <h2>Cloudflare Tunnel</h2>
        {view.tunnel.tokenSet && <Status tone={state.tone} label={state.label} />}
      </div>
      <ol className="guide">
        <li>
          <div className="guide-title">Create a tunnel in Cloudflare</div>
          <div className="guide-text">
            Open the <a href={CLOUDFLARE_DASHBOARD} target="_blank" rel="noopener noreferrer">Cloudflare dashboard <I.External size={12} /></a>, go to <b>Networking</b>, then <b>Tunnels</b>, and create a tunnel of type <b>Cloudflared</b>. Name it anything, for example Last Media Server.
          </div>
        </li>
        <li>
          <div className="guide-title">Paste its install command here</div>
          <div className="guide-text">Cloudflare shows a command to install the connector. Copy any of them; this server only needs the token inside and runs the tunnel itself.</div>
          <TokenForm view={view} onSaved={onChanged} />
          {view.tunnel.error && <div className="notice error" role="status" style={{ marginTop: 8 }}>{view.tunnel.error}</div>}
        </li>
        <li>
          <div className="guide-title">Give the tunnel your domain</div>
          <div className="guide-text">
            When the status above says <b>Connected</b>, open your tunnel in Cloudflare (<b>Networking</b>, <b>Tunnels</b>, then the tunnel's name). In its <b>Routes</b> box, select <b>Add route</b>, then <b>Published application</b>. Fill it in like this:
          </div>
          <dl className="cf-fields">
            <dt>Subdomain</dt>
            <dd><code className="code-chip">media</code><span className="muted">or any name you like</span></dd>
            <dt>Domain</dt>
            <dd><span className="muted">Pick your domain from the list</span></dd>
            <dt>Path</dt>
            <dd><span className="muted">Leave empty</span></dd>
            <dt>Service URL</dt>
            <dd><code className="code-chip">{serviceUrl}</code><CopyButton text={serviceUrl} /></dd>
          </dl>
          <div className="guide-text">If the form has a separate <b>Type</b> box, pick <b>HTTP</b> (not HTTPS) and enter <b>{service}</b> as the URL.</div>
          <div className="guide-text">Then save the route. Cloudflare creates the DNS record for you. Your address is the subdomain and domain together, for example <b>media.example.com</b>.</div>
          <ul className="guide-tips">
            <li>Use one name in front of your domain. A longer one such as media.home.example.com needs a paid certificate from Cloudflare, so HTTPS fails without it.</li>
            <li>Don't put a Cloudflare Access login in front of this address. Your apps sign in to this server themselves, and Access would block them.</li>
          </ul>
        </li>
        <li>
          <div className="guide-title">Check that it works</div>
          {view.tunnel.tokenSet && view.tunnel.state !== 'connected' && (
            <div className="guide-text">First wait until the status at the top of this box says <b>Connected</b>.</div>
          )}
          <div className="guide-text">
            Type your address in <b>Your address</b> below and select <b>Check and use</b>. The server calls itself through the internet to make sure it's really reachable. A new address can take a minute to start working, so if the check fails right after saving in Cloudflare, try again shortly.
          </div>
          <div className="guide-text">When it says <b>It works</b>, your apps get the address automatically. In Halo, sign in with the address it shows, ending in <b>/halo</b>.</div>
          {!view.outsideUrl && (
            <div><button type="button" className="btn small" onClick={() => document.getElementById('outside-address')?.focus()}>Go to Your address</button></div>
          )}
        </li>
      </ol>
    </section>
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

function ProxyBox({ address, setAddress, port }: { address: string; setAddress: (a: string) => void; port: number }) {
  const [kind, setKind] = useState<'caddy' | 'nginx'>('caddy')
  const [place, setPlace] = useState<ProxyPlace>('docker')
  const typed = address.trim().replace(/^https?:\/\//, '').replace(/[/?#].*$/, '').toLowerCase()
  const domain = typed || 'media.example.com'
  const sub = typed.split('.').length > 2 ? typed.split('.')[0] : 'media'
  const upstream = upstreamFor(place, port)
  const snippets = {
    caddy: `${domain} {\n\treverse_proxy ${upstream}\n}`,
    nginx: `server {\n    listen 80;\n    server_name ${domain};\n\n    location / {\n        proxy_pass http://${upstream};\n        proxy_set_header Host $host;\n        proxy_set_header X-Forwarded-Proto $scheme;\n        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;\n        proxy_buffering off;\n    }\n}`,
  }
  const reload = {
    caddy: (
      <>Add it to your <b>Caddyfile</b> and reload Caddy: <code className="code-chip">caddy reload</code>, or in Docker <code className="code-chip">docker exec &lt;caddy container&gt; caddy reload --config /etc/caddy/Caddyfile</code>. Caddy gets the HTTPS certificate by itself within a minute.</>
    ),
    nginx: (
      <>Save it as a site (for example <b>/etc/nginx/sites-available/{domain}</b>, linked into <b>sites-enabled</b>), run <code className="code-chip">sudo nginx -t</code> and <code className="code-chip">sudo systemctl reload nginx</code>. Then get the HTTPS certificate with <code className="code-chip">sudo certbot --nginx -d {domain}</code>, which adds the HTTPS part for you.</>
    ),
  }
  return (
    <section className="box">
      <h2>Your own reverse proxy</h2>
      <ol className="guide">
        <li>
          <div className="guide-title">Choose your domain</div>
          <div className="guide-text">The name your apps will use, for example media.example.com. The steps below fill it in for you.</div>
          <input id="outside-address" className="input mono" value={address} onChange={(e) => setAddress(e.target.value)} placeholder="media.example.com"
            inputMode="url" autoComplete="off" spellCheck={false} maxLength={512} aria-label="Domain" />
        </li>
        <li>
          <div className="guide-title">Point your domain at your home</div>
          <div className="guide-text">At the company that runs your domain's DNS (Cloudflare, your registrar, ...), add a record like this:</div>
          <dl className="cf-fields">
            <dt>Type</dt>
            <dd><code className="code-chip">A</code></dd>
            <dt>Name</dt>
            <dd><code className="code-chip">{sub}</code><span className="muted">the part in front of your domain</span></dd>
            <dt>Value</dt>
            <dd><span className="muted">Your home's public IP address. Search "what is my IP" on a device at home to see it.</span></dd>
            <dt>Proxy</dt>
            <dd><span className="muted">On Cloudflare, set it to <b>DNS only</b> (grey cloud)</span></dd>
          </dl>
          <ul className="guide-tips">
            <li>If your home's IP address changes now and then, you also need a dynamic DNS updater, or the record goes stale. The Cloudflare Tunnel avoids this.</li>
          </ul>
        </li>
        <li>
          <div className="guide-title">Open two ports on your router</div>
          <div className="guide-text">In your router's settings, usually under <b>Port forwarding</b> or <b>Virtual server</b>, send these to the computer that runs your proxy:</div>
          <dl className="cf-fields">
            <dt>80 TCP</dt>
            <dd><span className="muted">Lets the proxy prove it owns the domain to get its HTTPS certificate</span></dd>
            <dt>443 TCP</dt>
            <dd><span className="muted">HTTPS, what your apps use</span></dd>
          </dl>
          <ul className="guide-tips">
            <li>If the address your router shows for its internet side differs from your public IP, your provider shares one address between homes (CGNAT) and ports can't be opened. Use the Cloudflare Tunnel instead.</li>
          </ul>
        </li>
        <li>
          <div className="guide-title">Send the domain to this server</div>
          <div className="guide-text">Where does your proxy run?</div>
          <div className="segmented" role="group" aria-label="Where the proxy runs" style={{ alignSelf: 'flex-start', flexWrap: 'wrap' }}>
            <button type="button" aria-pressed={place === 'docker'} onClick={() => setPlace('docker')}>This computer, in Docker</button>
            <button type="button" aria-pressed={place === 'host'} onClick={() => setPlace('host')}>This computer</button>
            <button type="button" aria-pressed={place === 'other'} onClick={() => setPlace('other')}>Another computer</button>
          </div>
          {place === 'other' && (
            <div className="guide-text">Use this computer's address on your home network in place of <b>{'<this computer\'s address>'}</b>, for example 192.168.1.20. Your router's list of devices shows it.</div>
          )}
          {place === 'docker' && (
            <ul className="guide-tips">
              <li>If your proxy's log says it can't find host.docker.internal (usual on Linux), add <code className="code-chip">extra_hosts: ["host.docker.internal:host-gateway"]</code> to the proxy's service in its compose file and recreate it.</li>
            </ul>
          )}
          <div className="guide-text">
            {typed ? <>This is filled in for <b>{typed}</b>. </> : <>Enter your domain in step 1 and this fills it in. </>}
            Copy it into your proxy's configuration:
          </div>
          <div className="snippet">
            <div className="snippet-head">
              <div className="segmented" role="group" aria-label="Proxy">
                <button type="button" aria-pressed={kind === 'caddy'} onClick={() => setKind('caddy')}>Caddy</button>
                <button type="button" aria-pressed={kind === 'nginx'} onClick={() => setKind('nginx')}>Nginx</button>
              </div>
              <CopyButton text={snippets[kind]} />
            </div>
            <pre className="snippet-body">{snippets[kind]}</pre>
          </div>
          <div className="guide-text">{reload[kind]}</div>
        </li>
        <li>
          <div className="guide-title">Check that it works</div>
          <div className="guide-text">
            Select <b>Check and use</b> below. The server calls itself through the internet to make sure it's really reachable. If it fails, the message says which part to look at: the DNS record, the router, the certificate, or the proxy's configuration. A new DNS record can take a few minutes to be seen everywhere.
          </div>
          <div className="guide-text">When it says <b>It works</b>, your apps get the address automatically. In Halo, sign in with the address it shows, ending in <b>/halo</b>.</div>
        </li>
      </ol>
    </section>
  )
}

function AddressBox({ view, address, setAddress, onChanged, fieldAbove }: {
  view: OutsideView
  address: string
  setAddress: (a: string) => void
  onChanged: (v: OutsideView) => void
  /** The domain is typed in the guide above (proxy setup), so this box only checks it. */
  fieldAbove: boolean
}) {
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<OutsideCheckResult | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [editing, setEditing] = useState(!view.outsideUrl)
  useEffect(() => setEditing(!view.outsideUrl), [view.outsideUrl])

  const check = async (e?: FormEvent) => {
    e?.preventDefault()
    setBusy(true)
    setError(null)
    setResult(null)
    try {
      const res = await api<{ result: OutsideCheckResult; view: OutsideView }>('/outside/check', { body: { address: address.trim() || view.outsideUrl } })
      setResult(res.result)
      onChanged(res.view)
    } catch (err) {
      setError(errorText(err))
    } finally {
      setBusy(false)
    }
  }

  const forget = async () => onChanged(await api<OutsideView>('/outside/address', { method: 'DELETE' }))

  return (
    <section className="box">
      <div className="box-head">
        <h2>Your address</h2>
        {view.outsideUrl && !editing && <Status tone="ok" label="Working" />}
      </div>
      {view.outsideUrl && !editing ? (
        <>
          <dl className="dl">
            <dt>Address</dt>
            <dd className="row" style={{ gap: 8 }}><span className="mono" style={{ fontSize: 12.5 }}>{view.outsideUrl}</span><CopyButton text={view.outsideUrl} /></dd>
            <dt>Halo</dt>
            <dd className="row" style={{ gap: 8 }}><span className="mono" style={{ fontSize: 12.5 }}>{view.outsideUrl}/halo</span><CopyButton text={`${view.outsideUrl}/halo`} /></dd>
          </dl>
          {result?.ok && <div className="box-body"><div className="notice ok" role="status">It works. Your apps now get this address, and Halo can sign in with it from anywhere.</div></div>}
          {result && !result.ok && <div className="box-body"><div className="notice error" role="alert">{result.message}</div></div>}
          {error && <div className="box-body"><div className="notice error" role="alert">{error}</div></div>}
          <div className="box-foot end">
            <button type="button" className="link-btn danger" onClick={() => void forget()}>Forget</button>
            <button type="button" className="btn" onClick={() => {
              setAddress(view.outsideUrl.replace(/^https?:\/\//, ''))
              setEditing(true)
              if (fieldAbove) requestAnimationFrame(() => document.getElementById('outside-address')?.focus())
            }}>Change</button>
            <button type="button" className="btn primary" disabled={busy} onClick={() => void check()}><I.Refresh size={14} />{busy ? 'Checking…' : 'Check again'}</button>
          </div>
        </>
      ) : (
        <form onSubmit={check}>
          <div className="box-body form" style={{ gap: 10 }}>
            {fieldAbove ? (
              <div className="guide-text">
                {address.trim() ? <>Domain: <b className="mono">{address.trim()}</b> (from step 1)</> : <>Enter your domain in step 1 first.</>}
              </div>
            ) : (
              <>
                <label className="label" htmlFor="outside-address">Domain</label>
                <input id="outside-address" className="input mono" value={address} onChange={(e) => setAddress(e.target.value)} placeholder="media.example.com" inputMode="url" autoComplete="off" spellCheck={false} maxLength={512} />
              </>
            )}
            {result && !result.ok && <div className="notice error" role="alert">{result.message}</div>}
            {error && <div className="notice error" role="alert">{error}</div>}
          </div>
          <div className="box-foot end">
            {view.outsideUrl && <button type="button" className="btn" onClick={() => setEditing(false)}>Cancel</button>}
            <button type="submit" className="btn primary" disabled={busy || !address.trim()}>{busy ? 'Checking…' : 'Check and use'}</button>
          </div>
        </form>
      )}
    </section>
  )
}

export function OutsidePage() {
  const prefill = new URLSearchParams(window.location.search).get('address') ?? ''
  const [view, setView] = useState<OutsideView | null>(null)
  const [address, setAddress] = useState(prefill)
  const [error, setError] = useState<string | null>(null)
  const watching = view?.mode === 'tunnel' && view.tunnel.tokenSet
  const live = useData(() => api<OutsideView>('/outside'), [], watching ? 3_000 : undefined)
  useEffect(() => {
    if (live.data) setView(live.data)
  }, [live.data])
  // Start the guide's domain field from the address already in use, once.
  const savedUrl = view?.outsideUrl ?? ''
  useEffect(() => {
    if (savedUrl) setAddress((a) => a || savedUrl.replace(/^https?:\/\//, ''))
  }, [savedUrl])

  const pick = async (mode: OutsideMode) => {
    if (mode === view?.mode) return
    setError(null)
    try {
      setView(await api<OutsideView>('/outside/mode', { method: 'PUT', body: { mode } }))
    } catch (err) {
      setError(errorText(err))
    }
  }

  return (
    <>
      <header className="page-head">
        <h1>Outside access</h1>
        <p>Reach this server from anywhere, at your own domain, with HTTPS. Halo, Last Music Player and Subsonic apps then work away from home too.</p>
      </header>
      {(live.error || error) && <div className="notice error" role="alert">{live.error ?? error}</div>}
      {view && (
        <>
          <section className="box">
            <h2>How it's reached</h2>
            <div className="box-body"><ModeChoice view={view} onPick={(m) => void pick(m)} /></div>
          </section>
          {view.mode === 'tunnel' && <TunnelBox view={view} onChanged={setView} />}
          {view.mode === 'proxy' && <ProxyBox address={address} setAddress={setAddress} port={publishedPort(view.port)} />}
          {view.mode !== 'off' && <AddressBox view={view} address={address} setAddress={setAddress} onChanged={setView} fieldAbove={view.mode === 'proxy'} />}
        </>
      )}
    </>
  )
}
