/*
  Editor de flujos: menús, preguntas, condiciones, plantillas, IA (opcional), cola humana, espera y fin.
  Lienzo con nodos que se arrastran y conexiones dibujadas; panel de propiedades; simulador; versiones
  (borrador · publicada vN) y asignación a canales. Regla: sin salida = cola humana; la IA siempre tiene salida
  alternativa a personas.
*/
import { useEffect, useRef, useState } from 'preact/hooks'
import { date } from '../shared/api.js'
import { Field, Loading, PageHead, useAction, useLoad } from '../portal/sections/common.jsx'
import { Icon } from '../portal/sections/icons.jsx'
import { Modal } from './lib.jsx'

const TYPES = {
  message: { label: 'Mensaje', icon: 'chat', hint: 'Manda un texto y sigue' },
  menu: { label: 'Menú', icon: 'list', hint: 'Opciones numeradas' },
  question: { label: 'Pregunta', icon: 'edit', hint: 'Pide y valida un dato' },
  condition: { label: 'Condición', icon: 'filter', hint: 'Decide por IA, horario o dato' },
  template: { label: 'Plantilla', icon: 'whatsapp', hint: 'Plantilla de WhatsApp' },
  ai: { label: 'Agente IA', icon: 'spark', hint: 'Opcional · con salida a personas' },
  human: { label: 'Humano', icon: 'users', hint: 'Cola de personas' },
  wait: { label: 'Espera', icon: 'clock', hint: 'Espera la respuesta del cliente' },
  end: { label: 'Fin', icon: 'check', hint: 'Despide y cierra' },
}
const W = 210
const exitsOf = (n) => {
  switch (n.type) {
    case 'menu':
      return (n.options || []).map((o, i) => ({ label: `${i + 1}. ${o.label || '…'}`, target: o.next, set: (nn, v) => ({ ...nn, options: nn.options.map((x, k) => (k === i ? { ...x, next: v } : x)) }) }))
    case 'condition':
      return [
        { label: 'Sí', target: n.yes, set: (nn, v) => ({ ...nn, yes: v }) },
        { label: 'No', target: n.no, set: (nn, v) => ({ ...nn, no: v }) },
      ]
    case 'ai':
      return [{ label: 'Si la IA no está: ', target: n.fallback, set: (nn, v) => ({ ...nn, fallback: v }) }]
    case 'human':
    case 'end':
      return []
    default:
      return [{ label: 'Sigue', target: n.next, set: (nn, v) => ({ ...nn, next: v }) }]
  }
}
const nodeH = (n) => 58 + Math.max(1, exitsOf(n).length) * 20

export default function Flujos({ api, flowId, readOnly }) {
  if (flowId) return <Editor api={api} id={flowId} readOnly={readOnly} />
  return <List api={api} readOnly={readOnly} />
}

