/*
  Backoffice: casos derivados desde la bandeja con su SLA. Estado, responsable, prioridad, comentarios,
  intentos de contacto al cliente y la conversación de origen con el formulario que llenó el agente.
*/
import { useEffect, useState } from 'preact/hooks'
import { date, serverNow } from '../shared/api.js'
import { Field, Loading, PageHead, useAction } from '../portal/sections/common.jsx'
import { Modal } from './lib.jsx'

const STATUS = { new: ['Nuevo', 'st-info'], in_progress: ['En proceso', 'st-warn'], pending_customer: ['Pendiente de cliente', 'st-wrap'], resolved: ['Resuelto', 'st-ok'] }
const FILTERS = { open: 'Abiertos', overdue: 'Vencidos', mine: 'Míos', resolved: 'Resueltos', '': 'Todos' }
const ORIGIN = { web: 'Chat web', whatsapp: 'WhatsApp', voice: 'Voz', email: 'Correo' }
const PRIO = { low: 'Baja', normal: 'Normal', high: 'Alta' }

const slaText = (c) => {
  if (c.status === 'resolved') return 'Resuelto'
  const ms = c.due_at - serverNow()
  if (ms < 0) return 'Vencido'
  const h = Math.floor(ms / 3_600_000)
  return h >= 24 ? `${Math.floor(h / 24)} d ${h % 24} h` : h ? `${h} h ${Math.floor((ms % 3_600_000) / 60_000)} min` : `${Math.max(1, Math.floor(ms / 60_000))} min`
}

