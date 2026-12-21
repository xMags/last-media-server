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

function ProxyBox({ address }: { address: string }) {
  const [kind, setKind] = useState<'caddy' | 'nginx'>('caddy')
  const domain = (address.trim().replace(/^https?:\/\//, '').replace(/[/?#].*$/, '') || 'media.example.com').toLowerCase()
  const upstream = `${window.location.hostname === 'localhost' ? '<this server address>' : window.location.hostname}:${window.location.port || '4810'}`
  const snippets = {
    caddy: `${domain} {\n\treverse_proxy ${upstream}\n}`,
    nginx: `server {\n    listen 443 ssl;\n    server_name ${domain};\n    # ssl_certificate and ssl_certificate_key from your certificate tool\n\n    client_max_body_size 64k;\n    location / {\n        proxy_pass http://${upstream};\n        proxy_set_header Host $host;\n        proxy_set_header X-Forwarded-Proto $scheme;\n        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;\n        proxy_buffering off;\n    }\n}`,
  }
  return (
    <section className="box">
      <h2>Your own reverse proxy</h2>
      <ol className="guide">
        <li>
          <div className="guide-title">Point your domain at your home</div>
          <div className="guide-text">At your domain's DNS provider, add an <b>A</b> record for the domain with your home's public IP address. On your router, forward ports <b>80</b> and <b>443</b> to the machine that runs your proxy.</div>
        </li>
        <li>
          <div className="guide-title">Send the domain to this server</div>
          <div className="guide-text">Add this to your proxy's configuration and reload it. Caddy gets the HTTPS certificate by itself.</div>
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
        </li>
        <li>
          <div className="guide-title">Check it below</div>
          <div className="guide-text">Enter the domain under <b>Your address</b>. The server checks it reaches this server, then gives it to your apps.</div>
        </li>
      </ol>
    </section>
  )
}

function AddressBox({ view, address, setAddress, onChanged }: { view: OutsideView; address: string; setAddress: (a: string) => void; onChanged: (v: OutsideView) => void }) {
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
            <button type="button" className="btn" onClick={() => { setAddress(view.outsideUrl); setEditing(true) }}>Change</button>
            <button type="button" className="btn primary" disabled={busy} onClick={() => void check()}><I.Refresh size={14} />{busy ? 'Checking…' : 'Check again'}</button>
          </div>
        </>
      ) : (
        <form onSubmit={check}>
          <div className="box-body form" style={{ gap: 10 }}>
            <label className="label" htmlFor="outside-address">Domain</label>
            <input id="outside-address" className="input mono" value={address} onChange={(e) => setAddress(e.target.value)} placeholder="media.example.com" inputMode="url" autoComplete="off" spellCheck={false} maxLength={512} />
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
          {view.mode === 'proxy' && <ProxyBox address={address || view.outsideUrl} />}
          {view.mode !== 'off' && <AddressBox view={view} address={address} setAddress={setAddress} onChanged={setView} />}
        </>
      )}
    </>
  )
}
