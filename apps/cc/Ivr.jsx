/*
  IVR de entrada (v16): qué oye quien llama, qué tecla lleva a qué campaña, horario y cola de espera. Sin IA:
  contestan los asesores conectados a la campaña. Incluye los datos para conectar la troncal, un simulador que corre
  el mismo motor que las llamadas reales y la bitácora de entrantes. Los pasos que consultan la API del cliente
  están en IvrPasos.jsx y sus conexiones en Conexiones.jsx.
    #/ivr          lista, troncal y últimas llamadas
    #/ivr/conexiones   las API del cliente
    #/ivr/<id>     editor (mapa o lista) y prueba
*/
import { useEffect, useRef, useState } from 'preact/hooks'
import { date, serverNow } from '../shared/api.js'
import { toast } from '../shared/toast.jsx'
import { Field, Loading, PageHead, useAction, useLoad } from '../portal/sections/common.jsx'
import { Icon } from '../portal/sections/icons.jsx'
import { IvrMap } from './IvrMapa.jsx'
import Conexiones from './Conexiones.jsx'
import { ActionEdit, AddStep, newQuery, newStep, Prompt, STEP_KIND, StepCard, TextVars, varsOf } from './IvrPasos.jsx'
import { EXITS, trailOf } from './ivr-graph.js'
import { IvrData, Modal, clock } from './lib.jsx'

const DAYS = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb']
const KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0', '*', '#']
const callCls = (c) => (c.status === 'bridged' ? 'st-busy' : c.status === 'waiting' ? 'st-warn' : c.live ? 'st-info' : c.abandoned ? 'st-bad' : 'st-off')

export default function Ivr({ api, ivrId, readOnly }) {
  if (ivrId === 'conexiones') return <Conexiones api={api} readOnly={readOnly} />
  if (ivrId) return <Editor api={api} id={ivrId} readOnly={readOnly} />
  return <List api={api} readOnly={readOnly} />
}

/** Números del Contact Center que entran a este IVR. Los ocupados se liberan en «Números» */
function NumberPicker({ api, ivrId, value, ro, onChange }) {
  const { data } = useLoad(() => api.get('cc/numbers'))
  if (!data) return <div class="small muted">Cargando…</div>
  const items = data.items.filter((n) => n.can_in)
  return (
    <>
      <p class="small muted" style="margin-top:0">{value.length ? 'Solo contesta las llamadas a estos números.' : 'Sin elegir ninguno contesta todos los que no tengan otro destino.'}</p>
      {items.length === 0 && <p class="small muted">Zentekia todavía no da de alta números de entrada en este Contact Center.</p>}
      {items.map((n) => {
        const other = n.dest && !(n.dest.type === 'ivr' && n.dest.id === ivrId)
        return (
          <label key={n.id} class="check cc-check">
            <input type="checkbox" checked={value.includes(n.number)} disabled={ro || (other && !value.includes(n.number))} onChange={(e) => onChange(e.target.checked ? [...value, n.number] : value.filter((x) => x !== n.number))} />
            <span><span class="mono">{n.number}</span>{n.label ? ` · ${n.label}` : ''}{other && <div class="small muted">Ya entra a «{n.dest.name}». <a href="#/numeros">Cambiar</a></div>}</span>
          </label>
        )
      })}
    </>
  )
}

