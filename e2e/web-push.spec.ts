import { execFileSync } from 'node:child_process'
import { createECDH, randomUUID } from 'node:crypto'
import { expect, test } from '@playwright/test'
import { anonymousClient, createMemberFixture, fixtureClient, makeFixtureAdmin, openConfirmation, removeMemberFixture, requestMagicLink, serviceClient } from './helpers/local-supabase.js'
import { createSession } from './helpers/sessions.js'

test('the installed worker handles a native push event in Chromium', async ({ context, page, baseURL }) => {
  const origin = new URL(baseURL!).origin
  const sessionId = 'a0f1b457-2d7b-4ee7-b230-f9b87937fefb'
  const tag = `ifosse-session-${sessionId}`
  await context.grantPermissions(['notifications'], { origin })
  await page.goto('/seances')

  // Inject the provider event through Chromium itself without an external
  // subscription, a real user, or any transmission to a push provider.
  const devtools = await context.newCDPSession(page)
  const registration = new Promise<string>(resolve => {
    devtools.on('ServiceWorker.workerRegistrationUpdated', ({ registrations }) => {
      const current = registrations.find(item => !item.isDeleted && item.scopeURL === `${origin}/`)
      if (current) resolve(current.registrationId)
    })
  })
  await devtools.send('ServiceWorker.enable')
  await page.evaluate(async () => {
    await navigator.serviceWorker.register('/push-worker.js')
    await navigator.serviceWorker.ready
  })
  const worker = context.serviceWorkers().find(candidate => candidate.url() === `${origin}/push-worker.js`)
  if (!worker) throw new Error('The iFosse service worker is missing.')
  // Headless Chromium has no OS notification center. Observe the worker's
  // notification API call while still delivering the genuine browser event.
  await worker.evaluate(() => {
    const scope = globalThis as unknown as {
      registration: ServiceWorkerRegistration
      shown?: { title: string; options?: NotificationOptions }
    }
    scope.registration.showNotification = async (title, options) => { scope.shown = { title, options } }
  })
  await devtools.send('ServiceWorker.deliverPushMessage', {
    origin,
    registrationId: await registration,
    data: JSON.stringify({ sessionId }),
  })

  await expect.poll(() => worker.evaluate(() => Reflect.get(globalThis, 'shown'))).toMatchObject({
    title: 'iFosse',
    options: { body: 'Une nouvelle séance de fosse est disponible.', data: { sessionId }, tag },
  })
  expect(await page.evaluate(() => caches.keys())).toEqual([])
})

test('a member opts in and out on the device used for an announced session', async ({ page, baseURL }) => {
  const origin = new URL(baseURL!).origin
  if (origin !== 'http://localhost:5173') throw new Error('Push fixtures must use the local browser origin.')
  const generateKey = () => createECDH('prime256v1').generateKeys().toString('base64url')
  const publicKey = generateKey()
  const endpoint = `https://fcm.googleapis.com/wp/${randomUUID()}`
  const subscription = { endpoint, keys: { p256dh: generateKey(), auth: 'a'.repeat(22) } }
  function configure(enabled: boolean) {
    anonymousClient() // Reject non-local Supabase before privileged fixture setup.
    const config = enabled ? `enabled=true, public_key='${publicKey}', app_origin='${origin}'`
      : 'enabled=false, public_key=null, app_origin=null'
    execFileSync('docker', ['exec', 'supabase_db_ifosse', 'psql', '-Xq', '-U', 'postgres', '-d', 'postgres', '-v', 'ON_ERROR_STOP=1', '-c',
      `update public.app_notification_settings set enabled=${enabled} where singleton;
       update public.app_web_push_settings set ${config} where singleton;`], { stdio: 'ignore' })
  }

  const organizer = await createMemberFixture()
  const member = await createMemberFixture()
  makeFixtureAdmin(organizer)
  const admin = await fixtureClient(organizer)
  let sessionId: string | undefined
  try {
    configure(true)
    // Substitute OS consent and provider registration in headless mode. User
    // authentication, Supabase opt-in/opt-out and queueing are real.
    await page.addInitScript(fixture => {
      Object.defineProperty(Notification, 'permission', { value: 'granted' })
      let active = false
      const current: PushSubscription = {
        endpoint: fixture.endpoint,
        expirationTime: null,
        options: { applicationServerKey: null, userVisibleOnly: true },
        getKey: () => null,
        toJSON: () => fixture,
        unsubscribe: async () => { const previous = active; active = false; return previous },
      }
      PushManager.prototype.getSubscription = async () => active ? current : null
      PushManager.prototype.subscribe = async () => { active = true; return current }
    }, subscription)
    await openConfirmation(page, await requestMagicLink(page, member, '/profil'))
    await page.getByRole('button', { name: 'Se connecter', exact: true }).click()
    const activate = page.getByRole('button', { name: 'Activer les notifications', exact: true })
    await expect(activate).toBeEnabled()
    await activate.click()
    await expect(page.getByText('Notifications activées sur cet appareil.')).toBeVisible()

    sessionId = await createSession(admin, 'Fosse fictive — abonnement push')
    expect((await admin.rpc('announce_session', { p_session_id: sessionId })).error).toBeNull()
    const service = serviceClient()
    const claims = await service.rpc('claim_web_push_deliveries', { p_vapid_public_key: publicKey, p_app_origin: origin })
    expect(claims.error).toBeNull()
    expect(claims.data?.map(row => [row.session_id, row.endpoint])).toEqual([[sessionId, endpoint]])
    const [claimed] = claims.data ?? []

    await page.getByRole('button', { name: 'Désactiver les notifications', exact: true }).click()
    await expect(page.getByText('Notifications désactivées sur cet appareil.')).toBeVisible()
    const preflight = await service.rpc('check_web_push_delivery', { p_id: claimed.id, p_lease_token: claimed.lease_token })
    expect(preflight.error).toBeNull()
    expect(preflight.data).toBe(false)
  } finally {
    configure(false)
    if (sessionId) await admin.rpc('delete_session', { p_session_id: sessionId })
    await removeMemberFixture(member)
    await removeMemberFixture(organizer)
  }
})
