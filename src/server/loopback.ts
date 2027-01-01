/**
 * "Is this request from this computer?": the check that keeps charts closed to the network when
 * an app runs in local development without a PermissionProvider.
 *
 * Both must hold (the same rules as the log viewer, RFC-0004, applied strictly):
 * - the request is **addressed** to a loopback host (`localhost`, `127.0.0.1` or `[::1]`, any
 *   port) in its URL and, when sent, its `Host` header; lookalikes such as `localhost.example.test`
 *   or `127.0.0.1.nip.io` are not loopback;
 * - the **peer** (the socket's remote address, `clientAddress` in the framework's hook payload,
 *   never a forwarded header) is a loopback address. An unknown peer is not loopback: the `Host`
 *   header alone is chosen by the client, so it can't open anything;
 * - the request carries **no proxy header** (`Forwarded`, `X-Forwarded-For`, `X-Real-IP`). A
 *   reverse proxy on the same machine connects from loopback and may send `Host: localhost`, so
 *   without this rule every request it forwards from the network would look local.
 *
 * @module
 */
import { BlockList, isIP } from 'node:net'

/** `localhost`, `127.0.0.1` or `[::1]`, with an optional port. Nothing else. */
const LOOPBACK_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::(\d{1,5}))?$/i

/** Headers a reverse proxy adds: a request carrying one came from elsewhere. */
const PROXY_HEADERS = ['forwarded', 'x-forwarded-for', 'x-real-ip'] as const

/** Loopback peers: `127.0.0.0/8` and `::1` (BlockList also matches `::ffff:127.x.x.x`). */
const LOOPBACK_PEERS: BlockList = (() => {
  const list = new BlockList()
  list.addSubnet('127.0.0.0', 8, 'ipv4')
  list.addAddress('::1', 'ipv6')
  return list
})()

/**
 * Is `host` (a `Host` header or URL host) exactly a loopback name with an optional valid port?
 *
 * @example
 * isLoopbackHost('localhost:3000') // true
 * isLoopbackHost('localhost.example.test') // false
 */
export function isLoopbackHost(host: string | null | undefined): boolean {
  if (!host) return false
  const match = LOOPBACK_HOST.exec(host.trim())
  if (!match) return false
  const port = match[1]
  return port === undefined || (Number(port) >= 1 && Number(port) <= 65_535)
}

/**
 * Is `ip` a loopback address (`127.0.0.0/8`, `::1`, or IPv4-mapped `::ffff:127.x.x.x`)?
 * Anything that isn't an IP address is `false`.
 *
 * @example
 * isLoopbackAddress('::ffff:127.0.0.1') // true
 */
export function isLoopbackAddress(ip: string | null | undefined): boolean {
  if (!ip) return false
  const family = isIP(ip)
  if (family === 0) return false
  return LOOPBACK_PEERS.check(ip, family === 4 ? 'ipv4' : 'ipv6')
}

/**
 * Is the request addressed to loopback **and** from a loopback peer? An unknown peer is `false`.
 *
 * @example
 * isLocalRequest(new Request('http://localhost:3000/api/_charts/manifest'), '127.0.0.1') // true
 */
export function isLocalRequest(request: Request, clientAddress: string | undefined): boolean {
  if (!isLoopbackAddress(clientAddress)) return false
  for (const name of PROXY_HEADERS) if (request.headers.has(name)) return false
  const header = request.headers.get('host')
  if (header !== null && !isLoopbackHost(header)) return false
  // A Request's url is always absolute and valid (the constructor checks it).
  return isLoopbackHost(new URL(request.url).host)
}
