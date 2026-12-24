/*
  Espacio del agente · panel «Gestión» de la conversación abierta:
  formulario de la campaña, tipificación (árbol de dos niveles), copiloto (sugerencia, resumen y tipificación)
  y derivación a backoffice. Cerrar con tipificación deja a la persona en postllamada si la campaña lo pide.
*/
import { useEffect, useState } from 'preact/hooks'
import { date } from '../shared/api.js'
import { toast } from '../shared/toast.jsx'
import { Field, useAction } from '../portal/sections/common.jsx'
import { Modal, can } from './lib.jsx'
import { PersonPanel } from './Contactos.jsx'

export function FormFields({ fields, values, set, disabled }) {
  return fields.map((f) => (
    <Field key={f.key} label={`${f.label}${f.required ? ' *' : ''}`}>
      {f.type === 'list' ? (
        <select value={values[f.key] ?? ''} disabled={disabled} onChange={(e) => set({ ...values, [f.key]: e.target.value })}>
          <option value="">Elige…</option>
          {f.options.map((o) => <option key={o}>{o}</option>)}
        </select>
      ) : f.type === 'textarea' ? (
        <textarea rows="3" value={values[f.key] ?? ''} disabled={disabled} maxLength={2000} onInput={(e) => set({ ...values, [f.key]: e.target.value })} />
      ) : (
        <input
          type={f.type === 'date' ? 'date' : f.type === 'email' ? 'email' : f.type === 'phone' ? 'tel' : 'text'}
          inputMode={f.type === 'number' ? 'decimal' : undefined}
          value={values[f.key] ?? ''}
          disabled={disabled}
          maxLength={2000}
          onInput={(e) => set({ ...values, [f.key]: e.target.value })}
        />
      )}
    </Field>
  ))
}

/** Árbol de tipificación: resultado y, si tiene, su detalle. Devuelve el código «padre/hijo». */
export function DispositionPicker({ tree, value, onChange, disabled }) {
  const [parent, child] = (value || '').split('/')
  const p = tree.find((d) => d.code === parent)
  return (
    <>
      <Field label="Tipificación *">
        <select value={parent || ''} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
          <option value="">Elige el resultado…</option>
          {tree.map((d) => <option key={d.code} value={d.code}>{d.label}</option>)}
        </select>
      </Field>
      {p && p.children.length > 0 && (
        <Field label="Detalle *">
          <select value={child || ''} disabled={disabled} onChange={(e) => onChange(e.target.value ? `${p.code}/${e.target.value}` : p.code)}>
            <option value="">Elige…</option>
            {p.children.map((c) => <option key={c.code} value={c.code}>{c.label}</option>)}
          </select>
        </Field>
      )}
    </>
  )
}