export default function Backoffice({ api, readOnly, caseId }) {
  const [filter, setFilter] = useState('open')
  const [q, setQ] = useState('')
  const [data, setData] = useState(null)
  const [err, setErr] = useState(null)
  const load = () => {
    const p = new URLSearchParams()
    if (filter === 'mine') p.set('mine', '1'), p.set('status', 'open')
    else if (filter) p.set('status', filter)
    if (q.trim()) p.set('q', q.trim())
    return api.get(`cc/cases?${p}`).then(setData).catch((e) => setErr(e.message))
  }
  useEffect(() => {
    load()
  }, [filter])
  if (!data) return <Loading error={err} />
  return (
    <>
      <PageHead title="Backoffice" sub="Casos derivados desde la atención, con su plazo. El resumen lo escribe el agente al derivar (o la IA, si la campaña la usa)." />
      <div class={'cc-bo' + (caseId ? ' has-sel' : '')}>
        <div class="card cc-bo-list">
          <div class="cc-toolbar">
            <div class="seg seg-xs" role="tablist">
              {Object.entries(FILTERS).map(([k, v]) => <button key={k} type="button" role="tab" aria-selected={filter === k} class={'b' + (filter === k ? ' on' : '')} onClick={() => setFilter(k)}>{v}</button>)}
            </div>
            <form onSubmit={(e) => { e.preventDefault(); load() }}><input value={q} placeholder="Buscar # o asunto" onInput={(e) => setQ(e.target.value)} aria-label="Buscar caso" /></form>
          </div>
          {data.items.length === 0 ? (
            <p class="small muted">No hay casos aquí.</p>
          ) : (
            <table class="tbl">
              <thead><tr><th>Caso</th><th>Asunto</th><th>Origen</th><th>Plazo</th><th>Estado</th></tr></thead>
              <tbody>
                {data.items.map((c) => (
                  <tr key={c.id} class={'cc-click' + (caseId === c.id ? ' cc-row-on' : '')} onClick={() => (location.hash = `#/backoffice/${c.id}`)}>
                    <td class="mono">#{c.number}</td>
                    <td><b>{c.subject}</b><div class="small muted">{c.assignee_name || 'Sin asignar'}{c.priority === 'high' ? ' · Alta' : ''}</div></td>
                    <td class="small">{ORIGIN[c.origin] || c.origin}</td>
                    <td class={'small' + (c.overdue ? ' cc-bad' : '')}>{slaText(c)}</td>
                    <td><span class={'cc-pill ' + STATUS[c.status][1]}>{STATUS[c.status][0]}</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
        {caseId && <CaseDetail key={caseId} api={api} id={caseId} team={data.team} readOnly={readOnly} changed={load} />}
      </div>
    </>
  )
}

function CaseDetail({ api, id, team, readOnly, changed }) {
  const [d, setD] = useState(null)
  const [err, setErr] = useState(null)
  const [text, setText] = useState('')
  const [contact, setContact] = useState(false)
  const [busy, run] = useAction()
  const load = () => api.get(`cc/cases/${id}`).then(setD).catch((e) => setErr(e.message))
  useEffect(() => {
    load()
  }, [id])
  if (!d) return <div class="card"><Loading error={err} /></div>
  const k = d.case
  const put = (body, ok) => run(() => api.put(`cc/cases/${id}`, body), ok).then((r) => r && (load(), changed()))
  const comment = async (e) => {
    e.preventDefault()
    if (await run(() => api.post(`cc/cases/${id}/comment`, { text }), 'Comentario agregado')) {
      setText('')
      load()
      changed()
    }
  }
  return (
    <div class="card cc-bo-detail">
      <div class="cc-bo-head">
        <div>
          <span class="mono muted">Caso #{k.number}</span>
          <h2>{k.subject}</h2>
          <span class={'small' + (k.overdue ? ' cc-bad' : ' muted')}>Plazo {k.sla_hours} h · vence {date(k.due_at)}{k.overdue ? ' · vencido' : ''}</span>
        </div>
        <a class="icon-x" href="#/backoffice" aria-label="Cerrar caso">✕</a>
      </div>
      <div class="cc-grid3">
        <Field label="Estado"><select value={k.status} disabled={readOnly || busy} onChange={(e) => put({ status: e.target.value }, 'Estado actualizado')}>{Object.entries(STATUS).map(([s, [l]]) => <option key={s} value={s}>{l}</option>)}</select></Field>
        <Field label="Responsable"><select value={k.assignee_user_id || ''} disabled={readOnly || busy} onChange={(e) => put({ assignee_user_id: e.target.value || null }, 'Responsable actualizado')}><option value="">Sin asignar</option>{team.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}</select></Field>
        <Field label="Prioridad"><select value={k.priority} disabled={readOnly || busy} onChange={(e) => put({ priority: e.target.value })}>{Object.entries(PRIO).map(([p, l]) => <option key={p} value={p}>{l}</option>)}</select></Field>
      </div>
      <div class="ib-box">
        <span class="lead-sec-t">Resumen</span>
        <p>{k.summary || <span class="muted">Sin resumen.</span>}</p>
        {d.conversation && <p class="small muted">Interacción origen: {ORIGIN[d.conversation.channel]} · {d.conversation.contact_name || d.conversation.contact_phone || d.conversation.contact_email || 'Visitante'} · {date(d.conversation.started_at)}{d.conversation.disposition ? ` · ${d.conversation.disposition}` : ''}</p>}
        {Object.keys(k.form || {}).length > 0 && <p class="small"><b>Formulario:</b> {Object.entries(k.form).map(([a, b]) => `${a} ${b}`).join(' · ')}</p>}
      </div>
      {!readOnly && (
        <div class="cc-work-actions">
          <button class="b b-outline b-sm" onClick={() => setContact(true)}>Contactar al cliente</button>
          {k.status !== 'resolved' ? <button class="b b-primary b-sm" disabled={busy} onClick={() => put({ status: 'resolved' }, 'Caso resuelto')}>Resolver</button> : <button class="b b-sm" disabled={busy} onClick={() => put({ status: 'in_progress' }, 'Caso reabierto')}>Reabrir</button>}
        </div>
      )}
      <div class="ib-box">
        <span class="lead-sec-t">Bitácora</span>
        <ul class="ib-history">
          {d.events.map((e) => (
            <li key={e.id}>
              <span class="small muted">{date(e.created_at)} · {e.user || 'Sistema'}</span>
              <div class="small" style="white-space:pre-wrap">{e.content}</div>
            </li>
          ))}
        </ul>
        {!readOnly && (
          <form onSubmit={comment} class="cc-row-form">
            <input value={text} maxLength={4000} placeholder="Comentar…" onInput={(e) => setText(e.target.value)} />
            <button class="b b-primary b-sm" disabled={busy || !text.trim()}>Comentar</button>
          </form>
        )}
      </div>
      {d.messages.length > 0 && (
        <details class="ib-box">
          <summary class="lead-sec-t" style="cursor:pointer">Conversación de origen ({d.messages.length})</summary>
          <div class="cc-transcript">
            {d.messages.map((m) => (
              <div key={m.id} class={'cc-tr ' + (m.kind === 'note' ? 'note' : m.role === 'user' ? 'user' : 'agent')}>
                <span class="small muted">{m.kind === 'note' ? `Nota · ${m.author || ''}` : m.role === 'user' ? 'Cliente' : m.sender === 'human' ? m.author || 'Agente' : 'Sistema/IA'} · {date(m.created_at)}</span>
                <div style="white-space:pre-wrap">{m.content}</div>
              </div>
            ))}
          </div>
        </details>
      )}
      {contact && <ContactDialog api={api} id={id} onClose={() => setContact(false)} done={() => { setContact(false); load(); changed() }} />}
    </div>
  )
}

function ContactDialog({ api, id, onClose, done }) {
  const [via, setVia] = useState('phone')
  const [result, setResult] = useState('')
  const [note, setNote] = useState('')
  const [busy, run] = useAction()
  const go = async (e) => {
    e.preventDefault()
    if (await run(() => api.post(`cc/cases/${id}/contact`, { via, result, note: note || undefined }), 'Contacto registrado')) done()
  }
  return (
    <Modal title="Contactar al cliente" onClose={onClose}>
      <form onSubmit={go}>
        <div class="cc-grid2">
          <Field label="Medio"><select value={via} onChange={(e) => setVia(e.target.value)}><option value="phone">Teléfono</option><option value="whatsapp">WhatsApp</option><option value="email">Correo</option><option value="other">Otro</option></select></Field>
          <Field label="Resultado"><input value={result} required maxLength={200} list="cc-contact-res" onInput={(e) => setResult(e.target.value)} /></Field>
        </div>
        <datalist id="cc-contact-res"><option>Contactado, en revisión</option><option>Sin respuesta</option><option>Buzón de voz</option><option>Resuelto con el cliente</option></datalist>
        <Field label="Nota"><textarea rows="3" maxLength={2000} value={note} onInput={(e) => setNote(e.target.value)} /></Field>
        <div class="cc-modal-foot">
          <button type="button" class="b" onClick={onClose}>Cancelar</button>
          <button class="b b-primary" disabled={busy || !result.trim()}>Registrar</button>
        </div>
      </form>
    </Modal>
  )
}
