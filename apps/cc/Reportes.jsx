/*
  Reportería del Contact Center: dashboard por proyecto y por campaña con nivel de servicio, ASA, TMO, abandono,
  ocupación, contactabilidad y efectividad (con tendencia contra el periodo anterior); embudos del marcador y de
  interacciones; comparativo por proyecto y por campaña; ofrecidas/atendidas/abandonadas por intervalo o día;
  tiempo por estado, productividad y efectividad por asesor; tipificaciones.
  Exporta a Excel, CSV o PDF (impresión) y programa envíos por correo (diario, semanal o mensual).
*/
import { useEffect, useState } from 'preact/hooks'
import { date, serverNow } from '../shared/api.js'
import { Field, PageHead, useAction, useLoad } from '../portal/sections/common.jsx'
import { BarChart, Funnel, Kpi, Modal, clock, dayStart, hms, isoDay, pct } from './lib.jsx'

const PRESETS = { today: 'Hoy', yesterday: 'Ayer', d7: '7 días', d30: '30 días', custom: 'Personalizado' }
const OUTCOME = { effective: 'Efectivo', no_contact: 'No contacto', callback: 'Volver a llamar', other: 'Otro' }

function range(preset, from, to) {
  const t0 = dayStart(isoDay(serverNow()))
  if (preset === 'today') return [t0, serverNow()]
  if (preset === 'yesterday') return [t0 - 86_400_000, t0]
  if (preset === 'd7') return [t0 - 6 * 86_400_000, serverNow()]
  if (preset === 'd30') return [t0 - 29 * 86_400_000, serverNow()]
  return [dayStart(from), dayStart(to) + 86_400_000]
}

