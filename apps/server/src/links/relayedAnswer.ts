import { ApiError } from '../http/errors.js'
import type { Logger } from '../log.js'
import { LinkError } from './http.js'

/** A linked service's file as it is opened, or the error an app gets; trouble over there is answered as such. */
export async function relayedAnswer(log: Logger, opening: Promise<Response | null>): Promise<Response> {
  const media = await opening.catch((err: unknown) => {
    const reason = err instanceof LinkError ? err.message : 'The service could not be read.'
    log.debug('Linked media failed', { error: reason })
    throw new ApiError(502, 'linked_service_failed', reason)
  })
  if (!media) throw new ApiError(404, 'not_found', "That isn't on this server.")
  return media
}
