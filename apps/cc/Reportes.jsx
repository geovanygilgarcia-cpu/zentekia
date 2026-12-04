/*
  Reportería del Contact Center: nivel de servicio, ASA, TMO, abandono, ocupación y contactabilidad;
  ofrecidas/atendidas/abandonadas por intervalo; tiempo por estado y agente; tipificaciones.
  Exporta a Excel o CSV y programa envíos por correo (diario o semanal).
*/
import { useEffect, useState } from 'preact/hooks'
import { date } from '../shared/api.js'
import { Field, PageHead, useAction, useLoad } from '../portal/sections/common.jsx'
import { BarChart, Kpi, Modal, clock, dayStart, hms, isoDay, pct } from './lib.jsx'

const PRESETS = { today: 'Hoy', yesterday: 'Ayer', d7: '7 días', d30: '30 días', custom: 'Personalizado' }
const OUTCOME = { effective: 'Efectivo', no_contact: 'No contacto', callback: 'Volver a llamar', other: 'Otro' }

function range(preset, from, to) {
  const t0 = dayStart(isoDay(Date.now()))
  if (preset === 'today') return [t0, Date.now()]
  if (preset === 'yesterday') return [t0 - 86_400_000, t0]
  if (preset === 'd7') return [t0 - 6 * 86_400_000, Date.now()]
  if (preset === 'd30') return [t0 - 29 * 86_400_000, Date.now()]
  return [dayStart(from), dayStart(to) + 86_400_000]
}

