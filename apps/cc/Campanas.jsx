/*
  Campañas: canales, equipo, horario, tipificaciones, formulario, metas y SLA, modo de atención por canal
  (sin IA · IA primero · copiloto · solo IA), marcador y listas de contactos. Borrador → activa → pausada.
*/
import { useEffect, useState } from 'preact/hooks'
import { date } from '../shared/api.js'
import { toast } from '../shared/toast.jsx'
import { Field, Loading, PageHead, useAction, useLoad } from '../portal/sections/common.jsx'
import { Icon } from '../portal/sections/icons.jsx'
import { Modal, parseCsv } from './lib.jsx'

const STATUS = { draft: 'Borrador', active: 'Activa', paused: 'Pausada', archived: 'Archivada' }
const DAYS = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb']
const MODE_INFO = {
  human: { t: 'Sin IA', d: 'Solo humanos: de la cola al agente. El agente ve bandeja sin panel de IA.' },
  ai_first: { t: 'IA primero', d: 'La IA atiende y escala a una persona con resumen y datos capturados.' },
  copilot: { t: 'Copiloto', d: 'Atiende una persona; la IA sugiere respuestas, resume y propone tipificación.' },
  ai_only: { t: 'Solo IA', d: 'Sin humanos: fuera de horario, recordatorios, encuestas. Si la IA falla, pasa a la cola.' },
}
const FIELD_TYPES = { text: 'Texto', number: 'Número', date: 'Fecha', list: 'Lista', textarea: 'Texto largo', phone: 'Teléfono', email: 'Correo' }
const OUTCOME = { effective: 'Contacto efectivo', no_contact: 'No contacto', callback: 'Volver a llamar', other: 'Otro' }
const slug = (s) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40) || 'opcion'

export default function Campanas({ api, me, campaignId, tab, readOnly }) {
  if (campaignId) return <Editor api={api} id={campaignId} tab={tab} readOnly={readOnly} me={me} />
  return <List api={api} readOnly={readOnly} />
}

