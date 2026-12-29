/*
  Campañas: canales, equipo, horario, resultados (tipificaciones), formulario, metas, modo de atención por canal
  (sin IA · IA primero · copiloto · solo IA), marcador y listas de contactos. Borrador → activa → pausada.
*/
import { useEffect, useRef, useState } from 'preact/hooks'
import { date } from '../shared/api.js'
import { toast } from '../shared/toast.jsx'
import { Field, Loading, PageHead, useAction, useLoad } from '../portal/sections/common.jsx'
import { Icon } from '../portal/sections/icons.jsx'
import { FormTab } from './Formularios.jsx'
import { ScriptEditor } from './Guion.jsx'
import { AddContactDialog, DedupCard, ImportDialog } from './Importar.jsx'
import { LogoPicker } from './Marca.jsx'
import { CampaignPhone, DIR_LABEL, phoneUse, RedialAgenda, RetryRules } from './Numeros.jsx'
import { InboundCheck } from './Revision.jsx'
import { Modal, slug } from './lib.jsx'

const STATUS = { draft: 'Borrador', active: 'Activa', paused: 'Pausada', archived: 'Archivada' }
const DAYS = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb']
const MODE_INFO = {
  human: { t: 'Sin IA', d: 'Solo humanos: de la cola al agente. El agente ve bandeja sin panel de IA.' },
  ai_first: { t: 'IA primero', d: 'La IA atiende y escala a una persona con resumen y datos capturados.' },
  copilot: { t: 'Copiloto', d: 'Atiende una persona; la IA sugiere respuestas, resume y propone el resultado.' },
  ai_only: { t: 'Solo IA', d: 'Sin humanos: fuera de horario, recordatorios, encuestas. Si la IA falla, pasa a la cola.' },
}
const OUTCOME = { effective: 'Contacto efectivo', no_contact: 'No contacto', callback: 'Volver a llamar', other: 'Otro' }

export default function Campanas({ api, me, campaignId, tab, readOnly }) {
  if (campaignId) return <Editor api={api} id={campaignId} tab={tab} readOnly={readOnly} me={me} />
  return <List api={api} me={me} readOnly={readOnly} />
}

