/*
  Contactos: una persona por teléfono, común a llamadas y WhatsApp.
    - Directorio con búsqueda (un asesor solo ve a quienes atiende o ya atendió).
    - Ficha: datos, propiedades personalizadas, campañas, notas e historial de todos los canales.
    - Propiedades personalizadas y llaves para mandar contactos desde otro sistema.
  History y PersonPanel también se usan en Marcador y en la bandeja.
*/
import { useEffect, useRef, useState } from 'preact/hooks'
import { date } from '../shared/api.js'
import { toast } from '../shared/toast.jsx'
import { Field, Loading, PageHead, useAction, useLoad } from '../portal/sections/common.jsx'
import { Icon } from '../portal/sections/icons.jsx'
import { AgendaDialog, CallButton } from './Agenda.jsx'
import { Recording } from './Llamadas.jsx'
import { Modal, can, clock } from './lib.jsx'

export const PROP_TYPES = { text: 'Texto', number: 'Número', date: 'Fecha', list: 'Lista' }
const CHANNELS = [['', 'Todo'], ['call', 'Llamadas'], ['whatsapp', 'WhatsApp'], ['web', 'Chat web'], ['note', 'Notas']]
const CALL = { completed: 'Atendida', bridged: 'En curso', no_answer: 'No contestó', busy: 'Ocupado', failed: 'Fallida', machine: 'Buzón', abandoned: 'Sin asesor libre', delivered: 'Mensaje entregado' }
export const CONTACT_STATUS = { pending: 'Pendiente', in_progress: 'En curso', done: 'Terminado', failed: 'Sin éxito', excluded: 'Excluido', scheduled: 'Agendado', exhausted: 'Agotado' }
const AGENDA = { pending: 'pendiente', calling: 'marcando', done: 'atendida', canceled: 'cancelada' }

export default function Contactos({ api, me, personId, readOnly, agenda, callNow }) {
  if (personId) return <Person api={api} me={me} id={personId} readOnly={readOnly} agenda={agenda} callNow={callNow} />
  return <Directory api={api} me={me} readOnly={readOnly} />
}

