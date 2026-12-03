import { Schema } from 'effect'
import { vi } from 'vite-plus/test'

/**
 * The one way a test hands `fetch` back a canned answer.
 *
 * The status comes first in `jsonResponse`, matching `fetch`/`Response` and the
 * `status` a test reads out loud; the reversed `(body, status)` form one client
 * test used to keep is exactly the trap this module removes.
 */

export const jsonResponse = (
  status: number,
  body: Schema.Json,
  etag?: string,
): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers:
      etag === undefined
        ? { 'content-type': 'application/json' }
        : { 'content-type': 'application/json', etag },
  })

/** Stub `fetch` with one response (or a thrown error) and return the mock. */
export const stubFetch = (
  response: Response | Error | (() => Response | Error),
) => {
  const fetchMock = vi.fn(
    async (
      _input: RequestInfo | URL,
      _init?: RequestInit,
    ): Promise<Response> => {
      const next = response instanceof Function ? response() : response

      if (next instanceof Error) {
        throw next
      }

      // A Response body can be read once, so every request gets its own copy.
      return next.clone()
    },
  )

  vi.stubGlobal('fetch', fetchMock)

  return fetchMock
}
