/*
  Marcador (asesor).
    Automático (predictivo, progresivo con marcación automática): el asesor se conecta al marcador de la campaña
      y espera; el sistema marca, descarta buzones y no contesta, y le pasa la llamada al contestar una persona.
      Al colgar llena el formulario y tipifica; después de la postllamada recibe la siguiente.
    Manual (vista previa o progresivo manual): pide el siguiente contacto, lo revisa y llama con un clic desde el
      softphone (o desde su teléfono), llena el formulario y tipifica. Los reintentos se programan solos.
  Entrantes: si un IVR manda llamadas a la campaña, el asesor se conecta y las recibe (también en campañas manuales
    o de «solo entrantes»).
  La conexión, la llamada y el borrador viven en dialer.jsx: siguen vivos al cambiar de sección.
  Sin Twilio todo funciona con la telefonía simulada (el resultado depende del último dígito del número).
*/
import { Fragment } from 'preact'
import { useEffect, useState } from 'preact/hooks'
import { date } from '../shared/api.js'
import { toast } from '../shared/toast.jsx'
import { Field, PageHead, useAction } from '../portal/sections/common.jsx'
import { Icon } from '../portal/sections/icons.jsx'
import { DispositionPicker } from './Workspace.jsx'
import { FormFields } from './FormFields.jsx'
import { DraftNote, useDraft } from './draft.jsx'
import { formValues } from '../../worker/src/lib/form-rules.ts'
import { IvrData, can, phoneText } from './lib.jsx'
import { PersonPanel } from './Contactos.jsx'
import { SoftphoneBar } from './Softphone.jsx'
import { WhenFields, whenBody } from './Agenda.jsx'
import { ContactCalls } from './Llamadas.jsx'

const MODE_LABEL = { preview: 'Vista previa', progressive: 'Progresivo', predictive: 'Predictivo', auto: 'Automático', inbound: 'Solo entrantes' }

export default function Marcador({ api, me, dialer, agenda, callNow, readOnly }) {
  const { active, camp, pick, s } = dialer
  if (!active.length)
    return (
      <>
        <PageHead title="Marcador" sub="Listas de contactos de las campañas activas." />
        <div class="card"><p class="muted">No hay campañas activas con marcador. Pide a tu supervisor que active una e importe su lista.</p></div>
      </>
    )
  const mode = active.find((c) => c.id === camp)?.dialer || 'progressive'
  return (
    <>
      <PageHead title="Marcador" sub="El sistema marca y te pasa las llamadas que contesta una persona, o trabajas la lista contacto por contacto." />
      <div class="cc-toolbar">
        <label class="cc-inline">
          Campaña
          <select value={camp} disabled={s?.call?.live} title={s?.call?.live ? 'Termina la llamada para cambiar de campaña' : undefined} onChange={(e) => pick(e.target.value)}>{active.map((x) => <option key={x.id} value={x.id}>{x.name} · {MODE_LABEL[x.dialer] || x.dialer}</option>)}</select>
        </label>
        {!readOnly && <DialNumber api={api} camp={camp} agenda={agenda} dialer={dialer} callNow={callNow} />}
      </div>
      <Session key={camp} agenda={agenda} api={api} me={me} camp={camp} mode={mode} dialer={dialer} readOnly={readOnly} />
    </>
  )
}

/** Llamar a un número suelto con el remarcado de la campaña: el contacto se busca o se crea solo */
function DialNumber({ camp, agenda, dialer, callNow }) {
  const [phone, setPhone] = useState('')
  const [busy, setBusy] = useState(false)
  if (!agenda.campaigns.find((c) => c.id === camp)?.redial) return null
  const taken = dialer.s?.call?.live || dialer.s?.contact
  const go = async (e) => {
    e.preventDefault()
    setBusy(true)
    if (await callNow({ campaign_id: camp, phone })) setPhone('')
    setBusy(false)
  }
  return (
    <form class="cc-row-form cc-dialnum" onSubmit={go}>
      <input type="tel" value={phone} maxLength={40} placeholder="Llamar a un número" aria-label="Número a llamar" disabled={Boolean(taken)} title={taken ? 'Primero termina con el contacto que tienes abierto' : undefined} onInput={(e) => setPhone(e.target.value)} />
      <button class="b b-outline" disabled={busy || Boolean(taken) || phone.replace(/\D/g, '').length < 8}><Icon name="phone" size={14} /> Llamar</button>
    </form>
  )
}

