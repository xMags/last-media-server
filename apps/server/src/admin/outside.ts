import { Hono } from 'hono'
import { z } from 'zod'
import type { AppDeps, AppEnv } from '../context.js'
import { ApiError } from '../http/errors.js'
import { readJson } from '../http/validate.js'
import { OutsideError } from '../outside/service.js'
import { requireOwner } from './middleware.js'

const ModeBody = z.object({ mode: z.enum(['off', 'tunnel', 'proxy']) })
const TokenBody = z.object({ token: z.string().min(1).max(8192) })
const CheckBody = z.object({ address: z.string().min(1).max(512) })

/** Outside access, all from the console: the way in, the tunnel token, and the address check. Owner only. */
export function outsideRoutes(deps: AppDeps) {
  const app = new Hono<AppEnv>()
  app.use('*', requireOwner(deps))
  const outside = deps.outside

  const guard = async <T>(fn: () => Promise<T> | T): Promise<T> => {
    try {
      return await fn()
    } catch (err) {
      if (err instanceof OutsideError) throw new ApiError(400, 'outside_failed', err.message)
      throw err
    }
  }

  app.get('/', (c) => c.json(outside.view()))

  app.put('/mode', async (c) => {
    const { mode } = await readJson(c, ModeBody)
    await guard(() => outside.setMode(mode))
    return c.json(outside.view())
  })

  app.put('/tunnel', async (c) => {
    const { token } = await readJson(c, TokenBody)
    await guard(() => outside.saveToken(token))
    return c.json(outside.view())
  })

  app.delete('/tunnel', async (c) => {
    await outside.removeToken()
    return c.json(outside.view())
  })

  app.post('/check', async (c) => {
    const { address } = await readJson(c, CheckBody)
    const result = await guard(() => outside.check(address))
    return c.json({ result, view: outside.view() })
  })

  app.delete('/address', (c) => {
    outside.clearAddress()
    return c.json(outside.view())
  })

  return app
}
