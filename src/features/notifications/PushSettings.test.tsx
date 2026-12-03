import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '../../lib/database.types'
import { PushSettings } from './PushSettings'
import { clearPushBeforeSignOut } from './webPush'

const publicKey = 'BAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
const memberId = 'c0e8c1da-f68a-44da-a80c-becddad763d3'
const endpoint = 'https://fcm.googleapis.com/fcm/send/testing-device'

function setup({ enabled = true, active = false, origin = window.location.origin, permission = 'default' } = {}) {
  const unsubscribe = vi.fn(async () => { subscription = null; return true })
  const browserSubscription = { endpoint, unsubscribe, toJSON: () => ({ keys: { p256dh: 'public', auth: 'private' } }) }
  let subscription: typeof browserSubscription | null = active ? browserSubscription : null
  const subscribe = vi.fn(async () => { subscription = browserSubscription; return browserSubscription })
  const registration = {
    active: { scriptURL: `${window.location.origin}/push-worker.js` },
    pushManager: { subscribe, getSubscription: vi.fn(async () => subscription) },
  }
  const register = vi.fn(async () => registration)
  const navigator = { serviceWorker: { register, getRegistration: vi.fn(async () => registration), ready: Promise.resolve(registration) }, userAgent: '' }
  const browserNotifications = { permission }
  vi.stubGlobal('navigator', navigator)
  vi.stubGlobal('isSecureContext', true)
  vi.stubGlobal('PushManager', function PushManager() {})
  vi.stubGlobal('Notification', browserNotifications)
  const config = { enabled, app_origin: origin, public_key: publicKey, subscribed: active }
  const results: Record<string, { data: unknown; error: unknown }> = {
    get_web_push_config: { data: [config], error: null },
    save_web_push_subscription: { data: null, error: null },
    remove_web_push_subscription: { data: null, error: null },
  }
  const rpc = vi.fn((name: string, _args: unknown) => ({ abortSignal: () => Promise.resolve(results[name]) }))
  const client = { rpc } as unknown as SupabaseClient<Database>
  return { client, rpc, register, subscribe, unsubscribe, config, results, navigator, browserNotifications, browserSubscription }
}

afterEach(() => { cleanup(); vi.unstubAllGlobals() })

it('asks for permission only in the activation click, saves this device, and supports opt-out', async () => {
  const { client, rpc, subscribe, register, unsubscribe } = setup()
  render(<PushSettings client={client} memberId={memberId} />)

  const activate = await screen.findByRole('button', { name: 'Activer les notifications' })
  expect(register).toHaveBeenCalledWith('/push-worker.js', { scope: '/', updateViaCache: 'none' })
  expect(subscribe).not.toHaveBeenCalled()
  fireEvent.click(activate)
  expect(subscribe).toHaveBeenCalledWith({ userVisibleOnly: true, applicationServerKey: expect.any(Uint8Array) })

  await screen.findByText('Notifications activées sur cet appareil.')
  expect(rpc).toHaveBeenCalledWith('save_web_push_subscription', {
    p_endpoint: endpoint, p_p256dh: 'public', p_auth: 'private', p_public_key: publicKey, p_expected_member_id: memberId,
  })
  fireEvent.click(screen.getByRole('button', { name: 'Désactiver les notifications' }))
  await screen.findByText('Notifications désactivées sur cet appareil.')
  expect(unsubscribe).toHaveBeenCalledOnce()
  expect(rpc).toHaveBeenCalledWith('remove_web_push_subscription', { p_endpoint: endpoint })
})

it('reflects a browser permission refusal without saving any device', async () => {
  const { client, rpc, subscribe, browserNotifications } = setup()
  subscribe.mockImplementationOnce(async () => {
    browserNotifications.permission = 'denied'
    throw new DOMException('Denied', 'NotAllowedError')
  })
  render(<PushSettings client={client} memberId={memberId} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Activer les notifications' }))
  expect(await screen.findByText(/Les notifications sont bloquées/)).toBeTruthy()
  expect(rpc.mock.calls.map(([name]) => name)).toEqual(['get_web_push_config'])
})

it('never registers its worker or asks for consent on a mismatched origin', async () => {
  const { client, register, subscribe } = setup({ origin: 'https://other.example.test' })
  render(<PushSettings client={client} memberId={memberId} />)
  await act(async () => {})
  expect(screen.queryByRole('button')).toBeNull()
  expect(register).not.toHaveBeenCalled()
  expect(subscribe).not.toHaveBeenCalled()
})

it('shows the home screen instructions in the iPhone browser', async () => {
  const { client, navigator, register } = setup()
  navigator.userAgent = 'iPhone'
  vi.stubGlobal('PushManager', undefined)
  render(<PushSettings client={client} memberId={memberId} />)
  expect(await screen.findByText(/Ajoutez iFosse à l’écran d’accueil/)).toBeTruthy()
  expect(register).not.toHaveBeenCalled()
  expect(screen.queryByRole('button')).toBeNull()
})

it('cancels the device subscription on logout even if server removal fails', async () => {
  const { client, results, unsubscribe } = setup({ active: true })
  results.remove_web_push_subscription.error = { code: 'OFFLINE' }
  await clearPushBeforeSignOut(client)
  expect(unsubscribe).toHaveBeenCalledOnce()
})

it('removes a newly created browser subscription when server registration fails', async () => {
  const { client, results, unsubscribe } = setup()
  results.save_web_push_subscription.error = { code: 'NETWORK' }
  render(<PushSettings client={client} memberId={memberId} />)
  fireEvent.click(await screen.findByRole('button', { name: 'Activer les notifications' }))
  expect((await screen.findByRole('alert')).textContent).toBe('Activation impossible. Réessayez.')
  await waitFor(() => expect(unsubscribe).toHaveBeenCalledOnce())
})

it('requires a new click to subscribe after discarding an endpoint from another account', async () => {
  const { client, config, subscribe, unsubscribe } = setup({ active: true })
  config.subscribed = false
  render(<PushSettings client={client} memberId={memberId} />)

  const activate = await screen.findByRole('button', { name: 'Activer les notifications' })
  fireEvent.click(activate)
  await screen.findByText(/L’ancien abonnement a été retiré/)
  expect(unsubscribe).toHaveBeenCalledOnce()
  expect(subscribe).not.toHaveBeenCalled()

  fireEvent.click(screen.getByRole('button', { name: 'Activer les notifications' }))
  expect(subscribe).toHaveBeenCalledOnce()
  await screen.findByText('Notifications activées sur cet appareil.')
})

it('discards a late push subscription created while logout was in progress', async () => {
  const { client, rpc, subscribe, unsubscribe, browserSubscription } = setup()
  let accept!: (value: typeof browserSubscription) => void
  subscribe.mockImplementationOnce(() => new Promise(resolve => { accept = resolve }))
  render(<PushSettings client={client} memberId={memberId} />)

  fireEvent.click(await screen.findByRole('button', { name: 'Activer les notifications' }))
  await act(async () => { await clearPushBeforeSignOut(client); accept(browserSubscription) })
  expect(unsubscribe).toHaveBeenCalledOnce()
  expect(rpc.mock.calls.map(([name]) => name)).toEqual(['get_web_push_config'])
})
