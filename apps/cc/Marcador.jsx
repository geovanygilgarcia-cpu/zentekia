/*
  Marcador (agente): trabaja la lista de la campaña contacto por contacto (vista previa / progresivo).
  El sistema entrega el siguiente contacto disponible (respeta exclusiones, reintentos y tiempo mínimo entre
  intentos); el agente llama, llena el formulario y tipifica. Predictivo y automático llegan con la telefonía.
*/
import { Fragment } from 'preact'
import { useEffect, useState } from 'preact/hooks'
import { toast } from '../shared/toast.jsx'
import { Field, PageHead, useAction } from '../portal/sections/common.jsx'
import { Icon } from '../portal/sections/icons.jsx'
import { DispositionPicker, FormFields } from './Workspace.jsx'

export default function Marcador({ api, me, readOnly }) {
  const active = me.campaigns.filter((c) => c.status === 'active')
  const [camp, setCamp] = useState(active[0]?.id || '')
  const [cur, setCur] = useState(null)
  const [form, setForm] = useState({})
  const [code, setCode] = useState('')
  const [note, setNote] = useState('')
  const [cb, setCb] = useState('')
  const [auto, setAuto] = useState(true)
  const [busy, run] = useAction()
  useEffect(() => setCur(null), [camp])
  const next = async () => {
    const r = await run(() => api.post('cc/dialer/next', { campaign_id: camp }))
    if (r) {
      setCur(r)
      setForm({})
      setCode('')
      setNote('')
      setCb('')
      if (!r.contact) toast('No hay contactos disponibles por ahora')
    }
  }
  const save = async (e) => {
    e.preventDefault()
    const outcome = cur.campaign.dispositions.find((d) => d.code === code.split('/')[0])?.outcome
    const r = await run(() => api.post(`cc/dialer/contacts/${cur.contact.id}/result`, { code, form, note: note || undefined, callback_at: outcome === 'callback' && cb ? new Date(cb).getTime() : undefined }), 'Resultado guardado')
    if (r) {
      setCur({ ...cur, contact: null })
      // Progresivo: el siguiente llega solo después de la postllamada
      if (auto && cur.campaign.dialer.mode !== 'preview') setTimeout(next, (r.wrap_sec || 0) * 1000 + 300)
    }
  }
  if (!active.length)
    return (
      <>
        <PageHead title="Marcador" sub="Listas de contactos de las campañas activas." />
        <div class="card"><p class="muted">No hay campañas activas con marcador. Pide a tu supervisor que active una e importe su lista.</p></div>
      </>
    )
  const c = cur?.contact
  const outcome = cur && code ? cur.campaign.dispositions.find((d) => d.code === code.split('/')[0])?.outcome : null
  return (
    <>
      <PageHead title="Marcador" sub="Trabaja la lista contacto por contacto: llama, llena el formulario y tipifica. Los reintentos se programan solos." />
      <div class="cc-toolbar">
        <label class="cc-inline">
          Campaña
          <select value={camp} onChange={(e) => setCamp(e.target.value)}>{active.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}</select>
        </label>
        <label class="check small"><input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} /> Siguiente automático (progresivo)</label>
        {cur?.stats && <span class="small muted">{cur.stats.pending} pendientes · {cur.stats.done} terminados</span>}
      </div>
      {cur && (cur.campaign.dialer.mode === 'predictive' || cur.campaign.dialer.mode === 'auto') && <div class="alert alert-warn small" style="margin-bottom:12px">La campaña está en modo {cur.campaign.dialer.mode === 'predictive' ? 'predictivo' : 'automático'}, que necesita telefonía. Mientras tanto se trabaja en modo progresivo.</div>}
      {!c ? (
        <div class="card cc-dial-empty">
          <Icon name="phone" size={26} />
          <p>{cur && !cur.contact ? 'No hay contactos disponibles ahora. Los reintentos aparecerán cuando les toque.' : 'Pide el siguiente contacto de la lista.'}</p>
          <button class="b b-primary" disabled={busy || readOnly || !camp} onClick={next}>Siguiente contacto</button>
        </div>
      ) : (
        <div class="cols">
          <div class="col-main">
            <div class="card">
              <div class="cc-dial-head">
                <div>
                  <div class="cc-dial-name">{c.name || 'Sin nombre'}</div>
                  <div class="mono">{c.phone ? (c.phone.length > 10 ? `+${c.phone}` : c.phone) : ''}{c.email ? ` · ${c.email}` : ''}</div>
                  <div class="small muted">Intento {c.attempts} de {cur.campaign.dialer.retries}{c.last_code ? ` · último: ${c.last_code}` : ''}</div>
                </div>
                <div class="cc-dial-actions">
                  {c.phone && <a class="b b-primary" href={`tel:${c.phone.length > 10 ? '+' : ''}${c.phone}`}><Icon name="phone" size={14} /> Llamar</a>}
                  {/* wa.me necesita lada de país: a 10 dígitos se asume México (52) */}
                  {c.phone && <a class="b b-outline" href={`https://wa.me/${c.phone.length === 10 ? `52${c.phone}` : c.phone}`} target="_blank" rel="noopener noreferrer"><Icon name="whatsapp" size={14} /> WhatsApp</a>}
                </div>
              </div>
              {Object.keys(c.data).length > 0 && (
                <dl class="lead-facts" style="margin-top:12px">
                  {Object.entries(c.data).map(([k, v]) => (
                    <Fragment key={k}>
                      <dt class="muted">{k}</dt>
                      <dd style="margin:0">{v}</dd>
                    </Fragment>
                  ))}
                </dl>
              )}
              <p class="small muted" style="margin-bottom:0">«Llamar» abre el teléfono o softphone de tu equipo. El softphone integrado llega con la telefonía.</p>
            </div>
          </div>
          <div class="col-side">
            <form class="card" onSubmit={save}>
              <div class="card-title">Formulario y tipificación</div>
              <FormFields fields={cur.campaign.form} values={form} set={setForm} disabled={readOnly} />
              <DispositionPicker tree={cur.campaign.dispositions} value={code} onChange={setCode} disabled={readOnly} />
              {outcome === 'callback' && <Field label="Volver a llamar el"><input type="datetime-local" value={cb} onInput={(e) => setCb(e.target.value)} /></Field>}
              <Field label="Nota"><input value={note} maxLength={2000} onInput={(e) => setNote(e.target.value)} /></Field>
              <button class="b b-primary" disabled={busy || readOnly || !code}>Guardar resultado</button>
            </form>
          </div>
        </div>
      )}
    </>
  )
}