export default function Reportes({ api, me }) {
  const [camp, setCamp] = useState('')
  const [proj, setProj] = useState('')
  const [channel, setChannel] = useState('')
  const [iv, setIv] = useState(30)
  const [preset, setPreset] = useState('today')
  const [from, setFrom] = useState(isoDay(serverNow() - 6 * 86_400_000))
  const [to, setTo] = useState(isoDay(serverNow()))
  const [d, setD] = useState(null)
  const [err, setErr] = useState(null)
  const [sched, setSched] = useState(false)
  const qs = () => {
    const [a, b] = range(preset, from, to)
    const p = new URLSearchParams({ from: String(a), to: String(b), interval: String(iv) })
    if (camp) p.set('campaign', camp)
    else if (proj) p.set('project', proj)
    if (channel) p.set('channel', channel)
    return p.toString()
  }
  useEffect(() => {
    setD(null)
    api.get(`cc/reports?${qs()}`).then(setD).catch((e) => setErr(e.message))
  }, [camp, proj, channel, iv, preset, from, to])
  const k = d?.kpis
  const prev = d?.prev
  const campName = me.campaigns.find((c) => c.id === camp)?.name
  const projName = (me.projects || []).find((x) => x.id === proj)?.name
  const projects = me.projects || []
  const camps = me.campaigns.filter((c) => !proj || c.project_id === proj)
  const scopeTitle = campName ? `${projName ? projName + ' · ' : ''}${campName}` : projName ? `Proyecto ${projName}` : 'Todo el Contact Center'
  return (
    <>
      <PageHead title="Reportes" sub={`${scopeTitle} · ${PRESETS[preset]}`} />
      <div class="card cc-filters">
        {projects.length > 0 && (
          <Field label="Proyecto">
            <select value={proj} onChange={(e) => { setProj(e.target.value); setCamp('') }}>
              <option value="">Todos</option>
              {projects.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
            </select>
          </Field>
        )}
        <Field label="Campaña">
          <select value={camp} onChange={(e) => setCamp(e.target.value)}>
            <option value="">{proj ? 'Todas las del proyecto' : 'Todas'}</option>
            {camps.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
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
          <button type="button" class="b b-outline b-sm" onClick={() => window.print()} title="Abre la impresión: elige «Guardar como PDF»">PDF</button>
          <button type="button" class="b b-primary b-sm" onClick={() => setSched(true)}>Programar envío</button>
        </div>
      </div>
      {!d ? (
        err ? <div class="alert alert-danger">{err}</div> : <div class="loading">Cargando…</div>
      ) : (
        <>
          <div class="kpis cc-kpis">
            <Kpi label="Ofrecidas" value={k.offered} sub={`${k.answered} atendidas`} trend={prev && { cur: k.offered, prev: prev.offered }} />
            <Kpi label="Nivel de servicio" value={pct(k.service_level)} tone={k.service_level == null ? null : k.service_level >= d.goals.sl_pct ? 'ok' : 'bad'} sub={`meta ${d.goals.sl_pct}% en ${d.goals.sl_sec} s`} trend={prev && { cur: k.service_level, prev: prev.service_level, fmt: (x) => `${x} pts` }} />
            <Kpi label="ASA" value={clock(k.asa_ms)} sub="espera promedio" trend={prev && { cur: k.asa_ms, prev: prev.asa_ms, better: 'down', fmt: clock }} />
            <Kpi label="TMO" value={clock(k.aht_ms)} sub={d.goals.aht_sec ? `meta ${clock(d.goals.aht_sec * 1000)}` : 'atención promedio'} trend={prev && { cur: k.aht_ms, prev: prev.aht_ms, better: 'down', fmt: clock }} />
            <Kpi label="Abandono" value={pct(k.abandon_rate)} sub={`${k.abandoned} de ${k.offered}`} trend={prev && { cur: k.abandon_rate, prev: prev.abandon_rate, better: 'down', fmt: (x) => `${x} pts` }} />
            <Kpi label="Ocupación" value={pct(k.occupancy)} sub="atención ÷ disponible" />
            <Kpi label="Efectividad" value={pct(k.effectiveness)} sub={`${k.dispositions} tipificaciones`} trend={prev && { cur: k.effectiveness, prev: prev.effectiveness, fmt: (x) => `${x} pts` }} />
            {(k.contact_rate != null || prev?.contact_rate != null) && <Kpi label="Contactabilidad" value={pct(k.contact_rate)} sub={`meta ${d.goals.contact_rate}%`} trend={prev && { cur: k.contact_rate, prev: prev.contact_rate, fmt: (x) => `${x} pts` }} />}
          </div>
          <div class="cols" style="margin-top:16px">
            <div class="col-main">
              <div class="card">
                <div class="card-title">Embudo de interacciones</div>
                <Funnel steps={[{ label: 'Ofrecidas', n: d.funnel.interactions.offered }, { label: 'Atendidas', n: d.funnel.interactions.answered }, { label: 'Tipificadas', n: d.funnel.interactions.disposed }, { label: 'Efectivas', n: d.funnel.interactions.effective }]} />
              </div>
            </div>
            <div class="col-side">
              <div class="card">
                <div class="card-title">Embudo del marcador</div>
                <Funnel steps={[{ label: 'Contactos intentados', n: d.funnel.dialer.attempted }, { label: 'Contactados', n: d.funnel.dialer.contacted }, { label: 'Efectivos', n: d.funnel.dialer.effective }]} />
              </div>
            </div>
          </div>
          {!camp && d.by_project.length > 1 && !proj && <Compare title="Comparativo por proyecto" rows={d.by_project} first="Proyecto" withCount />}
          {!camp && d.by_campaign.length > 0 && <Compare title={proj ? 'Campañas del proyecto' : 'Comparativo por campaña'} rows={d.by_campaign} first="Campaña" />}
          <div class="card" style="margin-top:16px">
            <div class="card-title">Interacciones ofrecidas por {d.by_day ? 'día' : 'intervalo'}</div>
            <BarChart rows={d.series} series={[{ key: 'offered', label: 'Ofrecidas', cls: 'b1' }, { key: 'answered', label: 'Atendidas', cls: 'b2' }, { key: 'abandoned', label: 'Abandonadas', cls: 'b3' }]} />
          </div>
          <div class="card">
            <div class="card-title">Productividad por asesor</div>
            {d.agents.length === 0 ? (
              <p class="small muted">Sin actividad de agentes en el periodo.</p>
            ) : (
              <div class="tbl-wrap">
                <table class="tbl cc-num">
                  <thead><tr><th>Agente</th><th>Interacciones</th><th>TMO</th><th>Tipificaciones</th><th>Efectividad</th><th>Ocupación</th><th>En atención</th>{d.states.map((s) => <th key={s.id}>{s.label}</th>)}</tr></thead>
                  <tbody>
                    {d.agents.map((a) => (
                      <tr key={a.user_id}>
                        <td>{a.name}</td>
                        <td>{a.interactions}</td>
                        <td class="mono">{clock(a.aht_ms)}</td>
                        <td>{a.dispositions}</td>
                        <td>{pct(a.effectiveness)}{a.dispositions ? <span class="small muted"> · {a.effective}</span> : null}</td>
                        <td>{pct(a.occupancy)}</td>
                        <td class="mono">{hms(a.handle_ms)}</td>
                        {d.states.map((s) => <td key={s.id} class="mono">{hms(a.states[s.id] || 0)}</td>)}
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
          <p class="small muted">Ofrecidas = entraron a la bandeja · Atendidas = alguien las tomó · Nivel de servicio = atendidas dentro del umbral ÷ ofrecidas · Ocupación = tiempo atendiendo ÷ (atendiendo + disponible) · Efectividad = tipificaciones efectivas ÷ tipificaciones · Contactabilidad = contactos del marcador con resultado efectivo ÷ intentados · Las flechas comparan contra el periodo anterior del mismo largo. Zona horaria {d.tz}.</p>
        </>
      )}
      {sched && <ScheduleDialog api={api} me={me} camp={camp} proj={proj} onClose={() => setSched(false)} />}
    </>
  )
}

/** Tabla comparativa (por proyecto o por campaña) */
function Compare({ title, rows, first, withCount }) {
  return (
    <div class="card">
      <div class="card-title">{title}</div>
      <div class="tbl-wrap">
        <table class="tbl cc-num">
          <thead><tr><th>{first}</th>{withCount && <th>Campañas</th>}<th>Ofrecidas</th><th>Atendidas</th><th>Nivel de servicio</th><th>Abandono</th><th>TMO</th><th>Tipificaciones</th><th>Efectividad</th><th>Contactabilidad</th></tr></thead>
          <tbody>
            {rows.map((x) => (
              <tr key={x.id || 'none'}>
                <td>{x.name}</td>
                {withCount && <td>{x.campaigns}</td>}
                <td>{x.offered}</td>
                <td>{x.answered}</td>
                <td>{pct(x.service_level)}</td>
                <td>{pct(x.abandon_rate)}</td>
                <td class="mono">{clock(x.aht_ms)}</td>
                <td>{x.dispositions}</td>
                <td>{pct(x.effectiveness)}</td>
                <td>{pct(x.contact_rate)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

function ScheduleDialog({ api, me, camp, proj, onClose }) {
  const { data, reload } = useLoad(() => api.get('cc/reports/schedules'))
  const [emails, setEmails] = useState('')
  const [freq, setFreq] = useState('daily')
  const [c, setC] = useState(camp)
  const [pj, setPj] = useState(camp ? '' : proj || '')
  const [busy, run] = useAction()
  const add = async (e) => {
    e.preventDefault()
    const list = emails.split(/[\s,;]+/).filter(Boolean)
    if (await run(() => api.post('cc/reports/schedules', { emails: list, frequency: freq, campaign_id: c || null, project_id: c ? null : pj || null }), 'Envío programado')) {
      setEmails('')
      reload()
    }
  }
  return (
    <Modal title="Envío programado del reporte" onClose={onClose}>
      <form onSubmit={add}>
        <Field label="Correos" hint="Separados por coma."><input value={emails} required onInput={(e) => setEmails(e.target.value)} placeholder="gerencia@empresa.com" /></Field>
        <div class="cc-grid2">
          <Field label="Frecuencia"><select value={freq} onChange={(e) => setFreq(e.target.value)}><option value="daily">Diario (últimas 24 h)</option><option value="weekly">Semanal (últimos 7 días)</option><option value="monthly">Mensual (últimos 30 días)</option></select></Field>
          {(me.projects || []).length > 0 && <Field label="Proyecto"><select value={pj} onChange={(e) => { setPj(e.target.value); setC('') }}><option value="">Todos</option>{me.projects.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></Field>}
          <Field label="Campaña"><select value={c} onChange={(e) => setC(e.target.value)}><option value="">{pj ? 'Todo el proyecto' : 'Todas'}</option>{me.campaigns.filter((x) => !pj || x.project_id === pj).map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select></Field>
        </div>
        <button class="b b-primary b-sm" disabled={busy || !emails.trim()}>Programar</button>
      </form>
      {(data?.items ?? []).length > 0 && (
        <table class="tbl" style="margin-top:14px">
          <thead><tr><th>Correos</th><th>Alcance</th><th>Frecuencia</th><th>Último envío</th><th></th></tr></thead>
          <tbody>
            {data.items.map((s) => (
              <tr key={s.id}>
                <td class="small">{s.emails.join(', ')}</td>
                <td class="small">{s.campaign_id ? me.campaigns.find((x) => x.id === s.campaign_id)?.name || 'Campaña' : s.project_id ? `Proyecto ${(me.projects || []).find((x) => x.id === s.project_id)?.name || ''}` : 'Todo'}</td>
                <td class="small">{s.frequency === 'daily' ? 'Diario' : s.frequency === 'weekly' ? 'Semanal' : 'Mensual'}</td>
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
