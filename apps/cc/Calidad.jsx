/*
  Calidad: formularios de evaluación (criterios con peso y críticos), muestreo aleatorio de conversaciones
  cerradas por personas y evaluaciones con puntaje 0-100. Un criterio crítico en «No cumple» deja la nota en 0.
*/
import { useEffect, useState } from 'preact/hooks'
import { date } from '../shared/api.js'
import { Field, Loading, PageHead, useAction, useLoad } from '../portal/sections/common.jsx'
import { Modal } from './lib.jsx'

const SCORE = [[1, 'Cumple'], [0.5, 'Parcial'], [0, 'No cumple']]

export default function Calidad({ api, me, readOnly }) {
  const [tab, setTab] = useState('sample')
  const forms = useLoad(() => api.get('cc/qa/forms'))
  return (
    <>
      <PageHead title="Calidad" sub="Muestreo de conversaciones atendidas por personas, evaluaciones y formularios de calidad." />
      <div class="tabs" role="tablist">
        {[['sample', 'Muestreo'], ['evals', 'Evaluaciones'], ['forms', 'Formularios']].map(([k, v]) => <button key={k} role="tab" aria-selected={tab === k} class={tab === k ? 'on' : ''} onClick={() => setTab(k)}>{v}</button>)}
      </div>
      {!forms.data ? <Loading error={forms.error} /> : tab === 'sample' ? <Sample api={api} me={me} forms={forms.data.items} readOnly={readOnly} /> : tab === 'evals' ? <Evals api={api} /> : <Forms api={api} forms={forms.data.items} reload={forms.reload} readOnly={readOnly} />}
    </>
  )
}

