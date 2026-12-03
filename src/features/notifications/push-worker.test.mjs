import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { expect, it, vi } from 'vitest'

const source = readFileSync('public/push-worker.js', 'utf8')
const sessionId = 'c0e8c1da-f68a-44da-a80c-becddad763d3'
const target = `https://ifosse.example.test/seances/${sessionId}?tab=overview&view=all`

function worker(clients = []) {
  const handlers = new Map()
  const showNotification = vi.fn()
  const openWindow = vi.fn()
  const self = {
    location: { origin: 'https://ifosse.example.test' },
    addEventListener: (type, handler) => handlers.set(type, handler),
    registration: { showNotification },
    clients: { matchAll: async () => clients, openWindow },
  }
  runInNewContext(source, { self, URL })
  async function send(type, fields) {
    let delivery
    handlers.get(type)?.({ ...fields, waitUntil: promise => { delivery = promise } })
    await delivery
  }
  return { send, handlers, showNotification, openWindow }
}

it('shows only generic text and tags repeated alerts for the same session', async () => {
  const { send, showNotification, handlers } = worker()
  await send('push', { data: { json: () => ({ sessionId, title: 'Private data', url: 'https://unrelated.example.test' }) } })
  expect(showNotification).toHaveBeenCalledWith('iFosse', {
    body: 'Une nouvelle séance de fosse est disponible.', icon: '/icons/ifosse-dolphin-192.png',
    tag: `ifosse-session-${sessionId}`, data: { sessionId },
  })
  expect(handlers.has('fetch')).toBe(false)
})

it('rejects malformed notification routes and opens the correct session without navigating another tab', async () => {
  const otherFocus = vi.fn()
  const { send, openWindow, showNotification } = worker([{ url: 'https://ifosse.example.test/profil', focus: otherFocus }])
  const close = vi.fn()
  const malformed = { sessionId: '//unrelated.example.test/other' }
  await send('push', { data: { json: () => malformed } })
  await send('notificationclick', { notification: { close, data: malformed } })
  expect(showNotification).not.toHaveBeenCalled()
  expect(openWindow).not.toHaveBeenCalled()

  await send('notificationclick', { notification: { close, data: { sessionId } } })
  expect(close).toHaveBeenCalledTimes(2)
  expect(openWindow).toHaveBeenCalledWith(target)
  expect(otherFocus).not.toHaveBeenCalled()
})

it('focuses an open matching session', async () => {
  const focus = vi.fn()
  const { send, openWindow } = worker([{ url: target, focus }])
  await send('notificationclick', { notification: { close: vi.fn(), data: { sessionId } } })
  expect(focus).toHaveBeenCalledOnce()
  expect(openWindow).not.toHaveBeenCalled()
})