function Session({ agenda, api, me, camp, mode, dialer, readOnly }) {
  // predictivo y automático solo marcan solos; progresivo puede ser automático o manual; vista previa es manual
  const { s, load, hangup, busy, run, sp, draft, tab, setTab } = dialer
  const auto = mode === 'progressive' ? (tab ? tab === 'auto' : Boolean(s?.joined)) : mode !== 'preview'
  const join = (on) => {
    setTab(auto ? 'auto' : 'manual')
    dialer.join(on)
  }
  const running = async (on) => {
    if (await run(() => api.post(`cc/campaigns/${camp}/dialer`, { running: on }), on ? 'Marcador en marcha' : 'Marcador en pausa')) load()
  }
  if (!s) return <div class="loading">Cargando…</div>
  const manager = can(me, 'dialer.manage') && !readOnly
  return (
    <>
      <SoftphoneBar sp={sp} call={s.call?.live ? s.call : null} onHangup={hangup} busy={busy} />
      {mode === 'progressive' && (
        <div class="tabs" role="tablist" style="margin-top:12px">
          <button role="tab" aria-selected={auto} class={auto ? 'on' : ''} onClick={() => setTab('auto')}>Marcación automática</button>
          <button role="tab" aria-selected={!auto} class={!auto ? 'on' : ''} onClick={() => setTab('manual')}>Manual</button>
        </div>
      )}
      {mode === 'auto' ? (
        <>
          <AutoCampaign s={s} manager={manager} running={running} busy={busy} />
          {/* Un remarcado o una agenda en una campaña de mensajes también se atiende y se tipifica */}
          {s.contact && <ContactWork agenda={agenda} api={api} me={me} s={s} draft={draft} reload={load} readOnly={readOnly} />}
        </>
      ) : auto ? (
        <AutoAgent agenda={agenda} api={api} me={me} s={s} join={join} running={running} manager={manager} busy={busy} readOnly={readOnly} reload={load} draft={draft} />
      ) : (
        <>
          {s.inbound && <InboundJoin api={api} me={me} s={s} join={join} busy={busy} readOnly={readOnly} reload={load} />}
          <Manual agenda={agenda} api={api} me={me} s={s} draft={draft} camp={camp} mode={mode} readOnly={readOnly} reload={load} />
        </>
      )}
    </>
  )
}

/** Por qué no te llega una llamada ahora, desde tu lugar (null = nada que explicar) */
function myReason(s) {
  if (!s.joined) return 'No estás conectado al marcador.'
  if (s.call?.live) return 'Estás en llamada.'
  if (s.contact) return 'Falta guardar el resultado de la llamada anterior.'
  if (s.state === 'wrap') return 'Estás en postllamada.'
  if (s.state !== 'available') return 'No estás «Disponible».'
  return 'Terminando tu postllamada.'
}

/** Indicadores del ritmo (los mismos que ve Supervisión) */
function PaceInfo({ s }) {
  const w = s.window
  const ab = w.humans ? Math.round((w.abandoned / w.humans) * 1000) / 10 : null
  return (
    <div class="cc-pace small">
      <span><b>{s.pacing.ratio || '—'}</b> llamadas por asesor libre</span>
      <span>Contestación <b>{w.attempts ? `${Math.round((w.humans / w.attempts) * 100)}%` : '—'}</b></span>
      <span class={ab != null && ab > s.campaign.dialer.abandon_target ? 'cc-bad' : ''}>Abandono <b>{ab == null ? '—' : `${ab}%`}</b> (meta {s.campaign.dialer.abandon_target}%)</span>
      <span>{w.inFlight} timbrando · {w.talking} en llamada</span>
      <span>{s.contacts.pending} pendientes</span>
      {/* Sin asesores libres: se dice qué le falta a esta persona, no a la campaña */}
      <span class="muted">{s.pacing.no_agents ? myReason(s) : s.pacing.reason}</span>
    </div>
  )
}

