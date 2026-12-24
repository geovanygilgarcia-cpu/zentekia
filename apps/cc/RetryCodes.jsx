/*
  Reintentos por código SIP (dentro de «Reintentos según el resultado»). Cada código puede tener su propia regla, que
  manda sobre la del resultado; sin ella vale la del resultado. Se guarda en dialer.retry_codes.
  Las causas Q.850 y GSM son solo consulta: el proveedor no las manda con la llamada. Catálogo: worker/src/lib/sip-codes.ts
*/
import { useState } from 'preact/hooks'
import { CAUSES, causesOf, RECOMMENDED_CODES, SIP_CODES, SIP_GROUPS, SIP_INFO } from '../../worker/src/lib/sip-codes.ts'

const fold = (s) => String(s).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
const hit = (q, ...parts) => fold(parts.filter(Boolean).join(' ')).includes(q)

export function RetryCodes({ d, set, ro }) {
  const [text, setText] = useState('')
  const [all, setAll] = useState(false)
  const own = d.retry_codes
  const count = Object.keys(own).length
  const q = fold(text.trim())
  const put = (code, rule) => {
    const next = { ...own }
    if (rule) next[code] = rule
    else delete next[code]
    set({ retry_codes: next })
  }
  // Con regla propia se ve siempre, aunque sea poco común
  const shown = SIP_CODES.filter((c) => (q ? hit(q, c.code, c.name, c.label) : all || c.common || own[c.code]))
  const causes = CAUSES.filter((c) => !q || hit(q, c.code, c.q850, c.gsm, c.label))
  const info = SIP_INFO.filter((c) => !q || hit(q, ...c))
  const recommend = () => (!count || confirm('¿Cambiar las reglas por código que tiene la campaña por las recomendadas?')) && set({ retry_codes: { ...RECOMMENDED_CODES } })
  return (
    <details class="cc-help cc-sip">
      <summary>Por código SIP <span class="small muted">{count ? `${count} con regla propia` : 'sin reglas propias'}</span></summary>
      <p class="small muted">Cuando una llamada no entra, la red dice por qué con un código. Aquí decides qué hacer con cada uno. La regla del código manda sobre la del resultado, y siempre se respetan los intentos en total y por día.</p>
      <div class="cc-sip-bar">
        <input type="search" value={text} maxLength={40} placeholder="Buscar: 503, ocupado, congestión…" aria-label="Buscar código" onInput={(e) => setText(e.target.value)} />
        {!ro && <button type="button" class="b b-outline b-sm" onClick={recommend}>Usar recomendados</button>}
        {!ro && count > 0 && <button type="button" class="link" onClick={() => confirm('¿Quitar todas las reglas por código? Vuelve a valer solo la del resultado.') && set({ retry_codes: {} })}>Quitar todas</button>}
      </div>
      {SIP_GROUPS.map((g) => {
        const items = shown.filter((c) => c.group === g.key)
        return items.length > 0 && (
          <section key={g.key} class="cc-sip-g">
            <b>{g.title}</b>
            <div class="small muted">{g.hint}</div>
            {items.map((c) => <Row key={c.code} c={c} rule={own[c.code]} gap={d.retry_gap_min} ro={ro} put={put} />)}
          </section>
        )
      })}
      {q && !shown.length && <p class="small muted">Ningún código SIP de falla coincide.</p>}
      {!q && <button type="button" class="link small" onClick={() => setAll(!all)}>{all ? 'Ver solo los comunes' : `Ver todos los códigos SIP (${SIP_CODES.length})`}</button>}
      <details class="cc-sip-ref" open={Boolean(q && !shown.length && (causes.length || info.length))}>
        <summary>Equivalencias Q.850 y GSM</summary>
        <p class="small muted">Solo de consulta. Twilio manda el código SIP de cada llamada, no la causa Q.850 ni la GSM; para decidir el reintento usa el SIP equivalente.</p>
        {causes.length > 0 && (
          <div class="tbl-wrap">
            <table class="tbl">
              <thead><tr><th>Causa</th><th>Qué significa</th><th>Q.850</th><th>GSM</th><th>SIP</th></tr></thead>
              <tbody>
                {causes.map((c) => (
                  <tr key={c.code}>
                    <td class="mono">{c.code}</td>
                    <td class="small">{c.label}</td>
                    <td class="small muted">{c.q850 ?? '—'}</td>
                    <td class="small muted">{c.gsm === true ? 'Igual' : (c.gsm ?? '—')}</td>
                    <td class="mono">{c.sip.join(', ') || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {info.length > 0 && <p class="small muted">Códigos SIP que no son fallas, por eso no llevan regla: {info.map(([n, , t]) => `${n} ${t.toLowerCase()}`).join(' · ')}.</p>}
      </details>
    </details>
  )
}

function Row({ c, rule, gap, ro, put }) {
  const causes = causesOf(c.code)
  return (
    <div class="cc-sip-row">
      <span class="mono cc-sip-n">{c.code}</span>
      <div>
        {c.label}
        <div class="small muted">{c.name}{causes.length > 0 && ` · Q.850 ${causes.join(', ')}`}</div>
      </div>
      <div class="cc-sip-act">
        <select value={rule ? (rule.retry ? 'yes' : 'no') : ''} disabled={ro} aria-label={`Qué hacer con ${c.code} ${c.label}`} onChange={(e) => put(c.code, e.target.value ? { retry: e.target.value === 'yes', gap_min: rule?.gap_min ?? null } : null)}>
          <option value="">Según el resultado</option>
          <option value="yes">Volver a llamar</option>
          <option value="no">No volver a llamar</option>
        </select>
        {rule?.retry && (
          <label class="small muted cc-retry-gap">esperar <input type="number" min="0" max="43200" value={rule.gap_min ?? ''} placeholder={String(gap)} aria-label={`Minutos de espera: ${c.code}`} disabled={ro} onInput={(e) => put(c.code, { retry: true, gap_min: e.target.value === '' ? null : Number(e.target.value) })} /> min</label>
        )}
      </div>
    </div>
  )
}
