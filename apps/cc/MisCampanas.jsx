/*
  Mis campañas (asesor): cada campaña con lo que usa, y nada más.
    #/mis-campanas              tarjetas de sus campañas (con una sola, se abre directo)
    #/mis-campanas/<id>         llamadas o chats; si tiene las dos, con pestañas (/llamadas y /chats)
  Llamadas:
    Solo entrada (número directo o IVR): se conecta y espera.
    Salida automática (predictivo, progresivo con marcación automática): el sistema marca, descarta buzones y no
      contesta, y le pasa la llamada al contestar una persona. Al colgar llena el formulario y tipifica; después de la
      postllamada recibe la siguiente.
    Salida manual (vista previa o progresivo manual): pide el siguiente contacto, lo revisa y llama con un clic desde
      el softphone (o desde su teléfono), llena el formulario y tipifica. Los reintentos se programan solos.
    Entrada y salida: las dos cosas; también en campañas manuales se conecta para recibir.
  Chats: la bandeja, solo con los de la campaña.
  Qué usa cada campaña lo dice el servidor (worker/src/lib/cc-my-campaigns.ts).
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
import { FormFields, emptyFields } from './FormFields.jsx'
import { BrandMark } from './Marca.jsx'
import { DraftNote, useDraft } from './draft.jsx'
import { ScriptHint, ScriptPanel, scriptData } from './Guion.jsx'
import { formValues } from '../../worker/src/lib/form-rules.ts'
import { IvrData, can, phoneText, resultLabel } from './lib.jsx'
import { PersonPanel } from './Contactos.jsx'
import { SoftphoneBar } from './Softphone.jsx'
import { WhenFields, whenBody } from './Agenda.jsx'
import { ContactCalls } from './Llamadas.jsx'

const MODE_LABEL = { preview: 'Vista previa', progressive: 'Progresivo', predictive: 'Predictivo', auto: 'Automático' }

/** Campañas activas que esta persona puede atender */
export const myCampaigns = (me) => (me?.campaigns || []).filter((c) => c.status === 'active' && c.access && c.use)

/** Qué partes tiene la campaña. chatOn = el Contact Center tiene el chat encendido (o chats abiertos) */
export function partsOf(c, chatOn) {
  const chats = chatOn && (c.use.whatsapp || c.use.web)
  return { chats, calls: c.use.in || c.use.out || !chats }
}

/** Canales en palabras cortas: «IVR · Salida · WhatsApp» */
export function channelsText(c, chatOn) {
  const u = c.use
  const { chats } = partsOf(c, chatOn)
  return [u.ivrs.length > 0 && 'IVR', u.in && !u.ivrs.length && 'Entrada', u.out && 'Salida', chats && u.whatsapp && 'WhatsApp', chats && u.web && 'Chat web'].filter(Boolean).join(' · ') || 'Llamadas'
}
export function campaignIcon(c, chatOn) {
  const { calls } = partsOf(c, chatOn)
  return calls ? 'phone' : c.use.whatsapp ? 'whatsapp' : 'chat'
}

function Channels({ c, chatOn }) {
  const u = c.use
  const { chats } = partsOf(c, chatOn)
  return (
    <div class="cc-mine-chs">
      {u.ivrs.map((i) => <span key={i.name} class="cc-mine-ch"><Icon name="phone" size={13} /> {/^ivr\b/i.test(i.name) ? i.name : `IVR ${i.name}`}{i.status !== 'active' && ' (en pausa)'}</span>)}
      {u.numbers.map((n) => <span key={n} class="cc-mine-ch"><Icon name="phone" size={13} /> Entrada {n}</span>)}
      {u.in && !u.ivrs.length && !u.numbers.length && <span class="cc-mine-ch"><Icon name="phone" size={13} /> Entrada, sin número asignado</span>}
      {u.out && <span class="cc-mine-ch"><Icon name="arrow" size={13} /> Salida · {MODE_LABEL[c.dialer] || c.dialer}</span>}
      {chats && u.whatsapp && <span class="cc-mine-ch"><Icon name="whatsapp" size={13} /> WhatsApp</span>}
      {chats && u.web && <span class="cc-mine-ch"><Icon name="chat" size={13} /> Chat web</span>}
    </div>
  )
}