export default function Reportes({ api, me }) {
  const [camp, setCamp] = useState('')
  const [channel, setChannel] = useState('')
  const [iv, setIv] = useState(30)
  const [preset, setPreset] = useState('today')
  const [from, setFrom] = useState(isoDay(Date.now() - 6 * 86_400_000))
  const [to, setTo] = useState(isoDay(Date.now()))
  const [d, setD] = useState(null)
  const [err, setErr] = useState(null)
  const [sched, setSched] = useState(false)
  const qs = () => {
    const [a, b] = range(preset, from, to)
    const p = new URLSearchParams({ from: String(a), to: String(b), interval: String(iv) })
    if (camp) p.set('campaign', camp)
    if (channel) p.set('channel', channel)
    return p.toString()
  }
  useEffect(() => {
    setD(null)
    api.get(`cc/reports?${qs()}`).then(setD).catch((e) => setErr(e.message))
  }, [camp, channel, iv, preset, from, to])
  const k = d?.kpis
  const campName = me.campaigns.find((c) => c.id === camp)?.name
  return (
    <>
      <PageHead title="Reportes" sub={`${campName || 'Todas las campañas'} · ${PRESETS[preset]}`} />
      <div class="card cc-filters">
        <Field label="Campaña">
          <select value={camp} onChange={(e) => setCamp(e.target.value)}>
            <option value="">Todas</option>
            {me.campaigns.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </Field>
        <Field label="Canal">
          <select value={channel} onChange={(e) => setChannel(e.target.value)}>
            <option value="">Todos</option>
            <option value="web">Chat web</option>
            <option value="whatsapp">WhatsApp</option>
          </select>
        </Field>
        <Field label="Intervalo">
          <select value={iv} onChange={(e) => setIv(Number(e.target.value))}>
            <option value={15}>15 min</option>
            <option value={30}>30 min</option>
            <option value={60}>1 hora</option>
          </select>
        </Field>
        <Field label="Periodo">
          <select value={preset} onChange={(e) => setPreset(e.target.value)}>{Object.entries(PRESETS).map(([k2, v]) => <option key={k2} value={k2}>{v}</option>)}</select>
        </Field>
        {preset === 'custom' && (
          <>
            <Field label="Desde"><input type="date" value={from} onInput={(e) => setFrom(e.target.value)} /></Field>
            <Field label="Hasta"><input type="date" value={to} onInput={(e) => setTo(e.target.value)} /></Field>
          </>
        )}
        <div class="cc-filter-actions">
          <a class="b b-outline b-sm" href={`${api.base}/cc/reports/export?${qs()}&format=xlsx`}>Exportar Excel</a>
          <a class="b b-outline b-sm" href={`${api.base}/cc/reports/export?${qs()}&format=csv`}>CSV</a>
          <button type="button" class="b b-primary b-sm" onClick={() => setSched(true)}>Programar envío</button>
        </div>
      </div>
      {!d ? (
        err ? <div class="alert alert-danger">{err}</div> : <div class="loading">Cargando…</div>
      ) : (
        <>
          <div class="kpis cc-kpis">
            <Kpi label="Nivel de servicio" value={pct(k.service_level)} tone={k.service_level == null ? null : k.service_level >= d.goals.sl_pct ? 'ok' : 'bad'} sub={`meta ${d.goals.sl_pct}% en ${d.goals.sl_sec} s`} />
            <Kpi label="ASA" value={clock(k.asa_ms)} sub="espera promedio" />
            <Kpi label="TMO" value={clock(k.aht_ms)} sub={d.goals.aht_sec ? `meta ${clock(d.goals.aht_sec * 1000)}` : 'atención promedio'} />
            <Kpi label="Abandono" value={pct(k.abandon_rate)} sub={`${k.abandoned} de ${k.offered}`} />
            <Kpi label="Ocupación" value={pct(k.occupancy)} sub="atención ÷ disponible" />
            {k.contact_rate != null && <Kpi label="Contactabilidad" value={pct(k.contact_rate)} sub={`meta ${d.goals.contact_rate}%`} />}
          </div>
          <div class="card" style="margin-top:16px">
            <div class="card-title">Interacciones ofrecidas por intervalo</div>
            <BarChart rows={d.series} series={[{ key: 'offered', label: 'Ofrecidas', cls: 'b1' }, { key: 'answered', label: 'Atendidas', cls: 'b2' }, { key: 'abandoned', label: 'Abandonadas', cls: 'b3' }]} />
          </div>
          <div class="card">
            <div class="card-title">Tiempo por estado y agente</div>
            {d.agents.length === 0 ? (
              <p class="small muted">Sin actividad de agentes en el periodo.</p>
            ) : (
              <div class="tbl-wrap">
                <table class="tbl cc-num">
                  <thead><tr><th>Agente</th><th>En atención</th>{d.states.map((s) => <th key={s.id}>{s.label}</th>)}<th>Interacciones</th><th>Ocupación</th></tr></thead>
                  <tbody>
                    {d.agents.map((a) => (
                      <tr key={a.user_id}>
                        <td>{a.name}</td>
                        <td class="mono">{hms(a.handle_ms)}</td>
                        {d.states.map((s) => <td key={s.id} class="mono">{hms(a.states[s.id] || 0)}</td>)}
                        <td>{a.interactions}</td>
                        <td>{pct(a.occupancy)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
          <div class="card">
            <div class="card-title">Tipificaciones</div>
            {d.dispositions.length === 0 ? (
              <p class="small muted">Sin tipificaciones en el periodo.</p>
            ) : (
              <div class="rep-bars">
                {d.dispositions.map((x) => (
                  <div key={x.code} class="cc-hbar">
                    <span>{x.label} <span class="small muted">· {OUTCOME[x.outcome] || x.outcome}</span></span>
                    <span class="cc-hbar-track"><span style={`width:${(x.n / d.dispositions[0].n) * 100}%`} /></span>
                    <b>{x.n}</b>
                  </div>
                ))}
              </div>
            )}
          </div>
          <p class="small muted">Ofrecidas = entraron a la bandeja · Atendidas = alguien las tomó · Nivel de servicio = atendidas dentro del umbral ÷ ofrecidas · Ocupación = tiempo atendiendo ÷ (atendiendo + disponible). Zona horaria {d.tz}.</p>
        </>
      )}
      {sched && <ScheduleDialog api={api} me={me} camp={camp} onClose={() => setSched(false)} />}
    </>
  )
}

function ScheduleDialog({ api, me, camp, onClose }) {
  const { data, reload } = useLoad(() => api.get('cc/reports/schedules'))
  const [emails, setEmails] = useState('')
  const [freq, setFreq] = useState('daily')
  const [c, setC] = useState(camp)
  const [busy, run] = useAction()
  const add = async (e) => {
    e.preventDefault()
    const list = emails.split(/[\s,;]+/).filter(Boolean)
    if (await run(() => api.post('cc/reports/schedules', { emails: list, frequency: freq, campaign_id: c || null }), 'Envío programado')) {
      setEmails('')
      reload()
    }
  }
  return (
    <Modal title="Envío programado del reporte" onClose={onClose}>
      <form onSubmit={add}>
        <Field label="Correos" hint="Separados por coma."><input value={emails} required onInput={(e) => setEmails(e.target.value)} placeholder="gerencia@empresa.com" /></Field>
        <div class="cc-grid2">
          <Field label="Frecuencia"><select value={freq} onChange={(e) => setFreq(e.target.value)}><option value="daily">Diario (últimas 24 h)</option><option value="weekly">Semanal (últimos 7 días)</option></select></Field>
          <Field label="Campaña"><select value={c} onChange={(e) => setC(e.target.value)}><option value="">Todas</option>{me.campaigns.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></Field>
        </div>
        <button class="b b-primary b-sm" disabled={busy || !emails.trim()}>Programar</button>
      </form>
      {(data?.items ?? []).length > 0 && (
        <table class="tbl" style="margin-top:14px">
          <thead><tr><th>Correos</th><th>Frecuencia</th><th>Último envío</th><th></th></tr></thead>
          <tbody>
            {data.items.map((s) => (
              <tr key={s.id}>
                <td class="small">{s.emails.join(', ')}</td>
                <td class="small">{s.frequency === 'daily' ? 'Diario' : 'Semanal'}</td>
                <td class="small">{s.last_sent_at ? date(s.last_sent_at) : 'Pendiente'}</td>
                <td><button class="link link-danger" onClick={() => run(() => api.del(`cc/reports/schedules/${s.id}`)).then(reload)}>Quitar</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p class="small muted">Se envía por correo con el resumen y por agente. Requiere que el servidor tenga el correo configurado (Resend).</p>
    </Modal>
  )
}
