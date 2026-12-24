/*
  Números del Contact Center.
    - Numeros (sección): a dónde entra cada número (una campaña o un IVR) y con cuáles salen las campañas.
    - CampaignPhone: teléfono de la campaña (pestaña «Canales»): recibe, llama o ambas, y con qué números.
    - RetryRules (con RetryCodes.jsx) y RedialAgenda: tarjetas de la pestaña «Marcador y listas» de la campaña.
  Dar de alta números es de Zentekia (panel de administración).
*/
import { Field, Loading, PageHead, useAction, useLoad } from '../portal/sections/common.jsx'
import { RetryCodes } from './RetryCodes.jsx'

export default function Numeros({ api, readOnly }) {
  const { data, error, reload } = useLoad(() => api.get('cc/numbers'))
  const [busy, run] = useAction()
  if (!data) return <Loading error={error} />
  const route = (n, v) => {
    const [type, id] = v.split('|')
    run(() => api.put(`cc/numbers/${n.id}/route`, { type, id }), 'Número asignado').then(reload)
  }
  const free = (n) => confirm(`¿Liberar ${n.number}? Sus llamadas dejan de entrar a «${n.dest.name}».`) && run(() => api.put(`cc/numbers/${n.id}/route`, { type: null }), 'Número liberado').then(reload)
  return (
    <>
      <PageHead title="Números" sub="Cada número de entrada llega a una sola campaña o a un solo IVR. Para marcar, un mismo número puede servir a varias campañas." />
      <div class="card">
        {data.items.length === 0 ? (
          <p class="muted" style="margin:0">Todavía no hay números en este Contact Center. Zentekia los da de alta; escríbenos para agregar uno.</p>
        ) : (
          <div class="tbl-wrap">
            <table class="tbl">
              <thead><tr><th>Número</th><th>Entrada: a dónde llega</th><th>Salida: campañas que marcan con él</th></tr></thead>
              <tbody>
                {data.items.map((n) => (
                  <tr key={n.id}>
                    <td><b class="mono">{n.number}</b>{n.label && <div class="small muted">{n.label}</div>}</td>
                    <td>
                      {!n.can_in ? <span class="small muted">Solo de salida</span> : n.dest ? (
                        <span class="cc-route"><span>{n.dest.type === 'ivr' ? 'IVR' : 'Campaña'} <a href={`#/${n.dest.type === 'ivr' ? 'ivr' : 'campanas'}/${n.dest.id}`}>{n.dest.name}</a></span>{!readOnly && <button type="button" class="link" disabled={busy} onClick={() => free(n)}>Liberar</button>}</span>
                      ) : (
                        <select value="" disabled={busy || readOnly} aria-label={`Destino de ${n.number}`} onChange={(e) => route(n, e.target.value)}>
                          <option value="">Sin destino: elige…</option>
                          <optgroup label="Campañas">{data.campaigns.filter((c) => c.status !== 'archived').map((c) => <option key={c.id} value={`campaign|${c.id}`}>{c.name}{c.status === 'active' ? '' : ' (en pausa)'}</option>)}</optgroup>
                          <optgroup label="IVR">{data.ivrs.map((c) => <option key={c.id} value={`ivr|${c.id}`}>{c.name}{c.status === 'active' ? '' : ' (en pausa)'}</option>)}</optgroup>
                        </select>
                      )}
                    </td>
                    <td class="small">{!n.can_out ? <span class="muted">Solo de entrada</span> : n.out.length ? n.out.join(', ') : <span class="muted">Ninguna</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <p class="small muted" style="margin-bottom:0">Para mover un número a otro destino, primero libéralo. Un número sin destino lo contesta el IVR activo que atiende «todos», si hay uno. Los números de salida se eligen en cada campaña, en «Canales».</p>
      </div>
    </>
  )
}

const useNumbers = (api) => useLoad(() => api.get('cc/numbers')).data

/**
 * ¿La campaña recibe, llama o ambas? No se guarda aparte: «solo entrada» es el modo «Solo entrantes» del marcador, y
 * recibe quien tiene un número de entrada o un IVR que le manda llamadas. `both` = se eligió «Ambas» y aún falta el número.
 */
export function phoneUse({ cfg, c, numbers, inIds, both }) {
  const ivrs = (numbers?.ivrs ?? []).filter((i) => i.campaigns.includes(c.id))
  const receives = inIds.length > 0 || ivrs.length > 0
  return { ivrs, receives, on: cfg.voice || receives, dir: cfg.dialer.mode === 'inbound' ? 'in' : receives || both ? 'both' : 'out' }
}

const DIRS = [
  ['in', 'Solo entrada', 'Recibe llamadas y no marca.'],
  ['out', 'Solo salida', 'Los asesores o el marcador llaman.'],
  ['both', 'Entrada y salida', 'Recibe llamadas y también marca.'],
]
export const DIR_LABEL = Object.fromEntries(DIRS.map(([k, t]) => [k, t]))

/** Teléfono de la campaña: dirección y números de entrada y de salida entre los disponibles del Contact Center */
export function CampaignPhone({ c, numbers, inIds, setIn, use, setDir, d, set, ro }) {
  if (!numbers) return <p class="small muted">Cargando números…</p>
  const { dir, ivrs, receives } = use
  const ivrNames = ivrs.map((i) => `«${i.name}»`).join(', ')
  const ins = numbers.items.filter((n) => n.can_in)
  return (
    <div class="cc-telnums">
      <div class="cc-dirs" role="radiogroup" aria-label="Uso del teléfono">
        {DIRS.map(([k, t, s]) => {
          const off = k === 'out' && ivrs.length > 0
          return (
            <label key={k} class={'cc-dir' + (dir === k ? ' on' : '') + (off ? ' off' : '')}>
              <input type="radio" name="phone-dir" checked={dir === k} disabled={ro || off} onChange={() => setDir(k)} />
              <span><b>{t}</b><span class="small muted">{off ? `Recibe por el IVR ${ivrNames}. Quítala ahí para dejarla solo de salida.` : s}</span></span>
            </label>
          )
        })}
      </div>
      {numbers.items.length === 0 && <div class="alert alert-warn small">Este Contact Center todavía no tiene números. Zentekia los da de alta; escríbenos para agregar uno y aquí podrás elegirlo.</div>}
      {dir !== 'out' && (
        <section>
          <div class="l">Números de entrada</div>
          {ivrs.map((i) => <p key={i.id} class="small" style="margin:4px 0">También recibe por el IVR <a href={`#/ivr/${i.id}`}>{i.name}</a>{i.status === 'active' ? '' : ' (en pausa)'}{i.numbers.length > 0 && <>: <span class="mono">{i.numbers.join(', ')}</span></>}</p>)}
          {numbers.items.length > 0 && ins.length === 0 && <p class="small muted">Ninguno de tus números recibe llamadas. Pide a Zentekia que habilite uno para entrada.</p>}
          {ins.map((n) => {
            const other = n.dest && !(n.dest.type === 'campaign' && n.dest.id === c.id)
            return (
              <label key={n.id} class="check cc-check">
                <input type="checkbox" checked={inIds.includes(n.id)} disabled={ro || other} onChange={(e) => setIn(e.target.checked ? [...inIds, n.id] : inIds.filter((x) => x !== n.id))} />
                <span><span class="mono">{n.number}</span>{n.label ? ` · ${n.label}` : ''}{other && <span class="small muted" style="display:block">Lo usa {n.dest.type === 'ivr' ? 'el IVR' : 'la campaña'} «{n.dest.name}». <a href="#/numeros">Liberar en Números</a></span>}</span>
              </label>
            )
          })}
          {!receives && ins.length > 0 && <p class="small cc-warn">{dir === 'in' ? 'Falta por dónde entran las llamadas: elige un número o agrega la campaña a un IVR.' : 'Elige un número o agrega la campaña a un IVR. Sin eso queda como solo salida.'} <a href="#/ivr">Ver IVR</a></p>}
        </section>
      )}
      {dir === 'in' && d.out_numbers.length > 0 && <p class="small muted">Las llamadas agendadas salen con <span class="mono">{d.out_numbers.join(', ')}</span>. {!ro && <button type="button" class="link" onClick={() => set({ out_numbers: [] })}>Quitar</button>}</p>}
      {dir !== 'in' && numbers.items.length > 0 && <OutNumbers items={numbers.items.filter((n) => n.can_out)} c={c} d={d} set={set} ro={ro} />}
    </div>
  )
}

/** Con qué números sale la campaña y en qué orden */
function OutNumbers({ items, c, d, set, ro }) {
  const on = d.out_numbers
  const gone = on.filter((x) => !items.some((n) => n.number === x))
  const toggle = (x, v) => set({ out_numbers: v ? [...on, x] : on.filter((y) => y !== x) })
  const first = (x) => set({ out_numbers: [x, ...on.filter((y) => y !== x)] })
  return (
    <section>
      <div class="l">Números de salida</div>
      {items.length === 0 && <p class="small muted">Ninguno de tus números puede hacer llamadas. Pide a Zentekia que habilite uno; mientras, se usa el número general de la cuenta.</p>}
      {[...on.filter((x) => !gone.includes(x)), ...items.map((n) => n.number).filter((x) => !on.includes(x))].map((x) => {
        const n = items.find((y) => y.number === x)
        const pos = on.indexOf(x)
        const shared = n.out.filter((name) => name !== c.name)
        return (
          <div key={x} class="cc-outnum">
            <label class="check"><input type="checkbox" checked={pos >= 0} disabled={ro} onChange={(e) => toggle(x, e.target.checked)} /> <span><span class="mono">{x}</span>{n.label ? ` · ${n.label}` : ''}{shared.length > 0 && <span class="small muted" style="display:block">También lo usa {shared.join(', ')}</span>}</span></label>
            {d.out_pick === 'priority' && pos === 0 && on.length > 1 && <span class="small muted">Primero</span>}
            {d.out_pick === 'priority' && pos > 0 && !ro && <button type="button" class="link small" onClick={() => first(x)}>Poner primero</button>}
          </div>
        )
      })}
      {gone.map((x) => <div key={x} class="alert alert-warn small">{x} ya no puede hacer llamadas. {!ro && <button type="button" class="link" onClick={() => toggle(x, false)}>Quitar</button>}</div>)}
      {on.length === 0 && items.length > 0 && <p class="small muted">Sin elegir ninguno se usa el número general de la cuenta.</p>}
      {on.length > 1 && (
        <Field label="Si hay varios">
          <select value={d.out_pick} disabled={ro} onChange={(e) => set({ out_pick: e.target.value })}>
            <option value="rotate">Rotar: uno distinto en cada llamada</option>
            <option value="priority">Prioridad: siempre el primero disponible</option>
          </select>
        </Field>
      )}
    </section>
  )
}

const RESULTS = [['no_answer', 'No contesta'], ['busy', 'Ocupado'], ['machine', 'Buzón de voz'], ['failed', 'Fallida (número inválido o sin ruta)']]
/** Reintentos según cómo terminó la llamada */
export function RetryRules({ d, set, ro }) {
  const rule = (k, patch) => set({ retry_rules: { ...d.retry_rules, [k]: { ...d.retry_rules[k], ...patch } } })
  return (
    <div class="card">
      <div class="card-title">Reintentos según el resultado</div>
      <p class="small muted" style="margin-top:0">Hasta {d.retries} intentos en total y {d.daily_max} por día. Al acabarse, el contacto queda «Agotado».</p>
      <div class="cc-retry">
        {RESULTS.map(([k, t]) => {
          const r = d.retry_rules[k]
          return (
            <div key={k}>
              <label class="check"><input type="checkbox" checked={r.retry} disabled={ro} onChange={(e) => rule(k, { retry: e.target.checked })} /> <span>{t}</span></label>
              {r.retry ? (
                <label class="small muted cc-retry-gap">esperar <input type="number" min="0" max="43200" value={r.gap_min ?? ''} placeholder={String(d.retry_gap_min)} aria-label={`Minutos de espera: ${t}`} disabled={ro} onInput={(e) => rule(k, { gap_min: e.target.value === '' ? null : Number(e.target.value) })} /> min</label>
              ) : <span class="small muted">no se vuelve a llamar</span>}
            </div>
          )
        })}
      </div>
      <RetryCodes d={d} set={set} ro={ro} />
    </div>
  )
}

export function RedialAgenda({ api, d, set, cfg, up, ro }) {
  const data = useNumbers(api)
  const rd = d.redial
  const items = (data?.items ?? []).filter((n) => n.can_out)
  return (
    <div class="card">
      <div class="card-title">Remarcado y agendas</div>
      <label class="check"><input type="checkbox" checked={rd.enabled} disabled={ro || (!rd.enabled && !items.length)} onChange={(e) => set({ redial: { enabled: e.target.checked, number: rd.number || items[0]?.number || '' } })} /> <span>Permitir remarcado<div class="small muted">Los asesores pueden llamar desde la ficha del contacto o a un número suelto. Respeta horario, intentos y lista de exclusión.</div></span></label>
      {data && !items.length && <p class="small muted">Para activarlo hace falta un número habilitado para salida.</p>}
      {rd.enabled && (
        <Field label="Número con el que se remarca *">
          <select value={rd.number} disabled={ro} onChange={(e) => set({ redial: { ...rd, number: e.target.value } })}>
            {!items.some((n) => n.number === rd.number) && <option value={rd.number}>{rd.number ? `${rd.number} (ya no puede llamar)` : 'Elige un número'}</option>}
            {items.map((n) => <option key={n.id} value={n.number}>{n.number}{n.label ? ` · ${n.label}` : ''}</option>)}
          </select>
        </Field>
      )}
      <Field label="Cuando llega la hora de una llamada agendada">
        <select value={cfg.agenda.action} disabled={ro} onChange={(e) => up({ agenda: { action: e.target.value } })}>
          <option value="notify">Avisar al asesor, y él llama</option>
          <option value="dial">Marcar sola en cuanto el asesor esté libre</option>
        </select>
      </Field>
    </div>
  )
}
