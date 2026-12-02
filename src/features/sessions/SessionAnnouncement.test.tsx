import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '../../lib/database.types'
import { SessionAnnouncement } from './SessionAnnouncement'

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true }
  HTMLDialogElement.prototype.close = function () { this.open = false }
})
afterEach(cleanup)

it('sends only after explicit confirmation and keeps a retry on the same saved session', async () => {
  const rpc = vi.fn()
    .mockResolvedValueOnce({ data: [{ can_announce: true, recipient_count: null }], error: null })
    .mockResolvedValueOnce({ data: null, error: { code: 'NETWORK', message: 'raw network failure' } })
    .mockResolvedValueOnce({ data: 2, error: null })
  render(<SessionAnnouncement client={{ rpc } as unknown as SupabaseClient<Database>} sessionId="saved-session" />)

  const action = await screen.findByRole('button', { name: 'Annoncer la séance' })
  fireEvent.click(action)
  let dialog = screen.getByRole('dialog', { name: 'Annoncer la séance ?' })
  fireEvent.click(within(dialog).getByRole('button', { name: 'Annuler' }))
  expect(rpc.mock.calls).toEqual([['get_session_announcement_status', { p_session_id: 'saved-session' }]])
  expect(document.activeElement).toBe(action)

  fireEvent.click(action)
  dialog = screen.getByRole('dialog', { name: 'Annoncer la séance ?' })
  fireEvent.click(within(dialog).getByRole('button', { name: 'Envoyer la notification' }))
  expect((await within(dialog).findByRole('alert')).textContent).toBe('La séance est enregistrée. L’envoi n’a pas pu être confirmé. Réessayez.')
  fireEvent.click(within(dialog).getByRole('button', { name: 'Envoyer la notification' }))

  const status = await screen.findByText('Notification ajoutée à 2 boîtes de réception.')
  await waitFor(() => {
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Annoncer la séance' })).toBeNull()
    expect(document.activeElement).toBe(status)
  })
  expect(rpc.mock.calls.slice(1)).toEqual([
    ['announce_session', { p_session_id: 'saved-session' }],
    ['announce_session', { p_session_id: 'saved-session' }],
  ])
})

it('shows the previous announcement without offering to resend after reopening the session', async () => {
  const rpc = vi.fn().mockResolvedValue({ data: [{ can_announce: false, recipient_count: 1 }], error: null })
  render(<SessionAnnouncement client={{ rpc } as unknown as SupabaseClient<Database>} sessionId="saved-session" />)

  expect(await screen.findByText('Notification ajoutée à une boîte de réception.')).toBeTruthy()
  expect(screen.queryByRole('button', { name: 'Annoncer la séance' })).toBeNull()
})