function Directory({ api, me, readOnly }) {
  const [q, setQ] = useState('')
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)
  const [dialog, setDialog] = useState(null)
  const [busy, run] = useAction()
  const asked = useRef(0)
  const load = (offset = 0) => {
    const n = ++asked.current
    return api
      .get(`cc/people?q=${encodeURIComponent(q)}&offset=${offset}`)
      .then((r) => n === asked.current && setData((d) => (offset ? { ...r, items: [...d.items, ...r.items] } : r)))
      .catch((e) => setError(e.message))
  }
  useEffect(() => {
    const t = setTimeout(load, q ? 250 : 0)
    return () => clearTimeout(t)
  }, [q])
  if (!data) return <Loading error={error} />
  const shown = data.props.slice(0, 3)
  return (
    <>
      <PageHead title="Contactos" sub="Cada teléfono es un solo contacto, con todo lo que ha pasado con él por llamada, WhatsApp y chat." />
      <div class="cc-toolbar">
        <input type="search" class="cc-people-q" value={q} placeholder="Buscar por teléfono, nombre o correo" aria-label="Buscar contactos" onInput={(e) => setQ(e.target.value)} />
        <span class="small muted">{data.total} {data.total === 1 ? 'contacto' : 'contactos'}</span>
        {!readOnly && (
          <span class="right cc-people-acts">
            {can(me, 'access.manage') && <button type="button" class="b b-outline b-sm" onClick={() => setDialog('api')}>API</button>}
            {data.manage && <button type="button" class="b b-outline b-sm" onClick={() => setDialog('props')}>Propiedades</button>}
            {can(me, 'dialer.manage') && <button type="button" class="b b-primary b-sm" onClick={() => setDialog('new')}><Icon name="plus" size={14} /> Nuevo contacto</button>}
          </span>
        )}
      </div>
      <div class="card">
        {data.items.length === 0 ? (
          <p class="muted" style="margin:0">{q ? 'Nadie coincide con esa búsqueda.' : data.manage ? 'Todavía no hay contactos. Llegan solos con las llamadas y los WhatsApp, o cárgalos desde una campaña (Marcador y listas).' : 'Aquí aparecen las personas que atiendes.'}</p>
        ) : (
          <div class="tbl-wrap">
            <table class="tbl">
              <thead><tr><th>Contacto</th><th>Teléfono</th><th>Correo</th>{shown.map((p) => <th key={p.key}>{p.label}</th>)}<th>Actualizado</th></tr></thead>
              <tbody>
                {data.items.map((p) => (
                  <tr key={p.id} class="cc-click" onClick={() => (location.hash = `#/contactos/${p.id}`)}>
                    <td><a href={`#/contactos/${p.id}`}><b>{p.name || 'Sin nombre'}</b></a></td>
                    <td class="mono">{p.phone}</td>
                    <td>{p.email || '—'}</td>
                    {shown.map((x) => <td key={x.key}>{p.props[x.key] || '—'}</td>)}
                    <td class="small muted">{date(p.updated_at)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {data.items.length < data.total && <button type="button" class="b b-outline b-sm" style="margin-top:12px" disabled={busy} onClick={() => run(() => load(data.items.length))}>Ver más</button>}
      </div>
      {dialog === 'new' && <NewPerson api={api} defs={data.props} onClose={() => setDialog(null)} />}
      {dialog === 'props' && <PropsDialog api={api} onClose={() => { setDialog(null); load() }} />}
      {dialog === 'api' && <ApiDialog api={api} onClose={() => setDialog(null)} />}
    </>
  )
}

/** Campo de una propiedad según su tipo */
export function PropInput({ def, value, onChange, disabled }) {
  if (def.type === 'list')
    return (
      <select value={value ?? ''} disabled={disabled} onChange={(e) => onChange(e.target.value)}>
        <option value="">—</option>
        {def.options.map((o) => <option key={o}>{o}</option>)}
      </select>
    )
  return <input type={def.type === 'date' ? 'date' : 'text'} inputMode={def.type === 'number' ? 'decimal' : undefined} maxLength={500} value={value ?? ''} disabled={disabled} onInput={(e) => onChange(e.target.value)} />
}

export function PersonFields({ f, set, defs, disabled }) {
  return (
    <>
      <Field label="Nombre"><input value={f.name} maxLength={120} disabled={disabled} onInput={(e) => set({ ...f, name: e.target.value })} /></Field>
      <Field label="Correo"><input type="email" value={f.email} maxLength={200} disabled={disabled} onInput={(e) => set({ ...f, email: e.target.value })} /></Field>
      {defs.map((d) => (
        <Field key={d.key} label={d.label}><PropInput def={d} value={f.props[d.key]} disabled={disabled} onChange={(v) => set({ ...f, props: { ...f.props, [d.key]: v } })} /></Field>
      ))}
    </>
  )
}

function NewPerson({ api, defs, onClose }) {
  const [phone, setPhone] = useState('')
  const [f, set] = useState({ name: '', email: '', props: {} })
  const [busy, run] = useAction()
  const save = async (e) => {
    e.preventDefault()
    const r = await run(() => api.post('cc/people', { phone, name: f.name || null, email: f.email || null, props: Object.fromEntries(Object.entries(f.props).filter(([, v]) => v)) }))
    if (!r) return
    toast(r.existed ? 'Ese teléfono ya existía: se actualizó su contacto' : 'Contacto creado')
    location.hash = `#/contactos/${r.id}`
  }
  return (
    <Modal title="Nuevo contacto" onClose={onClose}>
      <form onSubmit={save}>
        <Field label="Teléfono *" hint="10 dígitos (México) o +código de país. Si ya existe, se actualiza ese contacto."><input type="tel" required autoFocus maxLength={40} value={phone} onInput={(e) => setPhone(e.target.value)} /></Field>
        <PersonFields f={f} set={set} defs={defs} />
        <div class="cc-modal-foot">
          <button type="button" class="b" onClick={onClose}>Cancelar</button>
          <button class="b b-primary" disabled={busy || !phone.trim()}>Guardar</button>
        </div>
      </form>
    </Modal>
  )
}

function Person({ api, me, id, readOnly, agenda, callNow }) {
  const { data: p, error, reload } = useLoad(() => api.get(`cc/people/${id}`), [id])
  const [f, setF] = useState(null)
  const [note, setNote] = useState('')
  const [bump, setBump] = useState(0)
  const [plan, setPlan] = useState(false)
  const [busy, run] = useAction()
  useEffect(() => {
    if (p) setF({ name: p.name || '', email: p.email || '', props: { ...p.props } })
  }, [p])
  if (!p || !f) return <Loading error={error} />
  const dirty = f.name !== (p.name || '') || f.email !== (p.email || '') || p.defs.some((d) => (f.props[d.key] || '') !== (p.props[d.key] || ''))
  const save = async (e) => {
    e.preventDefault()
    if (await run(() => api.put(`cc/people/${id}`, { name: f.name || null, email: f.email || null, props: Object.fromEntries(p.defs.map((d) => [d.key, f.props[d.key] ?? ''])) }), 'Contacto guardado')) reload()
  }
  const addNote = async (e) => {
    e.preventDefault()
    if (await run(() => api.post(`cc/people/${id}/notes`, { text: note }), 'Nota guardada')) {
      setNote('')
      setBump(bump + 1)
    }
  }
  return (
    <>
      <div class="crumbs" style="margin-bottom:10px"><a href="#/contactos">Contactos</a> / <span>{p.name || p.phone}</span></div>
      <div class="cols">
        <div class="col-main">
          <div class="card">
            <div class="cc-dial-head">
              <div>
                <div class="cc-dial-name">{p.name || 'Sin nombre'}</div>
                <div class="mono">{p.phone}{p.email ? ` · ${p.email}` : ''}</div>
              </div>
              <div class="cc-dial-actions">
                {!readOnly && <CallButton api={api} agenda={agenda} person={p} callNow={callNow} />}
                {!readOnly && agenda.campaigns.length > 0 && <button type="button" class="b b-outline" onClick={() => setPlan(true)}><Icon name="calendar" size={14} /> Agendar</button>}
                <a class="b b-outline" href={`https://wa.me/${p.phone.slice(1)}`} target="_blank" rel="noopener noreferrer"><Icon name="whatsapp" size={14} /> WhatsApp</a>
              </div>
            </div>
            {!readOnly && (
              <form class="cc-row-form" style="margin-top:14px" onSubmit={addNote}>
                <input value={note} maxLength={2000} placeholder="Escribe una nota sobre este contacto" aria-label="Nota" onInput={(e) => setNote(e.target.value)} />
                <button class="b b-outline" disabled={busy || !note.trim()}>Agregar nota</button>
              </form>
            )}
          </div>
          <div class="card">
            <div class="card-title">Historial</div>
            <History refresh={bump} api={api} personId={id} campaigns={p.campaigns} readOnly={readOnly} />
          </div>
        </div>
        <div class="col-side">
          <form class="card" onSubmit={save}>
            <div class="card-title">Datos</div>
            <PersonFields f={f} set={setF} defs={p.defs} disabled={readOnly} />
            {!readOnly && <button class="b b-primary" style="margin-top:14px" disabled={busy || !dirty}>Guardar</button>}
          </form>
          {p.campaigns.length > 0 && (
            <div class="card">
              <div class="card-title">Campañas</div>
              <ul class="cc-person-camps">
                {p.campaigns.map((c) => (
                  <li key={c.id}>
                    <b>{c.campaign}</b>
                    <span class="small muted">{CONTACT_STATUS[c.status] || c.status} · {c.attempts} {c.attempts === 1 ? 'intento' : 'intentos'}{c.status === 'pending' && c.next_at > Date.now() ? ` · siguiente ${date(c.next_at)}` : ''}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </div>
      {plan && <AgendaDialog api={api} me={me} agenda={agenda} person={p} campaignId={p.campaigns[0]?.campaign_id} onClose={() => setPlan(false)} onSaved={() => { setPlan(false); setBump(bump + 1); reload() }} />}
    </>
  )
}

/** Línea de tiempo de la persona, con filtros por canal y campaña */
export function History({ api, personId, campaigns = [], refresh, readOnly }) {
  const [channel, setChannel] = useState('')
  const [campaign, setCampaign] = useState('')
  const [d, setD] = useState(null)
  const [error, setError] = useState(null)
  const [busy, setBusy] = useState(false)
  const asked = useRef(0)
  const load = (before) => {
    const n = ++asked.current
    setBusy(true)
    return api
      .get(`cc/people/${personId}/history?channel=${channel}&campaign=${campaign}${before ? `&before=${before}` : ''}`)
      .then((r) => n === asked.current && setD((x) => (before ? { ...r, items: [...x.items, ...r.items] } : r)))
      .catch((e) => n === asked.current && setError(e.message))
      .finally(() => n === asked.current && setBusy(false))
  }
  useEffect(() => {
    load()
  }, [personId, channel, campaign, refresh])
  return (
    <>
      <div class="cc-tl-filters">
        <div class="cc-tl-tabs" role="group" aria-label="Canal">
          {CHANNELS.map(([k, t]) => <button key={k} type="button" class={'b b-sm ' + (channel === k ? 'b-primary' : 'b-outline')} aria-pressed={channel === k} onClick={() => setChannel(k)}>{t}</button>)}
        </div>
        {campaigns.length > 1 && (
          <select value={campaign} aria-label="Campaña" onChange={(e) => setCampaign(e.target.value)}>
            <option value="">Todas las campañas</option>
            {campaigns.map((c) => <option key={c.campaign_id} value={c.campaign_id}>{c.campaign}</option>)}
          </select>
        )}
      </div>
      {!d ? (
        <Loading error={error} />
      ) : d.items.length === 0 ? (
        <p class="small muted" style="margin:10px 0 0">Sin actividad{channel || campaign ? ' con este filtro' : ' todavía'}.</p>
      ) : (
        <ol class="cc-tl">
          {d.items.map((x) => <Event key={x.type + x.id} api={api} x={x} manage={d.can_manage && !readOnly} readOnly={readOnly} reload={() => load()} />)}
        </ol>
      )}
      {d?.more && <button type="button" class="b b-outline b-sm" disabled={busy} onClick={() => load(d.items.at(-1).at)}>Ver anteriores</button>}
    </>
  )
}

function Event({ api, x, manage, readOnly, reload }) {
  const icon = x.type === 'agenda' ? 'calendar' : x.type === 'note' ? 'edit' : x.type === 'disposition' ? 'tag' : x.channel === 'whatsapp' ? 'whatsapp' : x.channel === 'call' ? 'phone' : 'chat'
  const title =
    x.type === 'call'
      ? `${x.direction === 'in' ? 'Llamada entrante' : 'Llamada saliente'} · ${CALL[x.status] || 'Sin contestar'}${x.talk_ms ? ` · ${clock(x.talk_ms)}` : ''}`
      : x.type === 'conversation'
        ? `${x.channel === 'whatsapp' ? 'WhatsApp' : x.channel === 'call' ? 'Llamada con la IA' : 'Chat web'} · ${x.messages} ${x.messages === 1 ? 'mensaje' : 'mensajes'}${x.open ? ' · abierta' : ''}`
        : x.type === 'disposition'
          ? `Tipificación: ${x.label}`
          : x.type === 'agenda'
            ? `Llamada agendada para ${date(x.due_at)} · ${AGENDA[x.status] || x.status}`
          : 'Nota'
  return (
    <li>
      <span class="cc-tl-ic" aria-hidden="true"><Icon name={icon} size={14} /></span>
      <div>
        <div class="cc-tl-t">{title}</div>
        {x.recordings?.map((r) => <Recording key={r.id} api={api} rec={r} manage={manage} readOnly={readOnly} onDeleted={reload} />)}
        {x.summary && <div class="small">{x.summary}</div>}
        {x.note && <div class="small">{x.note}</div>}
        {x.form?.length > 0 && (
          <dl class="lead-facts" style="margin:6px 0 0">
            {x.form.map((f) => [<dt key={'t' + f.label}>{f.label}</dt>, <dd key={'d' + f.label}>{f.value}</dd>])}
          </dl>
        )}
        <div class="small muted">{[date(x.at), x.agent || (x.type === 'disposition' ? 'Automática' : x.type === 'agenda' ? 'Cola de la campaña' : null), x.campaign].filter(Boolean).join(' · ')}</div>
      </div>
    </li>
  )
}

/** Datos e historial de la persona dentro de otra pantalla (Marcador, bandeja) */
export function PersonPanel({ api, personId, refresh, readOnly }) {
  const { data: p, error } = useLoad(() => api.get(`cc/people/${personId}`), [personId])
  if (!p) return error ? null : <div class="loading">Cargando…</div>
  const props = p.defs.filter((d) => p.props[d.key])
  return (
    <div class="card">
      <div class="card-title" style="display:flex;justify-content:space-between;gap:10px">
        Historial del contacto
        <a class="small" href={`#/contactos/${personId}`}>Abrir ficha</a>
      </div>
      {props.length > 0 && <dl class="lead-facts" style="margin:0 0 14px">{props.map((d) => [<dt key={'t' + d.key}>{d.label}</dt>, <dd key={'d' + d.key}>{p.props[d.key]}</dd>])}</dl>}
      <History api={api} personId={personId} campaigns={p.campaigns} refresh={refresh} readOnly={readOnly} />
    </div>
  )
}

/* ---------- propiedades personalizadas ---------- */
function PropsDialog({ api, onClose }) {
  const { data, reload } = useLoad(() => api.get('cc/props'))
  const [edit, setEdit] = useState(null)
  const [busy, run] = useAction()
  const del = (p) => confirm(`¿Borrar «${p.label}»? Se borra ese dato de todos los contactos.`) && run(() => api.del(`cc/props/${p.key}`), 'Propiedad borrada').then(reload)
  return (
    <Modal title="Propiedades de los contactos" onClose={onClose}>
      <p class="small muted" style="margin-top:0">Teléfono, nombre y correo ya vienen en todos los contactos. Agrega aquí lo demás: edad, tipo de producto, saldo…</p>
      <ul class="cc-props">
        {(data?.items ?? []).map((p) => (
          <li key={p.key}>
            <div><b>{p.label}</b><div class="small muted">{PROP_TYPES[p.type]}{p.type === 'list' ? `: ${p.options.join(', ')}` : ''}</div></div>
            <span><button type="button" class="link" onClick={() => setEdit(p)}>Editar</button> <button type="button" class="link link-danger" disabled={busy} onClick={() => del(p)}>Borrar</button></span>
          </li>
        ))}
      </ul>
      <PropForm key={edit?.key || `new${data?.items.length}`} api={api} prop={edit} onCancel={edit ? () => setEdit(null) : null} onSaved={() => { setEdit(null); reload() }} />
    </Modal>
  )
}

function PropForm({ api, prop, onCancel, onSaved }) {
  const [label, setLabel] = useState(prop?.label || '')
  const [type, setType] = useState(prop?.type || 'text')
  const [opts, setOpts] = useState((prop?.options || []).join('\n'))
  const [busy, run] = useAction()
  const save = async (e) => {
    e.preventDefault()
    const b = { label, type, options: type === 'list' ? opts.split('\n').map((x) => x.trim()).filter(Boolean) : [] }
    if (await run(() => (prop ? api.put(`cc/props/${prop.key}`, b) : api.post('cc/props', b)), prop ? 'Propiedad guardada' : 'Propiedad creada')) onSaved()
  }
  return (
    <form onSubmit={save} class="cc-prop-form">
      <div class="cc-grid2">
        <Field label={prop ? 'Nombre' : 'Propiedad nueva'}><input value={label} required maxLength={60} placeholder="Tipo de producto" onInput={(e) => setLabel(e.target.value)} /></Field>
        <Field label="Tipo de dato"><select value={type} disabled={Boolean(prop)} onChange={(e) => setType(e.target.value)}>{Object.entries(PROP_TYPES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></Field>
      </div>
      {type === 'list' && <Field label="Opciones" hint="Una por línea."><textarea rows="4" value={opts} onInput={(e) => setOpts(e.target.value)} /></Field>}
      <div class="cc-modal-foot">
        {onCancel && <button type="button" class="b" onClick={onCancel}>Cancelar</button>}
        <button class="b b-primary" disabled={busy || !label.trim()}>{prop ? 'Guardar' : 'Agregar'}</button>
      </div>
    </form>
  )
}

/* ---------- API de contactos ---------- */
function ApiDialog({ api, onClose }) {
  const { data, reload } = useLoad(() => api.get('cc/api-keys'))
  const [name, setName] = useState('')
  const [key, setKey] = useState(null)
  const [busy, run] = useAction()
  const base = `${document.getElementById('root').dataset.chat}/v1/cc-api`
  const add = async (e) => {
    e.preventDefault()
    const r = await run(() => api.post('cc/api-keys', { name }))
    if (r) {
      setKey(r.key)
      setName('')
      reload()
    }
  }
  return (
    <Modal title="Mandar contactos por API" onClose={onClose} wide>
      <p class="small muted" style="margin-top:0">Otro sistema (CRM, formulario, sitio) puede agregar contactos a una campaña. Se aplica la misma regla de duplicados que al cargar una lista.</p>
      <pre class="cc-code">{`POST ${base}/campaigns/<id de la campaña>/contacts
Authorization: Bearer zkc_…
Content-Type: application/json

{ "contacts": [{ "telefono": "5512345678", "nombre": "Ana", "correo": "ana@correo.com" }] }`}</pre>
      <p class="small muted">Agrega cada propiedad con su clave (tipo_de_producto, edad…). Máximo 500 contactos por solicitud. <span class="mono">GET {base}/campaigns</span> devuelve los id de tus campañas.</p>
      {key && (
        <div class="alert alert-ok">
          <b>Copia la llave ahora: no se vuelve a mostrar.</b>
          <div class="cc-key"><span class="mono">{key}</span><button type="button" class="b b-outline b-sm" onClick={() => navigator.clipboard.writeText(key).then(() => toast('Llave copiada'))}><Icon name="copy" size={14} /> Copiar</button></div>
        </div>
      )}
      <ul class="cc-props">
        {(data?.items ?? []).map((k) => (
          <li key={k.id}>
            <div><b>{k.name}</b> <span class="mono small muted">…{k.last4}</span><div class="small muted">{k.last_used_at ? `Último uso ${date(k.last_used_at)}` : 'Sin usar'}</div></div>
            <button type="button" class="link link-danger" disabled={busy} onClick={() => confirm(`¿Borrar la llave «${k.name}»? El sistema que la usa dejará de mandar contactos.`) && run(() => api.del(`cc/api-keys/${k.id}`), 'Llave borrada').then(reload)}>Borrar</button>
          </li>
        ))}
      </ul>
      <form class="cc-row-form" onSubmit={add}>
        <input value={name} maxLength={60} placeholder="Nombre de la llave (p. ej. CRM)" aria-label="Nombre de la llave" onInput={(e) => setName(e.target.value)} />
        <button class="b b-primary" disabled={busy || !name.trim()}>Crear llave</button>
      </form>
    </Modal>
  )
}
