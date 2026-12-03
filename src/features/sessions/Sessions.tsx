import { useCallback, useRef, useState } from 'react'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database, Tables } from '../../lib/database.types'
import type { Member } from '../auth/AuthGate'
import { caciStatus, formatDate, seasonOf, todayParis } from '../../lib/dates'
import { SessionEditor } from './SessionEditor'
import type { Session } from './SessionEditor'
import { SessionAnnouncement } from './SessionAnnouncement'
import { Selection } from '../selection/Selection'
import { Carpooling } from '../carpooling/Carpooling'
import { useSharedRefresh } from '../../lib/useSharedRefresh'
import { Palanquees } from '../palanquees/Palanquees'
import { Attendance } from '../attendance/Attendance'
import { DateTile, Icon, PageHeading } from '../../components/Visual'
import type { SessionTab } from '../../components/SessionTabs'
import { PersonalStatus } from './PersonalStatus'
import { calendarAction, calendarSessions, nextSession, validSummary } from './calendar'
import type { CalendarFilter } from './calendar'
import { SessionTabs } from '../../components/SessionTabs'
import { PublishedOccupancy } from './PublishedOccupancy'
import type { CardSummary } from './PublishedOccupancy'
import { ParticipationSummary } from './ParticipationSummary'
import type { Route } from '../../lib/navigation'
import { businessError } from '../../lib/businessErrors'
import { attendanceLabels, rsvpLabels } from '../../lib/labels'
export type Response = Database['public']['Functions']['get_session_responses']['Returns'][number]
export { rsvpLabels } from '../../lib/labels'
export function SessionDetail({ client, member, session, onEdit, onBack, onChanged, refreshMember, initialTab = 'overview', currentTab, onTabChange }: { client: SupabaseClient<Database>; member: Member; session: Session; onEdit: () => void; onBack: () => void; onChanged: () => Promise<void>; refreshMember?: () => Promise<void>; initialTab?: SessionTab; currentTab?:SessionTab; onTabChange?:(tab:SessionTab)=>void }) {
  const [responses, setResponses] = useState<Response[]>([])
  const [own, setOwn] = useState<Tables<'session_participations'> | null>(null)
  const [summary, setSummary] = useState<CardSummary | null>(null)
  const [summaryError, setSummaryError] = useState(false)
  const [directory, setDirectory] = useState<Pick<Member, 'id' | 'first_name' | 'last_name'>[]>([])
  const [localTab, setLocalTab] = useState<SessionTab>(initialTab)
  const tab = currentTab ?? localTab
  function setTab(next:SessionTab) { if(onTabChange)onTabChange(next);else setLocalTab(next) }
  const [warning, setWarning] = useState(false)
  const [pendingResponse, setPendingResponse] = useState<{ rsvp: 'maybe' | 'no'; target: string; name: string; selected: boolean; passengers: number } | null>(null)
  const [messageFor,setMessageFor] = useState<string|null>(null)
  const [message, setMessage] = useState('')
  const [messageError,setMessageError] = useState(false)
  const [busy, setBusy] = useState(false)
  const admin = member.role !== 'member'
  const loadSequence = useRef(0)
  const load = useCallback(async () => {
    const request = ++loadSequence.current
    const [publicResult, ownResult, summaryResult] = await Promise.all([
      client.rpc(admin ? 'get_admin_session_responses' : 'get_session_responses', { p_session_id: session.id }),
      client.from('session_participations').select('*').eq('session_id', session.id).eq('member_id', member.id).maybeSingle(),
      client.rpc('get_session_card_summaries', { p_start_year: seasonOf(session.date) }),
    ])
    if (request !== loadSequence.current) return
    const personal = summaryResult.data?.find(row => row.session_id === session.id)
    if (publicResult.error || ownResult.error || summaryResult.error || !personal || !validSummary(personal)) {
      setSummaryError(true)
      return
    }
    setSummaryError(false); setSummary(personal)
    setResponses(publicResult.data ?? []); setOwn(ownResult.data)
    if (admin) {
      const result = await client.from('members').select('id, first_name, last_name').is('disabled_at', null).order('last_name')
      if (request === loadSequence.current && !result.error) setDirectory(result.data ?? [])
    }
  }, [client, member.id, admin, session.id, session.date])
  useSharedRefresh(load)
  const caci = caciStatus(member.caci_expiry_date, session.date)
  async function respond(rsvp: 'yes' | 'maybe' | 'no', confirmed = false, target = member.id, withdrawalConfirmed = false) {
    if(busy)return;setMessage('');setMessageFor(target)
    if (target === member.id && !admin && rsvp === 'yes' && !confirmed && (caci === 'missing' || caci === 'expired')) { setWarning(true); return }
    setBusy(true);setMessageFor(target);setMessageError(false);setMessage('Enregistrement de la réponse…')
    const person = target === member.id ? member : directory.find(row => row.id === target)
    const name = person ? `${person.first_name} ${person.last_name}` : 'l’adhérent concerné'
    async function consequences() {
      const result = await client.rpc('get_rsvp_change_consequences', { p_session_id: session.id, p_member_id: target })
      const impact = result.data?.[0]
      if (result.error || !impact) { setMessage('Vérification de la réponse impossible. Réessayez.'); return null }
      return impact
    }
    if (rsvp !== 'yes' && !withdrawalConfirmed) {
      const impact = await consequences()
      if (!impact) { setBusy(false); return }
      if (impact.selected || impact.passengers > 0) { setPendingResponse({ rsvp, target, name, selected: impact.selected, passengers: impact.passengers }); setBusy(false); return }
    }
    const { error } = await client.rpc('set_session_rsvp', { p_session_id: session.id, p_member_id: target, p_rsvp: rsvp, p_confirm_caci_warning: confirmed, p_confirm_withdrawal: withdrawalConfirmed })
    if (error?.message === 'CACI_WARNING') setWarning(true)
    else if (error?.message === 'RSVP_WITHDRAWAL_WARNING' && rsvp !== 'yes') {
      const impact = await consequences()
      if (impact) setPendingResponse({ rsvp, target, name, selected: impact.selected, passengers: impact.passengers })
    }
    else if (error) {setMessageError(true);setMessage(businessError(error,'Réponse refusée. Actualisez la séance et vérifiez si les inscriptions sont ouvertes.'))}
    else { setPendingResponse(null); setWarning(false); setMessage('Réponse enregistrée.'); await load() }
    setBusy(false)
  }
  return <section className="card session-detail"><header className="session-heading">
    <div className="toolbar"><button data-bubbles className="secondary" onClick={onBack}>Toutes les séances</button>{admin && <button className="secondary" onClick={onEdit}>Modifier la séance</button>}</div>
    <h1>{session.title}</h1><p className="session-metadata">{formatDate(session.date)} · {session.start_time.slice(0, 5)} — {session.end_time.slice(0, 5)}<br />{session.venue || 'Lieu à préciser'}</p>
    <div className="session-heading-actions"><p className="session-registration">{session.status === 'closed' ? 'Bilan clôturé' : session.registration_open ? 'Inscriptions ouvertes' : 'Inscriptions fermées · un désistement reste possible.'}</p>{admin && <button className="secondary" aria-label="Ouvrir Gestion de la séance" onClick={() => { setTab('manage'); document.getElementById('session-tab-manage')?.focus() }}>Gestion</button>}</div>
    {session.school_holiday && <p className="badge">Vacances scolaires</p>}
    {(session.address?.trim() || session.notes?.trim() || session.end_time_estimated) && <details className="session-information"><summary>Informations et accès</summary>{session.end_time_estimated && <p>Heure de fin à confirmer.</p>}{session.address?.trim() && <p>{session.address}</p>}{session.notes?.trim() && <p className="preserve-lines">{session.notes}</p>}</details>}
    {admin && <SessionAnnouncement key={session.id} client={client} sessionId={session.id} />}
    </header><SessionTabs value={tab} admin={admin} onChange={setTab} />
    <div role="tabpanel" id="session-panel" aria-labelledby={`session-tab-${tab}`} className="tab-panel">
    {tab === 'manage' && summaryError && <p role="alert">Actualisation impossible. Les dernières données reçues sont conservées. <button onClick={() => void load()}>Réessayer</button></p>}
    {tab !== 'manage' && <ParticipationSummary summary={summary} stale={summaryError} caci={caci} session={session} detailed={tab === 'overview'} onTransport={() => { setTab('transport'); document.getElementById('session-tab-transport')?.focus() }} onRetry={() => void load()} />}
    {tab === 'overview' && <div className="mt"><p>{session.capacity} places pour la sélection finale. Dire Oui ne garantit pas une place.</p>
      <div className="actions" role="group" aria-label="Ma réponse pour la séance">{(['yes', 'maybe', 'no'] as const).map(value => <button className={`rsvp-${value}`} key={value} aria-pressed={own?.rsvp === value} disabled={busy || session.status === 'closed' || (!session.registration_open && !admin && value !== 'no')} onClick={() => { setWarning(false); void respond(value) }}>{rsvpLabels[value]}</button>)}</div>
      {session.status === 'closed' && <p>Ma présence : <strong>{attendanceLabels[own?.attendance_status ?? 'unknown']}</strong></p>}
      {warning && <div role="alert" className="mt"><p>Votre CACI sera expiré ou n’est pas renseigné pour cette fosse. Vous pourrez le renouveler avant la séance. Confirmer votre réponse Oui ?</p><div className="actions"><button disabled={busy} onClick={() => void respond('yes', true)}>Confirmer Oui malgré l’avertissement</button><button onClick={() => setWarning(false)}>Annuler la réponse</button></div></div>}
      {message && messageFor === member.id && <p role={messageError?'alert':'status'}>{message}</p>}
    </div>}
    {pendingResponse && <div role="alert" className="mt"><p>Changer la réponse de {pendingResponse.name} en {rsvpLabels[pendingResponse.rsvp]} ?</p>{pendingResponse.selected && <p>La place confirmée sera libérée. Un nouveau Oui nécessitera une nouvelle sélection publiée.</p>}{pendingResponse.passengers > 0 && <p>La voiture sera retirée. Ses passagers restent inscrits, mais devront retrouver un trajet.</p>}<div className="actions"><button disabled={busy} onClick={() => void respond(pendingResponse.rsvp, false, pendingResponse.target, true)}>Confirmer le changement de réponse</button><button disabled={busy} onClick={() => setPendingResponse(null)}>Conserver la réponse</button></div></div>}
    {(tab === 'manage' || tab === 'participants') && <Selection client={client} member={member} session={session} manage={tab === 'manage'} participants={tab === 'participants'} />}
    {tab === 'manage' && admin && <details className="mt response-corrections"><summary>Corriger une réponse · {directory.length} adhérents</summary><ul className="member-list">{directory.map(person => <li key={person.id}><span>{person.first_name} {person.last_name}</span><label>Réponse de {person.first_name} {person.last_name}<select disabled={busy || session.status === 'closed'} value={responses.find(response => response.member_id === person.id)?.rsvp ?? 'unanswered'} onChange={event => void respond(event.target.value as 'yes' | 'maybe' | 'no', false, person.id)}><option value="unanswered" disabled>Sans réponse</option>{(['yes', 'maybe', 'no'] as const).map(value => <option key={value} value={value}>{rsvpLabels[value]}</option>)}</select></label>{messageFor === person.id && message && <p role={messageError?'alert':'status'}>{message}</p>}</li>)}</ul></details>}
    {tab === 'transport' && <Carpooling client={client} member={member} session={session} onProfileSaved={refreshMember} onChanged={load} />}
    {tab === 'groups' && <Palanquees client={client} member={member} session={session} />}
    {tab === 'bilan' && <Attendance client={client} member={member} session={session} onChanged={onChanged} />}
    {!messageFor && message && <p role={messageError?'alert':'status'}>{message}</p>}</div>
  </section>
}
export function Sessions({ client, member, refreshMember, route, onNavigate }: { client: SupabaseClient<Database>; member: Member; refreshMember?: () => Promise<void>; route?:Route; onNavigate?:(route:Route,options?:{bypass?:boolean;scroll?:boolean})=>void }) {
  const season = route?.season ?? seasonOf(todayParis())
  const [counts, setCounts] = useState<Database['public']['Functions']['get_season_counts']['Returns']>([])
  const [localFilter, setLocalFilter] = useState<CalendarFilter>('upcoming')
  const [entryTab, setEntryTab] = useState<SessionTab>('overview')
  const [loadedSeason, setLoadedSeason] = useState<number | null>(null)
  const [sessions, setSessions] = useState<Session[]>([])
  const [summaries, setSummaries] = useState<Record<string, CardSummary>>({})
  const [localSelected, setLocalSelected] = useState<string | null>(null)
  const [localEditing, setLocalEditing] = useState(false)
  const [message, setMessage] = useState('')
  const filter = route?.view ?? localFilter
  const selected = route?.sessionId ?? (route ? null : localSelected)
  const editing = route?.editing ?? (route ? false : localEditing)
  function move(id:string|null,tab:SessionTab='overview',edit=false,bypass=false) {
    if(onNavigate) onNavigate({...route,area:'sessions',view:filter,tab,sessionId:id??undefined,editing:edit},{bypass})
    else {setLocalSelected(id);setEntryTab(tab);setLocalEditing(edit)}
  }
  function setFilter(value:CalendarFilter) { if(onNavigate)onNavigate({...route,area:'sessions',tab:'overview',view:value});else setLocalFilter(value) }
  const loadSequence = useRef(0)
  const load = useCallback(async () => {
    const request = ++loadSequence.current
    try {
      const calendar = await client.from('sessions').select('*').order('date').order('start_time')
      if (request !== loadSequence.current) return
      if (calendar.error) { setMessage('Actualisation du calendrier impossible. Les dernières données reçues sont conservées.'); return }
      const years = [...new Set((calendar.data ?? []).map(row => seasonOf(row.date)))]
      const [totals, ...projections] = await Promise.all([
        client.rpc('get_season_counts', { p_start_year: season }),
        ...years.map(year => client.rpc('get_session_card_summaries', { p_start_year: year })),
      ])
      if (request !== loadSequence.current) return
      const data = calendar.data
      const occupancy = { data: projections.flatMap(result => result.data ?? []), error: projections.find(result => result.error)?.error }
      const summary = Object.fromEntries(occupancy.data.map(row => [row.session_id, row]))
      const personalFields = ['my_rsvp', 'my_selection_state', 'my_transport_mode', 'my_transport_provisional', 'my_payment_status'] as const
      const oldProjection = !occupancy.error && (occupancy.data ?? []).some(row => personalFields.some(field => row[field] === undefined))
      if (oldProjection || occupancy.error?.code === 'PGRST202') {
        setMessage('Le calendrier nécessite une mise à jour du serveur. Contactez l’administrateur du club. Les dernières données reçues sont conservées.'); return
      }
      if (totals.error || occupancy.error || (data ?? []).some(row => !summary[row.id] || !validSummary(summary[row.id]))) {
        setMessage('Actualisation du calendrier impossible. Les dernières données reçues sont conservées.'); return
      }
      setCounts(totals.data ?? [])
      setLoadedSeason(season); setSummaries(summary); setSessions((data ?? []).map(row => ({ ...row, capacity: summary[row.id].capacity }))); setMessage('')
    } catch {
      if (request === loadSequence.current) setMessage('Actualisation du calendrier impossible. Les dernières données reçues sont conservées.')
    }
  }, [client, season])
  useSharedRefresh(load)
  const session = loadedSeason === season ? sessions.find(item => item.id === selected) : undefined
  const visible = calendarSessions(route?.season ? sessions.filter(row=>seasonOf(row.date)===route.season) : sessions, filter, todayParis())
  const next = nextSession(sessions, todayParis())
  async function saved(id: string | null) {
    await load(); move(id,'overview',false,true)
  }
  return <><section className="calendar-heading" hidden={editing || !!session}><PageHeading eyebrow="Le calendrier APSAP" title="Les séances" actions={member.role !== 'member' && <button className="primary" onClick={() => move(null,'overview',true)}>Nouvelle séance</button>}><p>Les prochains rendez-vous du club, de l’inscription au bilan.</p></PageHeading><div className="calendar-tools">{route?.season && <p className="muted">Saison affichée : {route.season}–{route.season+1}.</p>}<p>Mes fosses réalisées cette saison : <strong>{loadedSeason === season ? counts.find(row => row.member_id === member.id)?.completed_count ?? 0 : '…'}</strong>. Seuls les bilans clôturés comptent.</p><div className="actions mt" role="group" aria-label="Période des séances">{([['upcoming', 'À venir'], ['past', 'Passées'], ['all', 'Toutes']] as const).map(([value, label]) => <button data-bubbles key={value} className="secondary" aria-pressed={filter === value} onClick={() => setFilter(value)}>{label}</button>)}</div>{message && <div role="alert"><p>{message}</p><button className="secondary" onClick={() => void load()}>Réessayer</button></div>}</div></section>
    {selected && !session && loadedSeason === season ? <section className="card"><p>Cette séance n’est plus disponible dans le calendrier.</p><button onClick={() => move(null)}>Retour au calendrier</button></section> : editing ? <SessionEditor key={selected ?? 'new'} client={client} session={session} published={!!session && (summaries[session.id]?.publication_version ?? 0) > 0} onSaved={saved} onCancel={() => move(selected,route?.tab??entryTab)} /> : session ? <SessionDetail key={session.id} client={client} member={member} session={session} onEdit={() => move(session.id,route?.tab??entryTab,true)} onBack={() => move(null)} onChanged={load} refreshMember={refreshMember} initialTab={entryTab} currentTab={route?.tab} onTabChange={onNavigate ? next=>onNavigate({...route,area:'sessions',sessionId:session.id,view:filter,tab:next},{scroll:false}) : undefined} /> : loadedSeason !== season ? <div className="empty-state" role="status">{message ? 'Calendrier indisponible. Réessayez pour charger les séances.' : 'Chargement du calendrier…'}</div> : <div className="session-grid">{visible.map(item => {
      const summary = summaries[item.id]
      const action = calendarAction(item, summary)
      return <article className={`card session-card${item.id === next ? ' next-session' : ''}`} key={item.id}>
        {item.id === next && <p className="eyebrow">Prochaine séance</p>}
        <div className="session-card-top"><DateTile date={item.date} /><span className={`chip ${item.status === 'closed' ? 'neutral' : item.registration_open ? 'green' : 'amber'}`}>{item.status === 'closed' ? 'Bilan clôturé' : item.registration_open ? 'Inscriptions ouvertes' : 'Inscriptions fermées'}</span></div>
        <h3>{item.title}</h3><p className="meta"><Icon name="clock" />{item.start_time.slice(0, 5)} — {item.end_time.slice(0, 5)}</p><p className="meta"><Icon name="pin" />{item.venue || 'Lieu à préciser'}</p>
        <PublishedOccupancy summary={summary} /><PersonalStatus summary={summary} />
        {summary.my_rsvp !== 'yes' && item.status !== 'closed' && item.registration_open && summary.publication_version > 0 && summary.confirmed_count >= summary.capacity && <p className="calendar-hint">Vous pouvez encore répondre Oui</p>}
        {item.school_holiday && <p className="badge">Vacances scolaires</p>}
        <button data-bubbles className="session-open" onClick={() => { move(item.id,action.tab) }} aria-label={`${action.label} · séance du ${formatDate(item.date)}`}>{action.label}</button>
      </article>
    })}{!visible.length && <p className="empty-state">{filter === 'upcoming' ? 'Aucune séance à venir.' : filter === 'past' ? 'Aucune séance passée.' : 'Aucune séance.'}</p>}</div>}
  </>
}
