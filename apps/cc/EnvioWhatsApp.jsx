/* Envío masivo de plantilla de WhatsApp: enviar ahora o programar, y el avance de cada envío. Corre en el servidor */
import { useEffect, useState } from 'preact/hooks'
import { num } from '../shared/api.js'
import { Field, useAction, useLoad } from '../portal/sections/common.jsx'

const STATUS = { scheduled: ['Programado', 'st-info'], running: ['Enviando', 'st-ok'], paused: ['En pausa', 'st-warn'], done: ['Terminado', 'st-off'], canceled: ['Cancelado', 'st-off'] }
const LIVE = ['scheduled', 'running', 'paused']
const POLL_MS = 5_000
const when = (t, tz) => new Date(t).toLocaleString('es-MX', { dateStyle: 'medium', timeStyle: 'short', timeZone: tz })

export function WaSendCard({ api, c, lists, dirty, ro, ready, onChange }) {
  const { data, error, reload } = useLoad(() => api.get(`cc/campaigns/${c.id}/wa-sends`), [c.id])
  const [list, setList] = useState('')
  const [later, setLater] = useState(false)
  const [at, setAt] = useState('')
  const [busy, run] = useAction()
  const items = data?.items ?? []
  const running = items.some((s) => s.status === 'running' || (s.status === 'scheduled' && s.start_at < Date.now() + 60_000))
  // Mientras algo se envía se refresca seguido; con uno programado, cada minuto
  const every = running ? POLL_MS : items.some((s) => s.status === 'scheduled') ? 60_000 : 0
  useEffect(() => {
    if (!every) return
    const t = setInterval(reload, every)
    return () => clearInterval(t)
  }, [every, c.id])
  // Al avanzar o terminar cambian los pendientes de las listas
  const done = items.map((s) => `${s.id}${s.status}`).join()
  useEffect(() => {
    if (data) onChange()
  }, [done])

  const act = (s, action, ok) => run(() => api.post(`cc/wa-sends/${s.id}/action`, { action }), ok).then(reload)
  const create = async (e) => {
    e.preventDefault()
    const target = list ? `la lista «${lists.items.find((l) => l.id === list)?.name}»` : 'todas las listas'
    if (!confirm(later ? `Se programará el envío a los contactos que estén pendientes en ${target} a esa hora. ¿Continuar?` : `Se enviará la plantilla a los contactos pendientes de ${target}. ¿Continuar?`)) return
    const r = await run(() => api.post(`cc/campaigns/${c.id}/wa-sends`, { list_id: list || null, start: later ? { at, tz: data.tz } : null }), later ? 'Envío programado' : 'Envío iniciado. Ya puedes cerrar esta página.')
    if (r) {
      setLater(false)
      setAt('')
      reload()
    }
  }
  const block = c.status !== 'active' ? 'Activa la campaña para enviar.' : dirty ? 'Guarda los cambios de la campaña para enviar.' : null
  return (
    <div class="cc-wa">
      {ready && !ro && (
        <form onSubmit={create}>
          <div class="cc-grid2">
            <Field label="A quién">
              <select value={list} onChange={(e) => setList(e.target.value)}>
                <option value="">Pendientes de todas las listas</option>
                {(lists?.items ?? []).map((l) => <option key={l.id} value={l.id}>{l.name} · {num(l.pending)} pendientes</option>)}
              </select>
            </Field>
            <Field label="Cuándo">
              <select value={later ? '1' : ''} onChange={(e) => setLater(Boolean(e.target.value))}>
                <option value="">Ahora</option>
                <option value="1">Programar fecha y hora</option>
              </select>
            </Field>
            {later && <Field label="Fecha y hora *" hint={`Hora de ${data?.tz?.replace(/_/g, ' ') ?? 'la campaña'}`}><input type="datetime-local" required value={at} onInput={(e) => setAt(e.target.value)} /></Field>}
          </div>
          <button class="b b-primary b-sm" disabled={busy || !data || Boolean(block)}>{later ? 'Programar envío' : 'Enviar a pendientes'}</button>
          {block && <span class="small muted" style="margin-left:10px">{block}</span>}
        </form>
      )}
      {error && <div class="alert alert-warn small" style="margin-top:12px">No se pudo leer el avance: {error}</div>}
      {data && !data.background && items.some((s) => LIVE.includes(s.status)) && <div class="alert alert-warn small" style="margin-top:12px">La cola de envíos no está activa en el servidor: los mensajes salen más lento. Avisa a Zentekia.</div>}
      {items.map((s) => <Send key={s.id} s={s} ro={ro} busy={busy} act={act} />)}
    </div>
  )
}

