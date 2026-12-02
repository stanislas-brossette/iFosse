import { Buffer } from 'node:buffer'
import { createECDH } from 'node:crypto'
import { expect, it, vi } from 'vitest'
import { isTrustedPushEndpoint, webPushHandler } from './handler.mjs'

const keys = createECDH('prime256v1')
const publicKey = keys.generateKeys().toString('base64url')
const privateKey = keys.getPrivateKey()
const now = Date.parse('2026-12-02T18:00:00Z')
const env = {
  SUPABASE_URL: 'https://btpojwwwsxrepsehmxbm.supabase.co',
  SUPABASE_SERVICE_ROLE_KEY: 'test-service-role',
  WEB_PUSH_ENABLED: 'true', WEB_PUSH_ENV: 'preview', WEB_PUSH_DISPATCH_SECRET: 's'.repeat(43),
  WEB_PUSH_VAPID_SUBJECT: 'mailto:club@example.test', WEB_PUSH_VAPID_PUBLIC_KEY: publicKey,
  WEB_PUSH_VAPID_PRIVATE_KEY: Buffer.concat([Buffer.alloc(32 - privateKey.length), privateKey]).toString('base64url'),
}
const job = {
  id: 'b0110000-0000-4000-8000-000000000001', lease_token: 'b0110000-0000-4000-8000-000000000002',
  session_id: 'b0110000-0000-4000-8000-000000000003', notice_id: 'b0110000-0000-4000-8000-000000000004',
  endpoint: 'https://fcm.googleapis.com/wp/opaque-token', p256dh: publicKey, auth: 's'.repeat(22),
  expires_at: '2026-12-02T18:02:00Z',
}

function fixture({ statuses = [201], valid = true, config = env, row = job } = {}) {
  const rpc = vi.fn(async name => ({ data: name === 'claim_web_push_deliveries' ? [row] : name === 'check_web_push_delivery' ? valid : true, error: null }))
  const prepare = vi.fn(() => ({ headers: { 'Content-Encoding': 'aes128gcm', 'Content-Length': '1' }, body: Uint8Array.of(42) }))
  const fetcher = vi.fn(async () => {
    const status = statuses.shift()
    if (status === 'timeout') throw new Error('test timeout')
    return new Response(null, { status })
  })
  const handler = webPushHandler({ env: config, serviceClient: () => ({ rpc }), prepare, fetcher, now: () => now })
  const request = (method = 'POST', auth = env.WEB_PUSH_DISPATCH_SECRET) => handler(new Request('https://worker.example.test', {
    method, headers: { Authorization: `Bearer ${auth}` },
  }))
  return { request, rpc, prepare, fetcher }
}

it('allows supported provider endpoints and rejects normalized or unexpected hosts and paths', () => {
  for (const endpoint of [job.endpoint, 'https://fcm.googleapis.com/fcm/send/opaque:token',
    'https://eu.web.push.apple.com/opaque-token', 'https://updates.push.services.mozilla.com/wpush/v2/opaque-token']) {
    expect(isTrustedPushEndpoint(endpoint)).toBe(true)
  }
  for (const endpoint of ['https://web.push.apple.com.example.com/token', 'https://push.apple.com/token',
    'https://web.push.apple.com/%2e%2e', 'https://fcm.googleapis.com:443/wp/token', 'https://fcm.googleapis.com/v1/projects',
    'https://fcm.googleapis.com/wp/token?next=https://example.com', 'https://x@web.push.apple.com/token', 'https://127.0.0.1/token']) {
    expect(isTrustedPushEndpoint(endpoint)).toBe(false)
  }
})

it('authenticates before claiming and exposes a health check without touching the queue', async () => {
  const { request, rpc } = fixture()
  expect((await request('POST', 'wrong')).status).toBe(401)
  expect((await request('DELETE')).status).toBe(405)
  expect(await (await request('GET')).json()).toEqual({ code: 'READY', environment: 'preview', vapid_public_key: publicKey })
  expect(rpc).not.toHaveBeenCalled()
  const wrongProject = fixture({ config: { ...env, WEB_PUSH_ENV: 'production' } })
  expect((await wrongProject.request()).status).toBe(503)
  expect(wrongProject.rpc).not.toHaveBeenCalled()
})

it('claims for the active project, validates the lease and encrypts only a session link identifier', async () => {
  const { request, rpc, prepare, fetcher } = fixture()
  expect(await (await request()).json()).toMatchObject({ sent: 1 })
  expect(rpc.mock.calls).toEqual([
    ['claim_web_push_deliveries', { p_limit: 10, p_app_origin: 'https://ifosse-staging.netlify.app', p_vapid_public_key: publicKey }],
    ['check_web_push_delivery', { p_id: job.id, p_lease_token: job.lease_token }],
    ['complete_web_push_delivery', { p_id: job.id, p_lease_token: job.lease_token, p_outcome: 'sent' }],
  ])
  expect(prepare).toHaveBeenCalledWith({ endpoint: job.endpoint, keys: { p256dh: job.p256dh, auth: job.auth } },
    JSON.stringify({ sessionId: job.session_id }), expect.objectContaining({ TTL: 120, topic: job.notice_id.replaceAll('-', '') }))
  expect(fetcher).toHaveBeenCalledWith(job.endpoint, expect.objectContaining({ method: 'POST', redirect: 'manual', body: Uint8Array.of(42) }))
})

it.each([[404, 'gone'], [410, 'gone'], [429, 'retry'], [503, 'uncertain'], ['timeout', 'uncertain'], [302, 'failed']])(
  'classifies provider response %s as %s without another send', async (status, outcome) => {
    const { request, rpc, fetcher } = fixture({ statuses: [status] })
    expect(await (await request()).json()).toMatchObject({ [outcome]: 1 })
    expect(rpc).toHaveBeenLastCalledWith('complete_web_push_delivery', expect.objectContaining({ p_outcome: outcome }))
    expect(fetcher).toHaveBeenCalledOnce()
  },
)

it('never sends a cancelled lease or out-of-policy endpoint', async () => {
  const revoked = fixture({ valid: false })
  expect(await (await revoked.request()).json()).toMatchObject({ skipped: 1 })
  expect(revoked.prepare).not.toHaveBeenCalled()
  const blocked = fixture({ row: { ...job, endpoint: 'https://example.test/opaque-token' } })
  expect(await (await blocked.request()).json()).toMatchObject({ failed: 1 })
  expect(blocked.fetcher).not.toHaveBeenCalled()
})
