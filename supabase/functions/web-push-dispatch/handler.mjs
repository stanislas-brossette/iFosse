import { Buffer } from 'node:buffer'
import { createECDH, timingSafeEqual } from 'node:crypto'

const targets = {
  preview: { api: 'https://btpojwwwsxrepsehmxbm.supabase.co', origin: 'https://ifosse-staging.netlify.app' },
  production: { api: 'https://qjrpxuatsnvrqxhzklzq.supabase.co', origin: 'https://ifosse.netlify.app' },
}
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const publicKeyPattern = /^B[A-Za-z0-9_-]{86}$/
const tokenPattern = /^[A-Za-z0-9_-]{32,128}$/
const providerToken = '[A-Za-z0-9._~+%:=_-]{1,2048}'
const appleHost = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+push\.apple\.com$/
const applePath = new RegExp(`^/${providerToken}$`)
const chromePath = new RegExp(`^/(?:fcm/send|wp)/${providerToken}$`)
const firefoxPath = new RegExp(`^/wpush/v[12]/${providerToken}$`)
const maxBatch = 10

export function isTrustedPushEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.length > 2300) return false
  try {
    const url = new URL(endpoint)
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash || url.href !== endpoint) return false
    if (url.hostname === 'fcm.googleapis.com') return chromePath.test(url.pathname)
    if (url.hostname === 'updates.push.services.mozilla.com') return firefoxPath.test(url.pathname)
    return appleHost.test(url.hostname) && applePath.test(url.pathname)
  } catch {
    return false
  }
}

function pushConfig(env) {
  const environment = env.WEB_PUSH_ENV
  const target = Object.hasOwn(targets, environment) ? targets[environment] : undefined
  const publicKey = env.WEB_PUSH_VAPID_PUBLIC_KEY ?? ''
  const privateKey = env.WEB_PUSH_VAPID_PRIVATE_KEY ?? ''
  const subject = env.WEB_PUSH_VAPID_SUBJECT ?? ''
  if (!target || env.SUPABASE_URL !== target.api || !env.SUPABASE_SERVICE_ROLE_KEY ||
      !publicKeyPattern.test(publicKey) || !/^[A-Za-z0-9_-]{43}$/.test(privateKey) ||
      subject.length > 260 || !/^mailto:[^\s@/?#]+@[^\s@/?#]+\.[^\s@/?#]+$/.test(subject)) {
    throw new Error('WEB_PUSH_CONFIGURATION')
  }
  const pair = createECDH('prime256v1')
  pair.setPrivateKey(Buffer.from(privateKey, 'base64url'))
  if (pair.getPublicKey('base64url') !== publicKey) throw new Error('WEB_PUSH_CONFIGURATION')
  return { environment, origin: target.origin, vapidDetails: { publicKey, privateKey, subject } }
}

function authorized(request, secret) {
  const header = request.headers.get('Authorization') ?? ''
  const expected = `Bearer ${secret}`
  return header.length === expected.length && timingSafeEqual(Buffer.from(header, 'latin1'), Buffer.from(expected))
}

function answer(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  })
}

async function deliver(row, config, { prepare, fetcher, now }) {
  const remaining = Math.floor((Date.parse(row.expires_at) - now()) / 1000)
  if (!Number.isFinite(remaining) || remaining < 1) return 'failed'
  if (!isTrustedPushEndpoint(row.endpoint) || !uuid.test(row.session_id ?? '') || !uuid.test(row.notice_id ?? '') ||
      !publicKeyPattern.test(row.p256dh ?? '') || !/^[A-Za-z0-9_-]{22}$/.test(row.auth ?? '')) return 'failed'

  let details
  try {
    details = prepare(
      { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } },
      JSON.stringify({ sessionId: row.session_id }),
      {
        vapidDetails: config.vapidDetails,
        contentEncoding: 'aes128gcm',
        topic: row.notice_id.replaceAll('-', ''),
        TTL: Math.min(3600, remaining),
      },
    )
  } catch {
    // A broken subscription or invalid key is rejected before any request leaves.
    return 'failed'
  }
  try {
    const headers = new Headers(details.headers)
    headers.delete('Content-Length') // Fetch computes this from the encrypted binary body.
    const reply = await fetcher(row.endpoint, {
      method: 'POST', headers, body: details.body, redirect: 'manual', signal: AbortSignal.timeout(7000),
    })
    void reply.body?.cancel().catch(() => {})
    if (reply.ok) return 'sent'
    if (reply.status === 404 || reply.status === 410) return 'gone'
    if (reply.status === 429) return 'retry'
    if (reply.status === 408 || reply.status >= 500) return 'uncertain'
    return 'failed'
  } catch {
    // The provider may already have accepted the notification.
    return 'uncertain'
  }
}

export function webPushHandler({ env, serviceClient, prepare, fetcher = fetch, now = Date.now }) {
  return async request => {
    if (request.method !== 'POST' && request.method !== 'GET') return answer(405, { code: 'METHOD_NOT_ALLOWED' })
    const secret = env.WEB_PUSH_DISPATCH_SECRET ?? ''
    if (env.WEB_PUSH_ENABLED !== 'true' || !tokenPattern.test(secret)) return answer(503, { code: 'WEB_PUSH_CONFIGURATION' })
    if (!authorized(request, secret)) return answer(401, { code: 'UNAUTHORIZED' })

    let config
    try { config = pushConfig(env) } catch { return answer(503, { code: 'WEB_PUSH_CONFIGURATION' }) }
    if (request.method === 'GET') {
      return answer(200, { code: 'READY', environment: config.environment, vapid_public_key: config.vapidDetails.publicKey })
    }

    try {
      const db = serviceClient()
      const claimed = await db.rpc('claim_web_push_deliveries', {
        p_limit: maxBatch,
        p_vapid_public_key: config.vapidDetails.publicKey,
        p_app_origin: config.origin,
      })
      if (claimed.error || !Array.isArray(claimed.data) || claimed.data.length > maxBatch) {
        return answer(503, { code: 'QUEUE_UNAVAILABLE' })
      }

      const counts = { sent: 0, gone: 0, retry: 0, uncertain: 0, failed: 0, skipped: 0 }
      let acknowledgementUnavailable = false
      for (const row of claimed.data) {
        if (!uuid.test(row?.id ?? '') || !uuid.test(row?.lease_token ?? '')) return answer(503, { code: 'QUEUE_UNAVAILABLE' })
        const lease = { p_id: row.id, p_lease_token: row.lease_token }
        const valid = await db.rpc('check_web_push_delivery', lease)
        if (valid.error || typeof valid.data !== 'boolean') return answer(503, { code: 'QUEUE_UNAVAILABLE' })
        const outcome = valid.data ? await deliver(row, config, { prepare, fetcher, now }) : 'failed'
        const saved = await db.rpc('complete_web_push_delivery', { ...lease, p_outcome: outcome })
        acknowledgementUnavailable ||= !!saved.error || (valid.data && saved.data !== true)
        counts[valid.data ? outcome : 'skipped']++
      }
      if (acknowledgementUnavailable) return answer(503, { code: 'QUEUE_ACKNOWLEDGEMENT_UNAVAILABLE' })
      return answer(200, counts)
    } catch {
      return answer(503, { code: 'DISPATCH_UNAVAILABLE' })
    }
  }
}
