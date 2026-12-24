/*
  Plantillas de WhatsApp (HSM) de los números del Contact Center: estado en Meta (aprobada, pendiente,
  rechazada y motivo) y alta de plantillas nuevas con vista previa. Sirven igual para flujos, campañas,
  agentes humanos y agentes de IA: no dependen de la IA.
*/
import { useState } from 'preact/hooks'
import { toast } from '../shared/toast.jsx'
import { Field, Loading, PageHead, useAction, useLoad } from '../portal/sections/common.jsx'
import { Icon } from '../portal/sections/icons.jsx'
import { Modal } from './lib.jsx'

const ST = { APPROVED: ['Aprobada', 'st-ok'], PENDING: ['Pendiente', 'st-warn'], REJECTED: ['Rechazada', 'st-bad'], PAUSED: ['Pausada', 'st-warn'], DISABLED: ['Deshabilitada', 'st-off'] }
const CAT = { UTILITY: 'Utilidad', MARKETING: 'Marketing', AUTHENTICATION: 'Autenticación' }

export default function Plantillas({ api, readOnly }) {
  const { data, error, reload } = useLoad(() => api.get('cc/templates'))
  const [nueva, setNueva] = useState(null)
  if (!data) return <Loading error={error} />
  return (
    <>
      <PageHead title="Plantillas de WhatsApp" sub="Las plantillas aprobadas sirven para escribir fuera de la ventana de 24 h, en flujos, campañas y envíos a listas. No dependen de la IA." />
      {data.channels.length === 0 && <div class="card"><p class="muted">Ningún canal de este Contact Center tiene WhatsApp conectado. Conéctalo en <a href="#/canales">Canales</a> → WhatsApp.</p></div>}
      {data.channels.map((ch) => (
        <div class="card" key={ch.channel_id}>
          <div class="card-title" style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap">
            <span><Icon name="whatsapp" size={14} /> Cuenta {ch.phone} <span class="small muted">· {ch.agent} · {ch.provider}</span></span>
            {!readOnly && <button class="b b-primary b-sm" onClick={() => setNueva(ch)}><Icon name="plus" size={14} /> Nueva plantilla</button>}
          </div>
          {ch.error ? (
            <div class="alert alert-warn small">{ch.error}</div>
          ) : ch.items.length === 0 ? (
            <p class="small muted">Este número todavía no tiene plantillas.</p>
          ) : (
            <div class="tbl-wrap">
              <table class="tbl">
                <thead><tr><th>Nombre</th><th>Categoría</th><th>Idioma</th><th>Estado</th><th>Uso</th></tr></thead>
                <tbody>
                  {ch.items.map((t) => {
                    const [label, cls] = ST[t.status] || [t.status, 'st-off']
                    return (
                      <tr key={`${t.name}|${t.language}`}>
                        <td><b class="mono">{t.name}</b><div class="small muted cc-ellipsis">{t.body}</div></td>
                        <td class="small">{CAT[t.category] || t.category || '—'}</td>
                        <td class="small mono">{t.language}</td>
                        <td><span class={'cc-pill ' + cls}>{label}</span>{t.reason && <div class="small muted">{t.reason}</div>}</td>
                        <td class="small">{t.status === 'APPROVED' ? (t.supported ? 'Bandeja, flujos y campañas' : 'Necesita imagen o botones variables') : t.status === 'REJECTED' ? 'Revisar motivo' : '—'}</td>
                      </tr>
                    )
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      ))}
      {nueva && <NewTemplate api={api} ch={nueva} onClose={() => setNueva(null)} done={() => { setNueva(null); reload() }} />}
    </>
  )
}

function NewTemplate({ api, ch, onClose, done }) {
  const [t, setT] = useState({ name: '', language: 'es_MX', category: 'UTILITY', header: '', body: 'Hola {{1}}, tu pago de {{2}} vence el {{3}}.', footer: '', buttons: [] })
  const [ex, setEx] = useState(['Ana', '$1,250', '20 de enero'])
  const [btn, setBtn] = useState('')
  const [busy, run] = useAction()
  const vars = [...new Set([...t.body.matchAll(/\{\{\s*(\d+)\s*\}\}/g)].map((m) => m[1]))].length
  const examples = Array.from({ length: vars }, (_, i) => ex[i] ?? '')
  const preview = t.body.replace(/\{\{\s*(\d+)\s*\}\}/g, (_m, n) => examples[Number(n) - 1] || `{{${n}}}`)
  const go = async (e) => {
    e.preventDefault()
    const r = await run(() => api.post('cc/templates', { channel_id: ch.channel_id, ...t, header: t.header || undefined, footer: t.footer || undefined, examples }))
    if (r) {
      toast('Plantilla enviada a revisión de Meta')
      done()
    }
  }
  return (
    <Modal title={`Nueva plantilla · ${ch.phone}`} onClose={onClose} wide>
      <form class="cc-tpl-form" onSubmit={go}>
        <div>
          <div class="cc-grid2">
            <Field label="Nombre" hint="minúsculas, números y guion bajo"><input value={t.name} required maxLength={512} onInput={(e) => setT({ ...t, name: e.target.value.toLowerCase().replace(/[^a-z0-9_]/g, '_') })} placeholder="recordatorio_pago" /></Field>
            <Field label="Categoría"><select value={t.category} onChange={(e) => setT({ ...t, category: e.target.value })}>{Object.entries(CAT).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select></Field>
            <Field label="Idioma"><input value={t.language} maxLength={15} onInput={(e) => setT({ ...t, language: e.target.value })} /></Field>
            <Field label="Encabezado (opcional)"><input value={t.header} maxLength={60} onInput={(e) => setT({ ...t, header: e.target.value })} /></Field>
          </div>
          <Field label="Cuerpo" hint="Variables: {{1}}, {{2}}… En campañas se mapean a campos del contacto."><textarea rows="4" maxLength={1024} required value={t.body} onInput={(e) => setT({ ...t, body: e.target.value })} /></Field>
          {examples.map((v, i) => <Field key={i} label={`Ejemplo de {{${i + 1}}}`}><input value={v} required maxLength={200} onInput={(e) => setEx(Object.assign([...examples], { [i]: e.target.value }))} /></Field>)}
          <Field label="Pie (opcional)"><input value={t.footer} maxLength={60} onInput={(e) => setT({ ...t, footer: e.target.value })} /></Field>
          <Field label="Botones de respuesta rápida (máx. 3)">
            <div class="cc-tags">
              {t.buttons.map((b) => <span key={b} class="cc-tag">{b} <button type="button" class="link" onClick={() => setT({ ...t, buttons: t.buttons.filter((x) => x !== b) })}>✕</button></span>)}
              {t.buttons.length < 3 && <input class="cc-tag-input" value={btn} maxLength={25} placeholder="Pagar ahora + Enter" onInput={(e) => setBtn(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); if (btn.trim()) setT({ ...t, buttons: [...t.buttons, btn.trim()] }); setBtn('') } }} />}
            </div>
          </Field>
        </div>
        <div>
          <span class="lead-sec-t">Vista previa</span>
          <div class="cc-wa-phone">
            <div class="cc-wa-bubble">
              {t.header && <b>{t.header}</b>}
              <div style="white-space:pre-wrap">{preview}</div>
              {t.footer && <div class="small muted">{t.footer}</div>}
            </div>
            {t.buttons.map((b) => <div key={b} class="cc-wa-btn">{b}</div>)}
          </div>
          <p class="small muted">Meta revisa cada plantilla (de minutos a 24 h). Aparece como «Pendiente» hasta que la aprueben.</p>
        </div>
        <div class="cc-modal-foot" style="grid-column:1/-1">
          <button type="button" class="b" onClick={onClose}>Cancelar</button>
          <button class="b b-primary" disabled={busy || !t.name || !t.body.trim()}>Enviar a revisión</button>
        </div>
      </form>
    </Modal>
  )
}
