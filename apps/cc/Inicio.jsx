/*
  Inicio: lo primero que ven el dueño, los administradores y supervisión. Llamadas de hoy, lo que hay que corregir,
  guía de primeros pasos (hasta terminarla u ocultarla) y las campañas activas. Se actualiza cada 30 s.
*/
import { useEffect } from 'preact/hooks'
import { num } from '../shared/api.js'
import { Loading, PageHead, useAction, useLoad } from '../portal/sections/common.jsx'
import { Icon } from '../portal/sections/icons.jsx'
import { Kpi, can } from './lib.jsx'
import { CallsToday, Connected, EntersBy } from './Campanas.jsx'

const REFRESH_MS = 30_000

/** `sees(href)`: ¿esta persona puede abrir esa pantalla? Si no, el aviso sale sin liga */
export default function Inicio({ api, me, chat, brand, sees, readOnly }) {
  const { data: d, error, reload } = useLoad(() => api.get('cc/home'))
  const [busy, run] = useAction()
  useEffect(() => {
    const t = setInterval(() => !document.hidden && reload(), REFRESH_MS)
    return () => clearInterval(t)
  }, [])
  if (!d) return <Loading error={error} />
  const manage = can(me, 'campaigns.manage')
  const done = d.guide.steps.filter((s) => s.done).length
  const pending = done < d.guide.steps.length
  const guide = manage && pending && !d.guide.hidden
  const hide = (v) => run(() => api.put('cc/home', { guide_hidden: v })).then(reload)
  const next = d.guide.steps.find((s) => !s.done)
  const k = d.calls
  return (
    <>
      <PageHead title="Inicio" sub={`Así va ${brand} hoy.`} />
      {error && <div class="alert alert-warn small" style="margin-bottom:14px">No se pudo actualizar: {error}</div>}
      <div class="kpis cc-kpis">
        <Kpi label="Llamadas de hoy" value={num(k.incoming + k.outgoing)} sub={`${num(k.incoming)} recibidas · ${num(k.outgoing)} hechas${k.live ? ` · ${num(k.live)} en curso` : ''}`} />
        <Kpi label="Atendidas" value={num(k.answered)} sub="Recibidas que contestó un asesor" />
        <Kpi label="Perdidas" value={num(k.lost)} tone={k.lost ? 'bad' : undefined} sub={k.menu_only ? `Esperaron sin respuesta. ${k.menu_only === 1 ? 'Otra no llegó' : `Otras ${num(k.menu_only)} no llegaron`} a la cola` : 'Esperaron sin que nadie contestara'} />
        <Kpi label="Asesores conectados" value={num(d.agents.online)} sub={`de ${num(d.agents.total)} en el equipo`} />
        <Kpi label="Campañas activas" value={num(d.campaigns.active)} sub={`de ${num(d.campaigns.total)}`} />
        {chat && <Kpi label="Chats de hoy" value={num(d.chats.offered)} sub={d.chats.waiting ? `${num(d.chats.waiting)} en espera` : `${num(d.chats.answered)} atendidos`} />}
      </div>

      {guide && (
        <div class="card cc-guide">
          <div class="cc-guide-head">
            <div>
              <h3>Primeros pasos</h3>
              <span class="small muted">{done} de {d.guide.steps.length} listos</span>
            </div>
            {!readOnly && <button type="button" class="link" disabled={busy} onClick={() => hide(true)}>Ocultar guía</button>}
          </div>
          <div class="cc-guide-bar" aria-hidden="true"><span style={`width:${(done / d.guide.steps.length) * 100}%`} /></div>
          <ol>
            {d.guide.steps.map((s, i) => (
              <li key={s.key} class={s.done ? 'is-done' : s === next ? 'is-next' : ''}>
                <span class="cc-guide-mark" role="img" aria-label={s.done ? 'Listo' : 'Pendiente'}>{s.done ? <Icon name="check" size={15} /> : i + 1}</span>
                <div><b>{s.title}</b><div class="small muted">{s.text}</div></div>
                {!s.done && sees(s.href) && <a class={'b b-sm ' + (s === next ? 'b-primary' : 'b-outline')} href={s.href}>{s.action}</a>}
              </li>
            ))}
          </ol>
        </div>
      )}

      <div class="card">
        <div class="card-title">Por atender</div>
        {d.alerts.length === 0 ? (
          <p class="small muted" style="margin:0">Nada pendiente por ahora.</p>
        ) : (
          <ul class="cc-alerts">
            {d.alerts.map((a) => (
              <li key={a.text} class={'is-' + a.level}>
                <span class="cc-alert-dot" role="img" aria-label={a.level === 'danger' ? 'Urgente' : 'Atención'} />
                <span>{a.text}</span>
                {a.fix && sees(a.fix.href) && <a href={a.fix.href}>{a.fix.label}</a>}
              </li>
            ))}
          </ul>
        )}
      </div>

      {d.campaigns.items.length > 0 && (
        <div class="card">
          <div class="cc-guide-head"><div class="card-title" style="margin:0">Campañas activas</div>{manage && <a class="small" href="#/campanas">Ver todas</a>}</div>
          <div class="tbl-wrap">
            <table class="tbl">
              <thead><tr><th>Campaña</th><th>Entra por</th><th>Llamadas de hoy</th><th>Asesores en el Marcador</th></tr></thead>
              <tbody>
                {d.campaigns.items.map((c) => (
                  <tr key={c.id}>
                    <td>{manage ? <a href={`#/campanas/${c.id}`}><b>{c.name}</b></a> : <b>{c.name}</b>}{!c.open && <div class="small muted">Fuera de horario</div>}</td>
                    <td class="small"><EntersBy c={c} /></td>
                    <td><CallsToday c={c} /></td>
                    <td><Connected c={c} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      {manage && pending && d.guide.hidden && !readOnly && <button type="button" class="link small" disabled={busy} onClick={() => hide(false)}>Mostrar la guía de primeros pasos</button>}
    </>
  )
}