function List({ api, readOnly }) {
  const { data, error, reload } = useLoad(() => Promise.all([api.get('cc/campaigns'), api.get('cc/projects')]).then(([c, pr]) => ({ ...c, projectList: pr.items })))
  const [name, setName] = useState('')
  const [proj, setProj] = useState('')
  const [filter, setFilter] = useState('')
  const [editProj, setEditProj] = useState(null)
  const [busy, run] = useAction()
  if (!data) return <Loading error={error} />
  const create = async (e) => {
    e.preventDefault()
    const r = await run(() => api.post('cc/campaigns', { name, project_id: proj || null }), 'Campaña creada')
    if (r) location.hash = `#/campanas/${r.id}`
  }
  const archive = async (pr) => {
    if (!confirm(`¿Archivar el proyecto «${pr.name}»? Sus campañas archivadas o en borrador quedan sin proyecto visible.`)) return
    if (await run(() => api.put(`cc/projects/${pr.id}`, { status: 'archived' }), 'Proyecto archivado')) reload()
  }
  // Grupos: cada proyecto con sus campañas, y al final las campañas sin proyecto
  const groups = [
    ...data.projectList.map((pr) => ({ ...pr, items: data.items.filter((c) => c.project_id === pr.id) })),
    { id: '', name: 'Sin proyecto', description: 'Campañas que todavía no están en un proyecto.', items: data.items.filter((c) => !c.project_id) },
  ].filter((g) => (filter ? g.id === (filter === '_none' ? '' : filter) : g.id || g.items.length))
  return (
    <>
      <PageHead title="Proyectos y campañas" sub="Cada proyecto agrupa campañas (por cliente final o línea de negocio). Cada campaña reúne canales, equipo, horario, tipificaciones, formulario, metas y el modo de atención con o sin IA." />
      {!readOnly && (
        <div class="card">
          <div class="cc-grid2">
            <form class="cc-row-form" style="margin:0" onSubmit={create}>
              <input value={name} maxLength={80} required placeholder="Campaña nueva (p. ej. Cobranza Q1)" onInput={(e) => setName(e.target.value)} />
              <select value={proj} onChange={(e) => setProj(e.target.value)} aria-label="Proyecto de la campaña nueva">
                <option value="">Sin proyecto</option>
                {data.projectList.map((pr) => <option key={pr.id} value={pr.id}>{pr.name}</option>)}
              </select>
              <button class="b b-primary" disabled={busy || !name.trim()}><Icon name="plus" size={14} /> Crear campaña</button>
            </form>
            <div style="display:flex;gap:10px;justify-content:flex-end;align-items:center">
              <button type="button" class="b b-outline" onClick={() => setEditProj({})}><Icon name="plus" size={14} /> Nuevo proyecto</button>
            </div>
          </div>
        </div>
      )}
      {data.projectList.length > 0 && (
        <div class="cc-toolbar" style="margin-bottom:12px">
          <label class="cc-inline">
            Proyecto
            <select value={filter} onChange={(e) => setFilter(e.target.value)}>
              <option value="">Todos</option>
              {data.projectList.map((pr) => <option key={pr.id} value={pr.id}>{pr.name}</option>)}
              <option value="_none">Sin proyecto</option>
            </select>
          </label>
        </div>
      )}
      {data.items.length === 0 && data.projectList.length === 0 ? (
        <div class="card"><p class="muted">Todavía no hay proyectos ni campañas. Crea un proyecto para agrupar tus campañas, o crea la primera campaña directamente: nace con un horario de oficina y tipificaciones de ejemplo que puedes cambiar.</p></div>
      ) : (
        groups.map((g) => (
          <div key={g.id || 'none'} class="card cc-project">
            <div class="cc-project-head">
              <div>
                <h3>{g.name} <span class="small muted">· {g.items.length} {g.items.length === 1 ? 'campaña' : 'campañas'}</span></h3>
                {g.description && <div class="small muted">{g.description}</div>}
              </div>
              {g.id && !readOnly && (
                <div class="cc-project-actions">
                  <button type="button" class="link" onClick={() => setEditProj(g)}>Editar</button>
                  <button type="button" class="link link-danger" disabled={busy} onClick={() => archive(g)}>Archivar</button>
                </div>
              )}
            </div>
            {g.items.length === 0 ? (
              <p class="small muted" style="margin:0">Sin campañas. Crea una arriba eligiendo este proyecto, o mueve una existente desde su configuración.</p>
            ) : (
              <div class="tbl-wrap">
                <table class="tbl">
                  <thead><tr><th>Campaña</th><th>Estado</th><th>Canales</th><th>Chat web</th><th>WhatsApp</th><th>Horario</th><th>Equipo</th></tr></thead>
                  <tbody>
                    {g.items.map((c) => (
                      <tr key={c.id} class="cc-click" onClick={() => (location.hash = `#/campanas/${c.id}`)}>
                        <td><a href={`#/campanas/${c.id}`}><b>{c.name}</b></a><div class="small muted">{date(c.updated_at)}</div></td>
                        <td><span class={'cc-pill ' + (c.status === 'active' ? 'st-ok' : c.status === 'paused' ? 'st-warn' : 'st-off')}>{STATUS[c.status]}</span></td>
                        <td>{c.channels}</td>
                        <td class="small">{data.modes[c.modes.web]}</td>
                        <td class="small">{data.modes[c.modes.whatsapp]}</td>
                        <td class="small">{c.open ? 'Abierta ahora' : 'Fuera de horario'}</td>
                        <td class="small">{c.users ? `${c.users} personas` : 'Todo el equipo'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        ))
      )}
      <div class="card">
        <div class="card-title">Modos de atención · con IA o sin IA</div>
        <p class="small muted" style="margin-top:0">La IA es opcional y se activa por campaña y por canal. Todo funciona igual sin ella.{!data.ai_capable && ' Tu Contact Center no tiene el módulo de IA: solo está disponible «Sin IA».'}</p>
        <div class="cc-modes">
          {Object.entries(MODE_INFO).map(([k, v]) => (
            <div key={k} class={'cc-mode' + (k !== 'human' && !data.ai_capable ? ' off' : '')}>
              <b>{v.t}</b>
              <span class="small muted">{v.d}</span>
            </div>
          ))}
        </div>
        <p class="small" style="margin-bottom:0"><b>Regla de seguridad:</b> si la IA falla o no está configurada, la interacción sigue por la cola humana.</p>
      </div>
      {editProj && <ProjectDialog api={api} pr={editProj} onClose={() => setEditProj(null)} onSaved={() => { setEditProj(null); reload() }} />}
    </>
  )
}

function ProjectDialog({ api, pr, onClose, onSaved }) {
  const [name, setName] = useState(pr.name || '')
  const [desc, setDesc] = useState(pr.description || '')
  const [busy, run] = useAction()
  const save = async (e) => {
    e.preventDefault()
    const body = { name, description: desc.trim() || null }
    const r = await run(() => (pr.id ? api.put(`cc/projects/${pr.id}`, body) : api.post('cc/projects', body)), pr.id ? 'Proyecto guardado' : 'Proyecto creado')
    if (r) onSaved()
  }
  return (
    <Modal title={pr.id ? `Editar proyecto` : 'Nuevo proyecto'} onClose={onClose}>
      <form onSubmit={save}>
        <Field label="Nombre"><input value={name} maxLength={80} required autoFocus onInput={(e) => setName(e.target.value)} placeholder="p. ej. Banco Norte · Cobranza" /></Field>
        <Field label="Descripción" hint="Opcional. Para quién es o qué incluye."><textarea rows="2" maxLength={300} value={desc} onInput={(e) => setDesc(e.target.value)} /></Field>
        <div class="cc-modal-foot">
          <button type="button" class="b" onClick={onClose}>Cancelar</button>
          <button class="b b-primary" disabled={busy || !name.trim()}>{pr.id ? 'Guardar' : 'Crear proyecto'}</button>
        </div>
      </form>
    </Modal>
  )
}

const TABS = [
  { id: 'general', label: 'Canales' },
  { id: 'equipo', label: 'Equipo y horario' },
  { id: 'tipificacion', label: 'Tipificaciones' },
  { id: 'formulario', label: 'Formulario' },
  { id: 'metas', label: 'Metas y SLA' },
  { id: 'modos', label: 'Modo de atención' },
  { id: 'marcador', label: 'Marcador y listas' },
]

function Editor({ api, id, tab, readOnly, me }) {
  const [c, setC] = useState(null)
  const [meta, setMeta] = useState(null)
  const [cfg, setCfg] = useState(null)
  const [name, setName] = useState('')
  const [projectId, setProjectId] = useState('')
  const [dirty, setDirty] = useState(false)
  const [err, setErr] = useState(null)
  const [busy, run] = useAction()
  const load = () =>
    Promise.all([api.get(`cc/campaigns/${id}`), api.get('cc/campaigns')])
      .then(([x, m]) => {
        setC(x)
        setCfg(x.config)
        setName(x.name)
        setProjectId(x.project_id || '')
        setMeta(m)
        setDirty(false)
      })
      .catch((e) => setErr(e.message))
  useEffect(() => {
    load()
  }, [id])
  if (!c || !cfg) return <Loading error={err} />
  const t = TABS.find((x) => x.id === tab) || TABS[0]
  const up = (patch) => {
    setCfg({ ...cfg, ...patch })
    setDirty(true)
  }
  const save = async () => {
    const r = await run(() => api.put(`cc/campaigns/${id}`, { name, config: cfg, project_id: projectId || null }), 'Campaña guardada')
    if (r) load()
    return r
  }
  const status = async (s) => {
    if (dirty && !(await save())) return
    const r = await run(() => api.post(`cc/campaigns/${id}/status`, { status: s }), s === 'active' ? 'Campaña activa' : s === 'paused' ? 'Campaña pausada' : 'Listo')
    if (r) s === 'archived' ? (location.hash = '#/campanas') : load()
  }
  const ro = readOnly
  return (
    <>
      <div class="crumbs" style="margin-bottom:10px"><a href="#/campanas">Proyectos y campañas</a> / {projectId && meta.projects?.find((x) => x.id === projectId) && <><span>{meta.projects.find((x) => x.id === projectId).name}</span> / </>}<span>{c.name}</span></div>
      <div class="cc-camp-head">
        <div>
          <input class="cc-title-input" value={name} maxLength={80} disabled={ro} aria-label="Nombre de la campaña" onInput={(e) => { setName(e.target.value); setDirty(true) }} />
          <span class={'cc-pill ' + (c.status === 'active' ? 'st-ok' : c.status === 'paused' ? 'st-warn' : 'st-off')}>{STATUS[c.status]}</span>
          <label class="cc-inline small" style="margin-left:12px">
            Proyecto
            <select value={projectId} disabled={ro} onChange={(e) => { setProjectId(e.target.value); setDirty(true) }}>
              <option value="">Sin proyecto</option>
              {(meta.projects || []).map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
            </select>
          </label>
        </div>
        {!ro && (
          <div class="cc-head-actions">
            <button class="b b-outline" disabled={busy || !dirty} onClick={save}>{c.status === 'active' ? 'Guardar cambios' : 'Guardar borrador'}</button>
            {c.status !== 'active' && <button class="b b-primary" disabled={busy} onClick={() => status('active')}>Activar campaña</button>}
            {c.status === 'active' && <button class="b" disabled={busy} onClick={() => confirm('¿Pausar la campaña? Sus canales vuelven a su configuración de siempre.') && status('paused')}>Pausar</button>}
            {c.status !== 'active' && <button class="b b-ghost" disabled={busy} onClick={() => confirm('¿Archivar la campaña?') && status('archived')}>Archivar</button>}
          </div>
        )}
      </div>
      {dirty && <div class="alert alert-warn small" style="margin-bottom:12px">Tienes cambios sin guardar.</div>}
      <div class="tabs" role="tablist">
        {TABS.map((x) => <a key={x.id} role="tab" class={'cc-tab' + (t.id === x.id ? ' on' : '')} href={`#/campanas/${id}/${x.id}`}>{x.label}</a>)}
      </div>
      {t.id === 'general' && <TabChannels cfg={cfg} up={up} meta={meta} ro={ro} />}
      {t.id === 'equipo' && <TabTeam cfg={cfg} up={up} meta={meta} ro={ro} />}
      {t.id === 'tipificacion' && <TabDispositions cfg={cfg} up={up} ro={ro} />}
      {t.id === 'formulario' && <TabForm cfg={cfg} up={up} ro={ro} />}
      {t.id === 'metas' && <TabGoals cfg={cfg} up={up} ro={ro} />}
      {t.id === 'modos' && <TabModes cfg={cfg} up={up} meta={meta} ro={ro} />}
      {t.id === 'marcador' && <TabDialer api={api} c={c} cfg={cfg} up={up} ro={ro} me={me} reload={load} />}
    </>
  )
}

const Check = ({ checked, onChange, disabled, children }) => (
  <label class="check cc-check">
    <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
    <span>{children}</span>
  </label>
)

function TabChannels({ cfg, up, meta, ro }) {
  const toggle = (id, on) => up({ channel_ids: on ? [...cfg.channel_ids, id] : cfg.channel_ids.filter((x) => x !== id) })
  return (
    <div class="card" style="max-width:820px">
      <div class="card-title">Canales</div>
      <p class="small muted" style="margin-top:0">Un canal solo puede estar en una campaña activa. Para crear canales ve a <a href="#/canales">Canales</a>.</p>
      {meta.channels.length === 0 && <p class="small muted">Todavía no hay canales en este Contact Center.</p>}
      {meta.channels.map((ch) => (
        <Check key={ch.id} checked={cfg.channel_ids.includes(ch.id)} disabled={ro} onChange={(v) => toggle(ch.id, v)}>
          <b>{ch.name}</b> <span class="small muted">· Chat web{ch.whatsapp ? ' y WhatsApp' : ''}</span>
        </Check>
      ))}
      <hr class="cc-hr" />
      <Check checked={cfg.voice} disabled={ro} onChange={(v) => up({ voice: v })}>
        Telefonía <span class="small muted">· marcador y softphone (Twilio; sin credenciales funciona simulada). Se configura en la pestaña Marcador.</span>
      </Check>
      <Check checked={cfg.email} disabled onChange={() => {}}>
        Correo <span class="small muted">· próximamente</span>
      </Check>
    </div>
  )
}

function TabTeam({ cfg, up, meta, ro }) {
  const [skill, setSkill] = useState('')
  const sch = cfg.schedule
  const setDay = (i, patch) => up({ schedule: { ...sch, days: sch.days.map((d, k) => (k === i ? { ...d, ...patch } : d)) } })
  return (
    <div class="cols">
      <div class="col-main">
        <div class="card">
          <div class="card-title">Agentes y equipos</div>
          <p class="small muted" style="margin-top:0">Sin nadie elegido, atiende todo el Contact Center. Con personas elegidas, las conversaciones de la campaña solo se reparten entre ellas (el dueño siempre puede atender).</p>
          <div class="cc-chips">
            {meta.team.map((u) => (
              <Check key={u.id} checked={cfg.user_ids.includes(u.id)} disabled={ro} onChange={(v) => up({ user_ids: v ? [...cfg.user_ids, u.id] : cfg.user_ids.filter((x) => x !== u.id) })}>
                {u.name} <span class="small muted">· {u.role}</span>
              </Check>
            ))}
          </div>
          <Field label="Cola de la campaña">
            <select value={cfg.queue_id || ''} disabled={ro} onChange={(e) => up({ queue_id: e.target.value || null })}>
              <option value="">Cola general</option>
              {meta.queues.map((q) => <option key={q.id} value={q.id}>{q.name}</option>)}
            </select>
          </Field>
          <Field label="Skills" hint="Etiquetas de la campaña (español, cobranza nivel 2…). Se muestran en reportes.">
            <div class="cc-tags">
              {cfg.skills.map((s) => <span key={s} class="cc-tag">{s}{!ro && <button type="button" class="link" onClick={() => up({ skills: cfg.skills.filter((x) => x !== s) })} aria-label={`Quitar ${s}`}> ✕</button>}</span>)}
              {!ro && <input class="cc-tag-input" value={skill} maxLength={40} placeholder="Agregar skill + Enter" onInput={(e) => setSkill(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); const v = skill.trim(); if (v && !cfg.skills.includes(v)) up({ skills: [...cfg.skills, v] }); setSkill('') } }} />}
            </div>
          </Field>
        </div>
      </div>
      <div class="col-side">
        <div class="card">
          <div class="card-title">Horario</div>
          <Field label="Zona horaria"><input value={sch.tz} disabled={ro} onInput={(e) => up({ schedule: { ...sch, tz: e.target.value } })} /></Field>
          {sch.days.length === 0 && <p class="small muted">Sin horario: la campaña siempre está abierta.</p>}
          {sch.days.map((d, i) => (
            <div key={i} class="cc-day">
              <select value={d.d} disabled={ro} onChange={(e) => setDay(i, { d: Number(e.target.value) })} aria-label="Día">{DAYS.map((x, k) => <option key={k} value={k}>{x}</option>)}</select>
              <input type="time" value={d.from} disabled={ro} onInput={(e) => setDay(i, { from: e.target.value })} aria-label="Desde" />
              <input type="time" value={d.to} disabled={ro} onInput={(e) => setDay(i, { to: e.target.value })} aria-label="Hasta" />
              {!ro && <button type="button" class="icon-x" aria-label="Quitar" onClick={() => up({ schedule: { ...sch, days: sch.days.filter((_, k) => k !== i) } })}>✕</button>}
            </div>
          ))}
          {!ro && <button type="button" class="b b-outline b-sm" onClick={() => up({ schedule: { ...sch, days: [...sch.days, { d: 1, from: '09:00', to: '18:00' }] } })}>Agregar horario</button>}
          <Field label="Fuera de horario">
            <select value={sch.off_hours} disabled={ro} onChange={(e) => up({ schedule: { ...sch, off_hours: e.target.value } })}>
              <option value="message">Mensaje y buzón (queda en cola para mañana)</option>
              <option value="queue">Entra a la cola sin aviso</option>
              <option value="close">Mensaje y cerrar</option>
            </select>
          </Field>
          {sch.off_hours !== 'queue' && <Field label="Mensaje fuera de horario"><textarea rows="2" maxLength={500} value={sch.off_message} disabled={ro} onInput={(e) => up({ schedule: { ...sch, off_message: e.target.value } })} /></Field>}
        </div>
      </div>
    </div>
  )
}

function TabDispositions({ cfg, up, ro }) {
  const list = cfg.dispositions
  const set = (i, patch) => up({ dispositions: list.map((d, k) => (k === i ? { ...d, ...patch } : d)) })
  return (
    <div class="card" style="max-width:900px">
      <div class="card-title">Árbol de tipificación</div>
      <p class="small muted" style="margin-top:0">El agente elige un resultado y, si tiene, su detalle. El tipo de resultado alimenta la contactabilidad y los reintentos del marcador.</p>
      <Check checked={cfg.require_disposition} disabled={ro} onChange={(v) => up({ require_disposition: v })}>Pedir tipificación antes de cerrar</Check>
      {list.map((d, i) => (
        <div key={i} class="cc-disp">
          <div class="cc-disp-row">
            <input value={d.label} maxLength={80} disabled={ro} placeholder="Resultado" aria-label="Resultado" onInput={(e) => set(i, { label: e.target.value, code: d._new ? slug(e.target.value) : d.code })} />
            <select value={d.outcome} disabled={ro} onChange={(e) => set(i, { outcome: e.target.value })} aria-label="Tipo de resultado">{Object.entries(OUTCOME).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
            <span class="mono small muted">{d.code}</span>
            {!ro && <button type="button" class="icon-x" aria-label="Quitar resultado" onClick={() => up({ dispositions: list.filter((_, k) => k !== i) })}>✕</button>}
          </div>
          <div class="cc-disp-children">
            {d.children.map((ch, j) => (
              <div key={j} class="cc-disp-row">
                <span class="muted">↳</span>
                <input value={ch.label} maxLength={80} disabled={ro} aria-label="Detalle" onInput={(e) => set(i, { children: d.children.map((x, k) => (k === j ? { ...x, label: e.target.value, code: x._new ? slug(e.target.value) : x.code } : x)) })} />
                <span class="mono small muted">{ch.code}</span>
                {!ro && <button type="button" class="icon-x" aria-label="Quitar detalle" onClick={() => set(i, { children: d.children.filter((_, k) => k !== j) })}>✕</button>}
              </div>
            ))}
            {!ro && <button type="button" class="link small" onClick={() => set(i, { children: [...d.children, { code: `detalle_${d.children.length + 1}`, label: '', _new: true }] })}>+ detalle</button>}
          </div>
        </div>
      ))}
      {!ro && <button type="button" class="b b-outline b-sm" onClick={() => up({ dispositions: [...list, { code: `resultado_${list.length + 1}`, label: '', outcome: 'other', children: [], _new: true }] })}>Agregar resultado</button>}
    </div>
  )
}

function TabForm({ cfg, up, ro }) {
  const list = cfg.form
  const set = (i, patch) => up({ form: list.map((f, k) => (k === i ? { ...f, ...patch } : f)) })
  return (
    <div class="card" style="max-width:900px">
      <div class="card-title">Formulario del agente</div>
      <p class="small muted" style="margin-top:0">Lo llena el agente al tipificar. Los campos obligatorios se validan en el servidor.</p>
      {list.length === 0 && <p class="small muted">Sin campos.</p>}
      {list.map((f, i) => (
        <div key={i} class="cc-field-row">
          <input value={f.label} maxLength={80} disabled={ro} placeholder="Etiqueta" aria-label="Etiqueta" onInput={(e) => set(i, { label: e.target.value, key: f._new ? slug(e.target.value) : f.key })} />
          <select value={f.type} disabled={ro} onChange={(e) => set(i, { type: e.target.value })} aria-label="Tipo">{Object.entries(FIELD_TYPES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
          <label class="check small"><input type="checkbox" checked={f.required} disabled={ro} onChange={(e) => set(i, { required: e.target.checked })} /> Obligatorio</label>
          <span class="mono small muted">{f.key}</span>
          {!ro && <button type="button" class="icon-x" aria-label="Quitar campo" onClick={() => up({ form: list.filter((_, k) => k !== i) })}>✕</button>}
          {f.type === 'list' && <input class="cc-field-opts" value={f.options.join(', ')} disabled={ro} placeholder="Opciones separadas por coma" onInput={(e) => set(i, { options: e.target.value.split(',').map((x) => x.trim()).filter(Boolean) })} />}
        </div>
      ))}
      {!ro && <button type="button" class="b b-outline b-sm" onClick={() => up({ form: [...list, { key: `campo_${list.length + 1}`, label: '', type: 'text', required: false, options: [], _new: true }] })}>Agregar campo</button>}
    </div>
  )
}

function TabGoals({ cfg, up, ro }) {
  const g = cfg.goals
  const num = (k, v) => up({ goals: { ...g, [k]: Number(v) } })
  return (
    <div class="card" style="max-width:640px">
      <div class="card-title">Metas y SLA</div>
      <div class="cc-grid2">
        <Field label="Nivel de servicio (%)"><input type="number" min="1" max="100" value={g.sl_pct} disabled={ro} onInput={(e) => num('sl_pct', e.target.value)} /></Field>
        <Field label="…atendidas en (segundos)"><input type="number" min="5" max="3600" value={g.sl_sec} disabled={ro} onInput={(e) => num('sl_sec', e.target.value)} /></Field>
        <Field label="Contactabilidad meta (%)"><input type="number" min="0" max="100" value={g.contact_rate} disabled={ro} onInput={(e) => num('contact_rate', e.target.value)} /></Field>
        <Field label="TMO meta (segundos, 0 = sin meta)"><input type="number" min="0" value={g.aht_sec} disabled={ro} onInput={(e) => num('aht_sec', e.target.value)} /></Field>
        <Field label="Postllamada (segundos)" hint="Tiempo después de cerrar antes de recibir otra."><input type="number" min="0" max="1800" value={cfg.wrap_sec} disabled={ro} onInput={(e) => up({ wrap_sec: Number(e.target.value) })} /></Field>
      </div>
      <p class="small muted">Nivel de servicio {g.sl_pct}/{g.sl_sec}: el {g.sl_pct}% de las conversaciones debe atenderse en {g.sl_sec} segundos o menos.</p>
    </div>
  )
}

function TabModes({ cfg, up, meta, ro }) {
  const m = cfg.modes
  const row = (k, label, enabled) => (
    <tr key={k}>
      <td><b>{label}</b></td>
      <td>
        <select value={m[k]} disabled={ro || !enabled} onChange={(e) => up({ modes: { ...m, [k]: e.target.value } })} aria-label={`Modo de ${label}`}>
          {Object.entries(MODE_INFO).map(([v, x]) => <option key={v} value={v} disabled={v !== 'human' && !meta.ai_capable}>{x.t}</option>)}
        </select>
      </td>
      <td class="small muted">{enabled ? MODE_INFO[m[k]].d : 'Canal no disponible aún'}</td>
    </tr>
  )
  return (
    <div class="card" style="max-width:980px">
      <div class="card-title">Modo de atención por canal</div>
      {!meta.ai_capable && <div class="alert alert-warn small">Tu Contact Center no tiene el módulo de IA. Pide a Zentekia que lo active para usar IA primero, copiloto o solo IA.</div>}
      <table class="tbl">
        <thead><tr><th>Canal</th><th>Modo</th><th>Qué pasa</th></tr></thead>
        <tbody>
          {row('web', 'Chat web', true)}
          {row('whatsapp', 'WhatsApp', true)}
          {row('voice', 'Voz', false)}
          {row('email', 'Correo', false)}
        </tbody>
      </table>
      {(m.web === 'ai_first' || m.whatsapp === 'ai_first') && (
        <div class="cc-grid2" style="margin-top:12px">
          <Field label="Escalar a una persona después de (respuestas de la IA)" hint="Además de cuando el cliente lo pide. 0 = solo cuando lo pide."><input type="number" min="0" max="50" value={cfg.ai.max_turns} disabled={ro} onInput={(e) => up({ ai: { ...cfg.ai, max_turns: Number(e.target.value) } })} /></Field>
        </div>
      )}
      <p class="small" style="margin-bottom:0"><b>Regla de seguridad:</b> si la IA falla o no está configurada, la interacción pasa a la cola humana. Las instrucciones de la IA se editan en <a href="#/canales">Canales</a> → pestaña IA.</p>
    </div>
  )
}

function TabDialer({ api, c, cfg, up, ro, me, reload }) {
  const d = cfg.dialer
  const set = (patch) => up({ dialer: { ...d, ...patch } })
  const { data: lists, reload: reloadLists } = useLoad(() => api.get(`cc/campaigns/${c.id}/lists`), [c.id])
  const { data: tpls } = useLoad(() => (me.perms.includes('templates.manage') ? api.get('cc/templates') : Promise.resolve({ channels: [] })), [])
  const { data: tel } = useLoad(() => api.get('cc/tel/status'), [])
  const [imp, setImp] = useState(false)
  const [excl, setExcl] = useState(false)
  const [busy, run] = useAction()
  const approved = (tpls?.channels ?? []).flatMap((ch) => ch.items.filter((t) => t.status === 'APPROVED' && t.supported).map((t) => ({ ...t, channel_id: ch.channel_id, phone: ch.phone })))
  const tpl = d.template
  const chosen = tpl && approved.find((t) => t.channel_id === tpl.channel_id && t.name === tpl.name && t.language === tpl.language)
  const blast = async () => {
    if (!confirm('Se enviará la plantilla a los contactos pendientes de WhatsApp, por tandas de 25. ¿Continuar?')) return
    let total = 0
    for (let i = 0; i < 40; i++) {
      const r = await run(() => api.post(`cc/campaigns/${c.id}/whatsapp-send`, { limit: 25 }))
      if (!r) break
      total += r.sent
      if (!r.remaining || r.sent + r.failed === 0) break
    }
    toast(`Plantilla enviada a ${total} contacto(s)`)
    reloadLists()
  }
  return (
    <div class="cols">
      <div class="col-main">
        <div class="card">
          <div class="card-title" style="display:flex;justify-content:space-between;align-items:center">
            Listas de contactos
            {!ro && me.perms.includes('dialer.manage') && <span><button class="b b-outline b-sm" onClick={() => setExcl(true)}>Lista de exclusión</button> <button class="b b-primary b-sm" onClick={() => setImp(true)}>Importar lista</button></span>}
          </div>
          {lists && (
            <>
              <p class="small muted" style="margin-top:0">{lists.stats.total} contactos · {lists.stats.pending} pendientes · {lists.stats.done} terminados · {lists.stats.failed} sin éxito · {lists.stats.excluded} excluidos</p>
              {lists.items.length === 0 ? (
                <p class="small muted">Sin listas. Importa un CSV con columnas nombre, telefono, correo y las que quieras (contrato, monto…).</p>
              ) : (
                <table class="tbl">
                  <thead><tr><th>Lista</th><th>Contactos</th><th>Pendientes</th><th>Terminados</th><th>Excluidos</th><th></th></tr></thead>
                  <tbody>
                    {lists.items.map((l) => (
                      <tr key={l.id}>
                        <td><b>{l.name}</b><div class="small muted">{date(l.created_at)}</div></td>
                        <td>{l.total}</td>
                        <td>{l.pending}</td>
                        <td>{l.done}</td>
                        <td>{l.excluded}</td>
                        <td>{!ro && me.perms.includes('dialer.manage') && <button class="link link-danger" onClick={() => confirm(`¿Borrar la lista «${l.name}» y sus contactos?`) && run(() => api.del(`cc/campaigns/${c.id}/lists/${l.id}`), 'Lista borrada').then(reloadLists)}>Borrar</button>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </>
          )}
        </div>
        <div class="card">
          <div class="card-title">Envío de plantilla de WhatsApp a la lista</div>
          <p class="small muted" style="margin-top:0">Manda una plantilla aprobada a los contactos pendientes. Las respuestas entran a esta campaña (con o sin IA, según su modo).</p>
          <Field label="Plantilla aprobada">
            <select value={chosen ? `${chosen.channel_id}|${chosen.name}|${chosen.language}` : ''} disabled={ro} onChange={(e) => {
              const [channel_id, name, language] = e.target.value.split('|')
              const t = approved.find((x) => x.channel_id === channel_id && x.name === name && x.language === language)
              set({ template: t ? { channel_id, name, language, params: Array(t.variables).fill('nombre') } : null })
            }}>
              <option value="">Sin envío de plantilla</option>
              {approved.map((t) => <option key={`${t.channel_id}|${t.name}|${t.language}`} value={`${t.channel_id}|${t.name}|${t.language}`}>{t.name} · {t.language} · {t.phone}</option>)}
            </select>
          </Field>
          {chosen && (
            <>
              <div class="ib-tpl-preview">{chosen.body}</div>
              {tpl.params.map((p, i) => (
                <Field key={i} label={`Variable {{${i + 1}}} = campo del contacto`}>
                  <input value={p} disabled={ro} maxLength={60} onInput={(e) => set({ template: { ...tpl, params: tpl.params.map((x, k) => (k === i ? e.target.value.toLowerCase() : x)) } })} placeholder="nombre, telefono, monto…" />
                </Field>
              ))}
              {!ro && <button class="b b-primary b-sm" disabled={busy || c.status !== 'active'} onClick={blast}>{c.status === 'active' ? 'Enviar a pendientes' : 'Activa la campaña para enviar'}</button>}
            </>
          )}
        </div>
      </div>
      <div class="col-side">
        <div class="card">
          <div class="card-title">Marcador</div>
          {[['preview', 'Vista previa', 'El asesor ve el contacto y llama con un clic cuando quiere.'], ['progressive', 'Progresivo', 'Una llamada por asesor libre: nunca hay abandono.'], ['predictive', 'Predictivo', 'Marca varias por asesor libre según la contestación y frena si el abandono pasa la meta.'], ['auto', 'Automático (mensaje)', 'Sin asesores: quien contesta escucha un mensaje.'], ['inbound', 'Solo entrantes', 'No marca: los asesores se conectan y reciben las llamadas que manda el IVR.']].map(([k, t, s]) => (
            <label key={k} class="check cc-check">
              <input type="radio" name="dialer" checked={d.mode === k} disabled={ro} onChange={() => set({ mode: k })} />
              <span><b>{t}</b><div class="small muted">{s}</div></span>
            </label>
          ))}
          <div class="cc-grid2">
            <Field label="Abandono objetivo (%)"><input type="number" min="0" max="100" step="0.5" value={d.abandon_target} disabled={ro} onInput={(e) => set({ abandon_target: Number(e.target.value) })} /></Field>
            {d.mode === 'predictive' && <Field label="Máximo por asesor libre" hint="Tope de llamadas simultáneas"><input type="number" min="1" max="5" step="0.1" value={d.max_ratio} disabled={ro} onInput={(e) => set({ max_ratio: Number(e.target.value) })} /></Field>}
            {d.mode === 'auto' && <Field label="Líneas simultáneas"><input type="number" min="1" max="100" value={d.auto_lines} disabled={ro} onInput={(e) => set({ auto_lines: Number(e.target.value) })} /></Field>}
            <Field label="Reintentos"><input type="number" min="1" max="20" value={d.retries} disabled={ro} onInput={(e) => set({ retries: Number(e.target.value) })} /></Field>
            <Field label="Mínimo entre intentos (min)"><input type="number" min="0" max="10080" value={d.retry_gap_min} disabled={ro} onInput={(e) => set({ retry_gap_min: Number(e.target.value) })} /></Field>
            <Field label="Intentos por día (máx.)"><input type="number" min="1" max="10" value={d.daily_max} disabled={ro} onInput={(e) => set({ daily_max: Number(e.target.value) })} /></Field>
            <Field label="Timbrar (s)"><input type="number" min="10" max="60" value={d.ring_sec} disabled={ro} onInput={(e) => set({ ring_sec: Number(e.target.value) })} /></Field>
            <Field label="Espera antes de abandono (s)"><input type="number" min="0" max="10" value={d.abandon_wait_sec} disabled={ro} onInput={(e) => set({ abandon_wait_sec: Number(e.target.value) })} /></Field>
            <Field label="Número de salida" hint="+52… · vacío = el de la cuenta"><input value={d.caller_id} maxLength={20} disabled={ro} placeholder="+5255…" onInput={(e) => set({ caller_id: e.target.value.trim() })} /></Field>
          </div>
          {d.mode === 'auto' && <Field label="Mensaje que escucha quien contesta"><textarea rows="3" maxLength={1000} value={d.auto_message} disabled={ro} onInput={(e) => set({ auto_message: e.target.value })} /></Field>}
          <Field label="Mensaje de abandono" hint="Lo escucha quien contestó si no hay asesor libre a tiempo; se le vuelve a llamar pronto."><textarea rows="2" maxLength={500} value={d.abandon_message} disabled={ro} onInput={(e) => set({ abandon_message: e.target.value })} /></Field>
          <label class="check small"><input type="checkbox" checked={d.amd} disabled={ro} onChange={(e) => set({ amd: e.target.checked })} /> Detectar buzón de voz (no se pasa al asesor)</label>
          {d.amd && (
            <>
              <label class="check small"><input type="checkbox" checked={d.machine_action === 'message'} disabled={ro} onChange={(e) => set({ machine_action: e.target.checked ? 'message' : 'hangup' })} /> Dejar mensaje en el buzón</label>
              {d.machine_action === 'message' && <Field label="Mensaje para el buzón"><textarea rows="2" maxLength={500} value={d.machine_message} disabled={ro} onInput={(e) => set({ machine_message: e.target.value })} /></Field>}
            </>
          )}
          <label class="check small"><input type="checkbox" checked={d.record} disabled={ro} onChange={(e) => set({ record: e.target.checked })} /> Grabar llamadas (avisa al cliente en tu guion o aviso de privacidad)</label>
          <div class="card-title" style="margin-top:14px">Horario permitido para llamar</div>
          <label class="check small"><input type="checkbox" checked={d.legal_hours.enabled} disabled={ro} onChange={(e) => set({ legal_hours: { ...d.legal_hours, enabled: e.target.checked } })} /> Solo marcar en este horario (zona de la campaña), además del horario de la campaña</label>
          {d.legal_hours.enabled && (
            <div class="cc-grid2">
              <Field label="Lunes a viernes, de"><input type="time" value={d.legal_hours.weekdays.from} disabled={ro} onInput={(e) => set({ legal_hours: { ...d.legal_hours, weekdays: { ...d.legal_hours.weekdays, from: e.target.value } } })} /></Field>
              <Field label="a"><input type="time" value={d.legal_hours.weekdays.to} disabled={ro} onInput={(e) => set({ legal_hours: { ...d.legal_hours, weekdays: { ...d.legal_hours.weekdays, to: e.target.value } } })} /></Field>
              <Field label="Sábado y domingo, de"><input type="time" value={d.legal_hours.weekend.from} disabled={ro} onInput={(e) => set({ legal_hours: { ...d.legal_hours, weekend: { ...d.legal_hours.weekend, from: e.target.value } } })} /></Field>
              <Field label="a"><input type="time" value={d.legal_hours.weekend.to} disabled={ro} onInput={(e) => set({ legal_hours: { ...d.legal_hours, weekend: { ...d.legal_hours.weekend, to: e.target.value } } })} /></Field>
            </div>
          )}
          <div class="card-title" style="margin-top:14px">Tipificación automática</div>
          <p class="small muted" style="margin-top:0">Lo que el marcador resuelve sin asesor se tipifica solo. Elige la tipificación de tu árbol o deja la del sistema.</p>
          {[['no_answer', 'No contesta'], ['busy', 'Ocupado'], ['machine', 'Buzón de voz'], ['failed', 'Número inválido'], ['abandoned', 'Abandonada'], ['delivered', 'Mensaje entregado (automático)']].map(([k, t]) => (
            <Field key={k} label={t}>
              <select value={d.auto_codes[k]} disabled={ro} onChange={(e) => set({ auto_codes: { ...d.auto_codes, [k]: e.target.value } })}>
                <option value="">La del sistema</option>
                {cfg.dispositions.flatMap((x) => (x.children.length ? x.children.map((ch) => [`${x.code}/${ch.code}`, `${x.label} · ${ch.label}`]) : [[x.code, x.label]])).map(([v, l]) => <option key={v} value={v}>{l}</option>)}
              </select>
            </Field>
          ))}
          {tel && (
            <div class={'alert small ' + (tel.live ? 'alert-ok' : 'alert-warn')} style="margin-top:12px">
              {tel.live ? <><b>Telefonía conectada (Twilio).</b> Número de salida por defecto: <span class="mono">{tel.caller_id || 'sin definir'}</span>{tel.softphone ? '' : ' · Falta la llave de API o la TwiML App para el softphone.'}</> : <><b>Telefonía simulada.</b> Todo funciona sin llamadas reales; se activa al cargar en el Worker: <span class="mono">{tel.missing.join(', ')}</span>.</>}
              {tel.inbound_url && <div style="margin-top:6px">Entrantes (número de Twilio → «A call comes in»): <span class="mono" style="word-break:break-all">{tel.inbound_url}</span></div>}
            </div>
          )}
          <p class="small muted" style="margin-bottom:0">La lista de exclusión (incluye los números del REPEP que cargues) se revisa al importar y otra vez justo antes de marcar. Sin credenciales de Twilio, el marcador funciona en modo simulado.</p>
        </div>
      </div>
      {imp && <ImportDialog api={api} c={c} onClose={() => setImp(false)} done={() => { setImp(false); reloadLists(); reload() }} />}
      {excl && <ExclusionsDialog api={api} onClose={() => setExcl(false)} />}
    </div>
  )
}

function ImportDialog({ api, c, onClose, done }) {
  const [name, setName] = useState('')
  const [rows, setRows] = useState([])
  const [busy, run] = useAction()
  const read = async (f) => {
    if (!f) return
    setName(f.name)
    setRows(parseCsv(await f.text()))
  }
  const map = (r) => ({ ...r, name: r.nombre ?? r.name ?? null, phone: r.telefono ?? r['teléfono'] ?? r.phone ?? r.celular ?? null, email: r.correo ?? r.email ?? null })
  const go = async (e) => {
    e.preventDefault()
    const clean = rows.map(map).map(({ nombre, telefono, correo, ...rest }) => (void nombre, void telefono, void correo, rest))
    const r = await run(() => api.post(`cc/campaigns/${c.id}/lists`, { name, rows: clean }))
    if (r) {
      toast(`${r.total} contactos importados · ${r.excluded} excluidos${r.skipped ? ` · ${r.skipped} sin teléfono ni correo` : ''}`)
      done()
    }
  }
  return (
    <Modal title="Importar lista de contactos" onClose={onClose}>
      <form onSubmit={go}>
        <Field label="Archivo CSV" hint="Columnas: nombre, telefono, correo y cualquier otra (se guarda como dato del contacto). Separado por coma, punto y coma o tabulador.">
          <input type="file" accept=".csv,.txt,.tsv" onChange={(e) => read(e.target.files[0])} />
        </Field>
        <Field label="Nombre de la lista"><input value={name} required maxLength={120} onInput={(e) => setName(e.target.value)} /></Field>
        {rows.length > 0 && <p class="small">{rows.length} renglones · columnas: <span class="mono">{Object.keys(rows[0]).join(', ')}</span></p>}
        <div class="cc-modal-foot">
          <button type="button" class="b" onClick={onClose}>Cancelar</button>
          <button class="b b-primary" disabled={busy || !rows.length || !name}>Importar</button>
        </div>
      </form>
    </Modal>
  )
}

function ExclusionsDialog({ api, onClose }) {
  const { data, reload } = useLoad(() => api.get('cc/exclusions'))
  const [text, setText] = useState('')
  const [busy, run] = useAction()
  const add = async (e) => {
    e.preventDefault()
    const phones = text.split(/[\s,;]+/).filter(Boolean)
    if (await run(() => api.post('cc/exclusions', { phones }), 'Números excluidos')) {
      setText('')
      reload()
    }
  }
  return (
    <Modal title="Lista de exclusión" onClose={onClose}>
      <p class="small muted" style="margin-top:0">Estos números nunca se marcan ni reciben plantillas en ninguna campaña de este Contact Center.</p>
      <form onSubmit={add}>
        <Field label="Agregar números" hint="Uno por línea o separados por coma."><textarea rows="3" value={text} onInput={(e) => setText(e.target.value)} /></Field>
        <button class="b b-primary b-sm" disabled={busy || !text.trim()}>Agregar</button>
      </form>
      <div class="cc-excl">
        {(data?.items ?? []).map((x) => (
          <span key={x.phone} class="cc-tag mono">{x.phone} <button type="button" class="link" aria-label={`Quitar ${x.phone}`} onClick={() => run(() => api.del(`cc/exclusions/${x.phone}`)).then(reload)}>✕</button></span>
        ))}
      </div>
    </Modal>
  )
}
