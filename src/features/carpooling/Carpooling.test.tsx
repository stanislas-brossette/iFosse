import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '../../lib/database.types'
import type { Member } from '../auth/AuthGate'
import type { Session } from '../sessions/SessionEditor'
import { Carpooling } from './Carpooling'
afterEach(cleanup)
it('shows the reserved driver first, explicit missing details and no duplicate alternative; refresh handles withdrawal', async () => {
  let withdrawn = false
  const cars = [{ id: 'reserved', driver_member_id: 'driver', first_name: 'Zoé', last_name: 'Fictive', passenger_capacity: 3, occupied: 1, meeting_point: '', departure_time: null, note: '' }, { id: 'alternative', driver_member_id: 'other', first_name: 'Anne', last_name: 'Fictive', passenger_capacity: 2, occupied: 0, meeting_point: 'Gare', departure_time: '19:30', note: '' }]
  const rpc = vi.fn(async (name: string) => ({ data: name === 'get_car_offers' ? withdrawn ? cars.slice(1) : cars : name === 'get_session_transport' ? [{ member_id: 'self', first_name: 'Marc', last_name: 'Fictif', mode: withdrawn ? 'needs' : 'passenger', car_offer_id: withdrawn ? null : 'reserved' }] : [{ member_id: 'self', rsvp: 'yes', state: 'selected' }], error: null }))
  render(<Carpooling client={{ rpc } as unknown as SupabaseClient<Database>} member={{ id: 'self', role: 'member' } as Member} session={{ id: 'session', status: 'open' } as Session} />)
  const booked = await screen.findByRole('region', { name: 'Mon trajet réservé' })
  expect(screen.queryByRole('region', { name: 'Attribuer une place passager' })).toBeNull()
  expect(within(booked).getByText('Zoé Fictive')).toBeTruthy()
  expect(booked.textContent).toContain('Rendez-vous à préciser · Heure de départ à préciser')
  expect(booked.textContent).toContain('Marc Fictif · vous')
  expect(booked.textContent).toContain('Trajet provisoire')
  expect(screen.queryByRole('button', { name: 'Rejoindre la voiture de Zoé Fictive' })).toBeNull()
  expect(booked.compareDocumentPosition(screen.getByRole('heading', { name: 'Autres voitures proposées' })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  withdrawn = true; fireEvent(window, new Event('focus'))
  await screen.findByText(/Aucun trajet réservé/)
  expect(screen.queryByRole('region', { name: 'Mon trajet réservé' })).toBeNull()
  expect(screen.getByRole('button', { name: 'Proposer une voiture' })).toBeTruthy()
})

it('lets an unregistered admin assign an eligible passenger and requires re-selection after a stale trip', async () => {
  let mode = 'unset'
  const car = { id: 'car', driver_member_id: 'driver', first_name: 'Lucas', last_name: 'Fictif', passenger_capacity: 1, occupied: 0 }
  const people = [
    { member_id: 'driver', first_name: 'Lucas', last_name: 'Fictif', mode: 'driver', car_offer_id: 'car' },
    { member_id: 'passenger', first_name: 'Isabelle', last_name: 'Fictive', car_offer_id: null },
    { member_id: 'maybe', first_name: 'Marie', last_name: 'Fictive', mode: 'unset', car_offer_id: null },
    { member_id: 'declined', first_name: 'Hugo', last_name: 'Fictif', mode: 'needs', car_offer_id: null },
  ]
  const rpc = vi.fn(async (name: string, args: Record<string, string>) => {
    if (name === 'assign_car_passenger') {
      if (args.p_expected_mode !== mode) return { data: null, error: { code: '40001' } }
      mode = 'passenger'
      return { data: null, error: null }
    }
    if (name === 'get_car_offers') return { data: [{ ...car, occupied: mode === 'passenger' ? 1 : 0 }], error: null }
    if (name === 'get_session_transport') return { data: people.map(person => person.member_id === 'passenger'
      ? { ...person, mode, car_offer_id: mode === 'passenger' ? 'car' : null } : person), error: null }
    return { data: people.map(person => ({ member_id: person.member_id, rsvp: person.member_id === 'maybe' ? 'maybe' : 'yes', state: person.member_id === 'declined' ? 'declined' : 'waiting' })), error: null }
  })
  render(<Carpooling client={{ rpc } as unknown as SupabaseClient<Database>} member={{ id: 'admin', role: 'admin' } as Member} session={{ id: 'session', status: 'open' } as Session} />)

  const form = within(await screen.findByRole('region', { name: 'Attribuer une place passager' }))
  const passenger = form.getByLabelText('Passager')
  const offeredCar = form.getByLabelText('Voiture proposée')
  const assign = form.getByRole('button', { name: 'Attribuer la place' })
  expect(form.queryByRole('option', { name: 'Marie Fictive' })).toBeNull()
  expect(form.queryByRole('option', { name: 'Hugo Fictif' })).toBeNull()
  expect(form.queryByRole('option', { name: 'Lucas Fictif' })).toBeNull()
  fireEvent.change(passenger, { target: { value: 'passenger' } })
  fireEvent.change(offeredCar, { target: { value: 'car' } })
  expect(form.getByText('Trajet actuel : Trajet à préciser')).toBeTruthy()
  mode = 'own'
  fireEvent(window, new Event('focus'))
  await waitFor(() => expect(rpc.mock.calls.filter(([name]) => name === 'get_session_transport')).toHaveLength(2))
  fireEvent.click(assign)
  expect((await form.findByRole('alert')).textContent).toContain('Sélectionnez de nouveau le passager')
  expect((passenger as HTMLSelectElement).value).toBe('')

  fireEvent.change(passenger, { target: { value: 'passenger' } })
  expect(form.getByText('Trajet actuel : Par mes propres moyens')).toBeTruthy()
  fireEvent.change(offeredCar, { target: { value: 'car' } })
  fireEvent.click(assign)
  await form.findByText('Place attribuée à Isabelle Fictive.')
  expect(rpc).toHaveBeenCalledWith('assign_car_passenger', { p_session_id: 'session', p_member_id: 'passenger', p_car_offer_id: 'car', p_expected_mode: 'own', p_expected_car_offer_id: undefined })
})
