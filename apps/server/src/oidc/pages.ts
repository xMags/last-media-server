/**
 * The few pages the built-in sign-in service shows in a browser: sign in,
 * sign out, and errors. Plain server-rendered HTML in the console's colours,
 * with no script, so the strict content policy below holds.
 */

/** No script, nothing from elsewhere, never framed. Inline styles only. */
export const PAGE_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'"

export const PAGE_HEADERS: Record<string, string> = {
  'content-type': 'text/html; charset=utf-8',
  'content-security-policy': PAGE_CSP,
  'x-content-type-options': 'nosniff',
  // Not no-referrer: with that, browsers send `Origin: null` on the page's own form, and the
  // sign-in refuses forms whose origin isn't this server. same-origin still sends nothing elsewhere.
  'referrer-policy': 'same-origin',
  'cache-control': 'no-store',
  'x-frame-options': 'DENY',
}

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch] ?? ch)
}

const STYLE = `
:root { color-scheme: dark; --ground:#0B0D12; --surface:#12151C; --border:#232834; --control:#181C25; --text-1:#E7EAF0; --text-2:#C9CED8; --text-3:#A3AAB8; --accent:#2DD4BF; --accent-hover:#5EEAD4; --accent-ink:#04201C; --danger-tint:rgba(255,107,107,.1); --danger-stroke:rgba(255,107,107,.4); --danger-ink:#ffb3b3; }
@media (prefers-color-scheme: light) { :root { color-scheme: light; --ground:#F4F5F8; --surface:#FFFFFF; --border:#DDE1E8; --control:#FFFFFF; --text-1:#11151C; --text-2:#2B323D; --text-3:#4A5261; --accent:#0F766E; --accent-hover:#115E59; --accent-ink:#FFFFFF; --danger-tint:rgba(196,43,28,.08); --danger-stroke:rgba(196,43,28,.35); --danger-ink:#9f1d12; } }
* { box-sizing: border-box; }
body { margin:0; min-height:100vh; display:grid; place-items:center; background:var(--ground); color:var(--text-2); font:14px/1.5 Inter, system-ui, -apple-system, "Segoe UI", sans-serif; padding:24px; }
.card { width:100%; max-width:380px; background:var(--surface); border:1px solid var(--border); border-radius:12px; padding:28px; display:flex; flex-direction:column; gap:16px; }
.brand { font:500 11px ui-monospace, "JetBrains Mono", monospace; letter-spacing:.1em; text-transform:uppercase; color:var(--text-3); }
h1 { margin:0; font-size:22px; font-weight:600; color:var(--text-1); }
p { margin:0; color:var(--text-3); }
b { color:var(--text-1); font-weight:600; }
label { display:flex; flex-direction:column; gap:6px; font-weight:500; color:var(--text-2); }
input { height:36px; padding:0 12px; border-radius:6px; border:1px solid var(--border); background:var(--control); color:var(--text-1); font:inherit; }
input:focus { outline:2px solid var(--accent); outline-offset:1px; }
.btn { height:36px; padding:0 14px; border-radius:6px; border:1px solid var(--border); background:var(--control); color:var(--text-1); font-family:inherit; font-size:14px; font-weight:500; cursor:pointer; display:inline-flex; align-items:center; justify-content:center; text-decoration:none; }
.btn.primary { background:var(--accent); border-color:var(--accent); color:var(--accent-ink); font-weight:600; }
.btn.primary:hover { background:var(--accent-hover); border-color:var(--accent-hover); }
.row { display:flex; gap:8px; }
.row .btn { flex:1; }
.error { padding:10px 14px; border-radius:8px; border:1px solid var(--danger-stroke); background:var(--danger-tint); color:var(--danger-ink); }
.code-input input { width:100%; height:44px; text-align:center; text-transform:uppercase; letter-spacing:.12em; font:600 18px ui-monospace, "JetBrains Mono", monospace; }
.code { display:block; padding:12px; border-radius:8px; border:1px solid var(--border); background:var(--control); color:var(--text-1); text-align:center; letter-spacing:.12em; font:600 24px ui-monospace, "JetBrains Mono", monospace; }
`

