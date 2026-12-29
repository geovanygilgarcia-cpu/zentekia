/*
  Agenda: llamadas acordadas con un contacto, para un asesor o para la cola de la campaña.
    - useAgenda: la consulta para toda la app (también es lo que dispara las que ya tocan).
    - AgendaDock: aviso en cualquier sección cuando llega la hora.
    - Agenda (sección), AgendaDialog (crear o reprogramar), WhenFields (fecha, zona y asesor), CallButton (remarcar).
*/
import { useEffect, useRef, useState } from 'preact/hooks'
import { date, serverNow } from '../shared/api.js'
import { Field, Loading, PageHead, useAction, useLoad } from '../portal/sections/common.jsx'
import { Icon } from '../portal/sections/icons.jsx'
import { Recording } from './Llamadas.jsx'
import { Modal, can, useTick } from './lib.jsx'

const POLL_MS = 20_000
/** De dónde salió, si no la agendó una persona */
const SOURCE = { voicemail: 'Buzón de voz', callback: 'Pidió la llamada', missed: 'Llamada perdida' }
const SOON_MS = 3 * 60_000
const localTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'America/Mexico_City'
const ZONES = [['America/Mexico_City', 'Centro de México'], ['America/Cancun', 'Quintana Roo'], ['America/Hermosillo', 'Sonora'], ['America/Mazatlan', 'Pacífico'], ['America/Tijuana', 'Baja California']]

/** 90000 → «1 min» · 7500000 → «2 h» */
export const ago = (ms) => {
  const m = Math.max(1, Math.round(ms / 60_000))
  return m < 60 ? `${m} min` : m < 1440 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} d`
}

export function useAgenda(api, enabled) {
  const [d, setD] = useState({ items: [], campaigns: [], team: [] })
  const load = useRef(null)
  load.current = () => (enabled ? api.get('cc/agenda').then(setD).catch(() => null) : Promise.resolve())
  useEffect(() => {
    if (!enabled) return
    load.current()
    const t = setInterval(() => load.current(), POLL_MS)
    return () => clearInterval(t)
  }, [enabled])
  const now = serverNow()
  return { ...d, load: () => load.current(), due: d.items.filter((a) => a.due_at <= now), soon: d.items.some((a) => a.auto && a.due_at <= now + SOON_MS) }
}

/** La fecha que se escribió es de esa zona: el servidor la convierte */
export const whenBody = (when, at, me) => ({ at, tz: when?.tz || localTz, user_id: when ? (when.user_id ?? null) : me.user_id })

export function WhenFields({ me, team, tz, at, when, onChange, hint, required }) {
  const w = { tz: when?.tz || localTz, user_id: when ? (when.user_id ?? null) : me.user_id }
  const zones = [...new Set([localTz, tz, w.tz, ...ZONES.map(([z]) => z)].filter(Boolean))]
  const others = team.filter((u) => u.id !== me.user_id)
  const known = !w.user_id || w.user_id === me.user_id || others.some((u) => u.id === w.user_id)
  return (
    <>
      <Field label={'Llamar el' + (required ? ' *' : '')} hint={hint}><input type="datetime-local" required={required} value={at} onInput={(e) => onChange(e.target.value, w)} /></Field>
      <Field label="Hora de">
        <select value={w.tz} onChange={(e) => onChange(at, { ...w, tz: e.target.value })}>{zones.map((z) => <option key={z} value={z}>{ZONES.find(([k]) => k === z)?.[1] || z.replace(/_/g, ' ')}</option>)}</select>
      </Field>
      <Field label="Quién llama">
        <select value={w.user_id || ''} onChange={(e) => onChange(at, { ...w, user_id: e.target.value || null })}>
          <option value={me.user_id}>Yo</option>
          <option value="">Quien esté libre en la campaña</option>
          {!known && <option value={w.user_id}>Su asesor actual</option>}
          {others.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
        </select>
      </Field>
    </>
  )
}

/** Instante → «AAAA-MM-DDTHH:MM» en esa zona, para el campo de fecha */
function inputAt(t, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(t)).map((x) => [x.type, x.value]))
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}`
}