function List({ api, me, readOnly }) {
  const { data, error, reload } = useLoad(() => Promise.all([api.get('cc/campaigns'), api.get('cc/projects')]).then(([c, pr]) => ({ ...c, projectList: pr.items })))
  const [filter, setFilter] = useState('')
  const [find, setFind] = useState('')
  const [editProj, setEditProj] = useState(null)
  const [newCamp, setNewCamp] = useState(null) // proyecto elegido de inicio ('' = ninguno)
  const [busy, run] = useAction()
  const [bp, setBp] = useState(false)
  const canBp = !readOnly && me.perms.includes('flows.manage')
  if (!data) return <Loading error={error} />
  const archive = async (pr) => {
    if (!confirm(`¿Archivar el proyecto «${pr.name}»? Sus campañas archivadas o en borrador quedan sin proyecto visible.`)) return
    if (await run(() => api.put(`cc/projects/${pr.id}`, { status: 'archived' }), 'Proyecto archivado')) reload()
  }
  // Grupos: cada proyecto con sus campañas, y al final las campañas sin proyecto
  const groups = [
    ...data.projectList.map((pr) => ({ ...pr, items: data.items.filter((c) => c.project_id === pr.id) })),
    { id: '', name: 'Sin proyecto', description: 'Campañas que todavía no están en un proyecto.', items: data.items.filter((c) => !c.project_id) },
  ].filter((g) => (filter ? g.id === (filter === '_none' ? '' : filter) : g.id || g.items.length))
  // El buscador encuentra campañas, o un proyecto completo por su nombre
  const q = norm(find)
  const shown = !q ? groups : groups.map((g) => (g.id && norm(g.name).includes(q) ? g : { ...g, items: g.items.filter((c) => norm(`${c.name} ${c.description}`).includes(q)), partial: true })).filter((g) => !g.partial || g.items.length)
  const empty = data.items.length === 0 && data.projectList.length === 0
  const openNew = (projectId) => setNewCamp({ projectId })
  return (
    <>
      <PageHead title="Proyectos y campañas" sub="Cada proyecto agrupa campañas, por cliente o línea de negocio. Cada campaña tiene sus canales, equipo, horario y metas.">
        {!readOnly && (
          <div class="cc-page-acts">
            {canBp && <button type="button" class="b b-outline" onClick={() => setBp(true)}><Icon name="spark" size={14} /> Usar plantilla</button>}
            <button type="button" class="b b-outline" onClick={() => setEditProj({})}><Icon name="plus" size={14} /> Nuevo proyecto</button>
            <button type="button" class="b b-primary" onClick={() => openNew(filter === '_none' ? '' : filter)}><Icon name="plus" size={14} /> Nueva campaña</button>
          </div>
        )}
      </PageHead>
      {!empty && (
        <div class="cc-find">
          <input type="search" value={find} placeholder="Buscar campaña o proyecto…" aria-label="Buscar campaña o proyecto" onInput={(e) => setFind(e.target.value)} />
          {data.projectList.length > 0 && (
            <select value={filter} aria-label="Filtrar por proyecto" onChange={(e) => setFilter(e.target.value)}>
              <option value="">Todos los proyectos</option>
              {data.projectList.map((pr) => <option key={pr.id} value={pr.id}>{pr.name}</option>)}
              <option value="_none">Sin proyecto</option>
            </select>
          )}
        </div>
      )}
      {empty ? (
        <div class="card cc-dial-empty">
          <b>Crea tu primera campaña</b>
          <span class="small">Nace en borrador, con resultados de ejemplo que puedes cambiar. Si atiendes a varios clientes, agrúpalas en proyectos.</span>
          {!readOnly && <button type="button" class="b b-primary" onClick={() => openNew('')}><Icon name="plus" size={14} /> Nueva campaña</button>}
          {canBp && <button type="button" class="b b-outline" onClick={() => setBp(true)}><Icon name="spark" size={14} /> Empezar con una plantilla</button>}
        </div>
      ) : shown.length === 0 ? (
        <div class="card empty">Nada coincide con tu búsqueda. <button type="button" class="link" onClick={() => { setFind(''); setFilter('') }}>Ver todo</button></div>
      ) : (
        shown.map((g) => (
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
              <p class="small muted" style="margin:0">Sin campañas todavía.{g.id && !readOnly && <> <button type="button" class="link" onClick={() => openNew(g.id)}>Crear una aquí</button></>}</p>
            ) : (
              <div class="tbl-wrap">
                <table class="tbl">
                  <thead><tr><th>Campaña</th><th>Estado</th><th>Entra por</th><th>Llamadas de hoy</th><th>Asesores conectados</th><th>Horario</th></tr></thead>
                  <tbody>
                    {g.items.map((c) => (
                      <tr key={c.id} class="cc-click" onClick={() => (location.hash = `#/campanas/${c.id}`)}>
                        <td><a href={`#/campanas/${c.id}`}><b>{c.name}</b></a>{c.description && <div class="small cc-ellipsis" title={c.description}>{c.description}</div>}<div class="small muted">{date(c.updated_at)}</div></td>
                        <td><span class={'cc-pill ' + (c.status === 'active' ? 'st-ok' : c.status === 'paused' ? 'st-warn' : 'st-off')}>{STATUS[c.status]}</span></td>
                        <td class="small"><EntersBy c={c} modes={data.modes} /></td>
                        <td><CallsToday c={c} /></td>
                        <td><Connected c={c} /></td>
                        <td class="small">{c.open ? 'Abierta ahora' : 'Fuera de horario'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        ))
      )}
      <details class="card cc-help">
        <summary>¿Con IA o sin IA? Modos de atención</summary>
        <p class="small muted">La IA es opcional y se activa por campaña y por canal. Todo funciona igual sin ella.{!data.ai_capable && ' Tu Contact Center no tiene el módulo de IA: solo está disponible «Sin IA».'}</p>
        <div class="cc-modes">
          {Object.entries(MODE_INFO).map(([k, v]) => (
            <div key={k} class={'cc-mode' + (k !== 'human' && !data.ai_capable ? ' off' : '')}>
              <b>{v.t}</b>
              <span class="small muted">{v.d}</span>
            </div>
          ))}
        </div>
        <p class="small" style="margin-bottom:0"><b>Regla de seguridad:</b> si la IA falla o no está configurada, la interacción sigue por la cola humana.</p>
      </details>
      {newCamp && <CampaignDialog api={api} forms={data.forms} projects={data.projectList} projectId={newCamp.projectId} onClose={() => setNewCamp(null)} />}
      {bp && <BlueprintDialog api={api} onClose={() => setBp(false)} />}
      {editProj && <ProjectDialog api={api} pr={editProj} onClose={() => setEditProj(null)} onSaved={() => { setEditProj(null); reload() }} />}
    </>
  )
}

/** Por dónde le llegan clientes: sus números, los IVR que la incluyen y el chat (con su modo, si usa IA) */
export function EntersBy({ c, modes }) {
  const ai = modes ? [...new Set([c.modes.web, c.modes.whatsapp])].filter((m) => m !== 'human').map((m) => modes[m]) : []
  const chat = c.channels > 0 && `Chat${ai.length ? ` · ${ai.join(' y ')}` : ''}`
  if (!c.numbers.length && !c.ivrs.length && !chat) return <span class="muted">{c.voice && c.dialer !== 'inbound' ? 'Solo hace llamadas' : 'Falta elegir número o chat'}</span>
  return (
    <>
      {c.numbers.map((n) => <div key={n} class="mono">{n}</div>)}
      {c.ivrs.map((i) => <div key={i.id}>IVR {i.name}{i.status !== 'active' && <span class="cc-warn"> (en pausa)</span>}</div>)}
      {chat && <div>{chat}</div>}
    </>
  )
}
export const CallsToday = ({ c }) => (!c.voice && !c.calls ? <span class="muted">—</span> : <>{c.calls}{c.lost > 0 && <span class="small cc-bad"> · {c.lost} {c.lost === 1 ? 'perdida' : 'perdidas'}</span>}</>)
export const Connected = ({ c }) => (!c.voice && !c.connected ? <span class="muted">—</span> : <span class={c.connected ? 'cc-ok' : 'muted'}>{c.connected || 'Nadie'}</span>)

const norm = (t) => t.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim()
const ZONES = [
  ['America/Mexico_City', 'Ciudad de México, Guadalajara, Monterrey'], ['America/Cancun', 'Cancún'], ['America/Chihuahua', 'Chihuahua'], ['America/Mazatlan', 'Mazatlán, La Paz'],
  ['America/Hermosillo', 'Hermosillo'], ['America/Tijuana', 'Tijuana'], ['America/Guatemala', 'Guatemala, San Salvador, Tegucigalpa'], ['America/Costa_Rica', 'San José (Costa Rica)'],
  ['America/Panama', 'Panamá'], ['America/Bogota', 'Bogotá'], ['America/Lima', 'Lima'], ['America/Guayaquil', 'Quito, Guayaquil'], ['America/Caracas', 'Caracas'], ['America/Santo_Domingo', 'Santo Domingo'],
  ['America/Santiago', 'Santiago'], ['America/Argentina/Buenos_Aires', 'Buenos Aires'], ['America/New_York', 'Nueva York, Miami'], ['America/Chicago', 'Chicago, Houston'], ['America/Los_Angeles', 'Los Ángeles'], ['Europe/Madrid', 'Madrid'],
]

function CampaignDialog({ api, forms, projects, projectId, onClose }) {
  const [f, setF] = useState({ name: '', project_id: projectId || '', form_id: '', description: '', tz: ZONES[0][0] })
  const [always, setAlways] = useState(false)
  const [days, setDays] = useState([1, 2, 3, 4, 5])
  const [from, setFrom] = useState('09:00')
  const [to, setTo] = useState('19:00')
  const [busy, run] = useAction()
  const set = (k) => (e) => setF({ ...f, [k]: e.target.value })
  const wrong = always ? null : !days.length ? 'Elige al menos un día.' : from >= to ? 'La hora de inicio debe ser antes de la de fin.' : null
  const save = async (e) => {
    e.preventDefault()
    const body = { name: f.name, project_id: f.project_id || null, form_id: f.form_id || null, description: f.description, schedule: { tz: f.tz, days: always ? [] : days.map((d) => ({ d, from, to })) } }
    const r = await run(() => api.post('cc/campaigns', body), 'Campaña creada en borrador')
    if (r) location.hash = `#/campanas/${r.id}`
  }
  return (
    <Modal title="Nueva campaña" onClose={onClose}>
      <form onSubmit={save}>
        <Field label="Nombre"><input value={f.name} maxLength={80} required autoFocus onInput={set('name')} placeholder="p. ej. Cobranza Q1" /></Field>
        <Field label="Proyecto">
          <select value={f.project_id} onChange={set('project_id')}>
            <option value="">Sin proyecto</option>
            {projects.map((pr) => <option key={pr.id} value={pr.id}>{pr.name}</option>)}
          </select>
        </Field>
        {forms.length > 0 && (
          <Field label="Formulario">
            <select value={f.form_id} onChange={set('form_id')}>
              <option value="">Elegir después</option>
              {forms.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
            </select>
          </Field>
        )}
        <Field label="Descripción (opcional)"><textarea rows="2" maxLength={300} value={f.description} onInput={set('description')} placeholder="Para quién es o qué se atiende" /></Field>
        <Field label="Zona horaria"><select value={f.tz} onChange={set('tz')}>{ZONES.map(([v, t]) => <option key={v} value={v}>{t}</option>)}</select></Field>
        <div class="l" role="group" aria-label="Horario de atención">
          Horario de atención
          <label class="check"><input type="checkbox" checked={always} onChange={(e) => setAlways(e.target.checked)} /> Siempre abierta, las 24 horas</label>
          {!always && (
            <div class="cc-hours">
              <div class="cc-days">
                {[1, 2, 3, 4, 5, 6, 0].map((d) => (
                  <button key={d} type="button" class={days.includes(d) ? 'on' : ''} aria-pressed={days.includes(d)} onClick={() => setDays(days.includes(d) ? days.filter((x) => x !== d) : [...days, d].sort())}>{DAYS[d]}</button>
                ))}
              </div>
              <div class="cc-hours-t">
                <input type="time" required value={from} aria-label="Desde" onInput={(e) => setFrom(e.target.value)} /> a <input type="time" required value={to} aria-label="Hasta" onInput={(e) => setTo(e.target.value)} />
              </div>
            </div>
          )}
          <span class="hint">{wrong ? <span class="cc-bad">{wrong}</span> : always ? 'Puedes ponerle horario después.' : 'Si un día tiene otras horas, lo cambias después en «Equipo y horario».'}</span>
        </div>
        <div class="cc-modal-foot">
          <button type="button" class="b b-outline" onClick={onClose}>Cancelar</button>
          <button class="b b-primary" disabled={busy || !f.name.trim() || Boolean(wrong)}>Crear campaña</button>
        </div>
      </form>
    </Modal>
  )
}

/** Plantillas por giro: campañas, resultados, formulario e IVR ya armados */
function BlueprintDialog({ api, onClose }) {
  const { data, error } = useLoad(() => api.get('cc/blueprints'))
  const [id, setId] = useState(null)
  const [company, setCompany] = useState('')
  const [busy, run] = useAction()
  const b = data?.items.find((x) => x.id === id)
  const create = async (e) => {
    e.preventDefault()
    const r = await run(() => api.post(`cc/blueprints/${id}`, { company }), 'Listo: revisa el IVR y actívalo')
    if (r) location.hash = `#/ivr/${r.ivr_id}`
  }
  return (
    <Modal title="Plantillas por giro" onClose={onClose} wide>
      {!data ? <Loading error={error} /> : (
        <form onSubmit={create}>
          <div class="cc-bps" role="radiogroup" aria-label="Giro">
            {data.items.map((x) => (
              <label key={x.id} class={'cc-bp' + (id === x.id ? ' on' : '')}>
                <input type="radio" name="bp" checked={id === x.id} onChange={() => setId(x.id)} />
                <b>{x.name}</b>
                <span class="small muted">{x.description}</span>
                <ul class="small">{x.includes.map((t) => <li key={t}>{t}</li>)}</ul>
              </label>
            ))}
          </div>
          {b && (
            <>
              <Field label="Nombre con el que contesta" hint="Se oye en el saludo: «Gracias por llamar a…». Vacío = el de tu empresa."><input value={company} maxLength={80} onInput={(e) => setCompany(e.target.value)} /></Field>
              <p class="small muted">Se crean las campañas activas y el IVR en pausa: no contesta llamadas hasta que lo actives. {b.todo.join('. ')}.</p>
            </>
          )}
          <div class="cc-modal-foot">
            <button type="button" class="b b-outline" onClick={onClose}>Cancelar</button>
            <button class="b b-primary" disabled={busy || !b}>Usar esta plantilla</button>
          </div>
        </form>
      )}
    </Modal>
  )
}

function ProjectDialog({ api, pr, onClose, onSaved }) {
  const [name, setName] = useState(pr.name || '')
  const [desc, setDesc] = useState(pr.description || '')
  const [logo, setLogo] = useState(undefined) // undefined = sin cambios · null = quitar
  const src = logo === undefined ? (pr.logo ? `${api.base}/${pr.logo}` : null) : logo
  const [busy, run] = useAction()
  const save = async (e) => {
    e.preventDefault()
    const body = { name, description: desc.trim() || null }
    const r = await run(async () => {
      const saved = await (pr.id ? api.put(`cc/projects/${pr.id}`, body) : api.post('cc/projects', body))
      if (logo !== undefined) await api.put(`cc/projects/${pr.id || saved.id}/logo`, { logo })
      return saved
    }, pr.id ? 'Proyecto guardado' : 'Proyecto creado')
    if (r) onSaved()
  }
  return (
    <Modal title={pr.id ? `Editar proyecto` : 'Nuevo proyecto'} onClose={onClose}>
      <form onSubmit={save}>
        <Field label="Nombre"><input value={name} maxLength={80} required autoFocus onInput={(e) => setName(e.target.value)} placeholder="p. ej. Banco Norte · Cobranza" /></Field>
        <Field label="Descripción" hint="Opcional. Para quién es o qué incluye."><textarea rows="2" maxLength={300} value={desc} onInput={(e) => setDesc(e.target.value)} /></Field>
        <div class="l" role="group" aria-label="Logo del proyecto">
          Logo (opcional)
          <LogoPicker wide src={src} name={name || 'P'} disabled={busy} onPick={(v) => setLogo(v || (pr.logo ? null : undefined))} hint="Sale en el formulario de sus campañas que no tengan logo propio." />
        </div>
        <div class="cc-modal-foot">
          <button type="button" class="b b-outline" onClick={onClose}>Cancelar</button>
          <button class="b b-primary" disabled={busy || !name.trim()}>{pr.id ? 'Guardar' : 'Crear proyecto'}</button>
        </div>
      </form>
    </Modal>
  )
}

const TABS = [
  { id: 'general', label: 'Canales' },
  { id: 'equipo', label: 'Equipo y horario' },
  { id: 'tipificacion', label: 'Resultados' },
  { id: 'formulario', label: 'Formulario' },
  { id: 'guion', label: 'Qué decir' },
  { id: 'metas', label: 'Metas de atención' },
  { id: 'modos', label: 'Modo de atención' },
  { id: 'marcador', label: 'Marcador y listas' },
]

function Editor({ api, id, tab, readOnly, me }) {
  const [c, setC] = useState(null)
  const [meta, setMeta] = useState(null)
  const [cfg, setCfg] = useState(null)
  const [name, setName] = useState('')
  const [projectId, setProjectId] = useState('')
  const [formId, setFormId] = useState(null)
  const [dirty, setDirty] = useState(false)
  const [err, setErr] = useState(null)
  const [busy, run] = useAction()
  // Teléfono: inventario, números de entrada elegidos (se guardan con la campaña) y «Ambas» mientras falta el número
  const [numbers, setNumbers] = useState(null)
  const [inIds, setInIds] = useState([])
  const [both, setBoth] = useState(false)
  const [asking, setAsking] = useState(false)
  // Lo que había antes de cambiar la dirección, por si se arrepiente sin haber guardado
  const before = useRef({})
  const load = () =>
    Promise.all([api.get(`cc/campaigns/${id}`), api.get('cc/campaigns'), api.get('cc/numbers')])
      .then(([x, m, n]) => {
        setNumbers(n)
        setInIds(n.items.filter((k) => k.dest?.type === 'campaign' && k.dest.id === id).map((k) => k.id))
        setBoth(false)
        before.current = {}
        setC(x)
        setCfg(x.config)
        setName(x.name)
        setProjectId(x.project_id || '')
        setFormId(x.form_id)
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
  const setIn = (ids) => {
    setInIds(ids)
    setDirty(true)
  }
  const use = phoneUse({ cfg, c, numbers, inIds, both })
  /** Cambia el modo del marcador. «Solo entrantes» no lleva números de salida */
  const setMode = (mode) => {
    const d = cfg.dialer
    if (mode === 'inbound' && d.mode !== 'inbound') before.current = { ...before.current, mode: d.mode, out: d.out_numbers }
    const out_numbers = mode === 'inbound' ? (d.mode === 'inbound' ? d.out_numbers : []) : d.mode === 'inbound' && !d.out_numbers.length ? before.current.out || [] : d.out_numbers
    up({ dialer: { ...d, mode, out_numbers } })
  }
  const setDir = (dir) => {
    if (dir === 'out') {
      if (inIds.length) before.current.in = inIds
      setIn([])
    } else if (!inIds.length && before.current.in) setIn(before.current.in)
    setBoth(dir === 'both')
    setMode(dir === 'in' ? 'inbound' : cfg.dialer.mode === 'inbound' ? before.current.mode || 'progressive' : cfg.dialer.mode)
  }
  const setPhone = (on) => {
    if (!on) {
      if (inIds.length) before.current.in = inIds
      setIn([])
      setBoth(false)
    } else if (!inIds.length && before.current.in) setIn(before.current.in)
    up({ voice: on })
  }
  const pickIn = (ids) => {
    setIn(ids)
    // Al quitar el último número sigue en «Ambas» para poder elegir otro
    if (use.dir === 'both') setBoth(true)
    if (!cfg.voice) up({ voice: true })
  }
  const phone = { c, numbers, inIds, setIn: pickIn, use, setDir }
  // Solo se mandan si cambiaron: así no se sueltan los que alguien más asignó mientras tanto
  const savedIn = (numbers?.items ?? []).filter((n) => n.dest?.type === 'campaign' && n.dest.id === id).map((n) => n.id)
  const inChanged = savedIn.length !== inIds.length || savedIn.some((x) => !inIds.includes(x))
  // Solo el logo: lo demás puede tener cambios sin guardar
  const reloadLogo = () => api.get(`cc/campaigns/${id}`).then((x) => setC({ ...c, logo: x.logo, own_logo: x.own_logo })).catch(() => {})
  const save = async () => {
    const r = await run(() => api.put(`cc/campaigns/${id}`, { name, config: { ...cfg, form: [] }, form_id: formId, project_id: projectId || null, in_numbers: inChanged ? inIds : undefined }), 'Campaña guardada')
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
      <input class="cc-desc-input" value={cfg.description} maxLength={300} disabled={ro} placeholder={ro ? '' : 'Agrega una descripción'} aria-label="Descripción de la campaña" onInput={(e) => up({ description: e.target.value })} />
      {use.on && <button type="button" class="b b-outline b-sm cc-check-ask" onClick={() => setAsking(true)}>¿Por qué no entra mi llamada?</button>}
      {asking && <InboundCheck api={api} id={id} dirty={dirty} onClose={() => setAsking(false)} />}
      {dirty && <div class="alert alert-warn small" style="margin-bottom:12px">Tienes cambios sin guardar.</div>}
      <div class="tabs" role="tablist">
        {TABS.map((x) => <a key={x.id} role="tab" class={'cc-tab' + (t.id === x.id ? ' on' : '')} href={`#/campanas/${id}/${x.id}`}>{x.label}</a>)}
      </div>
      {t.id === 'general' && <TabChannels api={api} me={me} cfg={cfg} up={up} meta={meta} ro={ro} phone={phone} setPhone={setPhone} />}
      {t.id === 'equipo' && <TabTeam cfg={cfg} up={up} meta={meta} ro={ro} />}
      {t.id === 'tipificacion' && <TabDispositions cfg={cfg} up={up} ro={ro} />}
      {t.id === 'formulario' && <FormTab api={api} c={c} formId={formId} setFormId={(v) => { setFormId(v); setDirty(true) }} forms={meta.forms} dirty={dirty} reload={reloadLogo} ro={ro} />}
      {t.id === 'guion' && <ScriptEditor api={api} me={me} campaignId={id} others={meta.items} ro={ro} />}
      {t.id === 'metas' && <TabGoals cfg={cfg} up={up} ro={ro} />}
      {t.id === 'modos' && <TabModes cfg={cfg} up={up} meta={meta} ro={ro} />}
      {t.id === 'marcador' && <TabDialer api={api} c={c} cfg={cfg} up={up} ro={ro} me={me} phone={phone} setMode={setMode} />}
    </>
  )
}

const Check = ({ checked, onChange, disabled, children }) => (
  <label class="check cc-check">
    <input type="checkbox" checked={checked} disabled={disabled} onChange={(e) => onChange(e.target.checked)} />
    <span>{children}</span>
  </label>
)

function TabChannels({ api, me, cfg, up, meta, ro, phone, setPhone }) {
  const { use } = phone
  const toggle = (id, on) => up({ channel_ids: on ? [...cfg.channel_ids, id] : cfg.channel_ids.filter((x) => x !== id) })
  return (
    <>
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
      <Check checked={use.on} disabled={ro || (use.on && use.ivrs.length > 0)} onChange={setPhone}>
        <b>Telefonía</b> <span class="small muted">· {use.on && use.ivrs.length > 0 ? `para quitarla, sácala primero del IVR «${use.ivrs[0].name}»` : 'elige si recibe llamadas, las hace o ambas, y con qué números'}</span>
      </Check>
      {use.on && <CampaignPhone {...phone} d={cfg.dialer} set={(patch) => up({ dialer: { ...cfg.dialer, ...patch } })} ro={ro} />}
      <Check checked={cfg.email} disabled onChange={() => {}}>
        Correo <span class="small muted">· próximamente</span>
      </Check>
    </div>
    {use.on && <LostCalls api={api} me={me} cfg={cfg} up={up} ro={ro} />}
    </>
  )
}

/** Quien llama y no lo atienden: buzón o «te devolvemos la llamada», y aviso por WhatsApp */
function LostCalls({ api, me, cfg, up, ro }) {
  const m = cfg.mailbox
  const w = cfg.missed_wa
  const canTpl = me.perms.includes('templates.manage')
  const { data: tpls } = useLoad(() => (canTpl ? api.get('cc/templates') : Promise.resolve({ channels: [] })), [])
  const setM = (patch) => up({ mailbox: { ...m, ...patch } })
  const setW = (patch) => up({ missed_wa: { ...w, ...patch } })
  const approved = approvedTemplates(tpls)
  const chosen = approved.find((t) => t.channel_id === w.channel_id && t.name === w.name && t.language === w.language)
  return (
    <div class="card" style="max-width:820px">
      <div class="card-title">Si nadie contesta</div>
      <Check checked={m.busy} disabled={ro} onChange={(busy) => setM({ busy })}><b>Buzón cuando no hay quien conteste</b> <span class="small muted">· sin asesores conectados, o al cumplirse la espera máxima</span></Check>
      <Check checked={m.closed} disabled={ro} onChange={(closed) => setM({ closed })}><b>Buzón fuera de horario</b> <span class="small muted">· después del mensaje de esta campaña</span></Check>
      {(m.busy || m.closed) && (
        <div class="cc-sub">
          <div class="cc-grid2">
            <Field label="Qué puede hacer quien llama">
              <select value={m.mode} disabled={ro} onChange={(e) => setM({ mode: e.target.value })}>
                <option value="both">Dejar mensaje o marcar 1 para que le llamen</option>
                <option value="voicemail">Solo dejar mensaje de voz</option>
                <option value="callback">Solo marcar 1 para que le llamen</option>
              </select>
            </Field>
            {m.mode !== 'callback' && <Field label="Duración máxima del mensaje (segundos)"><input type="number" min="10" max="300" value={m.max_sec} disabled={ro} onInput={(e) => setM({ max_sec: Number(e.target.value) })} /></Field>}
          </div>
          <Field label="Qué se oye (opcional)" hint="Vacío = el texto incluido."><textarea rows="2" maxLength={500} value={m.text} disabled={ro} placeholder={{ both: 'Deje su mensaje después del tono, o marque 1 y le devolvemos la llamada.', voicemail: 'Deje su mensaje después del tono.', callback: 'Marque 1 y le devolvemos la llamada.' }[m.mode]} onInput={(e) => setM({ text: e.target.value })} /></Field>
          <p class="small muted">Queda como pendiente en la <a href="#/agenda">Agenda</a> del equipo, con el audio, para cuando la campaña esté abierta. Quien cuelga sin dejar nada queda como «Llamada perdida», y esa nunca se marca sola.</p>
        </div>
      )}
      <hr class="cc-hr" />
      <Check checked={w.enabled} disabled={ro || (!w.enabled && !approved.length)} onChange={(enabled) => setW({ enabled })}><b>WhatsApp por llamada perdida</b> <span class="small muted">· «Vimos que nos llamaste, ¿te ayudamos por aquí?». Uno por número al día.</span></Check>
      {canTpl && tpls && !approved.length && <p class="small muted">Necesitas un número de WhatsApp conectado y una plantilla aprobada por Meta. <a href="#/plantillas">Ver plantillas</a></p>}
      {w.enabled && !canTpl && <p class="small muted">Plantilla: {w.name} · {w.language}</p>}
      {w.enabled && canTpl && (
        <div class="cc-sub">
          <Field label="Plantilla aprobada">
            <select value={chosen ? tplKey(chosen) : ''} disabled={ro} onChange={(e) => {
              const t = approved.find((x) => tplKey(x) === e.target.value)
              setW(t ? { channel_id: t.channel_id, name: t.name, language: t.language, params: Array(t.variables).fill('nombre') } : { channel_id: '', name: '', params: [] })
            }}>
              <option value="">{w.name && tpls ? `«${w.name}» ya no está aprobada: elige otra…` : 'Elige la plantilla…'}</option>
              {approved.map((t) => <option key={tplKey(t)} value={tplKey(t)}>{t.name} · {t.language} · {t.phone}</option>)}
            </select>
          </Field>
          {chosen && <div class="ib-tpl-preview">{chosen.body}</div>}
          {chosen && w.params.map((p, i) => (
            <Field key={i} label={`Variable {{${i + 1}}}`}><input list="cc-wa-vars" value={p} disabled={ro} maxLength={60} placeholder="nombre, campana…" onInput={(e) => setW({ params: w.params.map((x, k) => (k === i ? e.target.value.toLowerCase() : x)) })} /></Field>
          ))}
          <datalist id="cc-wa-vars"><option value="nombre">Nombre del contacto</option><option value="campana">Nombre de la campaña</option><option value="telefono">Teléfono</option></datalist>
          <p class="small muted">No se manda a quien dejó mensaje o pidió la llamada, ni a la lista de exclusión. La respuesta llega a la Bandeja con esta campaña.</p>
        </div>
      )}
    </div>
  )
}
const approvedTemplates = (tpls) => (tpls?.channels ?? []).flatMap((ch) => ch.items.filter((t) => t.status === 'APPROVED' && t.supported).map((t) => ({ ...t, channel_id: ch.channel_id, phone: ch.phone })))
const tplKey = (t) => `${t.channel_id}|${t.name}|${t.language}`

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
      <div class="card-title">Resultados de la llamada o el chat</div>
      <p class="small muted" style="margin-top:0">El agente elige un resultado y, si tiene, su detalle. El tipo de resultado alimenta la contactabilidad y los reintentos del marcador.</p>
      <Check checked={cfg.require_disposition} disabled={ro} onChange={(v) => up({ require_disposition: v })}>Pedir el resultado antes de cerrar</Check>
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

function TabGoals({ cfg, up, ro }) {
  const g = cfg.goals
  const num = (k, v) => up({ goals: { ...g, [k]: Number(v) } })
  return (
    <div class="card" style="max-width:640px">
      <div class="card-title">Metas de atención</div>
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

function TabDialer({ api, c, cfg, up, ro, me, phone, setMode }) {
  const d = cfg.dialer
  const set = (patch) => up({ dialer: { ...d, ...patch } })
  const { data: lists, reload: reloadLists } = useLoad(() => api.get(`cc/campaigns/${c.id}/lists`), [c.id])
  const { data: tpls } = useLoad(() => (me.perms.includes('templates.manage') ? api.get('cc/templates') : Promise.resolve({ channels: [] })), [])
  const { data: tel } = useLoad(() => api.get('cc/tel/status'), [])
  const [imp, setImp] = useState(false)
  const [excl, setExcl] = useState(false)
  const [add, setAdd] = useState(false)
  const [busy, run] = useAction()
  const approved = approvedTemplates(tpls)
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
            {!ro && me.perms.includes('dialer.manage') && <span><button class="b b-outline b-sm" onClick={() => setExcl(true)}>Lista de exclusión</button> <button class="b b-outline b-sm" onClick={() => setAdd(true)}>Agregar contacto</button> <button class="b b-primary b-sm" onClick={() => setImp(true)}>Importar lista</button></span>}
          </div>
          {lists && (
            <>
              <p class="small muted" style="margin-top:0">{lists.stats.total} contactos · {lists.stats.pending} pendientes · {lists.stats.done} terminados · {lists.stats.scheduled} agendados · {lists.stats.exhausted} agotados · {lists.stats.failed} sin éxito · {lists.stats.excluded} excluidos</p>
              {lists.items.length === 0 ? (
                <p class="small muted">Sin listas. Importa un CSV con el teléfono y los datos que quieras, y dinos qué es cada columna.</p>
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
        <DedupCard cfg={cfg} up={up} ro={ro} />
        <div class="card">
          <div class="card-title">Números de la campaña</div>
          <p class="small muted" style="margin:0">
            {DIR_LABEL[phone.use.dir]}.
            {phone.use.dir !== 'out' && ` Entrada: ${[...(phone.numbers?.items ?? []).filter((n) => phone.inIds.includes(n.id)).map((n) => n.number), ...phone.use.ivrs.map((i) => `IVR «${i.name}»`)].join(', ') || 'sin número'}.`}
            {phone.use.dir !== 'in' && ` Salida: ${d.out_numbers.join(', ') || 'el número general de la cuenta'}.`} <a href={`#/campanas/${c.id}/general`}>Cambiar en Canales</a>
          </p>
        </div>
        <RetryRules d={d} set={set} ro={ro} />
        <RedialAgenda d={d} set={set} cfg={cfg} up={up} ro={ro} api={api} />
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
          {[['preview', 'Vista previa', 'El asesor ve el contacto y llama con un clic cuando quiere.'], ['progressive', 'Progresivo', 'Una llamada por asesor libre: nunca hay abandono.'], ['predictive', 'Predictivo', 'Marca varias por asesor libre según la contestación y frena si el abandono pasa la meta.'], ['auto', 'Automático (mensaje)', 'Sin asesores: quien contesta escucha un mensaje.'], ['inbound', 'Solo entrantes', 'No marca: los asesores se conectan y reciben las llamadas de sus números o del IVR.']].map(([k, t, s]) => (
            <label key={k} class="check cc-check">
              <input type="radio" name="dialer" checked={d.mode === k} disabled={ro} onChange={() => setMode(k)} />
              <span><b>{t}</b><div class="small muted">{s}</div></span>
            </label>
          ))}
          <div class="cc-grid2">
            <Field label="Abandono objetivo (%)"><input type="number" min="0" max="100" step="0.5" value={d.abandon_target} disabled={ro} onInput={(e) => set({ abandon_target: Number(e.target.value) })} /></Field>
            {d.mode === 'predictive' && <Field label="Máximo por asesor libre" hint="Tope de llamadas simultáneas"><input type="number" min="1" max="5" step="0.1" value={d.max_ratio} disabled={ro} onInput={(e) => set({ max_ratio: Number(e.target.value) })} /></Field>}
            {d.mode === 'auto' && <Field label="Líneas simultáneas"><input type="number" min="1" max="100" value={d.auto_lines} disabled={ro} onInput={(e) => set({ auto_lines: Number(e.target.value) })} /></Field>}
            <Field label="Intentos en total" hint="Al acabarse, el contacto queda «Agotado»"><input type="number" min="1" max="20" value={d.retries} disabled={ro} onInput={(e) => set({ retries: Number(e.target.value) })} /></Field>
            <Field label="Entre intentos (min)" hint="General; abajo lo cambias por resultado"><input type="number" min="0" max="10080" value={d.retry_gap_min} disabled={ro} onInput={(e) => set({ retry_gap_min: Number(e.target.value) })} /></Field>
            <Field label="Intentos por día (máx.)"><input type="number" min="1" max="10" value={d.daily_max} disabled={ro} onInput={(e) => set({ daily_max: Number(e.target.value) })} /></Field>
            <Field label="Timbrar (s)"><input type="number" min="10" max="60" value={d.ring_sec} disabled={ro} onInput={(e) => set({ ring_sec: Number(e.target.value) })} /></Field>
            <Field label="Espera antes de abandono (s)"><input type="number" min="0" max="10" value={d.abandon_wait_sec} disabled={ro} onInput={(e) => set({ abandon_wait_sec: Number(e.target.value) })} /></Field>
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
          <div class="card-title" style="margin-top:14px">Resultado automático</div>
          <p class="small muted" style="margin-top:0">A lo que el marcador resuelve sin asesor se le pone resultado solo. Elige uno de los tuyos o deja el del sistema.</p>
          {[['no_answer', 'No contesta'], ['busy', 'Ocupado'], ['machine', 'Buzón de voz'], ['failed', 'Fallida (número inválido o sin ruta)'], ['abandoned', 'Abandonada'], ['delivered', 'Mensaje entregado (automático)']].map(([k, t]) => (
            <Field key={k} label={t}>
              <select value={d.auto_codes[k]} disabled={ro} onChange={(e) => set({ auto_codes: { ...d.auto_codes, [k]: e.target.value } })}>
                <option value="">El del sistema</option>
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
      {imp && <ImportDialog api={api} c={c} onClose={() => setImp(false)} done={() => { setImp(false); reloadLists() }} />}
      {add && <AddContactDialog api={api} c={c} onClose={() => setAdd(false)} done={() => { setAdd(false); reloadLists() }} />}
      {excl && <ExclusionsDialog api={api} onClose={() => setExcl(false)} />}
    </div>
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
