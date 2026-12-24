/*
  «¿Por qué no entra mi llamada?»: revisión de la campaña en este momento (cc/campaigns/:id/inbound-check).
  Verde = bien · amarillo = entra, pero hay algo que saber · rojo = aquí se detiene · «?» = no se puede comprobar.
*/
import { date } from '../shared/api.js'
import { toast } from '../shared/toast.jsx'
import { Loading, useLoad } from '../portal/sections/common.jsx'
import { Icon } from '../portal/sections/icons.jsx'
import { Modal } from './lib.jsx'

const MARK = { ok: ['✓', 'Bien'], warn: ['!', 'Atención'], bad: ['✕', 'Aquí se detiene'], unknown: ['?', 'Por confirmar'] }
const VERDICT = {
  ok: ['alert-ok', 'Una llamada real llegaría a un asesor en este momento.'],
  warn: ['alert-warn', 'Las llamadas entran, pero revisa lo que está en amarillo.'],
  unknown: ['alert-warn', 'No encontré fallas, pero falta confirmar lo marcado con «?».'],
  bad: ['alert-danger', 'En este momento una llamada no llegaría a un asesor. Corrige lo que está en rojo.'],
}

function Checks({ items, onClose }) {
  const copy = (text) => navigator.clipboard.writeText(text).then(() => toast('Copiado')).catch(() => toast('Selecciónalo y cópialo a mano'))
  return (
    <ul class="cc-checks">
      {items.map((k, i) => (
        <li key={i} class={'is-' + k.state}>
          <span class="cc-check-mark" role="img" aria-label={MARK[k.state][1]}>{MARK[k.state][0]}</span>
          <div>
            <b>{k.title}</b>
            {k.detail && <div class="small muted">{k.detail}</div>}
            {k.copy && <div class="small cc-check-url"><span class="mono">{k.copy}</span> <button type="button" class="link" onClick={() => copy(k.copy)}>Copiar</button></div>}
            {k.fix && <a class="small" href={k.fix.href} onClick={onClose}>{k.fix.label}</a>}
          </div>
        </li>
      ))}
    </ul>
  )
}

export function InboundCheck({ api, id, dirty, onClose }) {
  const { data, error, reload } = useLoad(() => api.get(`cc/campaigns/${id}/inbound-check`), [id])
  return (
    <Modal title="¿Por qué no entra mi llamada?" onClose={onClose}>
      {dirty && <div class="alert alert-warn small" style="margin-bottom:12px">Tienes cambios sin guardar: esta revisión usa lo último que guardaste.</div>}
      {!data ? <Loading error={error} /> : (
        <>
          <div class={'alert small ' + VERDICT[data.state][0]} role="status"><b>{VERDICT[data.state][1]}</b></div>
          <div class="l cc-check-h">La campaña</div>
          <Checks items={data.checks} onClose={onClose} />
          {data.routes.map((r, i) => (
            <div key={i}>
              <div class="l cc-check-h">{r.type === 'ivr' ? r.title : `Número ${r.title}`}</div>
              <Checks items={r.checks} onClose={onClose} />
            </div>
          ))}
          <p class="small muted" style="margin:14px 0 0">{data.last ? <>Última llamada real: {date(data.last.at)} · {data.last.label}{data.last.path ? ` · ${data.last.path}` : ''}</> : 'Todavía no ha llegado ninguna llamada real por aquí.'} Revisado: {date(data.checked_at)}</p>
          {error && <p class="small cc-bad" role="alert">No se pudo volver a revisar: {error}</p>}
        </>
      )}
      <div class="cc-modal-foot">
        <button type="button" class="b b-outline" onClick={reload}><Icon name="refresh" size={14} /> Revisar otra vez</button>
        <button type="button" class="b b-primary" onClick={onClose}>Cerrar</button>
      </div>
    </Modal>
  )
}