export function WorkPanel({ api, me, d, reload, readOnly }) {
  const c = d.conversation
  const [w, setW] = useState(null)
  const [err, setErr] = useState(null)
  const [form, setForm] = useState({})
  const [code, setCode] = useState('')
  const [note, setNote] = useState('')
  const [sug, setSug] = useState(null)
  const [caseOpen, setCaseOpen] = useState(false)
  const [hist, setHist] = useState(false)
  const [whisper, setWhisper] = useState('')
  const [busy, run] = useAction()
  const load = () => api.get(`cc/conversations/${c.id}/work`).then(setW).catch((e) => setErr(e.message))
  useEffect(() => {
    setW(null)
    setSug(null)
    setForm({})
    setCode('')
    setNote('')
    load()
  }, [c.id])
  // El copiloto sugiere al abrir si la campaña está en modo copiloto
  useEffect(() => {
    if (w?.copilot_default && c.status === 'human_active' && !sug) assist()
  }, [w?.copilot_default])
  if (err) return <div class="alert alert-warn">{err}</div>
  if (!w) return <div class="loading">Cargando…</div>
  const mine = c.status === 'human_active' && c.assignee_user_id === me.user_id
  const canWork = can(me, 'workspace') && !readOnly && (mine || me.lead || c.status === 'closed')
  const camp = w.campaign

  const save = async (close) => {
    const r = await run(() => api.post(`cc/conversations/${c.id}/disposition`, { code, form, note: note || undefined, close }), close ? 'Tipificada y cerrada' : 'Tipificación guardada')
    if (r) {
      if (r.wrap_sec) toast(`Postllamada: ${r.wrap_sec} s antes de recibir otra`)
      window.dispatchEvent(new CustomEvent('zk:me'))
      setCode('')
      setNote('')
      load()
      reload()
    }
  }
  async function assist() {
    const r = await run(() => api.post(`cc/conversations/${c.id}/assist`))
    if (r) {
      setSug(r)
      if (r.disposition && !code) setCode(r.disposition)
    }
  }

  return (
    <div class="cc-work">
      {camp ? (
        <div class="cc-work-camp">
          <span class="lead-sec-t" style="margin:0">Campaña</span>
          <b>{camp.name}</b>
          {w.ai_mode && <span class="cc-tag ai">{w.ai_mode}</span>}
        </div>
      ) : (
        <p class="small muted" style="margin:0">Este canal no está en ninguna campaña activa: no hay formulario ni tipificación.</p>
      )}
      {w.person_id && <button type="button" class="b b-outline b-sm" onClick={() => setHist(true)}>Historial del contacto</button>}
      {w.case && <div class="alert alert-ok small">Caso de backoffice #{w.case.number} · {w.case.status === 'resolved' ? 'resuelto' : `vence ${date(w.case.due_at)}`}</div>}

      {w.copilot && canWork && c.status !== 'closed' && (
        <div class="ib-box cc-copilot">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px">
            <span class="lead-sec-t" style="margin:0">Copiloto IA</span>
            <button type="button" class="b b-outline b-sm" disabled={busy} onClick={assist}>{sug ? 'Otra sugerencia' : 'Sugerir respuesta'}</button>
          </div>
          {sug && (
            <>
              {sug.summary && <p class="small"><b>Resumen:</b> {sug.summary}</p>}
              {sug.reply && <div class="cc-sug">{sug.reply}</div>}
              <div class="row" style="gap:6px;display:flex;flex-wrap:wrap">
                {sug.reply && mine && <button type="button" class="b b-primary b-sm" onClick={() => window.dispatchEvent(new CustomEvent('zk:compose', { detail: sug.reply }))}>Usar respuesta</button>}
                {sug.disposition && <span class="small muted">Tipificación sugerida aplicada abajo</span>}
              </div>
              <p class="small muted" style="margin:0">La IA sugiere; tú decides qué enviar.</p>
            </>
          )}
        </div>
      )}

      {camp && (
        <div class="ib-box">
          <span class="lead-sec-t">Formulario y tipificación</span>
          <FormFields fields={camp.form} values={form} set={setForm} disabled={!canWork} />
          <DispositionPicker tree={camp.dispositions} value={code} onChange={setCode} disabled={!canWork} />
          <Field label="Nota (opcional)">
            <input value={note} maxLength={2000} disabled={!canWork} onInput={(e) => setNote(e.target.value)} />
          </Field>
          {canWork && (
            <div class="cc-work-actions">
              {c.status !== 'closed' && (mine || me.lead) && <button type="button" class="b b-primary b-sm" disabled={busy || !code} onClick={() => save(true)}>Tipificar y cerrar</button>}
              <button type="button" class="b b-outline b-sm" disabled={busy || !code} onClick={() => save(false)}>Solo guardar</button>
            </div>
          )}
          {camp.require_disposition && c.status !== 'closed' && <p class="small muted" style="margin:6px 0 0">Esta campaña pide tipificar antes de cerrar.</p>}
        </div>
      )}

      {can(me, 'supervision.act') && !readOnly && c.status === 'human_active' && !mine && (
        <form
          class="ib-box"
          onSubmit={async (e) => {
            e.preventDefault()
            if (await run(() => api.post(`cc/conversations/${c.id}/whisper`, { text: whisper }), 'Susurro enviado')) {
              setWhisper('')
              reload()
            }
          }}
        >
          <span class="lead-sec-t">Susurrar al agente</span>
          <p class="small muted" style="margin:0 0 6px">Lo ve solo quien atiende; el cliente no.</p>
          <div class="cc-row-form">
            <input value={whisper} maxLength={1000} placeholder="Ofrécele el plan de pagos…" onInput={(e) => setWhisper(e.target.value)} />
            <button class="b b-outline b-sm" disabled={busy || !whisper.trim()}>Enviar</button>
          </div>
        </form>
      )}

      {can(me, 'workspace') && !readOnly && !w.case && (
        <button type="button" class="b b-outline b-sm" onClick={() => setCaseOpen(true)}>Derivar a backoffice</button>
      )}

      {w.dispositions.length > 0 && (
        <div class="ib-box">
          <span class="lead-sec-t">Historial de tipificación</span>
          <ul class="ib-history">
            {w.dispositions.map((x) => (
              <li key={x.id}>
                <span class="small muted">{date(x.created_at)} · {x.user}</span>
                <div class="small"><b>{x.label}</b>{x.note ? ` — ${x.note}` : ''}</div>
                {Object.keys(x.form || {}).length > 0 && <div class="small muted">{Object.entries(x.form).map(([k, v]) => `${camp?.form.find((f) => f.key === k)?.label || k}: ${v}`).join(' · ')}</div>}
              </li>
            ))}
          </ul>
        </div>
      )}
      {hist && <Modal title={c.contact_name || 'Contacto'} onClose={() => setHist(false)} wide><PersonPanel api={api} personId={w.person_id} readOnly={readOnly} /></Modal>}
      {caseOpen && <CaseDialog api={api} conv={c} onClose={() => setCaseOpen(false)} done={() => { setCaseOpen(false); load(); reload() }} />}
    </div>
  )
}

function CaseDialog({ api, conv, onClose, done }) {
  const [subject, setSubject] = useState('')
  const [sla, setSla] = useState(24)
  const [priority, setPriority] = useState('normal')
  const [summary, setSummary] = useState(conv.summary || '')
  const [busy, run] = useAction()
  const go = async (e) => {
    e.preventDefault()
    const r = await run(() => api.post(`cc/conversations/${conv.id}/case`, { subject, sla_hours: Number(sla), priority, summary: summary || undefined }))
    if (r) {
      toast(`Caso #${r.number} creado`)
      done()
    }
  }
  return (
    <Modal title="Derivar a backoffice" onClose={onClose}>
      <form onSubmit={go}>
        <Field label="Asunto"><input value={subject} required minLength={3} maxLength={140} autoFocus onInput={(e) => setSubject(e.target.value)} placeholder="Cobro duplicado" /></Field>
        <div class="cc-grid2">
          <Field label="SLA (horas)"><input type="number" min="1" max="720" value={sla} onInput={(e) => setSla(e.target.value)} /></Field>
          <Field label="Prioridad">
            <select value={priority} onChange={(e) => setPriority(e.target.value)}>
              <option value="low">Baja</option>
              <option value="normal">Normal</option>
              <option value="high">Alta</option>
            </select>
          </Field>
        </div>
        <Field label="Resumen para backoffice" hint="Sin IA, escríbelo tú; con IA se precarga el resumen de la conversación."><textarea rows="4" maxLength={4000} value={summary} onInput={(e) => setSummary(e.target.value)} /></Field>
        <div class="cc-modal-foot">
          <button type="button" class="b" onClick={onClose}>Cancelar</button>
          <button class="b b-primary" disabled={busy || subject.trim().length < 3}>Crear caso</button>
        </div>
      </form>
    </Modal>
  )
}