/** Entrantes de la campaña hoy */
function InboundInfo({ i }) {
  return (
    <div class="cc-pace small">
      <span>Entrantes hoy <b>{i.offered}</b></span>
      <span>Atendidas <b>{i.answered}</b></span>
      <span>En espera <b>{i.waiting}</b></span>
      {!i.ivr && <span class="muted">Ningún número ni IVR activo manda llamadas a esta campaña.</span>}
    </div>
  )
}

/** Conectado al marcador pero sin «Disponible»: no le llega nada, y hay que decírselo */
function NotAvailable({ api, me, s, reload, readOnly }) {
  const [busy, run] = useAction()
  if (!s.joined || s.call?.live || s.state === 'available' || s.state === 'wrap') return null
  const label = me.states.find((x) => x.id === s.state)?.label || 'Desconectado'
  const ready = async () => {
    await run(() => api.put('cc/state', { state: 'available' }), 'Ya estás disponible')
    window.dispatchEvent(new CustomEvent('zk:me'))
    reload()
  }
  return (
    <div class="alert alert-warn small cc-notready" role="status">
      <span>Tu estado es «{label}»: no te llegan llamadas.</span>
      {!readOnly && <button type="button" class="b b-primary b-sm" disabled={busy} onClick={ready}>Ponerme disponible</button>}
    </div>
  )
}

/** Marcación manual: recibir también las llamadas que manda el IVR */
function InboundJoin({ api, me, s, join, busy, readOnly, reload }) {
  return (
    <div class="card" style="margin-top:12px">
      <div class="cc-dial-head">
        <div>
          <div class="card-title" style="margin:0">{s.joined ? 'Recibiendo llamadas entrantes' : 'Llamadas entrantes'}</div>
          <InboundInfo i={s.inbound} />
        </div>
        {!readOnly && <button class={'b ' + (s.joined ? 'b-outline' : 'b-primary')} disabled={busy} onClick={() => join(!s.joined)}>{s.joined ? 'Dejar de recibir' : 'Recibir entrantes'}</button>}
      </div>
      <NotAvailable api={api} me={me} s={s} reload={reload} readOnly={readOnly} />
    </div>
  )
}

function RunControl({ s, manager, running, busy }) {
  return (
    <div class="cc-run">
      <span class={'cc-pill ' + (s.running ? 'st-ok' : 'st-off')}>{s.running ? 'Marcador en marcha' : 'Marcador en pausa'}</span>
      {manager && <button class={'b b-sm ' + (s.running ? 'b-outline' : 'b-primary')} disabled={busy} onClick={() => running(!s.running)}>{s.running ? 'Pausar marcador' : 'Arrancar marcador'}</button>}
      {!manager && !s.running && <span class="small muted">Tu supervisor lo arranca.</span>}
    </div>
  )
}

function AutoCampaign({ s, manager, running, busy }) {
  return (
    <div class="card" style="margin-top:12px">
      <div class="card-title">Campaña automática</div>
      <p class="small muted" style="margin-top:0">Marca sola hasta {s.campaign.dialer.auto_lines} líneas a la vez y quien contesta escucha el mensaje de la campaña. No necesita asesores.</p>
      <RunControl s={s} manager={manager} running={running} busy={busy} />
      <PaceInfo s={s} />
    </div>
  )
}

function AutoAgent({ agenda, api, me, s, join, running, manager, busy, readOnly, reload, draft }) {
  const c = s.contact
  const inOnly = s.campaign.dialer.mode === 'inbound'
  return (
    <>
      <div class="card" style="margin-top:12px">
        <div class="cc-dial-head">
          <div>
            <div class="card-title" style="margin:0">{s.joined ? (s.call?.live ? 'En llamada' : c ? 'Guarda el resultado para recibir la siguiente' : 'Esperando llamada…') : 'No estás conectado al marcador'}</div>
            <p class="small muted" style="margin:4px 0 0">{inOnly ? 'Te llegan las llamadas de quienes marcan al número de esta campaña o la eligen en el IVR. Tu estado debe ser «Disponible».' : 'El sistema marca, descarta buzones y no contesta, y te pasa la llamada cuando contesta una persona.'}</p>
          </div>
          {!readOnly && <button class={'b ' + (s.joined ? 'b-outline' : 'b-primary')} disabled={busy} onClick={() => join(!s.joined)}>{s.joined ? 'Salir del marcador' : 'Conectarme al marcador'}</button>}
        </div>
        {!inOnly && (
          <>
            <RunControl s={s} manager={manager} running={running} busy={busy} />
            <PaceInfo s={s} />
          </>
        )}
        {s.inbound && <InboundInfo i={s.inbound} />}
        <NotAvailable api={api} me={me} s={s} reload={reload} readOnly={readOnly} />
        {s.joined && c && !s.call?.live && (
          <div class="alert alert-warn small" style="margin-top:10px" role="status">
            {s.inbound?.waiting ? `${s.inbound.waiting === 1 ? 'Hay 1 llamada' : `Hay ${s.inbound.waiting} llamadas`} en espera. ` : ''}Elige y guarda el resultado para recibir la siguiente llamada.
          </div>
        )}
        {!inOnly && s.joined && !s.running && <div class="alert alert-warn small" style="margin-top:10px">El marcador está en pausa: {s.inbound ? 'solo llegarán entrantes' : 'no llegarán llamadas'} hasta que lo arranquen.</div>}
      </div>
      {c && <ContactWork agenda={agenda} api={api} me={me} s={s} draft={draft} reload={reload} readOnly={readOnly} />}
    </>
  )
}