/** c = campaña abierta (null = tarjetas) · part = 'llamadas' | 'chats' · chats = bandeja de la campaña */
export default function MisCampanas({ api, me, list, c, part, chatOn, dialer, agenda, callNow, readOnly, chats }) {
  if (!c) return <Cards list={list} chatOn={chatOn} dialer={dialer} />
  const has = partsOf(c, chatOn)
  const tabs = has.chats && (has.calls || part === 'llamadas')
  return (
    <div class="cc-mine">
      <div class="cc-mine-head">
        <div>
          {list.length > 1 && <a class="small cc-mine-back" href="#/mis-campanas"><Icon name="back" size={13} /> Mis campañas</a>}
          <h1 class="cc-title">{c.name}</h1>
          <Channels c={c} chatOn={chatOn} />
        </div>
        {part === 'llamadas' && dialer.visible && !readOnly && <DialNumber camp={c.id} agenda={agenda} dialer={dialer} callNow={callNow} />}
      </div>
      {tabs && (
        <nav class="tabs" aria-label="Canales de la campaña">
          {[['llamadas', 'Llamadas'], ['chats', 'Chats']].map(([k, t]) => <a key={k} class={'cc-tab' + (part === k ? ' on' : '')} href={`#/mis-campanas/${c.id}/${k}`} aria-current={part === k ? 'page' : undefined}>{t}</a>)}
        </nav>
      )}
      {part === 'chats' ? chats : dialer.visible ? <Session key={c.id} agenda={agenda} api={api} me={me} c={c} dialer={dialer} readOnly={readOnly} /> : dialer.engaged ? <Elsewhere c={c} dialer={dialer} readOnly={readOnly} /> : <div class="loading">Cargando…</div>}
    </div>
  )
}

function Cards({ list, chatOn, dialer }) {
  return (
    <>
      <PageHead title="Mis campañas" sub="Abre una para atender sus llamadas o sus chats." />
      <div class="cc-channels">
        {list.map((c) => {
          const on = dialer.engaged && dialer.camp === c.id
          return (
            <a key={c.id} class="card cc-channel" href={`#/mis-campanas/${c.id}`}>
              <div class="cc-channel-top"><b>{c.name}</b>{c.description && <span class="small muted">{c.description}</span>}</div>
              <Channels c={c} chatOn={chatOn} />
              {on && <span class="cc-pill st-ok">{dialer.s.call?.live ? 'En llamada' : dialer.s.joined ? 'Conectado' : 'Falta un resultado'}</span>}
            </a>
          )
        })}
      </div>
    </>
  )
}

