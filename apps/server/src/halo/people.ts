import { Hono, type Context } from 'hono'
import { FixedWindowLimiter } from '../auth/rateLimit.js'
import type { AppDeps } from '../context.js'
import type { HaloAuthVariables } from './auth.js'
import { type RouteAnswer, lookupAnswer, peopleSearchAnswer, personAnswer } from './core/people/answers.js'
import type { TmdbClient } from './core/people/tmdb.js'

/** People and lookup requests one member may make a minute, together: each can cost several TMDB calls on the owner's key. */
const REQUESTS_PER_MINUTE = 60

type PeopleContext = Context<{ Variables: HaloAuthVariables }>

/** People search, person pages and pasted IMDb or TVDB links, answered by Halo's own code with the owner's TMDB key. */
export function peopleRoutes(deps: AppDeps) {
  const limiter = new FixedWindowLimiter(REQUESTS_PER_MINUTE, 60_000)
  const logFailure = (where: string, failure: string) => deps.log.warn('TMDB lookup failed', { where, failure })

  /** 404 without a working key, 429 past the member's budget, else the answer. */
  const answer = async (c: PeopleContext, ask: (client: TmdbClient) => Promise<RouteAnswer>): Promise<Response> => {
    const client = deps.tmdb.client()
    if (!client) return c.json({ error: 'not_available' }, 404)

    const member = c.get('haloUser').publicId
    const retryAfter = limiter.retryAfter(member)
    if (retryAfter > 0) {
      c.header('Retry-After', String(retryAfter))
      return c.json({ error: 'rate_limited', retryAfter }, 429)
    }
    limiter.hit(member)

    const { status, body } = await ask(client)
    return c.json(body as object, status)
  }

  const app = new Hono<{ Variables: HaloAuthVariables }>()

  app.get('/people/search', (c) => answer(c, (client) => peopleSearchAnswer(client, c.req.query('q'), logFailure)))

  app.get('/people/:tmdbId', (c) => answer(c, (client) => personAnswer(client, c.req.param('tmdbId'), logFailure)))

  app.get('/lookup', (c) =>
    answer(c, (client) => lookupAnswer(client, c.req.query('source'), c.req.query('id'), logFailure)),
  )

  return app
}
