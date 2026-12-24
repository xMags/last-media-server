/**
 * `fetchImpl`, except that an answer larger than `maxBytes` fails while it is read. The
 * bytes are counted after unpacking: a small compressed answer can hold more than this
 * server's memory.
 */
export function limitAnswers(fetchImpl: typeof fetch, maxBytes: number): typeof fetch {
  return async (input, init) => {
    const res = await fetchImpl(input, init)
    if (!res.body) return res

    const body = res.body.pipeThrough(byteLimit(maxBytes))
    return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers })
  }
}

function byteLimit(maxBytes: number): TransformStream<Uint8Array, Uint8Array> {
  let received = 0
  return new TransformStream({
    transform(chunk, controller) {
      received += chunk.byteLength
      if (received > maxBytes) controller.error(new Error('The answer is too large.'))
      else controller.enqueue(chunk)
    },
  })
}