function List({ api, readOnly }) {
  const { data, error, reload } = useLoad(() => api.get('cc/flows'))
  const [name, setName] = useState('')
  const [busy, run] = useAction()
  if (!data) return <Loading error={error} />
  const create = async (e) => {
    e.preventDefault()
    const r = await run(() => api.post('cc/flows', { name, sample: true }), 'Flujo creado')
    if (r) location.hash = `#/flujos/${r.id}`
  }
  const assign = (chId, flowId) => run(() => api.put(`cc/channels/${chId}/flow`, { flow_id: flowId || null }), flowId ? 'Flujo asignado' : 'Flujo quitado').then(reload)
  return (
    <>
      <PageHead title="Flujos" sub="Menús, preguntas y condiciones que atienden antes que la IA o la cola. Funcionan con o sin IA." />
      {!readOnly && (
        <form class="card cc-row-form" onSubmit={create}>
          <input value={name} maxLength={80} required placeholder="Nombre del flujo (p. ej. Bienvenida ventas)" onInput={(e) => setName(e.target.value)} />
          <button class="b b-primary" disabled={busy || !name.trim()}><Icon name="plus" size={14} /> Crear flujo</button>
        </form>
      )}
      <div class="card">
        <div class="card-title">Flujos</div>
        {data.items.length === 0 ? (
          <p class="small muted">Sin flujos todavía. El primero nace con un ejemplo de menú, pregunta y condición de IA.</p>
        ) : (
          <table class="tbl">
            <thead><tr><th>Flujo</th><th>Versión</th><th>Canales</th><th>Actualizado</th></tr></thead>
            <tbody>
              {data.items.map((f) => (
                <tr key={f.id} class="cc-click" onClick={() => (location.hash = `#/flujos/${f.id}`)}>
                  <td><a href={`#/flujos/${f.id}`}><b>{f.name}</b></a></td>
                  <td>{f.version ? <span class="cc-pill st-ok">Publicada v{f.version}</span> : <span class="cc-pill st-off">Borrador</span>}{f.dirty && f.version > 0 && <span class="small muted"> · cambios sin publicar</span>}</td>
                  <td class="small">{f.channels.map((c) => c.name).join(', ') || '—'}</td>
                  <td class="small">{date(f.updated_at)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <div class="card">
        <div class="card-title">Flujo de cada canal</div>
        <p class="small muted" style="margin-top:0">El flujo atiende las conversaciones nuevas del canal. Al terminar pasa a la IA, a la cola humana o cierra.</p>
        <table class="tbl">
          <thead><tr><th>Canal</th><th>Flujo</th></tr></thead>
          <tbody>
            {data.channels.map((ch) => (
              <tr key={ch.id}>
                <td>{ch.name}</td>
                <td>
                  <select value={ch.flow_id || ''} disabled={readOnly || busy} onChange={(e) => assign(ch.id, e.target.value)} aria-label={`Flujo de ${ch.name}`}>
                    <option value="">Sin flujo</option>
                    {data.items.filter((f) => f.version > 0).map((f) => <option key={f.id} value={f.id}>{f.name} (v{f.version})</option>)}
                  </select>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  )
}

function Editor({ api, id, readOnly }) {
  const [f, setF] = useState(null)
  const [meta, setMeta] = useState(null)
  const [draft, setDraft] = useState(null)
  const [name, setName] = useState('')
  const [sel, setSel] = useState(null)
  const [dirty, setDirty] = useState(false)
  const [test, setTest] = useState(false)
  const [problem, setProblem] = useState(null)
  const [busy, run] = useAction()
  const drag = useRef(null)
  const load = () =>
    Promise.all([api.get(`cc/flows/${id}`), api.get('cc/flows')]).then(([x, m]) => {
      setF(x)
      setMeta(m)
      setDraft(x.draft)
      setName(x.name)
      setDirty(false)
    })
  useEffect(() => {
    load()
  }, [id])
  if (!f || !draft) return <Loading />
  const nodes = draft.nodes
  const byId = Object.fromEntries(nodes.map((n) => [n.id, n]))
  const upd = (next) => {
    setDraft(next)
    setDirty(true)
  }
  const setNode = (nid, patch) => upd({ ...draft, nodes: nodes.map((n) => (n.id === nid ? (typeof patch === 'function' ? patch(n) : { ...n, ...patch }) : n)) })
  const add = (type) => {
    let i = nodes.length + 1
    while (byId[`n${i}`]) i++
    const n = { id: `n${i}`, type, title: TYPES[type].label, x: 40 + ((nodes.length * 40) % 600), y: 260 + ((nodes.length * 30) % 300) }
    if (type === 'menu') n.options = [{ label: 'Opción 1', next: null }]
    if (type === 'question') Object.assign(n, { text: '¿Cuál es tu correo?', var: 'correo', validate: 'email' })
    if (type === 'condition') n.cond = { source: 'ai_mode' }
    if (type === 'message' || type === 'end') n.text = type === 'end' ? '¡Gracias por escribirnos!' : 'Escribe el mensaje…'
    if (type === 'human') n.queue_id = null
    if (type === 'template') n.template = { name: '', language: 'es_MX', params: [] }
    upd({ ...draft, nodes: [...nodes, n] })
    setSel(n.id)
  }
  const remove = (nid) => {
    const clean = (v) => (v === nid ? null : v)
    upd({
      ...draft,
      start: draft.start === nid ? nodes.find((n) => n.id !== nid)?.id || nid : draft.start,
      nodes: nodes.filter((n) => n.id !== nid).map((n) => ({ ...n, next: clean(n.next), yes: clean(n.yes), no: clean(n.no), fallback: clean(n.fallback), options: n.options?.map((o) => ({ ...o, next: clean(o.next) })) })),
    })
    setSel(null)
  }
  const save = async () => {
    const r = await run(() => api.put(`cc/flows/${id}`, { name, draft: strip(draft) }), 'Borrador guardado')
    if (r) {
      setDirty(false)
      setProblem(r.problem)
    }
    return r
  }
  const publish = async () => {
    if (dirty && !(await save())) return
    const r = await run(() => api.post(`cc/flows/${id}/publish`), 'Flujo publicado')
    if (r) load()
  }
  const onMove = (e) => {
    if (!drag.current) return
    const d = drag.current
    setNode(d.id, { x: Math.max(0, Math.round(d.x0 + e.clientX - d.cx)), y: Math.max(0, Math.round(d.y0 + e.clientY - d.cy)) })
  }
  const maxX = Math.max(900, ...nodes.map((n) => (n.x || 0) + W + 60))
  const maxY = Math.max(520, ...nodes.map((n) => (n.y || 0) + nodeH(n) + 60))
  const s = sel ? byId[sel] : null
  return (
    <>
      <div class="crumbs" style="margin-bottom:10px"><a href="#/flujos">Flujos</a> / <span>{f.name}</span></div>
      <div class="cc-camp-head">
        <div>
          <input class="cc-title-input" value={name} maxLength={80} disabled={readOnly} aria-label="Nombre del flujo" onInput={(e) => { setName(e.target.value); setDirty(true) }} />
          <span class="small muted">{dirty ? 'Borrador con cambios' : 'Borrador guardado'} · {f.version ? `Publicada v${f.version}` : 'Sin publicar'}</span>
        </div>
        <div class="cc-head-actions">
          <button class="b b-outline" onClick={() => setTest(true)}>Probar</button>
          {!readOnly && <button class="b b-outline" disabled={busy || !dirty} onClick={save}>Guardar</button>}
          {!readOnly && <button class="b b-primary" disabled={busy} onClick={publish}>Publicar</button>}
        </div>
      </div>
      {problem && <div class="alert alert-warn small" style="margin-bottom:10px">Para publicar: {problem}</div>}
      <div class="cc-flow">
        <aside class="card cc-flow-palette">
          <span class="lead-sec-t">Nodos</span>
          {Object.entries(TYPES).map(([k, t]) => (
            <button key={k} type="button" class="cc-flow-pal" disabled={readOnly} onClick={() => add(k)} title={t.hint}>
              <Icon name={t.icon} size={14} /> {t.label}
              {k === 'ai' && <span class="cc-tag ai">Opcional</span>}
            </button>
          ))}
          <Field label="Inicio">
            <select value={draft.start} disabled={readOnly} onChange={(e) => upd({ ...draft, start: e.target.value })}>{nodes.map((n) => <option key={n.id} value={n.id}>{n.title || n.id}</option>)}</select>
          </Field>
        </aside>
        <div class="card cc-flow-canvas" onPointerMove={onMove} onPointerUp={() => (drag.current = null)} onPointerLeave={() => (drag.current = null)}>
          <div class="cc-flow-area" style={`width:${maxX}px;height:${maxY}px`}>
            <svg class="cc-flow-edges" width={maxX} height={maxY} aria-hidden="true">
              <defs><marker id="cc-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0,0 L10,5 L0,10 z" class="cc-flow-arrow" /></marker></defs>
              {nodes.flatMap((n) =>
                exitsOf(n).map((ex, i) => {
                  const t = byId[ex.target]
                  if (!t) return null
                  const x1 = (n.x || 0) + W
                  const y1 = (n.y || 0) + 58 + i * 20 + 6
                  const x2 = t.x || 0
                  const y2 = (t.y || 0) + 22
                  const dx = Math.max(40, Math.abs(x2 - x1) / 2)
                  return <path key={`${n.id}-${i}`} d={`M${x1},${y1} C${x1 + dx},${y1} ${x2 - dx},${y2} ${x2},${y2}`} class="cc-flow-edge" marker-end="url(#cc-arrow)" />
                }),
              )}
            </svg>
            {nodes.map((n) => (
              <div key={n.id} class={'cc-node cc-node-' + n.type + (sel === n.id ? ' on' : '') + (draft.start === n.id ? ' start' : '')} style={`left:${n.x || 0}px;top:${n.y || 0}px;width:${W}px`} onClick={() => setSel(n.id)}>
                <div
                  class="cc-node-head"
                  onPointerDown={(e) => {
                    if (readOnly) return
                    e.currentTarget.setPointerCapture?.(e.pointerId)
                    drag.current = { id: n.id, x0: n.x || 0, y0: n.y || 0, cx: e.clientX, cy: e.clientY }
                  }}
                >
                  <Icon name={TYPES[n.type].icon} size={12} /> {TYPES[n.type].label}
                  {draft.start === n.id && <span class="cc-tag">Inicio</span>}
                </div>
                <div class="cc-node-title">{n.title || n.text || n.id}</div>
                <ul class="cc-node-exits">
                  {exitsOf(n).length === 0 ? (
                    <li class="muted">{n.type === 'human' ? 'Cola humana' : 'Cierra la conversación'}</li>
                  ) : (
                    exitsOf(n).map((ex, i) => <li key={i}>{ex.label} → {byId[ex.target]?.title || (ex.target ? '?' : <span class="muted">cola humana</span>)}</li>)
                  )}
                </ul>
              </div>
            ))}
          </div>
        </div>
        <aside class="card cc-flow-props">
          {!s ? (
            <p class="small muted">Elige un nodo para editarlo. Arrastra los nodos por su encabezado.</p>
          ) : (
            <NodeProps n={s} nodes={nodes} queues={meta.queues} set={(patch) => setNode(s.id, patch)} remove={() => remove(s.id)} readOnly={readOnly} />
          )}
        </aside>
      </div>
      {test && <Simulator api={api} id={id} draft={strip(draft)} onClose={() => setTest(false)} />}
    </>
  )
}

/** Quita lo que el servidor no acepta (null en coordenadas, etc.) */
const strip = (d) => ({ start: d.start, nodes: d.nodes.map((n) => Object.fromEntries(Object.entries(n).filter(([, v]) => v !== undefined))) })

function Target({ label, value, nodes, self, onChange, readOnly }) {
  return (
    <Field label={label}>
      <select value={value || ''} disabled={readOnly} onChange={(e) => onChange(e.target.value || null)}>
        <option value="">Cola humana (sin salida)</option>
        {nodes.filter((n) => n.id !== self).map((n) => <option key={n.id} value={n.id}>{n.title || n.id}</option>)}
      </select>
    </Field>
  )
}

function NodeProps({ n, nodes, queues, set, remove, readOnly }) {
  const ro = readOnly
  return (
    <div class="cc-props">
      <div style="display:flex;justify-content:space-between;align-items:center">
        <span class="lead-sec-t" style="margin:0">Propiedades · {TYPES[n.type].label}</span>
        {!ro && <button type="button" class="link link-danger small" onClick={remove}>Borrar</button>}
      </div>
      <Field label="Nombre"><input value={n.title || ''} maxLength={80} disabled={ro} onInput={(e) => set({ title: e.target.value })} /></Field>
      {['message', 'menu', 'question', 'wait', 'ai', 'human', 'end', 'template'].includes(n.type) && (
        <Field label={n.type === 'template' ? 'Vista previa (en chat web se manda este texto)' : 'Texto'} hint="Usa {{variable}} para insertar datos capturados.">
          <textarea rows="3" maxLength={2000} value={n.text || ''} disabled={ro} onInput={(e) => set({ text: e.target.value })} />
        </Field>
      )}
      {n.type === 'menu' && (
        <>
          <span class="small muted">Opciones</span>
          {(n.options || []).map((o, i) => (
            <div key={i} class="cc-opt">
              <input value={o.label} maxLength={80} disabled={ro} aria-label={`Opción ${i + 1}`} onInput={(e) => set({ options: n.options.map((x, k) => (k === i ? { ...x, label: e.target.value } : x)) })} />
              <select value={o.next || ''} disabled={ro} aria-label={`Destino de la opción ${i + 1}`} onChange={(e) => set({ options: n.options.map((x, k) => (k === i ? { ...x, next: e.target.value || null } : x)) })}>
                <option value="">Cola humana</option>
                {nodes.filter((x) => x.id !== n.id).map((x) => <option key={x.id} value={x.id}>{x.title || x.id}</option>)}
              </select>
              {!ro && <button type="button" class="icon-x" aria-label="Quitar opción" onClick={() => set({ options: n.options.filter((_, k) => k !== i) })}>✕</button>}
            </div>
          ))}
          {!ro && (n.options || []).length < 10 && <button type="button" class="link small" onClick={() => set({ options: [...(n.options || []), { label: `Opción ${(n.options || []).length + 1}`, next: null }] })}>+ opción</button>}
          <Field label="Guardar la opción elegida en la variable (opcional)"><input value={n.var || ''} maxLength={40} disabled={ro} onInput={(e) => set({ var: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '') })} /></Field>
        </>
      )}
      {(n.type === 'question' || n.type === 'wait') && (
        <Field label="Guardar en la variable"><input value={n.var || ''} maxLength={40} disabled={ro} onInput={(e) => set({ var: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '') })} /></Field>
      )}
      {n.type === 'question' && (
        <Field label="Validar">
          <select value={n.validate || 'text'} disabled={ro} onChange={(e) => set({ validate: e.target.value })}>
            <option value="text">Texto</option>
            <option value="email">Correo</option>
            <option value="phone">Teléfono</option>
            <option value="number">Número</option>
          </select>
        </Field>
      )}
      {n.type === 'condition' && (
        <>
          <Field label="Evaluar">
            <select value={n.cond?.source || 'ai_mode'} disabled={ro} onChange={(e) => set({ cond: { ...(n.cond || {}), source: e.target.value } })}>
              <option value="ai_mode">Modo de atención de la campaña (¿con IA?)</option>
              <option value="hours">Horario de la campaña (¿abierta?)</option>
              <option value="var">Una variable capturada</option>
            </select>
          </Field>
          {n.cond?.source === 'var' && (
            <div class="cc-grid2">
              <Field label="Variable"><input value={n.cond.var || ''} disabled={ro} onInput={(e) => set({ cond: { ...n.cond, var: e.target.value } })} /></Field>
              <Field label="Condición">
                <select value={n.cond.op || 'eq'} disabled={ro} onChange={(e) => set({ cond: { ...n.cond, op: e.target.value } })}>
                  <option value="eq">es igual a</option>
                  <option value="neq">es distinta de</option>
                  <option value="contains">contiene</option>
                  <option value="filled">tiene valor</option>
                  <option value="empty">está vacía</option>
                </select>
              </Field>
              {!['filled', 'empty'].includes(n.cond.op) && <Field label="Valor"><input value={n.cond.value || ''} disabled={ro} onInput={(e) => set({ cond: { ...n.cond, value: e.target.value } })} /></Field>}
            </div>
          )}
          <Target label="Sí" value={n.yes} nodes={nodes} self={n.id} readOnly={ro} onChange={(v) => set({ yes: v })} />
          <Target label="No" value={n.no} nodes={nodes} self={n.id} readOnly={ro} onChange={(v) => set({ no: v })} />
        </>
      )}
      {n.type === 'template' && (
        <>
          <div class="cc-grid2">
            <Field label="Plantilla"><input value={n.template?.name || ''} disabled={ro} onInput={(e) => set({ template: { ...(n.template || {}), name: e.target.value } })} placeholder="recordatorio_pago" /></Field>
            <Field label="Idioma"><input value={n.template?.language || 'es_MX'} disabled={ro} onInput={(e) => set({ template: { ...(n.template || {}), language: e.target.value } })} /></Field>
          </div>
          <Field label="Variables (separadas por coma)" hint="Texto fijo o {{variable}} capturada."><input value={(n.template?.params || []).join(', ')} disabled={ro} onInput={(e) => set({ template: { ...(n.template || {}), params: e.target.value.split(',').map((x) => x.trim()).filter(Boolean) } })} /></Field>
        </>
      )}
      {n.type === 'ai' && <Target label="Si la IA no está disponible (o la campaña es sin IA)" value={n.fallback} nodes={nodes} self={n.id} readOnly={ro} onChange={(v) => set({ fallback: v })} />}
      {n.type === 'human' && (
        <Field label="Cola">
          <select value={n.queue_id || ''} disabled={ro} onChange={(e) => set({ queue_id: e.target.value || null })}>
            <option value="">Cola de la campaña / general</option>
            {queues.map((q) => <option key={q.id} value={q.id}>{q.name}</option>)}
          </select>
        </Field>
      )}
      {['message', 'question', 'wait', 'template'].includes(n.type) && <Target label="Después" value={n.next} nodes={nodes} self={n.id} readOnly={ro} onChange={(v) => set({ next: v })} />}
      <p class="small muted mono" style="margin:0">id: {n.id}</p>
    </div>
  )
}

function Simulator({ api, id, draft, onClose }) {
  const [inputs, setInputs] = useState([])
  const [steps, setSteps] = useState([])
  const [text, setText] = useState('Hola')
  const [aiMode, setAi] = useState(false)
  const [open, setOpen] = useState(true)
  const [busy, run] = useAction()
  const go = async (list) => {
    const r = await run(() => api.post(`cc/flows/${id}/test`, { draft, inputs: list, ai_mode: aiMode, open }))
    if (r) {
      setInputs(list)
      setSteps(r.steps)
    }
  }
  useEffect(() => {
    go(['Hola'])
  }, [aiMode, open])
  const last = steps[steps.length - 1]
  const ACTION = { wait: null, ai: 'Pasa al agente de IA', human: 'Pasa a la cola humana', end: 'Cierra la conversación' }
  return (
    <Modal title="Probar flujo" onClose={onClose}>
      <div class="cc-sim-opts">
        <label class="check small"><input type="checkbox" checked={aiMode} onChange={(e) => setAi(e.target.checked)} /> Campaña con IA</label>
        <label class="check small"><input type="checkbox" checked={open} onChange={(e) => setOpen(e.target.checked)} /> En horario</label>
        <button type="button" class="link small" onClick={() => go(['Hola'])}>Reiniciar</button>
      </div>
      <div class="cc-sim">
        {steps.map((s, i) => (
          <div key={i}>
            <div class="cc-sim-user">{s.input}</div>
            {s.bot.map((b, j) => <div key={j} class="cc-sim-bot">{b}</div>)}
            {ACTION[s.action] && <div class="cc-sim-end">{ACTION[s.action]}{s.queue_id ? ' (cola elegida)' : ''}</div>}
          </div>
        ))}
      </div>
      {last && Object.keys(last.vars).length > 0 && <p class="small muted">Variables: {Object.entries(last.vars).map(([k, v]) => `${k} = ${v}`).join(' · ')}</p>}
      {last?.action === 'wait' && (
        <form class="cc-row-form" onSubmit={(e) => { e.preventDefault(); if (text.trim()) { go([...inputs, text.trim()]); setText('') } }}>
          <input value={text} autoFocus onInput={(e) => setText(e.target.value)} placeholder="Responde como el cliente…" />
          <button class="b b-primary" disabled={busy}>Enviar</button>
        </form>
      )}
    </Modal>
  )
}
