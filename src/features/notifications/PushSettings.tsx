import { useEffect, useId, useRef, useState } from 'react'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '../../lib/database.types'
import { currentDeviceSubscription, devicePushSignOut, readyPushWorker, removeDeviceSubscription, vapidKey, webPushSupport } from './webPush'

type Settings = {
  enabled: boolean
  public_key: string | null
  subscribed: boolean
  app_origin: string | null
}

export function PushSettings({ client, memberId }: { client: SupabaseClient<Database>; memberId: string }) {
  const support = webPushSupport()
  const [settings, setSettings] = useState<Settings | null>(null)
  const [permission, setPermission] = useState<NotificationPermission>('default')
  const [busy, setBusy] = useState(false)
  const [message, setMessage] = useState('')
  const [failed, setFailed] = useState(false)
  const context = useRef<AbortController | null>(null)
  const inFlight = useRef<AbortController | null>(null)
  const revision = useRef(0)
  const device = useRef<{ registration: ServiceWorkerRegistration | null; subscription: PushSubscription | null }>({ registration: null, subscription: null })
  const heading = useId()

  useEffect(() => {
    if (support === 'unavailable') return
    const controller = new AbortController()
    context.current = controller
    const { signal } = controller
    async function refresh() {
      if (inFlight.current) return
      const current = ++revision.current
      try {
        const subscription = support === 'ready' ? await currentDeviceSubscription() : null
        if (signal.aborted || current !== revision.current) return
        const { data, error } = await client.rpc('get_web_push_config', { p_endpoint: subscription?.endpoint }).abortSignal(signal)
        if (signal.aborted || current !== revision.current) return
        const options = data?.[0]
        if (error || options?.app_origin !== window.location.origin) { setSettings(null); return }
        const registration = support === 'ready' && options.enabled && options.public_key && vapidKey(options.public_key)
          ? await readyPushWorker() : null
        if (signal.aborted || current !== revision.current) return
        device.current = { registration, subscription }
        setSettings(options)
        if (support === 'ready') setPermission(Notification.permission)
      } catch { if (!signal.aborted && current === revision.current) setSettings(null) }
    }
    const cancel = () => inFlight.current?.abort()
    void refresh()
    window.addEventListener('focus', refresh)
    window.addEventListener(devicePushSignOut, cancel)
    return () => {
      window.removeEventListener('focus', refresh)
      window.removeEventListener(devicePushSignOut, cancel)
      controller.abort()
      cancel()
    }
  }, [client, memberId, support])

  async function change(activate: boolean) {
    const publicKey = settings?.public_key
    const decoded = publicKey && vapidKey(publicKey)
    const mounted = context.current?.signal
    if (!mounted || mounted.aborted || inFlight.current || (activate && (!settings?.enabled || !decoded))) return
    const controller = new AbortController()
    inFlight.current = controller
    revision.current++
    const { signal } = controller
    setBusy(true)
    setFailed(false)
    setMessage('')
    let created: PushSubscription | null = null
    try {
      if (activate && decoded && publicKey) {
        const { registration, subscription: previous } = device.current
        if (!registration) throw new Error('Push worker unavailable')
        // A shared browser may still have the previous account's subscription.
        if (previous) {
          if (!await previous.unsubscribe() && await registration.pushManager.getSubscription()) throw new Error('Subscription replacement failed')
          if (signal.aborted) return
          device.current.subscription = null
          setMessage('L’ancien abonnement a été retiré. Cliquez de nouveau sur Activer les notifications.')
          return
        }
        // Safari requires subscribe() to be invoked within the click gesture.
        // The worker is prepared before this button is shown.
        created = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: decoded })
        if (signal.aborted) return

        const { keys } = created.toJSON()
        if (!keys?.p256dh || !keys.auth) throw new Error('Missing subscription keys')
        const { error } = await client.rpc('save_web_push_subscription', {
          p_endpoint: created.endpoint, p_p256dh: keys.p256dh, p_auth: keys.auth, p_public_key: publicKey, p_expected_member_id: memberId,
        }).abortSignal(signal)
        if (error || signal.aborted) throw new Error('Subscription registration failed')

        device.current.subscription = created
        created = null // The two sides have acknowledged this subscription.
        setMessage('Notifications activées sur cet appareil.')
      } else {
        const subscription = await currentDeviceSubscription()
        if (signal.aborted) return
        const result = subscription && await removeDeviceSubscription(client, subscription)
        if (signal.aborted) return
        if (result && !result.removed) throw new Error('Subscription removal failed')
        device.current.subscription = result?.browserRemoved ? null : subscription
        setMessage('Notifications désactivées sur cet appareil.')
      }
      setSettings(previous => previous && { ...previous, subscribed: activate })
    } catch {
      if (!signal.aborted) {
        setFailed(true)
        if (!activate) setMessage('Désactivation impossible. Réessayez.')
        else if (Notification.permission !== 'denied') setMessage('Activation impossible. Réessayez.')
      }
    } finally {
      if (created) await created.unsubscribe().catch(() => {})
      inFlight.current = null
      if (!mounted.aborted) { setBusy(false); setPermission(Notification.permission) }
    }
  }

  const canEnable = !!(settings?.enabled && settings.public_key && vapidKey(settings.public_key))
  const subscribed = !!settings?.subscribed
  if ((!canEnable && !subscribed) || support === 'unavailable') return null
  return <section className="mt" aria-labelledby={heading}>
    <h2 id={heading}>Notifications sur cet appareil</h2>
    <p>Recevez une alerte quand une nouvelle fosse est annoncée, même si iFosse est fermée.</p>
    {support === 'install' && <p>Ajoutez iFosse à l’écran d’accueil, puis ouvrez-la depuis son icône pour activer les alertes.</p>}
    {support === 'ready' && <>
      {permission === 'denied' && <p>Les notifications sont bloquées. Autorisez-les dans les réglages de votre appareil ou du navigateur.</p>}
      {(subscribed || canEnable) && <button type="button" disabled={busy || (!subscribed && permission === 'denied')}
        onClick={() => void change(!subscribed)}>
        {busy ? 'En cours…' : subscribed ? 'Désactiver les notifications' : 'Activer les notifications'}
      </button>}
    </>}
    {message && <p role={failed ? 'alert' : 'status'}>{message}</p>}
  </section>
}