function List({ api, readOnly }) {
  const { data, error, reload } = useLoad(() => api.get('cc/ivrs'))
  const { data: tel } = useLoad(() => api.get('cc/tel/status'))
  const [link, setLink] = useState(null)
  const [creating, setCreating] = useState(false)
  if (!data) return <Loading error={error} />
  return (
    <>
      <PageHead title="IVR" sub="El menú que oye quien llama. Cada tecla lleva a una campaña y ahí contesta un asesor.">
        <div class="cc-page-acts">
          <a class="b b-outline" href="#/ivr/conexiones"><Icon name="hook" size={14} /> Conexiones a tu API</a>
          {!readOnly && <button type="button" class="b b-primary" onClick={() => setCreating(true)}><Icon name="plus" size={14} /> Nuevo IVR</button>}
        </div>
      </PageHead>
      <div class="card">
        <div class="card-title">IVR de este Contact Center</div>
        {data.items.length === 0 ? (
          <p class="small muted">Sin IVR todavía. Mientras no haya uno activo, las llamadas entran directo al primer asesor libre.</p>
        ) : (
          <table class="tbl">
            <thead><tr><th>IVR</th><th>Campañas</th><th>Números</th><th>Menús</th><th>Estado</th></tr></thead>
            <tbody>
              {data.items.map((i) => (
                <tr key={i.id}>
                  <td><a href={`#/ivr/${i.id}`}><b>{i.name}</b></a><div class="small muted">{date(i.updated_at)}</div></td>
                  <td>
                    <div class="cc-ivr-camps">
                      {i.campaigns.map((c) => (
                        <div key={c.id}>
                          {c.name ? <a href={`#/campanas/${c.id}`}>{c.name}</a> : <span class="cc-bad">Campaña archivada</span>}
                          <span class="small muted"> · {c.via.join(' · ')}{c.name && c.status !== 'active' ? ' · no activa' : ''}</span>
                        </div>
                      ))}
                      {!i.campaigns.length && <span class="small muted">Ninguna todavía</span>}
                      {!readOnly && <button type="button" class="link small" onClick={() => setLink(i)}>+ Asociar campaña</button>}
                    </div>
                  </td>
                  <td class="mono">{i.numbers.length ? i.numbers.join(', ') : 'Todos'}</td>
                  <td>{i.menus}</td>
                  <td><span class={'cc-pill ' + (i.status === 'active' ? 'st-ok' : 'st-off')}>{i.status === 'active' ? 'Activo' : 'En pausa'}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      {tel && <Trunk tel={tel} />}
      <Calls api={api} />
      {creating && <NewIvr api={api} campaigns={data.campaigns} onClose={() => setCreating(false)} />}
      {link && <LinkCampaign api={api} ivr={link} campaigns={data.campaigns} onClose={() => setLink(null)} onSaved={() => { setLink(null); reload() }} />}
    </>
  )
}

function NewIvr({ api, campaigns, onClose }) {
  const [name, setName] = useState('')
  const [camp, setCamp] = useState('')
  const [busy, run] = useAction()
  const save = async (e) => {
    e.preventDefault()
    const r = await run(() => api.post('cc/ivrs', { name, campaign_id: camp || null }), 'IVR creado, en pausa')
    if (r) location.hash = `#/ivr/${r.id}`
  }
  return (
    <Modal title="Nuevo IVR" onClose={onClose}>
      <form onSubmit={save}>
        <Field label="Nombre"><input value={name} maxLength={80} required autoFocus placeholder="p. ej. Línea principal" onInput={(e) => setName(e.target.value)} /></Field>
        {campaigns.length ? (
          <Field label="Campaña que contesta" hint="Queda en la tecla 1. Después puedes agregar más.">
            <select value={camp} required onChange={(e) => setCamp(e.target.value)}>
              <option value="">Elige la campaña…</option>
              {campaigns.map((c) => <option key={c.id} value={c.id}>{c.name}{c.status === 'active' ? '' : ' (no activa)'}</option>)}
            </select>
          </Field>
        ) : (
          <p class="small muted">Todavía no hay campañas. Puedes crear el IVR y asociarle una después, o <a href="#/campanas">crear la campaña primero</a>.</p>
        )}
        <div class="cc-modal-foot">
          <button type="button" class="b b-outline" onClick={onClose}>Cancelar</button>
          <button class="b b-primary" disabled={busy || !name.trim() || (campaigns.length > 0 && !camp)}>Crear IVR</button>
        </div>
      </form>
    </Modal>
  )
}

/** Agrega una campaña al menú principal del IVR sin abrir el editor */
function LinkCampaign({ api, ivr, campaigns, onClose, onSaved }) {
  // Las que ya tienen tecla en el menú principal no se repiten
  const free = campaigns.filter((c) => !ivr.campaigns.some((x) => x.id === c.id && x.via.some((v) => v.startsWith('tecla '))))
  const [camp, setCamp] = useState('')
  const [busy, run] = useAction()
  const name = free.find((c) => c.id === camp)?.name
  const save = async (e) => {
    e.preventDefault()
    const r = await run(() => api.post(`cc/ivrs/${ivr.id}/campaigns`, { campaign_id: camp }))
    if (!r) return
    toast(`${name}: tecla ${r.digit}`)
    onSaved()
  }
  const key = ivr.next_key
  return (
    <Modal title={`Asociar campaña a «${ivr.name}»`} onClose={onClose}>
      {!key ? (
        <p>El menú principal ya no tiene teclas libres. <a href={`#/ivr/${ivr.id}`}>Abre el IVR</a> y agrega un submenú.</p>
      ) : !free.length ? (
        <p>{campaigns.length ? 'Todas tus campañas ya están en este IVR.' : 'Todavía no hay campañas.'} <a href="#/campanas">Crear una campaña</a></p>
      ) : (
        <form onSubmit={save}>
          <Field label="Campaña que contesta">
            <select value={camp} required onChange={(e) => setCamp(e.target.value)}>
              <option value="">Elige la campaña…</option>
              {free.map((c) => <option key={c.id} value={c.id}>{c.name}{c.status === 'active' ? '' : ' (no activa)'}</option>)}
            </select>
          </Field>
          {name && <p class="small">Le toca la <b>tecla {key}</b>. Al menú se agrega: «Para {name}, marque {key}.»</p>}
          {ivr.audio && <div class="alert alert-warn small">El menú principal usa un audio grabado, que no va a decir la opción nueva. Cámbialo en el <a href={`#/ivr/${ivr.id}`}>editor</a>.</div>}
          {ivr.status === 'active' && <p class="small muted">Este IVR está activo: el cambio se oye desde la próxima llamada.</p>}
          <div class="cc-modal-foot">
            <button type="button" class="b b-outline" onClick={onClose}>Cancelar</button>
            <button class="b b-primary" disabled={busy || !camp}>Asociar campaña</button>
          </div>
        </form>
      )}
    </Modal>
  )
}

function Copy({ text }) {
  return <button type="button" class="link" onClick={() => navigator.clipboard.writeText(text).then(() => toast('Copiado')).catch(() => toast('Selecciónalo y cópialo a mano'))}>Copiar</button>
}

/** Estado de la troncal; los datos para conectarla solo le llegan a un administrador, y se abren con el botón */
function Trunk({ tel }) {
  const [open, setOpen] = useState(false)
  return (
    <div class="card">
      <div class="card-title" style="display:flex;justify-content:space-between;align-items:center;gap:12px;margin-bottom:10px">
        Troncal
        {tel.inbound_url && (
          <button type="button" class="b b-outline b-sm" aria-expanded={open} aria-controls="cc-trunk-data" onClick={() => setOpen(!open)}>
            {open ? 'Ocultar datos de conexión' : 'Ver datos de conexión'}
          </button>
        )}
      </div>
      <div class={'alert small ' + (tel.live ? 'alert-ok' : 'alert-warn')}>
        {tel.live ? <b>Twilio conectado.</b> : <><b>Telefonía simulada.</b> Puedes armar y probar el IVR aquí mismo. Para recibir llamadas reales falta cargar: <span class="mono">{tel.missing.join(', ')}</span>.</>}
      </div>
      {open && tel.inbound_url && (
        <div id="cc-trunk-data">
          <dl class="cc-trunk small">
            <dt>Cuando entra una llamada</dt>
            <dd><span class="mono">{tel.inbound_url}</span> <Copy text={tel.inbound_url} /></dd>
            <dt>Cuando termina</dt>
            <dd><span class="mono">{tel.inbound_status_url}</span> <Copy text={tel.inbound_status_url} /></dd>
          </dl>
          <ul class="small muted cc-trunk-how">
            <li><b>Número de Twilio:</b> en el número, pega la primera en «A call comes in» y la segunda en «Call status changes», las dos con POST.</li>
            <li><b>Otro proveedor SIP o tu servidor Linux (Asterisk, FreeSWITCH):</b> crea un dominio SIP en Twilio con esas mismas URL, autoriza la IP de tu proveedor o servidor y manda ahí las llamadas.</li>
          </ul>
        </div>
      )}
    </div>
  )
}

function Calls({ api }) {
  const { data, reload } = useLoad(() => api.get('cc/ivr-calls'))
  if (!data) return null
  return (
    <div class="card">
      <div class="card-title" style="display:flex;justify-content:space-between;align-items:center">Últimas llamadas entrantes <button type="button" class="b b-outline b-sm" onClick={reload}>Actualizar</button></div>
      {data.items.length === 0 ? (
        <p class="small muted">Todavía no entra ninguna.</p>
      ) : (
        <table class="tbl">
          <thead><tr><th>Llamó</th><th>Eligió</th><th>Campaña</th><th>Espera</th><th>Asesor</th><th>Estado</th></tr></thead>
          <tbody>
            {data.items.map((c) => (
              <tr key={c.id}>
                <td><span class="mono">{c.to}</span><div class="small muted">{date(c.created_at)}{c.test ? ' · prueba' : c.trial ? ' · número de prueba' : ''}</div></td>
                <td>{c.ivr_path || '—'}</td>
                <td>{c.campaign || '—'}</td>
                <td class="mono">{c.queued_at ? clock((c.bridged_at || c.ended_at || serverNow()) - c.queued_at) : '—'}</td>
                <td>{c.agent || '—'}</td>
                <td><span class={'cc-pill ' + callCls(c)}>{c.label}</span></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  )
}

const VIEW = 'zk_ivr_view'
const firstView = () => {
  try {
    const v = localStorage.getItem(VIEW)
    if (v) return v
  } catch {}
  return matchMedia('(max-width: 640px)').matches ? 'list' : 'map' // en celular la lista se lee mejor
}

function Editor({ api, id, readOnly: ro }) {
  const [view, setView] = useState(firstView)
  const [trail, setTrail] = useState([])
  const [d, setD] = useState(null)
  const [cfg, setCfg] = useState(null)
  const [name, setName] = useState('')
  const [dirty, setDirty] = useState(false)
  const [err, setErr] = useState(null)
  const [problem, setProblem] = useState(null)
  const [busy, run] = useAction()
  useEffect(() => {
    api
      .get(`cc/ivrs/${id}`)
      .then((x) => {
        setD(x)
        setCfg(x.config)
        setName(x.name)
      })
      .catch((e) => setErr(e.message))
  }, [id])
  if (!cfg) return <Loading error={err} />
  const up = (patch) => {
    setCfg((c) => ({ ...c, ...patch }))
    setDirty(true)
  }
  const setMenu = (i, patch) => up({ menus: cfg.menus.map((m, k) => (k === i ? { ...m, ...patch } : m)) })
  const save = async (status = d.status) => {
    const r = await run(() => api.put(`cc/ivrs/${id}`, { name, status, config: cfg }), status === d.status ? 'IVR guardado' : status === 'active' ? 'IVR activo: ya contesta llamadas' : 'IVR en pausa')
    if (!r) return false
    setD({ ...d, name, status })
    setProblem(r.problem)
    setDirty(false)
    return true
  }
  const remove = async () => {
    if (!confirm(`¿Borrar el IVR «${name}»?`)) return
    if (await run(() => api.del(`cc/ivrs/${id}`), 'IVR borrado')) location.hash = '#/ivr'
  }
  const addMenu = () => {
    let n = cfg.menus.length + 1
    while (cfg.menus.some((m) => m.id === `menu_${n}`)) n++
    up({ menus: [...cfg.menus, { id: `menu_${n}`, name: `Submenú ${n - 1}`, prompt: { text: '', audio_url: '' }, options: [] }] })
    return `menu_${n}`
  }
  const active = d.status === 'active'
  const q = cfg.queue
  const sch = cfg.schedule
  const setQ = (patch) => up({ queue: { ...q, ...patch } })
  const setSch = (patch) => up({ schedule: { ...sch, ...patch } })
  const pickView = (v) => {
    setView(v)
    setTrail([])
    try {
      localStorage.setItem(VIEW, v)
    } catch {}
  }
  // Destino de una línea del mapa: la tecla n de un menú, o lo que pasa si no marca nada
  const setAction = (from, n, action) => {
    if (from === 'in') return up({ on_fail: action })
    if (from.startsWith('s:')) return up({ steps: cfg.steps.map((s) => (`s:${s.id}` === from ? { ...s, [EXITS[s.kind][n][0]]: action } : s)) })
    up({ menus: cfg.menus.map((m) => (`m:${m.id}` === from ? { ...m, options: m.options.map((o, k) => (k === n ? { ...o, action } : o)) } : m)) })
  }
  const vars = varsOf(cfg)
  /** Agrega un paso (o la consulta completa) y devuelve el id de su caja */
  const addStep = (kind) => {
    if (kind === 'query') {
      const r = newQuery(cfg, d.campaigns, d.connections)
      up({ steps: r.cfg.steps })
      return `s:${r.id}`
    }
    const s = newStep(cfg, kind, d.campaigns)
    up({ steps: [...cfg.steps, s] })
    return `s:${s.id}`
  }
  // Las mismas tarjetas se usan en el mapa y en la lista
  const greeting = (
    <div class="card">
      <div class="card-title">Bienvenida</div>
      <Prompt label="Saludo" hint="Se oye una sola vez, antes del menú." value={cfg.greeting} vars={[]} ro={ro} onChange={(greeting) => up({ greeting })} />
    </div>
  )
  const onFail = (
    <div class="card" style="margin-top:14px">
      <div class="card-title">Si no marca una opción válida</div>
      <div class="cc-grid2">
        <Field label="Segundos para marcar"><input type="number" min="2" max="20" value={cfg.timeout_sec} disabled={ro} onInput={(e) => up({ timeout_sec: Number(e.target.value) })} /></Field>
        <Field label="Intentos"><input type="number" min="1" max="5" value={cfg.max_tries} disabled={ro} onInput={(e) => up({ max_tries: Number(e.target.value) })} /></Field>
      </div>
      <Field label="Mensaje de opción inválida"><input value={cfg.invalid_message} maxLength={300} disabled={ro} onInput={(e) => up({ invalid_message: e.target.value })} /></Field>
      <div class="l">Después del último intento<ActionEdit a={cfg.on_fail} campaigns={d.campaigns} steps={cfg.steps} ro={ro} onChange={(on_fail) => up({ on_fail })} /></div>
    </div>
  )
  const menuCard = (m, i, after) => (
    <MenuCard key={m.id} m={m} main={i === 0} menus={cfg.menus} steps={cfg.steps} vars={vars} campaigns={d.campaigns} ro={ro} set={(patch) => setMenu(i, patch)} remove={() => { up({ menus: cfg.menus.filter((_, k) => k !== i) }); after?.() }} />
  )
  const stepCard = (s, after) => (
    <StepCard key={s.id} s={s} cfg={cfg} api={api} campaigns={d.campaigns} connections={d.connections} canManage={d.can_manage_api} ro={ro} setCfg={up} remove={() => { up({ steps: cfg.steps.filter((x) => x.id !== s.id) }); after?.() }} />
  )
  const settings = (
    <>
      <div class="card">
        <div class="card-title">Números que atiende</div>
        <NumberPicker api={api} ivrId={id} value={cfg.numbers} ro={ro} onChange={(numbers) => up({ numbers })} />
      </div>
      <div class="card">
        <div class="card-title">Cola de espera</div>
        <Field label="Mensaje mientras espera" hint="Se repite cada vez que termina la música."><textarea rows="2" maxLength={500} value={q.message} disabled={ro} onInput={(e) => setQ({ message: e.target.value })} /></Field>
        <label class="check small"><input type="checkbox" checked={q.announce_position} disabled={ro} onChange={(e) => setQ({ announce_position: e.target.checked })} /> Decir su lugar en la fila</label>
        <Field label="Música" hint="URL https de un MP3 corto (20 a 40 segundos); se repite solo. Vacío = la incluida."><input type="url" value={q.music_url} placeholder="https://…" disabled={ro} onInput={(e) => setQ({ music_url: e.target.value.trim() })} /></Field>
        <Field label="Espera máxima (segundos)"><input type="number" min="15" max="3600" value={q.max_wait_sec} disabled={ro} onInput={(e) => setQ({ max_wait_sec: Number(e.target.value) })} /></Field>
        <Field label="Mensaje si se cumple la espera"><textarea rows="2" maxLength={500} value={q.timeout_message} disabled={ro} onInput={(e) => setQ({ timeout_message: e.target.value })} /></Field>
      </div>
      <div class="card">
        <div class="card-title">Horario de atención</div>
        <p class="small muted" style="margin-top:0">{sch.days.length ? '' : 'Sin horario: siempre contesta.'} Además se respeta el horario de cada campaña.</p>
        {sch.days.map((x, i) => {
          const setDay = (patch) => setSch({ days: sch.days.map((y, k) => (k === i ? { ...y, ...patch } : y)) })
          return (
            <div key={i} class="cc-day">
              <select value={x.d} disabled={ro} onChange={(e) => setDay({ d: Number(e.target.value) })} aria-label="Día">{DAYS.map((n, k) => <option key={k} value={k}>{n}</option>)}</select>
              <input type="time" value={x.from} disabled={ro} onInput={(e) => setDay({ from: e.target.value })} aria-label="Desde" />
              <input type="time" value={x.to} disabled={ro} onInput={(e) => setDay({ to: e.target.value })} aria-label="Hasta" />
              {!ro && <button type="button" class="icon-x" aria-label="Quitar" onClick={() => setSch({ days: sch.days.filter((_, k) => k !== i) })}>✕</button>}
            </div>
          )
        })}
        {!ro && (
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button type="button" class="b b-outline b-sm" onClick={() => setSch({ days: [...sch.days, { d: 1, from: '09:00', to: '18:00' }] })}>Agregar día</button>
            {!sch.days.length && <button type="button" class="b b-outline b-sm" onClick={() => setSch({ days: [1, 2, 3, 4, 5].map((n) => ({ d: n, from: '09:00', to: '18:00' })) })}>Lunes a viernes, 9 a 18</button>}
          </div>
        )}
        {sch.days.length > 0 && (
          <>
            <Field label="Zona horaria"><input value={sch.tz} disabled={ro} onInput={(e) => setSch({ tz: e.target.value })} /></Field>
            <Field label="Mensaje fuera de horario"><textarea rows="2" maxLength={500} value={sch.closed_message} disabled={ro} onInput={(e) => setSch({ closed_message: e.target.value })} /></Field>
            <Field label="Después del mensaje" hint={sch.closed_campaign_id ? 'Deja un mensaje o pide que le devuelvan la llamada, y queda en la Agenda de esa campaña.' : null}>
              <select value={sch.closed_campaign_id} disabled={ro} onChange={(e) => setSch({ closed_campaign_id: e.target.value })}>
                <option value="">Colgar</option>
                {d.campaigns.map((c) => <option key={c.id} value={c.id}>Buzón de {c.name}</option>)}
              </select>
            </Field>
          </>
        )}
      </div>
    </>
  )
  const tester = <Tester api={api} id={id} cfg={cfg} dirty={dirty} ro={ro} onTrail={setTrail} />
  const panel = (n, close) => {
    if (n.kind === 'in') return <>{greeting}{onFail}</>
    if (n.kind === 'menu') return menuCard(cfg.menus.find((m) => `m:${m.id}` === n.id), cfg.menus.findIndex((m) => `m:${m.id}` === n.id), close)
    if (n.kind in STEP_KIND) return stepCard(cfg.steps.find((s) => `s:${s.id}` === n.id), close)
    if (n.kind === 'mailbox')
      return (
        <div class="card">
          <div class="card-title">Buzón de {n.title}</div>
          <p class="small muted">Quien llama deja un mensaje o pide que le devuelvan la llamada, y queda como pendiente en la Agenda del equipo. Lo que se oye se cambia en la campaña.</p>
          <a class="small" href={`#/campanas/${n.campaign.id}`}>Abrir la campaña</a>
        </div>
      )
    if (n.kind === 'campaign')
      return (
        <div class="card">
          <div class="card-title">{n.title}</div>
          <p class="small muted">{n.campaign.status === 'active' ? 'Activa: contestan los asesores conectados a ella.' : 'No está activa: quien la elija oye que la opción no está disponible.'}</p>
          <a class="small" href={`#/campanas/${n.campaign.id}`}>Abrir la campaña</a>
        </div>
      )
    // t:<caja de la que sale>:<n>
    const from = n.id.slice(2, n.id.lastIndexOf(':'))
    const k = Number(n.id.slice(n.id.lastIndexOf(':') + 1))
    const s = cfg.steps.find((x) => `s:${x.id}` === from)
    const a = from === 'in' ? cfg.on_fail : s ? s[EXITS[s.kind][k][0]] : cfg.menus.find((m) => `m:${m.id}` === from).options[k].action
    return (
      <div class="card">
        <div class="card-title">Mensaje y colgar</div>
        <div class="l">Qué se le dice antes de colgar<TextVars rows={3} value={a.text} vars={vars} ro={ro} label="Qué se le dice antes de colgar" onChange={(text) => setAction(from, k, { type: 'message', text })} /></div>
      </div>
    )
  }
  return (
    <>
      <div class="crumbs" style="margin-bottom:10px"><a href="#/ivr">IVR</a> / <span>{d.name}</span></div>
      <div class="cc-camp-head">
        <div>
          <input class="cc-title-input" value={name} maxLength={80} disabled={ro} aria-label="Nombre del IVR" onInput={(e) => { setName(e.target.value); setDirty(true) }} />
          <span class={'cc-pill ' + (active ? 'st-ok' : 'st-off')}>{active ? 'Activo' : 'En pausa'}</span>
        </div>
        {!ro && (
          <div class="cc-head-actions">
            {!active && <button type="button" class="b b-outline" disabled={busy} onClick={remove}>Borrar</button>}
            <button type="button" class="b b-outline" disabled={busy || !dirty} onClick={() => save()}>Guardar cambios</button>
            <button type="button" class={'b ' + (active ? 'b-outline' : 'b-primary')} disabled={busy} onClick={() => save(active ? 'paused' : 'active')}>{active ? 'Pausar' : 'Activar IVR'}</button>
          </div>
        )}
      </div>
      {problem && <div class="alert alert-warn small" style="margin-bottom:12px">Guardado, pero falta algo para activarlo: {problem}</div>}
      <div class="seg cc-im-view" role="group" aria-label="Cómo ver el IVR">
        {[['map', 'Mapa'], ['list', 'Lista']].map(([v, t]) => <button key={v} type="button" class={'b' + (view === v ? ' on' : '')} aria-pressed={view === v} onClick={() => pickView(v)}>{t}</button>)}
      </div>
      {view === 'map' ? (
        <>
          <IvrMap cfg={cfg} campaigns={d.campaigns} connections={d.connections} ro={ro} trail={trail} setAction={setAction} addMenu={addMenu} addStep={addStep} renderPanel={panel} tester={tester} />
          <div class="cc-im-more">{settings}</div>
        </>
      ) : (
        <div class="cols">
          <div class="col-main">
            {greeting}
            {cfg.menus.map((m, i) => menuCard(m, i))}
            {cfg.steps.map((s) => stepCard(s))}
            {!ro && (
              <div class="cc-im-bar" style="margin-top:14px">
                {cfg.menus.length < 20 && <button type="button" class="b b-outline" onClick={addMenu}><Icon name="plus" size={14} /> Agregar submenú</button>}
                {cfg.steps.length < 37 && <AddStep onAdd={addStep} />}
              </div>
            )}
            {onFail}
          </div>
          <div class="col-side">
            {tester}
            {settings}
          </div>
        </div>
      )}
    </>
  )
}

function MenuCard({ m, main, menus, steps, vars, campaigns, ro, set, remove }) {
  const free = KEYS.find((k) => !m.options.some((o) => o.digit === k))
  const setOpt = (i, patch) => set({ options: m.options.map((o, k) => (k === i ? { ...o, ...patch } : o)) })
  return (
    <div class="card">
      <div class="card-title" style="display:flex;justify-content:space-between;gap:10px;align-items:center">
        {main ? 'Menú principal' : <input class="cc-ivr-name" value={m.name} maxLength={60} disabled={ro} aria-label="Nombre del submenú" onInput={(e) => set({ name: e.target.value })} />}
        {!main && !ro && <button type="button" class="link link-danger" onClick={remove}>Quitar</button>}
      </div>
      <Prompt label="Qué se oye" hint="Di las opciones: «Para ventas, marque 1. Para soporte, marque 2.»" value={m.prompt} vars={vars} ro={ro} onChange={(prompt) => set({ prompt })} />
      {m.options.map((o, i) => (
        <div key={i} class="cc-ivr-opt">
          <select value={o.digit} disabled={ro} aria-label="Tecla" class="mono" onChange={(e) => setOpt(i, { digit: e.target.value })}>{KEYS.map((k) => <option key={k} value={k}>{k}</option>)}</select>
          <input value={o.label} maxLength={60} disabled={ro} placeholder="Ventas" aria-label="Nombre de la opción" onInput={(e) => setOpt(i, { label: e.target.value })} />
          <ActionEdit a={o.action} campaigns={campaigns} menus={menus} steps={steps} ro={ro} onChange={(action) => setOpt(i, { action })} />
          {!ro && <button type="button" class="icon-x" aria-label={`Quitar la tecla ${o.digit}`} onClick={() => set({ options: m.options.filter((_, k) => k !== i) })}>✕</button>}
        </div>
      ))}
      {!ro && free && <button type="button" class="b b-outline b-sm" onClick={() => set({ options: [...m.options, { digit: free, label: `Opción ${free}`, action: campaigns[0] ? { type: 'campaign', campaign_id: campaigns[0].id } : { type: 'message', text: '' } }] })}>Agregar tecla</button>}
    </div>
  )
}

/** Teléfono de prueba: corre la última versión guardada con el mismo motor que las llamadas reales */
function Tester({ api, id, cfg, dirty, ro, onTrail }) {
  const [log, setLog] = useState([])
  const [s, setS] = useState(null)
  const [from, setFrom] = useState('')
  const [busy, run] = useAction()
  const cur = useRef(null)
  const live = s?.call.live
  const menu = s?.call.status === 'ivr' || s?.call.status === 'mailbox'
  const [typed, setTyped] = useState('')
  const box = useRef(null)
  useEffect(() => void (box.current && (box.current.scrollTop = box.current.scrollHeight)), [log])
  // Lo que espera la llamada: una tecla, varios dígitos, el mensaje de voz o nada (sigue sola)
  const ask = menu ? s.steps.at(-1) : null
  const many = ask?.do === 'gather' && ask.digits > 1
  const lines = (steps) => steps.flatMap((x) => (x.do === 'say' ? [x.text] : x.do === 'play' ? [`🎵 ${x.url}`] : x.do === 'gather' ? lines(x.prompt) : []))
  const apply = (r, said) => {
    if (!r) return
    cur.current = r.call.live ? r.call.id : null
    setS(r)
    setLog((l) => [...l, ...(said ? [{ me: true, t: said }] : []), ...lines(r.steps).map((t) => ({ t }))])
  }
  // Mientras espera o está con el asesor, consulta en qué va (y corre la cola)
  useEffect(() => {
    if (!live || menu) return
    const t = setInterval(() => cur.current && api.get(`cc/ivr-test/${cur.current}`).then((r) => apply(r)).catch(() => null), 2000)
    return () => clearInterval(t)
  }, [live, menu])
  // «Un momento, por favor»: sigue sola con la consulta
  useEffect(() => {
    if (ask?.do !== 'next') return
    const t = setTimeout(() => cur.current && key(null), 700)
    return () => clearTimeout(t)
  }, [s])
  useEffect(() => () => void (cur.current && api.post(`cc/ivr-test/${cur.current}/hangup`).catch(() => null)), [])
  const start = async () => {
    setLog([])
    onTrail([])
    const r = await run(() => api.post(`cc/ivrs/${id}/test`, { from }))
    apply(r)
    if (r?.call.status === 'ivr') onTrail(['in|0'])
  }
  const key = async (digit, recorded) => {
    setTyped('')
    const r = await run(() => api.post(`cc/ivr-test/${s.call.id}/key`, { digit, recorded }))
    apply(r, recorded ? 'Dejó un mensaje de voz' : digit ? `Marcó ${digit}` : ask?.do === 'next' ? null : 'No marcó nada')
    if (r) onTrail((t) => [...t, ...trailOf(cfg, s.menu, digit, r)])
  }
  const hangup = async () => apply(await run(() => api.post(`cc/ivr-test/${s.call.id}/hangup`)), 'Colgó')
  if (ro) return null
  const status = !s ? null : s.call.status === 'waiting' ? `En la cola de ${s.campaign}, lugar ${s.position}. Conecta a un asesor a esa campaña para que conteste.` : s.call.status === 'bridged' ? `Contestó ${s.agent} (${s.campaign}).` : !live ? (s.dry && s.campaign ? `Llegó a ${s.campaign}. Con Twilio conectado la prueba termina aquí; para oírla completa, llama al número.` : `${s.call.label}.`) : null
  return (
    <div class="card">
      <div class="card-title">Probar sin teléfono</div>
      {!live && (
        <>
          <Field label="Número de quien llama"><input value={from} maxLength={20} placeholder="5512345678" onInput={(e) => setFrom(e.target.value)} /></Field>
          <button type="button" class="b b-primary" style="margin-top:8px" disabled={busy || dirty} onClick={start}><Icon name="phone" size={14} /> Llamar</button>
          {dirty && <span class="small muted"> Guarda los cambios para probarlos.</span>}
        </>
      )}
      {log.length > 0 && <div ref={box} class="cc-ivr-log" role="log">{log.map((x, i) => <div key={i} class={x.me ? 'me' : ''}>{x.t}</div>)}</div>}
      {status && <p class="small" role="status">{status}</p>}
      <IvrData title="Lo que ve el asesor" items={s?.call.ivr_data} />
      {live && (
        <>
          {many && (
            <form class="cc-ivr-type" onSubmit={(e) => { e.preventDefault(); if (typed) key(typed) }}>
              <input inputmode="numeric" class="mono" value={typed} maxLength={ask.digits} autocomplete="off" placeholder={`Hasta ${ask.digits} dígitos`} aria-label="Dígitos que marca" onInput={(e) => setTyped(e.target.value.replace(/\D/g, ''))} />
              <button class="b b-primary b-sm" disabled={busy || !typed}>Marcar</button>
            </form>
          )}
          {ask?.do === 'record' && <button type="button" class="b b-primary b-sm" disabled={busy} onClick={() => key(null, 8)}>Dejar un mensaje de prueba</button>}
          {ask?.do === 'record' && ask.back && <button type="button" class="b b-outline b-sm" style="margin-left:8px" disabled={busy} onClick={() => key('1', 0)}>Marcar 1</button>}
          {ask?.do === 'next' && <p class="small muted">Consultando…</p>}
          {ask?.do === 'gather' && !many && <div class="cc-ivr-pad">{['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#'].map((k) => <button key={k} type="button" class="b b-outline" disabled={busy} onClick={() => key(k)}>{k}</button>)}</div>}
          <div style="display:flex;gap:8px;margin-top:10px">
            {ask?.do === 'gather' && <button type="button" class="b b-outline b-sm" disabled={busy} onClick={() => key(null)}>No marcar nada</button>}
            <button type="button" class="b b-danger b-sm" disabled={busy} onClick={hangup}>Colgar</button>
          </div>
        </>
      )}
    </div>
  )
}
