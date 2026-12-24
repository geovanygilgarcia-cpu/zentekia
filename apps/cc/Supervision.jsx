/*
  Supervisión en tiempo real: KPIs de hoy, agentes con su estado, tiempo en estado y lo que atiende cada quien
  (cliente, canal, campaña y desde cuándo), ocupación en vivo, colas, alertas y acciones (forzar estado, mensaje
  al agente, susurro e intervención desde la bandeja). Filtro por proyecto o campaña. Se actualiza cada 5 s.
  Pestaña «Pausas y alertas»: motivos de pausa propios, tiempo máximo por estado y umbrales de las alertas.
  Marcador y llamadas (v15): por campaña, ritmo, contestación, abandono contra la meta y llamadas en curso con
  escuchar / susurrar / intervenir (con Twilio se oyen en el softphone del supervisor; sin Twilio es simulado).
*/
import { useEffect, useState } from 'preact/hooks'
import { serverNow } from '../shared/api.js'
import { Field, PageHead, useAction } from '../portal/sections/common.jsx'
import { InboxConfig } from '../portal/sections/Bandeja.jsx'
import { Icon } from '../portal/sections/icons.jsx'
import { ago } from './Agenda.jsx'
import { Kpi, Modal, can, clock, pct, stateCls, useTick } from './lib.jsx'
import { toast } from '../shared/toast.jsx'

export default function Supervision({ api, me, sp, boot, chat, reloadBoot, readOnly }) {
  const [tab, setTab] = useState('live')
  return (
    <>
      <PageHead title="Supervisión" sub={'Equipo en vivo, colas y alertas.' + (chat ? ' Para escuchar o intervenir un chat, ábrelo en la Bandeja.' : '')}>
        <a class="b b-outline" href="#/supervision/tv"><Icon name="play" size={14} /> Modo TV</a>
      </PageHead>
      <div class="tabs" role="tablist">
        <button role="tab" aria-selected={tab === 'live'} class={tab === 'live' ? 'on' : ''} onClick={() => setTab('live')}>En vivo</button>
        <button role="tab" aria-selected={tab === 'pauses'} class={tab === 'pauses' ? 'on' : ''} onClick={() => setTab('pauses')}>Pausas y alertas</button>
        <button role="tab" aria-selected={tab === 'config'} class={tab === 'config' ? 'on' : ''} onClick={() => setTab('config')}>Colas, equipo y respuestas</button>
      </div>
      {tab === 'live' && <Live api={api} me={me} sp={sp} chat={chat} readOnly={readOnly} />}
      {tab === 'pauses' && <PauseSettings api={api} me={me} readOnly={readOnly} />}
      {tab === 'config' && <InboxConfig api={api} boot={boot} reloadBoot={reloadBoot} readOnly={readOnly} />}
    </>
  )
}

/** Llamadas agendadas a las que nadie les ha marcado */
function Overdue({ items }) {
  if (!items?.length) return null
  return (
    <div class="card">
      <div class="card-title" style="display:flex;justify-content:space-between;gap:10px">Agendas vencidas · {items.length}<a class="small" href="#/agenda">Ver agenda</a></div>
      <ul class="cc-calls">
        {items.slice(0, 8).map((a) => (
          <li key={a.id}><b>{a.person.name || a.person.phone}</b><span class="small muted">{a.campaign} · {a.user || 'Cola de la campaña'}</span><span class="cc-bad" style="margin-left:auto">{ago(serverNow() - a.due_at)} tarde</span></li>
        ))}
      </ul>
    </div>
  )
}

