/**
 * Requests to linked services. Every call has a deadline and a size cap, and
 * follows no redirects, so a slow or hostile service can't stall a request or
 * point this server somewhere else. Home-network addresses are allowed on
 * purpose: only the owner adds services, and home servers are the usual case.
 */

export class LinkError extends Error {
  constructor(message: string) {
    super(message)
  }
}

export interface LinkRequest {
  method?: 'GET' | 'POST'
  body?: unknown
  headers?: Record<string, string>
  timeoutMs?: number
  maxBytes?: number
}

export type FetchLike = typeof fetch

export async function fetchJson(url: string, req: LinkRequest = {}, doFetch: FetchLike = fetch): Promise<unknown> {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    throw new LinkError('The address is not valid.')
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new LinkError('Only http and https addresses work.')
  const maxBytes = req.maxBytes ?? 2 * 1024 * 1024
  let res: Response
  try {
    res = await doFetch(parsed, {
      method: req.method ?? 'GET',
      redirect: 'error',
      signal: AbortSignal.timeout(req.timeoutMs ?? 8000),
      headers: { accept: 'application/json', 'user-agent': 'LastMediaServer', ...(req.body !== undefined && { 'content-type': 'application/json' }), ...req.headers },
      body: req.body !== undefined ? JSON.stringify(req.body) : undefined,
    })
  } catch (err) {
    const name = (err as Error).name
    throw new LinkError(name === 'TimeoutError' || name === 'AbortError' ? 'The service took too long to answer.' : "Couldn't reach the service.")
  }
  if (res.status === 401 || res.status === 403) throw new LinkError('The service refused the key.')
  if (!res.ok) throw new LinkError(`The service answered with HTTP ${res.status}.`)
  const declared = Number(res.headers.get('content-length') ?? 0)
  if (declared > maxBytes) throw new LinkError('The service sent too much data.')
  const reader = res.body?.getReader()
  if (!reader) throw new LinkError('The service sent an empty answer.')
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > maxBytes) {
      await reader.cancel()
      throw new LinkError('The service sent too much data.')
    }
    chunks.push(value)
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new LinkError("The service's answer wasn't valid JSON.")
  }
}

/** Short-lived memory of answers, so several apps asking about the same title don't each hit the service. */
export class TtlCache<T> {
  private items = new Map<string, { at: number; value: T }>()
  constructor(
    private readonly ttlMs: number,
    private readonly max = 500,
  ) {}

  get(key: string, now = Date.now()): T | undefined {
    const hit = this.items.get(key)
    if (!hit) return undefined
    if (now - hit.at > this.ttlMs) {
      this.items.delete(key)
      return undefined
    }
    return hit.value
  }

  set(key: string, value: T, now = Date.now()): void {
    this.items.delete(key)
    this.items.set(key, { at: now, value })
    if (this.items.size > this.max) this.items.delete(this.items.keys().next().value!)
  }
}
