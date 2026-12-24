/*
  Historial de llamadas y grabaciones.
    - Llamadas: el asesor ve las suyas; con «Ver y escuchar llamadas de todos», las de todo el Contact Center y sus filtros.
    - Recording: reproductor de una grabación (la liga se pide al darle «Escuchar»: es temporal y queda registrada).
    - ContactCalls: llamadas anteriores con el contacto que se está atendiendo.
  Descargar, borrar, ver quién escuchó y cambiar la conservación: solo administradores.
*/
import { render } from 'preact'
import { useEffect, useState } from 'preact/hooks'
import { date } from '../shared/api.js'
import { toast } from '../shared/toast.jsx'
import { Field, Loading, PageHead, useAction, useLoad } from '../portal/sections/common.jsx'
import { Icon } from '../portal/sections/icons.jsx'
import { IvrData, Modal, can, clock, dayStart, isoDay } from './lib.jsx'

const DAY = 86_400_000
const PRESETS = { today: 'Hoy', yesterday: 'Ayer', d7: 'Últimos 7 días', d30: 'Últimos 30 días', all: 'Todas', custom: 'Personalizado' }
const ACTION = { listen: 'Escuchó', download: 'Descargó', delete: 'Borró' }

function range(preset, from, to) {
  const today = dayStart(isoDay(Date.now()))
  // El día siguiente se calcula por fecha (no +24 h) para no fallar en cambios de horario
  const after = (d) => dayStart(isoDay(dayStart(d) + 36 * 3600_000))
  if (preset === 'today') return { from: today }
  if (preset === 'yesterday') return { from: dayStart(isoDay(today - DAY / 2)), to: today }
  if (preset === 'd7') return { from: today - 6 * DAY }
  if (preset === 'd30') return { from: today - 29 * DAY }
  if (preset === 'custom') return { from: from ? dayStart(from) : null, to: to ? after(to) : null }
  return {}
}