function Live({ api, me, sp, chat, readOnly }) {
  const [camp, setCamp] = useState('')
  const [proj, setProj] = useState('')
  const [d, setD] = useState(null)
  const [err, setErr] = useState(null)
  const [msgTo, setMsgTo] = useState(null)
  const [busy, run] = useAction()
  useTick(1000)
  const load = () =>
    api
      .get(`cc/live${camp ? `?campaign=${camp}` : proj ? `?project=${proj}` : ''}`)
      .then((x) => {
        setD(x)
        setErr(null)
      })
      .catch((e) => setErr(e.message))
  useEffect(() => {
    load()
    const t = setInterval(load, 5000)
    return () => clearInterval(t)
  }, [camp, proj])
  const act = can(me, 'supervision.act') && !readOnly
  const force = (u, state) => run(() => api.post(`cc/agents/${u.id}/state`, { state }), `Estado de ${u.name} cambiado`).then(load)
  if (!d) return err ? <div class="alert alert-danger">{err}</div> : <div class="loading">Cargando…</div>
  const k = d.kpis
  const slTone = k.service_level == null ? null : k.service_level >= d.goals.sl_pct ? 'ok' : 'bad'
  return (
    <div class="cc-live">
      <div class="cc-toolbar">
        {(me.projects || []).length > 0 && (
          <label class="cc-inline">
            Proyecto
            <select value={proj} onChange={(e) => { setProj(e.target.value); setCamp('') }}>
              <option value="">Todos</option>
              {me.projects.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
            </select>
          </label>
        )}
        <label class="cc-inline">
          Campaña
          <select value={camp} onChange={(e) => setCamp(e.target.value)}>
            <option value="">Todas</option>
            {me.campaigns.filter((c) => c.status !== 'archived' && (!proj || c.project_id === proj)).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </label>
        <span class="small muted">Actualizado {new Date(d.at).toLocaleTimeString('es-MX')}</span>
      </div>
      <div class="kpis cc-kpis">
        <Kpi label="En cola" value={k.waiting} tone={k.waiting > 0 && !k.available ? 'bad' : null} sub={`${k.available} disponibles`} />
        <Kpi label="Nivel de servicio" value={pct(k.service_level)} tone={slTone} sub={`meta ${d.goals.sl_pct}% en ${d.goals.sl_sec} s`} />
        <Kpi label="TMO" value={clock(k.aht_ms)} sub="tiempo medio de atención" />
        <Kpi label="ASA" value={clock(k.asa_ms)} sub="espera hasta atender" />
        <Kpi label="Abandono" value={pct(k.abandon_rate)} tone={k.abandon_rate > 5 ? 'bad' : null} sub={`${k.abandoned} de ${k.offered} hoy`} />
        <Kpi label="Ocupación en vivo" value={pct(k.occupancy)} sub={k.capacity ? `${k.in_service} de ${k.capacity} espacios` : 'nadie disponible'} />
        <Kpi label="Agentes en línea" value={k.online} sub={`${k.answered} atendidas hoy`} />
      </div>
      <div class="cc-summary" aria-label="Resumen del equipo">
        <span class="cc-pill st-ok">{d.summary.available} disponibles</span>
        <span class="cc-pill st-busy">{d.summary.busy} atendiendo</span>
        <span class="cc-pill st-wrap">{d.summary.wrap} en postllamada</span>
        <span class="cc-pill st-warn">{d.summary.paused} en pausa</span>
        <span class="cc-pill st-off">{d.summary.offline} desconectados</span>
      </div>

      <div class="cols" style="margin-top:18px">
        <div class="col-main">
          <div class="card">
            <div class="card-title">Agentes</div>
            <div class="tbl-wrap">
              <table class="tbl">
                <thead><tr><th>Agente</th><th>Estado</th><th>Tiempo</th><th>Qué atiende</th><th>Carga</th>{act && <th>Acciones</th>}</tr></thead>
                <tbody>
                  {d.agents.map((u) => {
                    const inState = u.state === 'offline' || !u.since ? null : serverNow() - u.since
                    const over = inState != null && u.limit_min && inState > u.limit_min * 60_000
                    return (
                    <tr key={u.id}>
                      <td><b>{u.name}</b><div class="small muted mono">{u.email}</div></td>
                      <td><span class={'cc-pill ' + (u.busy ? 'st-busy' : stateCls(u.state))}>{u.busy ? 'Atendiendo' : u.state_label}</span></td>
                      <td class={'mono' + (over ? ' cc-bad' : '')} title={u.limit_min ? `Máximo ${u.limit_min} min` : undefined}>{inState == null ? '—' : clock(inState)}</td>
                      <td class="small">
                        {u.conversations.length === 0 ? (u.state === 'available' ? 'Libre · todos los canales' : '—') : (
                          <ul class="cc-convs">
                            {u.conversations.map((c) => (
                              <li key={c.id}><b>{c.customer}</b><span>{c.channel}</span>{c.campaign && <span>{c.campaign}</span>}{c.since && <span class="mono">{clock(serverNow() - c.since)}</span>}</li>
                            ))}
                          </ul>
                        )}
                      </td>
                      <td class="small">{u.load} de {u.max_chats}</td>
                      {act && (
                        <td class="nowrap">
                          <select class="cc-mini" aria-label={`Forzar estado de ${u.name}`} value="" disabled={busy} onChange={(e) => e.target.value && force(u, e.target.value)}>
                            <option value="">Forzar estado…</option>
                            {me.states.filter((s) => s.id !== u.state).map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
                          </select>
                          <button type="button" class="link" style="margin-left:8px" onClick={() => setMsgTo(u)}>Mensaje</button>
                        </td>
                      )}
                    </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
            <p class="small muted" style="margin-bottom:0">{chat && 'Chats: escucha, susurra o interviene desde la Bandeja (pestaña «Todas abiertas»). '}Llamadas: abajo, en «Marcador y llamadas».</p>
          </div>
          <Overdue items={d.agenda_overdue} />
          {d.dialer?.campaigns?.length > 0 && <DialerPanel api={api} me={me} sp={sp} dl={d.dialer} act={act} reload={load} readOnly={readOnly} />}
        </div>
        <div class="col-side">
          <div class="card">
            <div class="card-title">Colas</div>
            {d.queues.length === 0 ? (
              <p class="small muted">Nadie espera.</p>
            ) : (
              <table class="tbl">
                <thead><tr><th>Cola</th><th>Espera</th><th>Máx.</th></tr></thead>
                <tbody>
                  {d.queues.map((q) => (
                    <tr key={q.id || 'g'}>
                      <td>{q.name}</td>
                      <td>{q.waiting}</td>
                      <td class={'mono' + (q.max_wait_ms > d.goals.sl_sec * 1000 ? ' cc-bad' : '')}>{q.waiting ? clock(q.max_wait_ms + (serverNow() - d.at)) : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
          <div class="card">
            <div class="card-title">Alertas</div>
            {d.alerts.length === 0 ? <p class="small muted">Todo en orden.</p> : d.alerts.map((a, i) => <div key={i} class={'alert small ' + (a.level === 'danger' ? 'alert-danger' : 'alert-warn')} style="margin-top:8px">{a.text}</div>)}
          </div>
        </div>
      </div>
      {msgTo && <MessageDialog api={api} u={msgTo} onClose={() => setMsgTo(null)} />}
    </div>
  )
}

function MessageDialog({ api, u, onClose }) {
  const [text, setText] = useState('')
  const [busy, run] = useAction()
  const send = async (e) => {
    e.preventDefault()
    const r = await run(() => api.post(`cc/agents/${u.id}/message`, { text }))
    if (r) {
      onClose()
      if (!r.delivered) alert(`${u.name} no tiene la Bandeja abierta: no recibió el mensaje.`)
    }
  }
  return (
    <Modal title={`Mensaje a ${u.name}`} onClose={onClose}>
      <form onSubmit={send}>
        <Field label="Mensaje" hint="Le aparece como aviso en su pantalla. No lo ve el cliente."><textarea rows="3" maxLength={500} required autoFocus value={text} onInput={(e) => setText(e.target.value)} /></Field>
        <div class="cc-modal-foot">
          <button type="button" class="b" onClick={onClose}>Cancelar</button>
          <button class="b b-primary" disabled={busy || !text.trim()}>Enviar</button>
        </div>
      </form>
    </Modal>
  )
}

/** Motivos de pausa propios, tiempo máximo por estado y umbrales de alerta del Contact Center */
function PauseSettings({ api, me, readOnly }) {
  const [d, setD] = useState(null)
  const [err, setErr] = useState(null)
  const [pauses, setPauses] = useState([])
  const [limits, setLimits] = useState({})
  const [alerts, setAlerts] = useState({})
  const [busy, run] = useAction()
  const load = () =>
    api
      .get('cc/supervision/settings')
      .then((x) => {
        setD(x)
        setPauses(x.pauses)
        setLimits(x.limits)
        setAlerts(x.alerts)
      })
      .catch((e) => setErr(e.message))
  useEffect(() => {
    load()
  }, [])
  if (!d) return err ? <div class="alert alert-danger">{err}</div> : <div class="loading">Cargando…</div>
  const ro = readOnly || !can(me, 'supervision.act')
  const num = (v) => (v === '' || v == null ? null : Number(v))
  const save = async () => {
    const r = await run(() => api.put('cc/supervision/settings', { pauses: pauses.filter((x) => x.label.trim()), limits, alerts }), 'Pausas y alertas guardadas')
    if (r) {
      load()
      window.dispatchEvent(new Event('zk:me'))
    }
  }
  // Estados de siempre (sin disponible/desconectado) + los motivos propios tal como están en pantalla
  const builtIn = d.states.filter((x) => !x.custom)
  const limitRows = [...builtIn, ...pauses.filter((x) => x.id && x.label.trim())]
  const defLimit = (id) => (id === 'break' || id === 'lunch' || id === 'away' ? `${d.break_alert_min} (general)` : 'Sin alerta')
  return (
    <div class="cols">
      <div class="col-main">
        <div class="card">
          <div class="card-title">Motivos de pausa propios</div>
          <p class="small muted" style="margin-top:0">Además de Descanso, Comida, Capacitación, Reunión y Ausente. Los asesores los ven en su selector de estado y salen como columna en los reportes.</p>
          {pauses.map((x, i) => (
            <div key={x.id || `n${i}`} class="cc-pause-row">
              <input value={x.label} maxLength={40} disabled={ro} placeholder="p. ej. Baño, Coaching, Falla técnica" aria-label="Nombre del motivo" onInput={(e) => setPauses(pauses.map((y, j) => (j === i ? { ...y, label: e.target.value } : y)))} />
              <input type="number" min="0" max="480" disabled={ro || !x.id} placeholder={x.id ? 'Sin alerta' : 'Guarda primero'} aria-label="Minutos máximos" value={x.id ? limits[x.id] ?? '' : ''} onInput={(e) => setLimits({ ...limits, [x.id]: num(e.target.value) ?? 0 })} />
              {!ro && <button type="button" class="link link-danger" onClick={() => setPauses(pauses.filter((_, j) => j !== i))}>Quitar</button>}
            </div>
          ))}
          {!ro && pauses.length < 12 && <button type="button" class="b b-outline b-sm" onClick={() => setPauses([...pauses, { label: '' }])}>Agregar motivo</button>}
        </div>
        <div class="card">
          <div class="card-title">Tiempo máximo por estado (min)</div>
          <p class="small muted" style="margin-top:0">Si alguien pasa más tiempo, aparece una alerta en Supervisión y su tiempo se pinta en rojo. 0 = sin alerta. Vacío = regla general.</p>
          {limitRows.map((x) => (
            <div key={x.id} class="cc-limit-row">
              <span>{x.label}</span>
              <input type="number" min="0" max="480" disabled={ro} placeholder={x.id.startsWith('p_') ? 'Sin alerta' : defLimit(x.id)} value={limits[x.id] ?? ''} onInput={(e) => {
                const v = num(e.target.value)
                const n = { ...limits }
                if (v == null) delete n[x.id]
                else n[x.id] = v
                setLimits(n)
              }} />
            </div>
          ))}
        </div>
      </div>
      <div class="col-side">
        <div class="card">
          <div class="card-title">Umbrales de alerta</div>
          <Field label="Espera en cola (segundos)" hint="Vacío = umbral del nivel de servicio de la campaña."><input type="number" min="5" max="3600" disabled={ro} value={alerts.queue_wait_sec ?? ''} onInput={(e) => setAlerts({ ...alerts, queue_wait_sec: num(e.target.value) })} /></Field>
          <Field label="Postllamada larga (min)" hint="Vacío = sin alerta."><input type="number" min="1" max="120" disabled={ro} value={alerts.wrap_max_min ?? ''} onInput={(e) => setAlerts({ ...alerts, wrap_max_min: num(e.target.value) })} /></Field>
          <Field label="Atención larga (min)" hint="Una conversación abierta con el mismo asesor por más de N minutos."><input type="number" min="1" max="480" disabled={ro} value={alerts.handle_max_min ?? ''} onInput={(e) => setAlerts({ ...alerts, handle_max_min: num(e.target.value) })} /></Field>
          <Field label="Ocupación alta (%)" hint="Conversaciones abiertas ÷ capacidad de quienes están disponibles."><input type="number" min="10" max="100" disabled={ro} value={alerts.occupancy_max ?? ''} onInput={(e) => setAlerts({ ...alerts, occupancy_max: num(e.target.value) })} /></Field>
          {!ro && <button type="button" class="b b-primary" disabled={busy} onClick={save}>Guardar pausas y alertas</button>}
          {ro && <p class="small muted">Solo quien tiene «Acciones de supervisión» puede cambiar esto.</p>}
        </div>
      </div>
    </div>
  )
}

/** Marcador y llamadas en vivo: ritmo, abandono contra la meta y escuchar / susurrar / intervenir */
function DialerPanel({ api, me, sp, dl, act, reload, readOnly }) {
  const [busy, run] = useAction()
  const manage = can(me, 'dialer.manage') && !readOnly
  const monitor = async (c, mode) => {
    const r = await run(() => api.post(`cc/calls/${c.id}/monitor`, { mode }))
    if (r) toast(r.simulated ? `Simulado: con Twilio ${mode === 'listen' ? 'escucharías' : mode === 'whisper' ? 'le hablarías solo al asesor' : 'entrarías a'} la llamada en tu softphone` : mode === 'listen' ? 'Escuchando (micrófono silenciado)' : mode === 'whisper' ? 'Susurrando: solo te oye el asesor' : 'Interviniendo la llamada')
  }
  return (
    <div class="card">
      <div class="card-title">Marcador y llamadas <span class="small muted">· {dl.live ? 'Twilio' : 'telefonía simulada'}{dl.live && sp.error ? ` · softphone: ${sp.error}` : ''}</span></div>
      {dl.campaigns.map((c) => {
        const over = c.today.abandon_rate != null && c.today.abandon_rate > c.abandon_target
        return (
          <div key={c.campaign_id} class="cc-dialer-camp" style="margin-top:10px">
            <div class="cc-run" style="margin-top:0">
              <b>{c.campaign}</b>
              <span class="cc-tag">{{ preview: 'Vista previa', progressive: 'Progresivo', predictive: 'Predictivo', auto: 'Automático', inbound: 'Solo entrantes' }[c.mode]}</span>
              {c.mode !== 'inbound' && <span class={'cc-pill ' + (c.running ? 'st-ok' : 'st-off')}>{c.running ? 'En marcha' : 'En pausa'}</span>}
              {manage && !['preview', 'inbound'].includes(c.mode) && <button class="b b-sm b-outline" disabled={busy} onClick={() => run(() => api.post(`cc/campaigns/${c.campaign_id}/dialer`, { running: !c.running }), c.running ? 'Marcador en pausa' : 'Marcador en marcha').then(reload)}>{c.running ? 'Pausar' : 'Arrancar'}</button>}
            </div>
            <div class="cc-pace small">
              {c.mode !== 'inbound' && (
                <>
                  <span>Hoy <b>{c.today.attempts}</b> intentos</span>
                  <span>Contestación <b>{pct(c.today.answer_rate)}</b></span>
                  <span class={over ? 'cc-bad' : ''}>Abandono <b>{pct(c.today.abandon_rate)}</b> (meta {c.abandon_target}%)</span>
                  <span>Buzones <b>{c.today.machines}</b></span>
                  <span>Ritmo <b>{c.pacing.ratio || '—'}</b> por asesor libre</span>
                </>
              )}
              {(c.inbound.offered > 0 || c.mode === 'inbound') && (
                <>
                  <span>Entrantes hoy <b>{c.inbound.offered}</b></span>
                  <span>Atendidas <b>{c.inbound.answered}</b></span>
                  <span class={c.inbound.abandoned ? 'cc-bad' : ''}>Se fueron <b>{c.inbound.abandoned}</b></span>
                  <span>En espera <b>{c.inbound.waiting}</b></span>
                  <span>Espera promedio <b>{c.inbound.asa_ms == null ? '—' : clock(c.inbound.asa_ms)}</b></span>
                </>
              )}
              <span>Asesores: {c.agents.joined} conectados · {c.agents.free} libres · {c.agents.on_call} en llamada</span>
              <span class="muted">{c.pacing.reason}</span>
            </div>
            {c.calls.length > 0 && (
              <ul class="cc-calls">
                {c.calls.map((x) => (
                  <li key={x.id}>
                    <span class={'cc-pill ' + (x.status === 'bridged' ? 'st-busy' : x.status === 'waiting' ? 'st-warn' : 'st-info')}>{x.label}</span>
                    <span class="mono">{x.to}</span>
                    {x.direction === 'in' && <span class="small muted">Entrante{x.ivr_path ? ` · ${x.ivr_path}` : ''}</span>}
                    {x.agent && <span>{x.agent}</span>}
                    <span class="mono muted">{clock(serverNow() - (x.bridged_at || x.answered_at || x.created_at))}</span>
                    {act && (
                      <span class="cc-call-act">
                        {x.status === 'bridged' && (
                          <>
                            <button class="link" disabled={busy} onClick={() => monitor(x, 'listen')}>Escuchar</button>
                            <button class="link" disabled={busy} onClick={() => monitor(x, 'whisper')}>Susurrar</button>
                            <button class="link" disabled={busy} onClick={() => monitor(x, 'barge')}>Intervenir</button>
                          </>
                        )}
                        <button class="link link-danger" disabled={busy} onClick={() => confirm('¿Colgar esta llamada?') && run(() => api.post(`cc/calls/${x.id}/hangup`), 'Llamada colgada').then(reload)}>Colgar</button>
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )
      })}
    </div>
  )
}