function page(title: string, serverName: string, body: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${escapeHtml(title)}</title>
<style>${STYLE}</style>
</head>
<body>
<main class="card">
<div class="brand">${escapeHtml(serverName)}</div>
${body}
</main>
</body>
</html>`
}

export function signInPage(opts: { serverName: string; appName: string; action: string; abort: string; name?: string; error?: string }): string {
  return page(
    `Sign in to ${opts.serverName}`,
    opts.serverName,
    `<h1>Sign in</h1>
<p><b>${escapeHtml(opts.appName)}</b> wants to use your account on this server.</p>
${opts.error ? `<div class="error" role="alert">${escapeHtml(opts.error)}</div>` : ''}
<form method="post" action="${escapeHtml(opts.action)}" style="display:flex;flex-direction:column;gap:14px">
<label>Name<input name="name" value="${escapeHtml(opts.name ?? '')}" autocomplete="username" required maxlength="64" ${opts.name ? '' : 'autofocus'}></label>
<label>Password<input name="password" type="password" autocomplete="current-password" required maxlength="256" ${opts.name ? 'autofocus' : ''}></label>
<button type="submit" class="btn primary">Sign in</button>
</form>
<a class="btn" href="${escapeHtml(opts.abort)}">Cancel</a>`,
  )
}

export function confirmPage(opts: { serverName: string; appName: string; name: string; action: string; abort: string }): string {
  return page(
    `Continue to ${opts.appName}`,
    opts.serverName,
    `<h1>Continue as ${escapeHtml(opts.name)}?</h1>
<p><b>${escapeHtml(opts.appName)}</b> wants to use your account on this server. You're already signed in here.</p>
<form method="post" action="${escapeHtml(opts.action)}" style="display:flex;flex-direction:column">
<button type="submit" class="btn primary" autofocus>Continue</button>
</form>
<a class="btn" href="${escapeHtml(opts.abort)}">Cancel</a>`,
  )
}

/** `form` is the library's own sign-out form (it carries its anti-forgery field); the buttons submit it. */
export function signOutPage(serverName: string, form: string): string {
  return page(
    'Sign out',
    serverName,
    `<h1>Sign out?</h1>
<p>This signs you out of ${escapeHtml(serverName)} in this browser.</p>
${form}
<div class="row">
<button type="submit" class="btn" form="op.logoutForm">Stay signed in</button>
<button type="submit" class="btn primary" form="op.logoutForm" name="logout" value="yes" autofocus>Sign out</button>
</div>`,
  )
}

/**
 * Where a TV's code is typed. `form` is the library's own code form (it
 * carries its anti-forgery field and the code box); the button submits it.
 */
export function deviceCodePage(serverName: string, form: string, error?: string): string {
  return page(
    'Sign in a TV',
    serverName,
    `<h1>Sign in a TV</h1>
<p>Enter the code shown on your TV.</p>
${error ? `<div class="error" role="alert">${escapeHtml(error)}</div>` : ''}
<div class="code-input">${form}</div>
<button type="submit" class="btn primary" form="op.deviceInputForm">Continue</button>`,
  )
}

/**
 * Asked before a TV's sign-in goes on, so a code someone else sent can't
 * sign their device in to this account unnoticed. `form` is the library's
 * confirmation form; both buttons submit it, Cancel with `abort`.
 */
export function deviceConfirmPage(opts: { serverName: string; appName: string; userCode: string; form: string }): string {
  return page(
    `Sign in ${opts.appName} on a TV`,
    opts.serverName,
    `<h1>Sign in ${escapeHtml(opts.appName)} on your TV?</h1>
<p>Continue only if your TV shows this code. If you didn't start this, cancel.</p>
<span class="code">${escapeHtml(opts.userCode)}</span>
${opts.form}
<div class="row">
<button type="submit" class="btn" form="op.deviceConfirmForm" name="abort" value="yes">Cancel</button>
<button type="submit" class="btn primary" form="op.deviceConfirmForm" autofocus>Continue</button>
</div>`,
  )
}

export function messagePage(serverName: string, title: string, text: string): string {
  return page(title, serverName, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(text)}</p>`)
}
