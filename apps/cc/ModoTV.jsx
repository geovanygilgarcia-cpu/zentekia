/*
  Modo TV de Supervisión (v25): para dejarlo en la pantalla grande del piso.
    #/supervision/tv            todo el Contact Center
    #/supervision/tv/<campaña>  una campaña
  Llamadas en espera, asesores y metas de hoy, cada 5 s y sin nada que tocar. Los teléfonos salen incompletos: la ve
  cualquiera que pase.
*/
import { useEffect, useRef, useState } from 'preact/hooks'
import { serverNow } from '../shared/api.js'
import { Icon } from '../portal/sections/icons.jsx'
import { can, clock, pct, stateCls, useTick } from './lib.jsx'

const mask = (to) => (!to || to === 'privado' ? 'Número privado' : `•••• ${to.slice(-4)}`)
const rate = (a, b) => (b ? Math.round((a / b) * 100) : null)
const ORDER = { busy: 0, available: 1, wrap: 2, offline: 9 }

export default function ModoTV({ api, me, brand, campaignId }) {
  const [d, setD] = useState(null)
  const [lost, setLost] = useState(false)
  const [full, setFull] = useState(Boolean(document.fullscreenElement))
  const box = useRef(null)
  useTick(1000)
  useEffect(() => {
    let on = true
    const load = () =>
      api
        .get(`cc/live${campaignId ? `?campaign=${encodeURIComponent(campaignId)}` : ''}`)
        .then((x) => on && (setD(x), setLost(false)))
        .catch(() => on && setLost(true))
    load()
    const t = setInterval(load, 5000)
    return () => ((on = false), clearInterval(t))
  }, [campaignId])
  // Que la pantalla no se apague mientras está abierta
  useEffect(() => {
    let lock = null
    const ask = () => document.visibilityState === 'visible' && navigator.wakeLock?.request('screen').then((l) => (lock = l)).catch(() => null)
    const onFull = () => setFull(Boolean(document.fullscreenElement))
    ask()
    document.addEventListener('visibilitychange', ask)
    document.addEventListener('fullscreenchange', onFull)
    return () => {
      document.removeEventListener('visibilitychange', ask)
      document.removeEventListener('fullscreenchange', onFull)
      lock?.release().catch(() => null)
    }
  }, [])
  const exit = async () => {
    if (document.fullscreenElement) await document.exitFullscreen().catch(() => null)
    location.hash = '#/supervision'
  }
  const now = serverNow()
  const camps = d?.dialer?.campaigns ?? []
  const calls = camps.flatMap((c) => c.calls.map((x) => ({ ...x, campaign: c.campaign })))
  const waiting = calls.filter((c) => c.status === 'waiting').sort((a, b) => a.queued_at - b.queued_at)
  const talking = new Map(calls.filter((c) => c.status === 'bridged' && c.agent_user_id).map((c) => [c.agent_user_id, c]))
  const sum = (k) => camps.reduce((n, c) => n + c.inbound[k], 0)
  const [offered, answered, gone] = [sum('offered'), sum('answered'), sum('abandoned')]
  const asa = answered ? camps.reduce((n, c) => n + (c.inbound.asa_ms ?? 0) * c.inbound.answered, 0) / answered : null
  const goal = d?.goals
  const slow = goal ? goal.sl_sec * 1000 : Infinity
  const agents = (d?.agents ?? [])
    .filter((u) => u.state !== 'offline')
    .map((u) => {
      const call = talking.get(u.id)
      return { ...u, call, key: call || u.busy ? 'busy' : u.state }
    })
    .sort((a, b) => (ORDER[a.key] ?? 5) - (ORDER[b.key] ?? 5) || a.name.localeCompare(b.name))
  const chats = d && d.kpis.offered > 0
  const longest = waiting[0] ? now - waiting[0].queued_at : null
  const name = campaignId ? me.campaigns.find((c) => c.id === campaignId)?.name : null
  return (
    <div class="cc-tv" ref={box}>
      <header>
        <h1>{brand}{name && <span> · {name}</span>}</h1>
        {lost && <span class="cc-pill st-bad" role="status">Sin conexión</span>}
        <time>{new Date(now).toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit' })}</time>
        <div class="cc-tv-acts">
          <select value={campaignId || ''} aria-label="Campaña" onChange={(e) => (location.hash = `#/supervision/tv${e.target.value ? `/${e.target.value}` : ''}`)}>
            <option value="">Todas las campañas</option>
            {me.campaigns.filter((c) => c.status === 'active' || c.id === campaignId).map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
          {!full && document.fullscreenEnabled && <button type="button" class="b b-outline b-sm" onClick={() => document.documentElement.requestFullscreen().catch(() => null)}>Pantalla completa</button>}
          <button type="button" class="b b-outline b-sm" onClick={exit}><Icon name="x" size={13} /> Salir</button>
        </div>
      </header>
      {!d ? <div class="loading">Cargando…</div> : (
        <>
          <section class="cc-tv-kpis" aria-label="Hoy">
            <Tile label="En espera" value={waiting.length} sub={longest == null ? 'Nadie espera' : `la más larga ${clock(longest)}`} tone={!waiting.length ? 'ok' : longest > slow || !agents.some((u) => u.key === 'available') ? 'bad' : 'warn'} />
            <Tile label="Contestadas" value={answered} sub={offered ? `${rate(answered, offered)}% de ${offered}` : 'sin llamadas hoy'} />
            <Tile label="Se fueron" value={gone} sub={offered ? `${rate(gone, offered)}% de ${offered}` : '—'} tone={gone ? 'bad' : 'ok'} />
            <Tile label="Espera promedio" value={asa == null ? '—' : clock(asa)} sub={`meta ${goal.sl_sec} s`} tone={asa == null ? null : asa <= slow ? 'ok' : 'bad'} />
            {chats && <Tile label="Servicio en chats" value={pct(d.kpis.service_level)} sub={`meta ${goal.sl_pct}% en ${goal.sl_sec} s`} tone={d.kpis.service_level == null ? null : d.kpis.service_level >= goal.sl_pct ? 'ok' : 'bad'} />}
            <Tile label="Asesores libres" value={agents.filter((u) => u.key === 'available').length} sub={`${agents.filter((u) => u.key === 'busy').length} atendiendo · ${agents.length} en línea`} />
          </section>
          <div class="cc-tv-cols">
            <section>
              <h2>Llamadas en espera</h2>
              {!waiting.length ? <p class="cc-tv-none">Nadie espera.</p> : (
                <ol class="cc-tv-wait">
                  {waiting.slice(0, 10).map((c) => <li key={c.id} class={now - c.queued_at > slow ? 'bad' : ''}><span class="mono">{mask(c.to)}</span><span>{c.campaign}</span><b class="mono">{clock(now - c.queued_at)}</b></li>)}
                </ol>
              )}
              {waiting.length > 10 && <p class="cc-tv-none">y {waiting.length - 10} más</p>}
              {camps.length > 0 && (
                <>
                  <h2>Hoy por campaña</h2>
                  <ul class="cc-tv-goals">
                    {camps.slice(0, 6).map((c) => {
                      const inn = c.inbound.offered > 0 || c.mode === 'inbound'
                      const v = inn ? rate(c.inbound.answered, c.inbound.offered) : c.today.answer_rate
                      const over = !inn && c.today.abandon_rate > c.abandon_target
                      return (
                        <li key={c.campaign_id}>
                          <div><b>{c.campaign}</b><span>{inn ? `${c.inbound.answered} de ${c.inbound.offered} contestadas` : `${c.today.attempts} marcadas · abandono ${pct(c.today.abandon_rate)} (meta ${c.abandon_target}%)`}</span></div>
                          <span class={'cc-tv-bar' + (over ? ' bad' : '')}><i style={`width:${v ?? 0}%`} /></span>
                          <strong class="mono">{pct(v)}</strong>
                        </li>
                      )
                    })}
                  </ul>
                </>
              )}
            </section>
            <section>
              <h2>Asesores</h2>
              {!agents.length ? <p class="cc-tv-none">Nadie está en línea.</p> : (
                <ul class="cc-tv-agents">
                  {agents.map((u) => {
                    const since = u.call?.bridged_at ?? u.since
                    const over = !u.call && u.limit_min && since && now - since > u.limit_min * 60_000
                    return (
                      <li key={u.id} class={over ? 'bad' : ''}>
                        <b>{u.name}</b>
                        <span class={'cc-pill ' + (u.key === 'busy' ? 'st-busy' : stateCls(u.state))}>{u.call ? 'En llamada' : u.busy ? 'Atendiendo' : u.state_label}</span>
                        <span class="mono">{since ? clock(now - since) : '—'}</span>
                        {u.call && <small>{u.call.campaign}</small>}
                      </li>
                    )
                  })}
                </ul>
              )}
            </section>
          </div>
          {d.alerts.length > 0 && can(me, 'supervision.view') && <footer>{d.alerts.slice(0, 3).map((a, i) => <span key={i} class={a.level === 'danger' ? 'bad' : ''}>{a.text}</span>)}</footer>}
        </>
      )}
    </div>
  )
}

function Tile({ label, value, sub, tone }) {
  return <div class={'cc-tv-tile' + (tone ? ` ${tone}` : '')}><span>{label}</span><b>{value}</b><small>{sub}</small></div>
}