/** Crear (person) o reprogramar (item) */
export function AgendaDialog({ api, me, agenda, person, campaignId, item, onClose, onSaved }) {
  const camps = agenda.campaigns
  const [camp, setCamp] = useState(camps.some((c) => c.id === campaignId) ? campaignId : camps[0]?.id || '')
  const [f, setF] = useState(item ? { at: inputAt(item.due_at, item.tz), when: { tz: item.tz, user_id: item.user_id } } : { at: '', when: { tz: localTz, user_id: me.user_id } })
  const [note, setNote] = useState(item?.note || '')
  const [busy, run] = useAction()
  const who = item?.person || person
  const save = async (e) => {
    e.preventDefault()
    const b = { ...whenBody(f.when, f.at, me), note }
    if (await run(() => (item ? api.put(`cc/agenda/${item.id}`, b) : api.post('cc/agenda', { ...b, person_id: person.id, campaign_id: camp })), item ? 'Agenda actualizada' : 'Llamada agendada')) {
      agenda.load()
      onSaved()
    }
  }
  return (
    <Modal title={item ? 'Reprogramar llamada' : 'Agendar llamada'} onClose={onClose}>
      <form onSubmit={save}>
        <p class="small muted" style="margin-top:0">{who.name ? `${who.name} · ` : ''}{who.phone}{item ? ` · ${item.campaign}` : ''}</p>
        {!item && <Field label="Campaña"><select value={camp} onChange={(e) => setCamp(e.target.value)}>{camps.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></Field>}
        <WhenFields required me={me} team={agenda.team} tz={camps.find((c) => c.id === camp)?.tz} at={f.at} when={f.when} onChange={(at, when) => setF({ at, when })} hint={item ? undefined : 'Si ya tenía una llamada agendada en esta campaña, se reemplaza.'} />
        <Field label="Nota"><input value={note} maxLength={500} placeholder="De qué quedaron" onInput={(e) => setNote(e.target.value)} /></Field>
        <div class="cc-modal-foot">
          <button type="button" class="b" onClick={onClose}>Cancelar</button>
          <button class="b b-primary" disabled={busy || !f.at}>{item ? 'Guardar' : 'Agendar'}</button>
        </div>
      </form>
    </Modal>
  )
}

/** Remarcar desde la ficha: directo si solo hay una campaña donde se puede; si no, se elige */
export function CallButton({ agenda, person, callNow }) {
  const camps = agenda.campaigns.filter((c) => c.redial)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  if (!camps.length) return null
  const call = async (campaign_id) => {
    setBusy(true)
    await callNow({ campaign_id, person_id: person.id })
    setBusy(false)
    setOpen(false)
  }
  return (
    <>
      <button type="button" class="b b-primary" disabled={busy} onClick={() => (camps.length === 1 ? call(camps[0].id) : setOpen(true))}><Icon name="phone" size={14} /> Llamar</button>
      {open && (
        <Modal title="¿Con qué campaña llamas?" onClose={() => setOpen(false)}>
          <div class="cc-pick">{camps.map((c) => <button key={c.id} type="button" class="b b-outline" disabled={busy} onClick={() => call(c.id)}>{c.name}</button>)}</div>
        </Modal>
      )}
    </>
  )
}

/** Aviso cuando llega la hora, en cualquier sección. busy = ya está en una llamada o le falta tipificar */
export function AgendaDock({ agenda, busy, callNow, go }) {
  useTick(15_000)
  const [calling, setCalling] = useState(false)
  // Las que se marcan solas no piden nada, salvo que ya se hayan vencido
  const due = agenda.due.filter((a) => !a.auto || a.overdue)
  if (!due.length) return null
  const a = due[0]
  const late = serverNow() - a.due_at
  const call = async () => {
    setCalling(true)
    await callNow({ agenda_id: a.id })
    setCalling(false)
  }
  return (
    <div class="cc-phone cc-dock cc-due" role="status" aria-label="Llamada agendada">
      <span class="cc-phone-ic"><Icon name="calendar" size={16} /></span>
      <div class="cc-phone-main">
        <b>Toca llamar a {a.person.name || a.person.phone}{late > 60_000 ? ` · ${ago(late)} tarde` : ''}</b>
        <span class="small muted">{[a.campaign, a.user_id ? null : 'para quien esté libre', a.note].filter(Boolean).join(' · ')}</span>
      </div>
      {due.length > 1 && <button type="button" class="b b-outline b-sm" onClick={() => go('agenda')}>Ver las {due.length}</button>}
      {due.length === 1 && <button type="button" class="b b-outline b-sm" onClick={() => go('agenda')}>Ver agenda</button>}
      <button type="button" class="b b-primary b-sm" disabled={calling || busy} title={busy ? 'Primero termina con el contacto que tienes abierto' : undefined} onClick={call}>Llamar ahora</button>
    </div>
  )
}

export default function Agenda({ api, me, agenda, callNow, readOnly }) {
  const lead = can(me, 'supervision.view')
  const [view, setView] = useState('mine')
  const all = useLoad(() => (view === 'all' ? api.get('cc/agenda?view=all') : Promise.resolve(null)), [view, agenda.items])
  const [edit, setEdit] = useState(null)
  const [busy, run] = useAction()
  useTick(15_000)
  const items = view === 'all' ? all.data?.items : agenda.items
  const cancel = (a) => confirm(`¿Cancelar la llamada agendada con ${a.person.name || a.person.phone}?`) && run(() => api.del(`cc/agenda/${a.id}`), 'Agenda cancelada').then(agenda.load)
  return (
    <>
      <PageHead title="Agenda" sub="Llamadas que quedaste de hacer y las de quienes no fueron atendidos. A la hora te avisamos, o se marca sola si la campaña así lo tiene." />
      {lead && (
        <div class="tabs" role="tablist">
          <button role="tab" aria-selected={view === 'mine'} class={view === 'mine' ? 'on' : ''} onClick={() => setView('mine')}>Mías y de la cola</button>
          <button role="tab" aria-selected={view === 'all'} class={view === 'all' ? 'on' : ''} onClick={() => setView('all')}>Todo el equipo</button>
        </div>
      )}
      {!items ? <Loading error={all.error} /> : (
        <div class="card">
          {items.length === 0 ? (
            <p class="muted" style="margin:0">No hay llamadas agendadas. Se crean al guardar el resultado «volver a llamar», o con «Agendar» en la ficha de un contacto.</p>
          ) : (
            <div class="tbl-wrap">
              <table class="tbl">
                <thead><tr><th>Cuándo</th><th>Contacto</th><th>Campaña</th><th>Quién llama</th><th>Nota</th>{!readOnly && <th></th>}</tr></thead>
                <tbody>
                  {items.map((a) => (
                    <tr key={a.id}>
                      <td class="nowrap"><b>{date(a.due_at)}</b>{a.due_at <= serverNow() && <div class={'small ' + (a.overdue ? 'cc-bad' : 'muted')}>{a.overdue ? `Vencida · ${ago(serverNow() - a.due_at)} tarde` : 'Ya toca'}</div>}</td>
                      <td><a href={`#/contactos/${a.person.id}`}><b>{a.person.name || 'Sin nombre'}</b></a><div class="small muted mono">{a.person.phone}</div></td>
                      <td>{a.campaign}{a.auto && <div class="small muted">Se marca sola</div>}</td>
                      <td>{a.user || <span class="muted">Quien esté libre</span>}</td>
                      <td class="small">
                        {a.source && <span class={'cc-pill cc-src ' + (a.source === 'missed' ? 'st-warn' : 'st-info')}>{SOURCE[a.source]}</span>}
                        <div>{a.note || '—'}</div>
                        {a.message && <Recording api={api} rec={{ id: a.message.id, duration_sec: a.message.sec, can_listen: true }} readOnly={readOnly} />}
                      </td>
                      {!readOnly && (
                        <td class="nowrap">
                          <button type="button" class="b b-primary b-sm" disabled={busy} onClick={() => callNow({ agenda_id: a.id })}>Llamar</button>{' '}
                          <button type="button" class="link" onClick={() => setEdit(a)}>Reprogramar</button>{' '}
                          <button type="button" class="link link-danger" disabled={busy} onClick={() => cancel(a)}>Cancelar</button>
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
      {edit && <AgendaDialog api={api} me={me} agenda={agenda} item={edit} onClose={() => setEdit(null)} onSaved={() => setEdit(null)} />}
    </>
  )
}