export default function Llamadas({ api, me, readOnly }) {
  const all = can(me, 'recordings.listen')
  const [f, setF] = useState({ preset: 'd7', from: isoDay(Date.now() - 6 * DAY), to: isoDay(Date.now()), agent: '', campaign: '', dir: '', rec: false })
  const [phone, setPhone] = useState('')
  const [q, setQ] = useState('')
  const [d, setD] = useState(null)
  const [error, setError] = useState(null)
  const [days, setDays] = useState(false)
  const [busy, run] = useAction()
  const set = (patch) => setF((x) => ({ ...x, ...patch }))
  const url = (before) => {
    const p = new URLSearchParams()
    const add = (k, v) => v && p.set(k, v)
    const r = range(f.preset, f.from, f.to)
    add('from', r.from)
    add('to', r.to)
    add('agent', f.agent)
    add('campaign', f.campaign)
    add('dir', f.dir)
    add('phone', q)
    add('rec', f.rec && '1')
    add('before', before)
    return `cc/call-log?${p}`
  }
  // El teléfono se busca al dejar de escribir
  useEffect(() => {
    const t = setTimeout(() => setQ(phone.replace(/\D/g, '')), 400)
    return () => clearTimeout(t)
  }, [phone])
  const key = url()
  const load = () => {
    let on = true
    api
      .get(key)
      .then((r) => on && (setD(r), setError(null)))
      .catch((e) => on && setError(e.message))
    return () => (on = false)
  }
  useEffect(load, [key])
  const more = async () => {
    const r = await run(() => api.get(url(d.next)))
    if (r) setD((x) => ({ ...r, items: [...x.items, ...r.items] }))
  }
  const manage = Boolean(d?.can_manage) && !readOnly
  return (
    <>
      <PageHead title={all ? 'Historial de llamadas' : 'Mis llamadas'} sub={all ? 'Entrantes y salientes de todo el Contact Center, con su grabación.' : 'Las llamadas que atendiste y las que hiciste, con su grabación.'}>
        {manage && <button type="button" class="b b-outline b-sm" onClick={() => setDays(true)}><Icon name="clock" size={14} /> Conservación</button>}
      </PageHead>
      <div class="card cc-filters">
        <Field label="Periodo"><select value={f.preset} onChange={(e) => set({ preset: e.target.value })}>{Object.entries(PRESETS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></Field>
        {f.preset === 'custom' && (
          <>
            <Field label="Desde"><input type="date" value={f.from} max={f.to || undefined} onInput={(e) => set({ from: e.target.value })} /></Field>
            <Field label="Hasta"><input type="date" value={f.to} min={f.from || undefined} onInput={(e) => set({ to: e.target.value })} /></Field>
          </>
        )}
        {all && <Field label="Asesor"><select value={f.agent} onChange={(e) => set({ agent: e.target.value })}><option value="">Todos</option>{(d?.agents ?? []).map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}</select></Field>}
        <Field label="Campaña"><select value={f.campaign} onChange={(e) => set({ campaign: e.target.value })}><option value="">Todas</option>{me.campaigns.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}</select></Field>
        <Field label="Tipo"><select value={f.dir} onChange={(e) => set({ dir: e.target.value })}><option value="">Entrantes y salientes</option><option value="in">Entrantes</option><option value="out">Salientes</option></select></Field>
        <Field label="Teléfono"><input type="search" inputMode="tel" value={phone} maxLength={20} placeholder="Número o parte" onInput={(e) => setPhone(e.target.value)} /></Field>
        <label class="check small cc-only-rec"><input type="checkbox" checked={f.rec} onChange={(e) => set({ rec: e.target.checked })} /> Solo con grabación</label>
      </div>
      <div class="card">
        {!d ? (
          <Loading error={error} />
        ) : (
          <>
            {error && <div class="alert alert-danger small">{error}</div>}
            {d.items.length === 0 ? <p class="small muted" style="margin:0">No hay llamadas con esos filtros.</p> : <CallTable api={api} items={d.items} showAgent={all} manage={manage} readOnly={readOnly} reload={load} />}
            {d.next && <div style="margin-top:12px;text-align:center"><button type="button" class="b b-outline b-sm" disabled={busy} onClick={more}>Ver más</button></div>}
          </>
        )}
      </div>
      {days && <Retention api={api} onClose={() => setDays(false)} />}
    </>
  )
}

function CallTable({ api, items, showAgent, manage, readOnly, reload }) {
  return (
    <div class="tbl-wrap">
      <table class="tbl">
        <thead><tr><th>Fecha</th><th>Contacto</th>{showAgent && <th>Asesor</th>}<th>Campaña</th><th>Resultado</th><th>Duración</th><th>Grabación</th></tr></thead>
        <tbody>
          {items.map((c) => (
            <tr key={c.id}>
              <td class="small">{date(c.created_at)}<div class="muted">{c.direction === 'in' ? '↙ Entrante' : '↗ Saliente'}</div></td>
              <td>{c.contact_name || (c.to === 'privado' ? 'Número privado' : 'Sin nombre')}{c.to !== 'privado' && <div class="small muted mono">{c.to}</div>}</td>
              {showAgent && <td class="small">{c.agent || '—'}</td>}
              <td class="small">{c.campaign || '—'}{c.line && <div class="muted mono">{c.line}</div>}</td>
              <td class="small">{c.result || c.label}<CallExtra c={c} /></td>
              <td class="small mono">{c.talk_ms == null ? '—' : clock(c.talk_ms)}</td>
              <td>{c.recordings.length ? c.recordings.map((r) => <Recording key={r.id} api={api} rec={r} manage={manage} readOnly={readOnly} onDeleted={reload} />) : <span class="small muted">—</span>}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

/** Lo que pasó antes de hablar con alguien: código de la red si no entró, datos del IVR, buzón y WhatsApp por llamada perdida */
function CallExtra({ c }) {
  return (
    <>
      {c.sip && <div class="muted"><span class="mono">SIP {c.sip.code}</span>{c.sip.label && ` · ${c.sip.label}`}</div>}
      {c.voicemail && <div class="muted">{c.voicemail === 'message' ? 'Dejó mensaje de voz' : 'Pidió que le devuelvan la llamada'}</div>}
      {c.missed_wa && <div class={c.missed_wa === 'sent' ? 'muted' : 'cc-bad'}>{c.missed_wa === 'sent' ? 'Se le escribió por WhatsApp' : `No salió el WhatsApp: ${c.missed_wa}`}</div>}
      {c.ivr_data?.length > 0 && <details><summary>Datos del IVR</summary><IvrData title="" items={c.ivr_data} /></details>}
    </>
  )
}

/** rec: { id, duration_sec, deleted, expired, can_listen } (como la manda cc/call-log) */
export function Recording({ api, rec, manage, readOnly, onDeleted }) {
  const [src, setSrc] = useState(null)
  const [busy, run] = useAction()
  if (rec.deleted) return <span class="small muted">{rec.expired ? 'Venció su plazo' : 'Borrada'}</span>
  if (!rec.can_listen) return <span class="small muted" title="Solo la escucha quien atendió la llamada, su supervisor o un administrador">Grabada</span>
  if (readOnly) return <span class="small muted">Grabada</span>
  const link = (download) => run(() => api.post(`cc/recordings/${rec.id}/link`, { download }))
  const listen = async () => {
    const r = await link(false)
    if (r) setSrc(`${api.base}/${r.path}`)
  }
  const save = async () => {
    const r = await link(true)
    if (!r) return
    const a = document.createElement('a')
    a.href = `${api.base}/${r.path}`
    a.download = ''
    a.click()
  }
  const del = async () => {
    if (!confirm('¿Borrar esta grabación? No se puede recuperar.')) return
    if (await run(() => api.del(`cc/recordings/${rec.id}`), 'Grabación borrada')) onDeleted?.()
  }
  return (
    <div class="cc-rec">
      {src ? (
        <audio
          controls
          autoPlay
          controlsList="nodownload"
          src={src}
          onPlay={(e) => document.querySelectorAll('.cc-rec audio').forEach((a) => a !== e.currentTarget && a.pause())}
          onError={() => {
            setSrc(null)
            toast('No se pudo cargar el audio. Vuelve a darle «Escuchar».')
          }}
        />
      ) : (
        <button type="button" class="b b-outline b-sm" disabled={busy} onClick={listen}><Icon name="play" size={12} /> Escuchar{rec.duration_sec != null ? ` · ${clock(rec.duration_sec * 1000)}` : ''}</button>
      )}
      {manage && (
        <span class="cc-rec-acts small">
          <button type="button" class="link" disabled={busy} onClick={save}>Descargar</button>
          <button type="button" class="link" onClick={() => openAccess(api, rec.id)}>Quién escuchó</button>
          <button type="button" class="link link-danger" disabled={busy} onClick={del}>Borrar</button>
        </span>
      )}
    </div>
  )
}

/** Se monta en <body>: dentro de una tarjeta el fondo de la ventana quedaría encerrado en ella */
function openAccess(api, id) {
  const box = document.body.appendChild(document.createElement('div'))
  const close = () => {
    render(null, box)
    box.remove()
  }
  render(<Access api={api} id={id} onClose={close} />, box)
}

function Access({ api, id, onClose }) {
  const { data, error } = useLoad(() => api.get(`cc/recordings/${id}/access`), [id])
  return (
    <Modal title="Quién escuchó esta grabación" onClose={onClose}>
      {!data ? (
        <Loading error={error} />
      ) : data.items.length === 0 ? (
        <p class="small muted">Nadie la ha escuchado.</p>
      ) : (
        <table class="tbl">
          <thead><tr><th>Persona</th><th>Acción</th><th>Fecha</th></tr></thead>
          <tbody>{data.items.map((a, i) => <tr key={i}><td>{a.user}</td><td class="small">{ACTION[a.action] || a.action}</td><td class="small">{date(a.created_at)}</td></tr>)}</tbody>
        </table>
      )}
    </Modal>
  )
}

function Retention({ api, onClose }) {
  const { data, error } = useLoad(() => api.get('cc/recordings/settings'))
  const [days, setDays] = useState(null)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState(null)
  const value = days ?? data?.days ?? ''
  const save = async (e, ok = false) => {
    e?.preventDefault()
    setBusy(true)
    setMsg(null)
    try {
      await api.put('cc/recordings/settings', { days: Number(value), confirm: ok })
      toast('Plazo guardado')
      onClose()
    } catch (err) {
      if (err.code === 'confirm') {
        if (confirm(`${err.message} ¿Continuar?`)) return save(null, true)
      } else setMsg(err.message)
    } finally {
      setBusy(false)
    }
  }
  return (
    <Modal title="Conservación de grabaciones" onClose={onClose}>
      {!data ? (
        <Loading error={error} />
      ) : (
        <form onSubmit={save}>
          <Field label="Días que se guarda cada grabación" hint="Al cumplirse, el audio se borra solo y no se puede recuperar. La llamada sigue en el historial."><input type="number" min="1" max="3650" required value={value} onInput={(e) => setDays(e.target.value)} /></Field>
          {!data.stored && <div class="alert alert-warn small">Los audios se están guardando en Twilio, que cobra por almacenarlos. Falta activar R2 en Cloudflare; ver TELEFONIA.md.</div>}
          {msg && <div class="alert alert-danger small">{msg}</div>}
          <p class="small muted">Qué campañas se graban se elige en cada campaña, pestaña «Marcador», casilla «Grabar llamadas».</p>
          <div class="cc-modal-foot">
            <button type="button" class="b" onClick={onClose}>Cancelar</button>
            <button class="b b-primary" disabled={busy || !value}>Guardar</button>
          </div>
        </form>
      )}
    </Modal>
  )
}

/** Llamadas anteriores con el contacto. refresh: cambia cuando termina una llamada, para volver a leer */
export function ContactCalls({ api, contactId, refresh, readOnly }) {
  const { data, reload } = useLoad(() => api.get(`cc/call-log/contact/${contactId}`), [contactId, refresh])
  if (!data?.items.length) return null
  return (
    <div class="card">
      <div class="card-title">Llamadas con este contacto</div>
      <ul class="cc-hist">
        {data.items.map((c) => (
          <li key={c.id}>
            <div class="small">
              <b>{date(c.created_at)}</b> · {c.direction === 'in' ? 'Entrante' : 'Saliente'}{c.talk_ms != null ? ` · ${clock(c.talk_ms)}` : ''}
              <div class="muted">{[c.agent, c.result || c.label].filter(Boolean).join(' · ')}</div>
            </div>
            {c.recordings.map((r) => <Recording key={r.id} api={api} rec={r} manage={data.can_manage && !readOnly} readOnly={readOnly} onDeleted={reload} />)}
          </li>
        ))}
      </ul>
    </div>
  )
}