function Manual({ agenda, api, me, s, draft, camp, mode, readOnly, reload }) {
  const [busy, run] = useAction()
  const [autoNext, setAutoNext] = useState(true)
  const next = async () => {
    const r = await run(() => api.post('cc/dialer/next', { campaign_id: camp }))
    if (r) {
      if (!r.contact) toast('No hay contactos disponibles por ahora')
      reload()
    }
  }
  const call = async () => {
    if (await run(() => api.post('cc/calls/manual', { contact_id: s.contact.id }), 'Marcando…')) reload()
  }
  return (
    <>
      <div class="cc-toolbar" style="margin-top:12px">
        {mode !== 'preview' && <label class="check small"><input type="checkbox" checked={autoNext} onChange={(e) => setAutoNext(e.target.checked)} /> Siguiente contacto automático al guardar</label>}
        <span class="small muted">{s.contacts.pending} pendientes · {s.contacts.done} terminados</span>
      </div>
      {!s.contact ? (
        <div class="card cc-dial-empty">
          <Icon name="phone" size={26} />
          <p>Pide el siguiente contacto de la lista. Los reintentos aparecen cuando les toca.</p>
          <button class="b b-primary" disabled={busy || readOnly} onClick={next}>Siguiente contacto</button>
        </div>
      ) : (
        <ContactWork agenda={agenda} api={api} me={me} s={s} draft={draft} reload={reload} readOnly={readOnly} onCall={call} callBusy={busy} after={(r) => autoNext && mode !== 'preview' && setTimeout(next, (r.wrap_sec || 0) * 1000 + 300)} />
      )}
    </>
  )
}