function Send({ s, ro, busy, act }) {
  const [label, cls] = STATUS[s.status]
  const ready = s.total - s.pending
  const pct = s.total ? Math.floor((ready / s.total) * 100) : 0
  const facts = [
    [s.sent, 'enviados'], [s.delivered, 'entregados'], [s.read, 'leídos'], [s.failed, 'rechazados'], [s.undelivered, 'no entregados'], [s.unconfirmed, 'sin confirmar'], [s.skipped, 'omitidos'],
  ].filter(([n], i) => n || i === 0)
  return (
    <div class="cc-wa-send">
      <div class="cc-wa-head">
        <span><b>{s.template}</b> <span class="small muted">· {s.list ?? 'Todas las listas'}</span></span>
        <span class={'cc-pill ' + cls}>{label}</span>
      </div>
      <div class="small muted">
        {s.status === 'scheduled' || (!s.started_at && s.status === 'paused') ? `Sale el ${when(s.start_at, s.tz)}` : s.started_at ? `Empezó el ${when(s.started_at, s.tz)}` : `Era para el ${when(s.start_at, s.tz)}`}
        {s.finished_at && s.started_at ? ` · Terminó el ${when(s.finished_at, s.tz)}` : ''}{s.by ? ` · ${s.by}` : ''}
      </div>
      {s.reason && <div class="alert alert-warn small" style="margin-top:8px">{s.reason}</div>}
      {s.started_at && (s.total === 0 ? <p class="small muted" style="margin:8px 0 0">No había contactos pendientes.</p> : (
        <>
          <div class="bar" style="margin-top:8px" role="progressbar" aria-label="Avance del envío" aria-valuemin="0" aria-valuemax="100" aria-valuenow={pct}><div style={`width:${pct}%`} /></div>
          <div class="cc-wa-facts small"><b>{num(ready)} de {num(s.total)}</b>{facts.map(([n, t]) => <span key={t}>{num(n)} {t}</span>)}</div>
        </>
      ))}
      {s.errors.length > 0 && <ul class="cc-wa-errors small muted">{s.errors.map((e) => <li key={e.error}>{num(e.n)} · {e.error}</li>)}</ul>}
      {s.skipped > 0 && <p class="small muted" style="margin:6px 0 0">Omitidos: están en la lista de exclusión, tienen el teléfono repetido o ya se habían atendido.</p>}
      {s.unconfirmed > 0 && <p class="small muted" style="margin:6px 0 0">Sin confirmar: se cortó la conexión al enviar. No se repiten para no mandar el mensaje dos veces.</p>}
      {!ro && (
        <div class="cc-wa-actions">
          {s.status === 'scheduled' && <button type="button" class="b b-outline b-sm" disabled={busy} onClick={() => confirm('¿Enviar ahora en lugar de esperar la hora programada?') && act(s, 'now', 'Envío iniciado')}>Enviar ahora</button>}
          {(s.status === 'running' || s.status === 'scheduled') && <button type="button" class="b b-outline b-sm" disabled={busy} onClick={() => act(s, 'pause', 'Envío en pausa')}>Pausar</button>}
          {s.status === 'paused' && <button type="button" class="b b-primary b-sm" disabled={busy} onClick={() => act(s, 'resume', 'Envío reanudado')}>Reanudar</button>}
          {(s.status === 'done' || s.status === 'paused') && s.failed > 0 && <button type="button" class="b b-outline b-sm" disabled={busy} onClick={() => confirm(`¿Volver a enviar a los ${num(s.failed)} rechazados?`) && act(s, 'retry', 'Reintentando')}>Reintentar rechazados</button>}
          {LIVE.includes(s.status) && <button type="button" class="link link-danger" disabled={busy} onClick={() => confirm('¿Cancelar el envío? A quienes faltan no se les manda; siguen pendientes en su lista.') && act(s, 'cancel', 'Envío cancelado')}>Cancelar</button>}
        </div>
      )}
    </div>
  )
}