function Sample({ api, me, forms, readOnly }) {
  const [camp, setCamp] = useState('')
  const [days, setDays] = useState(7)
  const [n, setN] = useState(5)
  const [items, setItems] = useState(null)
  const [ev, setEv] = useState(null)
  const load = () => api.get(`cc/qa/sample?days=${days}&n=${n}${camp ? `&campaign=${camp}` : ''}`).then((r) => setItems(r.items))
  useEffect(() => {
    load()
  }, [])
  return (
    <>
      <div class="card cc-filters">
        <Field label="Campaña"><select value={camp} onChange={(e) => setCamp(e.target.value)}><option value="">Todas</option>{me.campaigns.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></Field>
        <Field label="Últimos (días)"><input type="number" min="1" max="90" value={days} onInput={(e) => setDays(e.target.value)} /></Field>
        <Field label="Muestra"><input type="number" min="1" max="50" value={n} onInput={(e) => setN(e.target.value)} /></Field>
        <div class="cc-filter-actions"><button class="b b-primary b-sm" onClick={load}>Tomar muestra</button></div>
      </div>
      {!forms.length && <div class="alert alert-warn small">Crea un formulario de calidad en la pestaña «Formularios» para evaluar.</div>}
      <div class="card">
        {!items ? (
          <div class="loading">Cargando…</div>
        ) : items.length === 0 ? (
          <p class="small muted">No hay conversaciones sin evaluar en ese periodo.</p>
        ) : (
          <table class="tbl">
            <thead><tr><th>Contacto</th><th>Agente</th><th>Tipificación</th><th>Cerrada</th><th></th></tr></thead>
            <tbody>
              {items.map((c) => (
                <tr key={c.id}>
                  <td>{c.contact_name || c.contact_phone || 'Visitante'}<div class="small muted">{c.channel === 'whatsapp' ? 'WhatsApp' : 'Chat web'}</div></td>
                  <td class="small">{c.agent_name || c.agent_email || '—'}</td>
                  <td class="small">{c.disposition_label || '—'}</td>
                  <td class="small">{date(c.ended_at)}</td>
                  <td>{!readOnly && forms.length > 0 && <button class="b b-outline b-sm" onClick={() => setEv(c)}>Evaluar</button>}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {ev && <EvalDialog api={api} conv={ev} forms={forms} onClose={() => setEv(null)} done={() => { setEv(null); load() }} />}
    </>
  )
}

function EvalDialog({ api, conv, forms, onClose, done }) {
  const [formId, setFormId] = useState(forms[0].id)
  const [scores, setScores] = useState({})
  const [comment, setComment] = useState('')
  const { data } = useLoad(() => api.get(`cc/qa/conversations/${conv.id}`), [conv.id])
  const [busy, run] = useAction()
  const f = forms.find((x) => x.id === formId)
  const total = f.criteria.reduce((a, c) => a + c.weight, 0) || 1
  const critFail = f.criteria.some((c) => c.critical && scores[c.key] === 0)
  const score = critFail ? 0 : Math.round((f.criteria.reduce((a, c) => a + c.weight * (scores[c.key] ?? 0), 0) / total) * 100)
  const complete = f.criteria.every((c) => scores[c.key] != null)
  const save = async (e) => {
    e.preventDefault()
    const r = await run(() => api.post('cc/qa/evals', { form_id: formId, conversation_id: conv.id, scores, comment: comment || undefined }), 'Evaluación guardada')
    if (r) done()
  }
  return (
    <Modal title={`Evaluar · ${conv.contact_name || 'conversación'}`} onClose={onClose} wide>
      <div class="cc-eval">
        <div class="cc-transcript">
          {!data ? <div class="loading">Cargando…</div> : data.messages.map((m) => (
            <div key={m.id} class={'cc-tr ' + (m.kind === 'note' ? 'note' : m.kind === 'event' ? 'event' : m.role === 'user' ? 'user' : 'agent')}>
              {m.kind !== 'event' && <span class="small muted">{m.kind === 'note' ? 'Nota interna' : m.role === 'user' ? 'Cliente' : m.sender === 'human' ? m.author || 'Agente' : 'IA / sistema'}</span>}
              <div style="white-space:pre-wrap">{m.content}</div>
            </div>
          ))}
        </div>
        <form onSubmit={save}>
          {forms.length > 1 && <Field label="Formulario"><select value={formId} onChange={(e) => { setFormId(e.target.value); setScores({}) }}>{forms.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></Field>}
          {f.criteria.map((c) => (
            <div key={c.key} class="cc-crit">
              <div><b>{c.label}</b> <span class="small muted">· {c.weight} pts{c.critical ? ' · crítico' : ''}</span></div>
              <div class="seg seg-xs">
                {SCORE.map(([v, l]) => <button key={v} type="button" class={'b' + (scores[c.key] === v ? ' on' : '')} onClick={() => setScores({ ...scores, [c.key]: v })}>{l}</button>)}
              </div>
            </div>
          ))}
          <Field label="Comentario para el agente"><textarea rows="3" maxLength={4000} value={comment} onInput={(e) => setComment(e.target.value)} /></Field>
          <div class="cc-modal-foot">
            <span class={'cc-score' + (score >= 80 ? ' ok' : score >= 60 ? '' : ' bad')}>{complete ? `${score}/100` : 'Califica todos los criterios'}</span>
            <button class="b b-primary" disabled={busy || !complete}>Guardar evaluación</button>
          </div>
        </form>
      </div>
    </Modal>
  )
}

function Evals({ api }) {
  const { data, error } = useLoad(() => api.get('cc/qa/evals'))
  if (!data) return <Loading error={error} />
  const by = new Map()
  for (const e of data.items) {
    const k = e.agent_name || 'Sin agente'
    const x = by.get(k) ?? { n: 0, sum: 0 }
    x.n++
    x.sum += e.score
    by.set(k, x)
  }
  return (
    <div class="cols">
      <div class="col-main">
        <div class="card">
          <div class="card-title">Evaluaciones (90 días)</div>
          {data.items.length === 0 ? (
            <p class="small muted">Sin evaluaciones.</p>
          ) : (
            <table class="tbl">
              <thead><tr><th>Fecha</th><th>Agente</th><th>Formulario</th><th>Evaluó</th><th>Puntaje</th></tr></thead>
              <tbody>
                {data.items.map((e) => (
                  <tr key={e.id}>
                    <td class="small">{date(e.created_at)}</td>
                    <td>{e.agent_name || '—'}</td>
                    <td class="small">{e.form_name}</td>
                    <td class="small">{e.evaluator_name || '—'}</td>
                    <td><b class={e.score >= 80 ? 'cc-ok' : e.score < 60 ? 'cc-bad' : ''}>{e.score}</b>{e.comment && <div class="small muted">{e.comment}</div>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
      <div class="col-side">
        <div class="card">
          <div class="card-title">Promedio por agente</div>
          {[...by.entries()].map(([k, v]) => <div key={k} class="cc-hbar"><span>{k}</span><span class="cc-hbar-track"><span style={`width:${v.sum / v.n}%`} /></span><b>{Math.round(v.sum / v.n)}</b></div>)}
        </div>
      </div>
    </div>
  )
}

function Forms({ api, forms, reload, readOnly }) {
  const [edit, setEdit] = useState(null)
  const [busy, run] = useAction()
  const save = async (e) => {
    e.preventDefault()
    const body = { name: edit.name, criteria: edit.criteria.map((c, i) => ({ ...c, key: c.key || `c${i + 1}`, weight: Number(c.weight) })) }
    if (await run(() => (edit.id ? api.put(`cc/qa/forms/${edit.id}`, body) : api.post('cc/qa/forms', body)), 'Formulario guardado')) {
      setEdit(null)
      reload()
    }
  }
  const key = (s) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40)
  return (
    <div class="card" style="max-width:880px">
      <div class="card-title" style="display:flex;justify-content:space-between;align-items:center">
        Formularios de calidad
        {!readOnly && <button class="b b-primary b-sm" onClick={() => setEdit({ name: '', criteria: [{ key: 'saludo', label: 'Saludo y presentación', weight: 10, critical: false }, { key: 'solucion', label: 'Resolvió la solicitud', weight: 50, critical: true }, { key: 'cierre', label: 'Cierre y tipificación correcta', weight: 40, critical: false }] })}>Nuevo formulario</button>}
      </div>
      {forms.length === 0 && <p class="small muted">Sin formularios.</p>}
      <ul class="ib-qlist">
        {forms.map((f) => (
          <li key={f.id}>
            <div><b>{f.name}</b><div class="small muted">{f.criteria.map((c) => `${c.label} (${c.weight})`).join(' · ')}</div></div>
            {!readOnly && <div class="nowrap"><button class="link" onClick={() => setEdit(f)}>Editar</button><button class="link link-danger" style="margin-left:10px" onClick={() => confirm(`¿Borrar «${f.name}»?`) && run(() => api.del(`cc/qa/forms/${f.id}`), 'Borrado').then(reload)}>Borrar</button></div>}
          </li>
        ))}
      </ul>
      {edit && (
        <Modal title={edit.id ? 'Editar formulario' : 'Nuevo formulario'} onClose={() => setEdit(null)} wide>
          <form onSubmit={save}>
            <Field label="Nombre"><input value={edit.name} required maxLength={80} onInput={(e) => setEdit({ ...edit, name: e.target.value })} /></Field>
            {edit.criteria.map((c, i) => (
              <div key={i} class="cc-field-row">
                <input value={c.label} required maxLength={120} placeholder="Criterio" onInput={(e) => setEdit({ ...edit, criteria: edit.criteria.map((x, k) => (k === i ? { ...x, label: e.target.value, key: edit.id && x.key ? x.key : key(e.target.value) } : x)) })} />
                <input type="number" min="1" max="100" value={c.weight} aria-label="Peso" style="width:80px" onInput={(e) => setEdit({ ...edit, criteria: edit.criteria.map((x, k) => (k === i ? { ...x, weight: e.target.value } : x)) })} />
                <label class="check small"><input type="checkbox" checked={c.critical} onChange={(e) => setEdit({ ...edit, criteria: edit.criteria.map((x, k) => (k === i ? { ...x, critical: e.target.checked } : x)) })} /> Crítico</label>
                <button type="button" class="icon-x" aria-label="Quitar" onClick={() => setEdit({ ...edit, criteria: edit.criteria.filter((_, k) => k !== i) })}>✕</button>
              </div>
            ))}
            <button type="button" class="link small" onClick={() => setEdit({ ...edit, criteria: [...edit.criteria, { key: '', label: '', weight: 10, critical: false }] })}>+ criterio</button>
            <div class="cc-modal-foot">
              <button type="button" class="b" onClick={() => setEdit(null)}>Cancelar</button>
              <button class="b b-primary" disabled={busy || !edit.criteria.length}>Guardar</button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  )
}
