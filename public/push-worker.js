const sessionIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function readSessionId(payload) {
  return typeof payload?.sessionId === 'string' && sessionIdPattern.test(payload.sessionId)
    ? payload.sessionId.toLowerCase() : null
}

self.addEventListener('install', event => event.waitUntil(self.skipWaiting()))

self.addEventListener('push', event => {
  let sessionId
  try { sessionId = readSessionId(event.data?.json()) } catch { return }
  if (!sessionId) return

  event.waitUntil(self.registration.showNotification('iFosse', {
    body: 'Une nouvelle séance de fosse est disponible.',
    icon: '/icons/ifosse-dolphin-192.png',
    tag: `ifosse-session-${sessionId}`,
    data: { sessionId },
  }))
})

self.addEventListener('notificationclick', event => {
  event.notification.close()
  const sessionId = readSessionId(event.notification.data)
  if (!sessionId) return

  const target = new URL(`/seances/${sessionId}?tab=overview&view=all`, self.location.origin).href
  event.waitUntil((async () => {
    const windows = await self.clients.matchAll({ type: 'window', includeUncontrolled: true })
    const alreadyOpen = windows.find(client => client.url === target)
    if (alreadyOpen) {
      await alreadyOpen.focus()
    } else {
      await self.clients.openWindow(target)
    }
  })())
})