/** Contacto en curso: datos, botón de llamar (manual), formulario y tipificación */
function ContactWork(p) {
  return <Work key={p.s.contact.id} {...p} />
}
function Work({ agenda, api, me, s, draft, reload, readOnly, onCall, callBusy, after }) {
  const c = s.contact
  // Lo que lleva escrito se conserva al ir a otra sección y volver (draft) y al cerrar la pestaña (saver)
  const [f, setF] = useState(() => (draft.current?.id === c.id ? draft.current : { id: c.id, form: {}, code: '', note: '', cb: '' }))
  const { form, code, note, cb } = f
  const [busy, run] = useAction()
  const saver = useDraft(api, me.user_id, `contact:${c.id}`, !readOnly)
  const set = (patch) =>
    setF((x) => {
      const n = (draft.current = { ...x, ...patch })
      // Antes de saber qué había guardado no se manda: pisaría el borrador anterior
      if (n.known) saver.put(n)
      return n
    })
  useEffect(() => {
    // Ya se había llenado (volvió de otra sección): no se pisa lo que el asesor cambió o borró
    if (f.known) return
    let on = true
    api
      .get(`cc/dialer/contacts/${c.id}/form`)
      // Sin red: al menos lo que quedó en este equipo
      .catch(() => ({ form: {} }))
      .then((known) => {
        if (!on) return
        const d = saver.newest(known.draft)
        // Lo que alcanzó a escribir mientras cargaba manda sobre lo guardado
        setF((x) => (draft.current = { id: c.id, known, restored: d?.at, form: { ...known.form, ...d?.form, ...x.form }, code: x.code || d?.code || '', note: x.note || d?.note || '', cb: x.cb || d?.cb || '', when: x.when || d?.when }))
      })
    return () => (on = false)
  }, [])
  const outcome = code ? s.campaign.dispositions.find((d) => d.code === code.split('/')[0])?.outcome : null
  const save = async (e) => {
    e.preventDefault()
    const r = await run(() => api.post(`cc/dialer/contacts/${c.id}/result`, { code, form: formValues(s.campaign.form, form), note: note || undefined, agenda: outcome === 'callback' && cb ? whenBody(f.when, cb, me) : undefined }), 'Resultado guardado')
    if (r) {
      draft.current = null
      saver.drop()
      reload()
      agenda.load()
      after?.(r)
    }
  }
  const onLine = s.call?.live && s.call.contact_id === c.id
  const phone = phoneText(c.phone)
  return (
    <div class="cols" style="margin-top:12px">
      <div class="col-main">
        <div class="card">
          <div class="cc-dial-head">
            <div>
              <div class="cc-dial-name">{c.name || f.known?.name || 'Sin nombre'}</div>
              <div class="mono">{phone}{c.email ? ` · ${c.email}` : ''}</div>
              <div class="small muted">{s.call?.direction === 'in' && s.call.contact_id === c.id ? `Llamada entrante${s.call.ivr_path ? ` · eligió ${s.call.ivr_path}` : ''}` : `Intento ${c.attempts} de ${s.campaign.dialer.retries}`}{c.last_code ? ` · último: ${c.last_code}` : ''}</div>
            </div>
            <div class="cc-dial-actions">
              {onCall && c.phone && !onLine && <button class="b b-primary" disabled={callBusy || readOnly} onClick={onCall}><Icon name="phone" size={14} /> Llamar</button>}
              {onCall && c.phone && <a class="b b-outline" href={`tel:${phone}`} title="Con el teléfono de tu equipo"><Icon name="phone" size={14} /> Mi teléfono</a>}
              {/* wa.me necesita lada de país: a 10 dígitos se asume México (52) */}
              {c.phone && <a class="b b-outline" href={`https://wa.me/${c.phone.length === 10 ? `52${c.phone}` : c.phone.replace(/\D/g, '')}`} target="_blank" rel="noopener noreferrer"><Icon name="whatsapp" size={14} /> WhatsApp</a>}
            </div>
          </div>
          {s.call?.contact_id === c.id && <IvrData title="Datos que dio en el IVR" items={s.call.ivr_data} />}
          {s.call && s.call.contact_id === c.id && !s.call.live && <p class="small muted">Última llamada: {s.call.label}.</p>}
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
        </div>
        {c.person_id ? <PersonPanel key={c.id} api={api} personId={c.person_id} refresh={s.call?.live ? 'live' : s.call?.id} readOnly={readOnly} /> : <ContactCalls api={api} contactId={c.id} refresh={s.call?.live ? 'live' : s.call?.id} readOnly={readOnly} />}
      </div>
      <div class="col-side">
        <form class="card" onSubmit={save}>
          <div class="card-title">Formulario y resultado</div>
          {f.known?.saved_at && <p class="small muted" style="margin:0 0 10px">Datos guardados el {date(f.known.saved_at)} · corrígelos si cambiaron</p>}
          <DraftNote draft={saver} restored={f.restored} />
          <FormFields fields={s.campaign.form} values={form} set={(v) => set({ form: v })} disabled={readOnly} />
          <DispositionPicker tree={s.campaign.dispositions} value={code} onChange={(v) => set({ code: v })} disabled={readOnly} />
          {outcome === 'callback' && <WhenFields me={me} team={agenda.team} tz={s.campaign.tz} at={cb} when={f.when} onChange={(at, when) => set({ cb: at, when })} hint="Sin fecha, vuelve a la lista después del tiempo entre intentos." />}
          <Field label="Nota"><input value={note} maxLength={2000} onInput={(e) => set({ note: e.target.value })} /></Field>
          <button class="b b-primary" style="margin-top:14px" disabled={busy || readOnly || !code}>Guardar resultado</button>
        </form>
      </div>
    </div>
  )
}
