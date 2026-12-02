import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '../../lib/database.types'

const workerPath = '/push-worker.js'
export const devicePushSignOut = 'ifosse:push-device-signout'

export function webPushSupport() {
  if (!window.isSecureContext || !navigator.serviceWorker) return 'unavailable'
  const ios = /iPad|iPhone|iPod/.test(navigator.userAgent)
    || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  const nativeStandalone = (navigator as Navigator & { standalone?: boolean }).standalone
  if (ios && !nativeStandalone && !window.matchMedia?.('(display-mode: standalone)').matches) return 'install'
  if (typeof window.PushManager === 'undefined' || typeof window.Notification === 'undefined') return 'unavailable'
  return 'ready'
}

export function vapidKey(value: string) {
  if (!/^[\w-]{87}$/.test(value)) return null
  const bytes = Uint8Array.from(atob(value.replaceAll('-', '+').replaceAll('_', '/') + '='), ch => ch.charCodeAt(0))
  return bytes.length === 65 && bytes[0] === 4 ? bytes : null
}

function isPushWorker(registration?: ServiceWorkerRegistration) {
  return registration?.active?.scriptURL === new URL(workerPath, window.location.origin).href
}

export async function currentDeviceSubscription() {
  if (!navigator.serviceWorker) return null
  const registration = await navigator.serviceWorker.getRegistration('/')
  if (!registration || !isPushWorker(registration)) return null
  return registration.pushManager.getSubscription()
}

export async function readyPushWorker() {
  await navigator.serviceWorker.register(workerPath, { scope: '/', updateViaCache: 'none' })
  const registration = await navigator.serviceWorker.ready
  if (!isPushWorker(registration)) throw new Error('Push worker unavailable')
  return registration
}

export async function removeDeviceSubscription(client: SupabaseClient<Database>, subscription: PushSubscription) {
  const controller = new AbortController()
  const deadline = window.setTimeout(() => controller.abort(), 2500)
  try {
    const [server, browser] = await Promise.allSettled([
      client.rpc('remove_web_push_subscription', { p_endpoint: subscription.endpoint }).abortSignal(controller.signal),
      subscription.unsubscribe(),
    ])
    const browserRemoved = browser.status === 'fulfilled' && browser.value
    return { browserRemoved, removed: browserRemoved || (server.status === 'fulfilled' && !server.value.error) }
  } finally { window.clearTimeout(deadline) }
}

export async function discardDevicePush() {
  const subscription = await currentDeviceSubscription()
  await subscription?.unsubscribe()
}

// Device cleanup is best effort. A stale browser endpoint also expires at its provider.
export async function clearPushBeforeSignOut(client: SupabaseClient<Database>) {
  window.dispatchEvent(new Event(devicePushSignOut))
  const cleanup = async () => {
    const subscription = await currentDeviceSubscription()
    if (subscription) await removeDeviceSubscription(client, subscription)
  }
  let deadline: number | undefined
  try {
    await Promise.race([cleanup(), new Promise(resolve => { deadline = window.setTimeout(resolve, 3000) })])
  } catch { /* Browser and server errors must leave sign-out available. */ }
  finally { window.clearTimeout(deadline) }
}
