import { useEffect, useRef, useState } from 'react'
import type { SupabaseClient } from '@supabase/supabase-js'
import { Confirmation } from '../../components/Confirmation'
import type { Database } from '../../lib/database.types'
import { businessError } from '../../lib/businessErrors'

type AnnouncementStatus = {
  can_announce: boolean
  recipient_count: number | null
}

export function SessionAnnouncement({ client, sessionId }: { client: SupabaseClient<Database>; sessionId: string }) {
  const [status, setStatus] = useState<AnnouncementStatus | null>(null)
  const [confirming, setConfirming] = useState(false)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const trigger = useRef<HTMLButtonElement>(null)
  const feedback = useRef<HTMLParagraphElement>(null)

  useEffect(() => {
    let active = true
    async function load() {
      try {
        const { data, error: failure } = await client.rpc('get_session_announcement_status', { p_session_id: sessionId })
        if (active && !failure) setStatus(data?.[0] ?? null)
      } catch {
        // The session remains available independently of notification status.
      }
    }
    void load()
    return () => { active = false }
  }, [client, sessionId])

  async function send() {
    if (busy) return
    setBusy(true)
    setError('')
    const retryMessage = 'La séance est enregistrée. L’envoi n’a pas pu être confirmé. Réessayez.'
    try {
      const { data, error: failure } = await client.rpc('announce_session', { p_session_id: sessionId })
      if (failure) {
        if (failure.code === '55000') setError('Les notifications iFosse sont désactivées.')
        else if (failure.code === '22023') setError('Cette séance ne peut plus être annoncée.')
        else setError(businessError(failure, retryMessage))
      } else if (typeof data === 'number') {
        setStatus({ can_announce: false, recipient_count: data })
        setConfirming(false)
      } else setError(retryMessage)
    } catch {
      setError(retryMessage)
    } finally {
      setBusy(false)
    }
  }

  if (!status) return null
  const count = status.recipient_count
  const result = count === 0 ? 'Aucune boîte de réception éligible au moment de l’annonce.'
    : count === 1 ? 'Notification ajoutée à une boîte de réception.'
    : count === null ? '' : `Notification ajoutée à ${count} boîtes de réception.`

  return <div className="mt">
    <button ref={trigger} type="button" className="secondary" hidden={!status.can_announce} disabled={busy || !status.can_announce}
      onClick={() => { setError(''); setConfirming(true) }}>Annoncer la séance</button>
    <p ref={feedback} role="status" tabIndex={-1} hidden={!result}>{result}</p>
    <Confirmation open={confirming} title="Annoncer la séance ?" confirmLabel="Envoyer la notification"
      onConfirm={() => void send()} onCancel={() => setConfirming(false)} busy={busy} danger={false}
      returnFocus={trigger} fallbackFocus={feedback}>
      <p>Les autres adhérents ayant un compte actif recevront un lien vers cette séance dans leur boîte de notifications iFosse.</p>
      {error && <p role="alert">{error}</p>}
    </Confirmation>
  </div>
}
