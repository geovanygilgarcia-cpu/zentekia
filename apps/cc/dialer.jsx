/*
  Conexión del asesor a su campaña para toda la app: sigue conectado (y con su llamada) aunque cambie de sección.
    - useDialer: campaña, sesión (la consulta cada 2 s es lo que lo mantiene como conectado), softphone y borrador.
    - DialerDock: barra en las demás secciones con la llamada, la tipificación pendiente o la espera.
  Se sale con «Salir de la campaña», al cerrar sesión o al cerrar la pestaña. Al recargar la página vuelve a entrar solo.
*/
import { useEffect, useRef, useState } from 'preact/hooks'
import { serverNow } from '../shared/api.js'
import { toast } from '../shared/toast.jsx'
import { useAction } from '../portal/sections/common.jsx'
import { beep } from '../portal/sections/Bandeja.jsx'
import { Icon } from '../portal/sections/icons.jsx'
import { clock, useTick } from './lib.jsx'

const POLL_MS = 2000

/** viewing = campaña cuyas llamadas tiene en pantalla (ahí se consulta aunque no esté conectado); null = está en otra sección */
export function useDialer({ api, campaigns, enabled, viewing, storageKey, sp }) {
  const active = campaigns.filter((c) => c.status === 'active')
  const [picked, setPicked] = useState(null)
  const [s, setS] = useState(null)
  const [tab, setTab] = useState(null)
  const [busy, run] = useAction()
  const draft = useRef(null)
  const last = useRef({ joined: false, call: null })
  const camp = (picked && active.some((c) => c.id === picked) ? picked : active[0]?.id) || ''
  const visible = Boolean(viewing) && viewing === camp
  // Está en llamada, conectado o con un contacto por tipificar: abrir otra campaña no lo saca de esta
  const engaged = Boolean(s && (s.joined || s.call?.live || s.contact))
  const [restoring, setRestoring] = useState(false)
  const now = useRef({})
  now.current = { camp, visible, joined: Boolean(s?.joined), restoring }

  const save = (id) => {
    try {
      id ? sessionStorage.setItem(storageKey, id) : sessionStorage.removeItem(storageKey)
    } catch {}
  }
  const apply = (r, id) => {
    // Respuesta de una campaña que ya cambió
    if (id !== now.current.camp) return
    const was = last.current
    if (was.joined && !r.joined) {
      save(null)
      toast('Se cerró tu conexión a la campaña. Vuelve a conectarte para recibir llamadas.')
    }
    if (r.joined && r.call?.live && r.call.status === 'bridged' && r.call.id !== was.call && !now.current.visible) {
      beep()
      toast('Tienes una llamada en curso')
    }
    last.current = { joined: r.joined, call: r.call?.live && r.call.status === 'bridged' ? r.call.id : null }
    setS(r)
  }
  const load = () => {
    const id = now.current.camp
    return id ? api.get(`cc/dialer/session?slim=1&campaign=${id}`).then((r) => apply(r, id)).catch(() => null) : Promise.resolve()
  }

  // Recargó la página estando conectado: vuelve a entrar
  useEffect(() => {
    if (!enabled) return
    let id = null
    try {
      id = sessionStorage.getItem(storageKey)
    } catch {}
    if (!id) return
    if (!active.some((c) => c.id === id)) return save(null)
    setPicked(id)
    now.current.camp = id
    now.current.restoring = true
    setRestoring(true)
    api.post('cc/dialer/join', { campaign_id: id }).then(load).catch(() => save(null)).finally(() => setRestoring(false))
  }, [enabled])

  // Abrió las llamadas de otra campaña y no tiene nada pendiente en la anterior: pasa a esa
  useEffect(() => {
    if (viewing && viewing !== camp && !engaged && !now.current.restoring && active.some((c) => c.id === viewing)) pick(viewing)
  }, [viewing, camp, engaged, restoring])

  // Fuera de la campaña solo se consulta si está conectado, en llamada o con un contacto por tipificar
  const polling = enabled && Boolean(camp) && (visible || engaged)
  useEffect(() => {
    if (!polling) return
    load()
    const t = setInterval(load, POLL_MS)
    return () => clearInterval(t)
  }, [polling, camp])

  // Cerró la pestaña: deja de recibir de inmediato (si solo recargó, vuelve a entrar arriba)
  useEffect(() => {
    if (!enabled) return
    const bye = () => now.current.joined && api.postOnExit('cc/dialer/leave', { campaign_id: now.current.camp })
    // Volvió con «Atrás» a la página guardada por el navegador
    const back = (e) => e.persisted && now.current.joined && api.post('cc/dialer/join', { campaign_id: now.current.camp }).then(load).catch(() => null)
    window.addEventListener('pagehide', bye)
    window.addEventListener('pageshow', back)
    return () => {
      window.removeEventListener('pagehide', bye)
      window.removeEventListener('pageshow', back)
    }
  }, [enabled])

  /** Sale sin avisos (cambio de campaña, de Contact Center o cierre de sesión) */
  const quit = async () => {
    const { camp: id, joined } = now.current
    last.current = { joined: false, call: null }
    save(null)
    setS(null)
    if (joined) await api.post('cc/dialer/leave', { campaign_id: id }).catch(() => null)
  }
  const pick = async (id) => {
    await quit()
    setTab(null)
    setPicked(id)
  }
  /** Se cambia de campaña; si estaba conectado, queda conectado en la nueva */
  const switchTo = async (id) => {
    const on = now.current.joined
    await pick(id)
    if (!on) return
    if (await run(() => api.post('cc/dialer/join', { campaign_id: id }), 'Conectado a la campaña')) {
      save(id)
      await load()
    }
  }
  const join = async (on) => {
    // Salió a propósito: sin el aviso de conexión perdida
    if (!on) last.current.joined = false
    if (await run(() => api.post(on ? 'cc/dialer/join' : 'cc/dialer/leave', { campaign_id: camp }), on ? 'Conectado a la campaña' : 'Saliste de la campaña')) {
      save(on ? camp : null)
      await load()
    }
  }
  const hangup = async () => {
    if (!s?.call) return
    sp.hangupLocal()
    await run(() => api.post(`cc/calls/${s.call.id}/hangup`))
    await load()
  }
  return { active, camp, pick, switchTo, engaged, visible, s, load, join, hangup, quit, busy, run, sp, draft, tab, setTab }
}

