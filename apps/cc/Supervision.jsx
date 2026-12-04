/*
  Supervisión en tiempo real: KPIs de hoy, agentes con su estado y tiempo en estado, colas, alertas y acciones
  (forzar estado, mensaje al agente, susurro e intervención desde la bandeja). Se actualiza cada 5 s.
  Escuchar / susurrar / intervenir llamadas de voz llegan con la telefonía (fase 2).
*/
import { useEffect, useState } from 'preact/hooks'
import { Field, PageHead, useAction } from '../portal/sections/common.jsx'
import { InboxConfig } from '../portal/sections/Bandeja.jsx'
import { Kpi, Modal, STATE_CLS, can, clock, pct, useTick } from './lib.jsx'

export default function Supervision({ api, me, boot, reloadBoot, readOnly }) {
  const [tab, setTab] = useState('live')
  return (
    <>
      <PageHead title="Supervisión" sub="Equipo en vivo, colas y alertas. Para escuchar o intervenir un chat, ábrelo en la Bandeja." />
      <div class="tabs" role="tablist">
        <button role="tab" aria-selected={tab === 'live'} class={tab === 'live' ? 'on' : ''} onClick={() => setTab('live')}>En vivo</button>
        <button role="tab" aria-selected={tab === 'config'} class={tab === 'config' ? 'on' : ''} onClick={() => setTab('config')}>Colas, equipo y respuestas</button>
      </div>
      {tab === 'live' ? <Live api={api} me={me} readOnly={readOnly} /> : <InboxConfig api={api} boot={boot} reloadBoot={reloadBoot} readOnly={readOnly} />}
    </>
  )
}

function Live({ api, me, readOnly }) {
  const [camp, setCamp] = useState('')
  const [d, setD] = useState(null)
  const [err, setErr] = useState(null)
  const [msgTo, setMsgTo] = useState(null)
  const [busy, run] = useAction()
  useTick(1000)
  const load = () =>
    api
      .get(`cc/live${camp ? `?campaign=${camp}` : ''}`)
      .then((x) => {
        setD(x)
        setErr(null)
      })
      .catch((e) => setErr(e.message))
  useEffect(() => {
    load()
    const t = setInterval(load, 5000)
    return () => clearInterval(t)
  }, [camp])
  const act = can(me, 'supervision.act') && !readOnly
  const force = (u, state) => run(() => api.post(`cc/agents/${u.id}/state`, { state }), `Estado de ${u.name} cambiado`).then(load)
  if (!d) return err ? <div class="alert alert-danger">{err}</div> : <div class="loading">Cargando…</div>
  const k = d.kpis
  const slTone = k.service_level == null ? null : k.service_level >= d.goals.sl_pct ? 'ok' : 'bad'
  return (
    <div class="cc-live">
      <div class="cc-toolbar">
        <label class="cc-inline">
          Campaña
          <select value={camp} onChange={(e) => setCamp(e.target.value)}>
            <option value="">Todas</option>
            {me.campaigns.filter((c) => c.status !== 'archived').map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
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
        <Kpi label="Agentes en línea" value={k.online} sub={`${k.answered} atendidas hoy`} />
      </div>

      <div class="cols" style="margin-top:18px">
        <div class="col-main">
          <div class="card">
            <div class="card-title">Agentes</div>
            <div class="tbl-wrap">
              <table class="tbl">
                <thead><tr><th>Agente</th><th>Estado</th><th>Tiempo</th><th>Canal</th><th>Carga</th>{act && <th>Acciones</th>}</tr></thead>
                <tbody>
                  {d.agents.map((u) => (
                    <tr key={u.id}>
                      <td><b>{u.name}</b><div class="small muted mono">{u.email}</div></td>
                      <td><span class={'cc-pill ' + (STATE_CLS[u.state] || '')}>{u.state_label}</span></td>
                      <td class="mono">{u.state === 'offline' || !u.since ? '—' : clock(Date.now() - u.since)}</td>
                      <td class="small">{u.channels.length ? u.channels.join(', ') : u.state === 'available' ? 'Todos' : '—'}</td>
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
                  ))}
                </tbody>
              </table>
            </div>
            <p class="small muted" style="margin-bottom:0">Escuchar, susurrar e intervenir: abre la conversación en la Bandeja (pestaña «Todas abiertas»). En llamadas de voz llegan con la telefonía.</p>
          </div>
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
                      <td class={'mono' + (q.max_wait_ms > d.goals.sl_sec * 1000 ? ' cc-bad' : '')}>{q.waiting ? clock(q.max_wait_ms + (Date.now() - d.at)) : '—'}</td>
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