/** Abrió otra campaña mientras sigue en la suya: las llamadas llegan de una campaña a la vez */
function Elsewhere({ c, dialer, readOnly }) {
  const { s, busy } = dialer
  const held = s.call?.live ? 'Termina la llamada para cambiarte.' : s.contact ? 'Guarda el resultado que tienes pendiente para cambiarte.' : null
  return (
    <div class="card cc-dial-empty">
      <Icon name="phone" size={26} />
      <p>Estás en «{s.campaign.name}». Las llamadas te llegan de una campaña a la vez.</p>
      {held && <p class="small muted">{held}</p>}
      <div class="cc-page-acts">
        <a class={'b ' + (held ? 'b-primary' : 'b-outline')} href={`#/mis-campanas/${dialer.camp}/llamadas`}>Volver a «{s.campaign.name}»</a>
        {!held && !readOnly && <button type="button" class="b b-primary" disabled={busy} onClick={() => dialer.switchTo(c.id)}>Cambiarme a «{c.name}»</button>}
      </div>
    </div>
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

function Session({ agenda, api, me, c, dialer, readOnly }) {
  const camp = c.id
  // Sin nada que marcar, solo se muestra la espera de llamadas
  const inOnly = !c.use.out
  const mode = inOnly ? 'inbound' : c.dialer
  // predictivo y automático solo marcan solos; progresivo puede ser automático o manual; vista previa es manual
  const { s, load, hangup, busy, run, sp, draft, tab, setTab } = dialer
  const auto = mode === 'progressive' ? (tab ? tab === 'auto' : Boolean(s?.joined)) : mode !== 'preview'
  const join = (on) => {
    setTab(auto ? 'auto' : 'manual')
    dialer.join(on)
  }
  const running = async (on) => {
    if (await run(() => api.post(`cc/campaigns/${camp}/dialer`, { running: on }), on ? 'Marcación en marcha' : 'Marcación en pausa')) load()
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
        <AutoAgent inOnly={inOnly} agenda={agenda} api={api} me={me} s={s} join={join} running={running} manager={manager} busy={busy} readOnly={readOnly} reload={load} draft={draft} />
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
  if (!s.joined) return 'No estás conectado a la campaña.'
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

/** Conectado a la campaña pero sin «Disponible»: no le llega nada, y hay que decírselo */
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
      <span class={'cc-pill ' + (s.running ? 'st-ok' : 'st-off')}>{s.running ? 'Marcación en marcha' : 'Marcación en pausa'}</span>
      {manager && <button class={'b b-sm ' + (s.running ? 'b-outline' : 'b-primary')} disabled={busy} onClick={() => running(!s.running)}>{s.running ? 'Pausar marcación' : 'Arrancar marcación'}</button>}
      {!manager && !s.running && <span class="small muted">Tu supervisor la arranca.</span>}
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

function AutoAgent({ inOnly, agenda, api, me, s, join, running, manager, busy, readOnly, reload, draft }) {
  const c = s.contact
  return (
    <>
      <div class="card" style="margin-top:12px">
        <div class="cc-dial-head">
          <div>
            <div class="card-title" style="margin:0">{s.joined ? (s.call?.live ? 'En llamada' : c ? 'Guarda el resultado para recibir la siguiente' : 'Esperando llamada…') : 'No estás conectado a la campaña'}</div>
            <p class="small muted" style="margin:4px 0 0">{inOnly ? 'Te llegan las llamadas de quienes marcan al número de esta campaña o la eligen en el IVR. Tu estado debe ser «Disponible».' : 'El sistema marca, descarta buzones y no contesta, y te pasa la llamada cuando contesta una persona.'}</p>
          </div>
          {!readOnly && <button class={'b ' + (s.joined ? 'b-outline' : 'b-primary')} disabled={busy} onClick={() => join(!s.joined)}>{s.joined ? 'Salir de la campaña' : 'Conectarme a la campaña'}</button>}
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
        {!inOnly && s.joined && !s.running && <div class="alert alert-warn small" style="margin-top:10px">La marcación está en pausa: {s.inbound ? 'solo llegarán entrantes' : 'no llegarán llamadas'} hasta que la arranquen.</div>}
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
  // since: si la misma persona vuelve a entrar es otra llamada, y empieza limpia
  return <Work key={`${p.s.contact.id}:${p.s.contact.since}`} {...p} />
}
function Work({ agenda, api, me, s, draft, reload, readOnly, onCall, callBusy, after }) {
  const c = s.contact
  // Lo que lleva escrito se conserva al ir a otra sección y volver (draft) y al cerrar la pestaña (saver)
  const [f, setF] = useState(() => (draft.current?.id === c.id && draft.current.since === c.since ? draft.current : { id: c.id, since: c.since, form: {}, code: '', note: '', cb: '' }))
  const { form, code, note, cb } = f
  const [lost, setLost] = useState(null) // no cargó el formulario: se reintenta solo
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
    let timer
    const ask = () =>
      api
        .get(`cc/dialer/contacts/${c.id}/form`)
        .then((known) => {
          if (!on) return
          setLost(null)
          const d = saver.newest(known.draft, c.since || 0)
          // Lo que alcanzó a escribir mientras cargaba manda sobre lo guardado
          setF((x) => (draft.current = { id: c.id, since: c.since, rename: x.rename, known, restored: d?.at, form: { ...known.form, ...d?.form, ...x.form }, code: x.code || d?.code || '', note: x.note || d?.note || '', cb: x.cb || d?.cb || '', when: x.when || d?.when }))
        })
        .catch((e) => {
          if (!on) return
          setLost(e.message)
          timer = setTimeout(ask, 4000)
        })
    ask()
    return () => {
      on = false
      clearTimeout(timer)
    }
  }, [])
  const fields = f.known?.fields
  // Nombre del contacto: el que ya tiene o el que se va escribiendo en el formulario
  const named = c.name && c.name !== 'Número privado' ? c.name : null
  const typed = String((f.known?.name_key && form[f.known.name_key]) || '').trim()
  const linked = fields?.some((x) => x.prop === 'name' && x.sync)
  const outcome = code ? s.campaign.dispositions.find((d) => d.code === code.split('/')[0])?.outcome : null
  const save = async (e) => {
    e.preventDefault()
    const resume = await saver.hold()
    const r = await run(() => api.post(`cc/dialer/contacts/${c.id}/result`, { code, rename: !named || Boolean(f.rename), form: formValues(fields, form), note: note || undefined, agenda: outcome === 'callback' && cb ? whenBody(f.when, cb, me) : undefined }), 'Resultado guardado')
    if (r) {
      draft.current = null
      saver.drop()
      reload()
      agenda.load()
      after?.(r)
    } else resume()
  }
  const onLine = s.call?.live && s.call.contact_id === c.id
  const phone = phoneText(c.phone)
  const known = f.known
  const say = scriptData({ name: named || typed || known?.name, me, campaign: s.campaign.name, phone, fields: fields || [], values: form })
  const mine = s.call?.contact_id === c.id
  const data = Object.entries(c.data)
  const aside = data.length > 0 || (mine && (s.call.ivr_data?.length > 0 || !s.call.live))
  const empty = fields ? emptyFields(fields, form) : []
  return (
    <div class="cols cc-callwork" style="margin-top:12px">
      <form class="card col-main" onSubmit={save}>
        <div class="cc-form-head">
          <BrandMark src={known?.logo ? `${api.base}/${known.logo}` : null} name={s.campaign.name} size={52} wide />
          <div>
            <div class="cc-dial-name">{named || typed || known?.name || c.name || 'Sin nombre'}</div>
            {named && typed && typed !== named && !linked && !readOnly && (
              <label class="check small cc-rename"><input type="checkbox" checked={Boolean(f.rename)} onChange={(e) => set({ rename: e.target.checked })} /> Cambiar el nombre del contacto a «{typed}»</label>
            )}
            <div class="mono">{phone}{c.email ? ` · ${c.email}` : ''}</div>
            <div class="small muted">{s.call?.direction === 'in' && s.call.contact_id === c.id ? `Llamada entrante${s.call.ivr_path ? ` · eligió ${s.call.ivr_path}` : ''}` : `Intento ${c.attempts} de ${s.campaign.dialer.retries}`}{c.last_code ? ` · último: ${resultLabel(s.campaign.dispositions, c.last_code)}` : ''}</div>
          </div>
          <div class="cc-dial-actions">
            {onCall && c.phone && !onLine && <button type="button" class="b b-primary" disabled={callBusy || readOnly} onClick={onCall}><Icon name="phone" size={14} /> Llamar</button>}
            {onCall && c.phone && <a class="b b-outline" href={`tel:${phone}`} title="Con el teléfono de tu equipo"><Icon name="phone" size={14} /> Mi teléfono</a>}
            {/* wa.me necesita lada de país: a 10 dígitos se asume México (52) */}
            {c.phone && <a class="b b-outline" href={`https://wa.me/${c.phone.length === 10 ? `52${c.phone}` : c.phone.replace(/\D/g, '')}`} target="_blank" rel="noopener noreferrer"><Icon name="whatsapp" size={14} /> WhatsApp</a>}
          </div>
        </div>
        {known?.saved_at && (
          <p class="small cc-known">
            Ya tiene datos ({date(known.saved_at)}) · {empty.length ? `Falta: ${empty.slice(0, 5).map((x) => x.label).join(', ')}${empty.length > 5 ? ` y ${empty.length - 5} más` : ''}` : 'Corrígelos si cambiaron'}
          </p>
        )}
        <DraftNote draft={saver} restored={f.restored} />
        {fields ? <FormFields fields={fields} values={form} set={(v) => set({ form: v })} disabled={readOnly} hint={(x) => <ScriptHint script={known.script} at="field" of={x.key} data={say} />} /> : lost ? <p class="small cc-bad" role="status">No cargó el formulario ({lost}). Reintentando…</p> : <div class="loading">Cargando formulario…</div>}
        {fields?.length === 0 && <p class="small muted">Esta campaña no tiene formulario.{can(me, 'campaigns.manage') && <> <a href={`#/campanas/${s.campaign.id}/formulario`}>Elegir uno</a></>}</p>}
        <div class="cc-close-out">
          <div>
            <DispositionPicker tree={s.campaign.dispositions} value={code} onChange={(v) => set({ code: v })} disabled={readOnly} />
            <ScriptHint script={known?.script} at="result" of={code} data={say} />
            {outcome === 'callback' && <WhenFields me={me} team={agenda.team} tz={s.campaign.tz} at={cb} when={f.when} onChange={(at, when) => set({ cb: at, when })} hint="Sin fecha, vuelve a la lista después del tiempo entre intentos." />}
          </div>
          <Field label="Nota"><textarea rows="3" value={note} maxLength={2000} disabled={readOnly} onInput={(e) => set({ note: e.target.value })} /></Field>
        </div>
        <button class="b b-primary" style="margin-top:14px" disabled={busy || readOnly || !code || !fields}>Guardar resultado</button>
      </form>
      <div class="col-side">
        {known?.script && <ScriptPanel script={known.script} data={say} />}
        {aside && (
          <div class="card">
            {mine && <IvrData title="Datos que dio en el IVR" items={s.call.ivr_data} />}
            {mine && !s.call.live && <p class="small muted" style="margin:0">Última llamada: {s.call.label}.</p>}
            {data.length > 0 && (
              <>
                <div class="card-title">Datos de la lista</div>
                <dl class="lead-facts" style="margin:0">
                  {data.map(([k, v]) => (
                    <Fragment key={k}>
                      <dt class="muted">{k}</dt>
                      <dd style="margin:0">{v}</dd>
                    </Fragment>
                  ))}
                </dl>
              </>
            )}
          </div>
        )}
        {c.person_id ? <PersonPanel key={c.id} api={api} personId={c.person_id} refresh={s.call?.live ? 'live' : s.call?.id} readOnly={readOnly} /> : <ContactCalls api={api} contactId={c.id} refresh={s.call?.live ? 'live' : s.call?.id} readOnly={readOnly} />}
      </div>
    </div>
  )
}