/** Barra de la campaña en las demás secciones */
export function DialerDock({ dialer, me, go, readOnly }) {
  useTick(1000)
  const { s, sp, busy } = dialer
  if (!dialer.engaged) return null
  const live = s.call?.live
  const since = s.call?.bridged_at || s.call?.answered_at || s.call?.created_at
  const state = me.states.find((x) => x.id === s.state)?.label || 'Desconectado'
  const title = live ? s.call.label : s.contact ? 'Falta el resultado del contacto' : 'Conectado a la campaña'
  const detail = live
    ? `${s.call.direction === 'in' ? 'Entrante de ' : ''}${s.call.to || ''}`
    : s.contact
      ? `${s.inbound?.waiting ? `${s.inbound.waiting} en espera. ` : ''}Guarda el resultado para recibir la siguiente llamada`
      : s.state === 'available'
        ? 'Esperando llamada…'
        : `Tu estado es «${state}»: no te llegan llamadas`
  return (
    <div class={'cc-phone cc-dock' + (live ? ' on' : '')} role="status" aria-label="Tu campaña">
      <span class="cc-phone-ic"><Icon name="phone" size={16} /></span>
      <div class="cc-phone-main">
        <b>{title}</b>
        <span class="small muted">{s.campaign.name} · {detail}</span>
      </div>
      {live && since && <span class="mono cc-phone-time">{clock(serverNow() - since)}</span>}
      {live && sp.mode === 'twilio' && <button type="button" class="b b-outline b-sm" onClick={sp.mute} aria-pressed={sp.muted}>{sp.muted ? 'Activar micrófono' : 'Silenciar'}</button>}
      <button type="button" class={'b b-sm ' + (live || s.contact ? 'b-primary' : 'b-outline')} onClick={() => go(`mis-campanas/${dialer.camp}/llamadas`)}>{live ? 'Ver llamada' : s.contact ? 'Poner resultado' : 'Ir a la campaña'}</button>
      {live && <button type="button" class="b b-danger b-sm" disabled={busy} onClick={dialer.hangup}>Colgar</button>}
      {!live && s.joined && !readOnly && <button type="button" class="b b-outline b-sm" disabled={busy} onClick={() => dialer.join(false)}>Salir de la campaña</button>}
    </div>
  )
}
