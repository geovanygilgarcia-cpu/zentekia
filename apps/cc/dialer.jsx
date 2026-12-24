/*
  Conexión del asesor al marcador para toda la app: sigue conectado (y con su llamada) aunque cambie de sección.
    - useDialer: campaña, sesión (la consulta cada 2 s es lo que lo mantiene como conectado), softphone y borrador.
    - DialerDock: barra en las demás secciones con la llamada, la tipificación pendiente o la espera.
  Se sale con «Salir del marcador», al cerrar sesión o al cerrar la pestaña. Al recargar la página vuelve a entrar solo.
*/
import { useEffect, useRef, useState } from 'preact/hooks'
import { serverNow } from '../shared/api.js'
import { toast } from '../shared/toast.jsx'
import { useAction } from '../portal/sections/common.jsx'
import { beep } from '../portal/sections/Bandeja.jsx'
import { Icon } from '../portal/sections/icons.jsx'
import { clock, useTick } from './lib.jsx'

const POLL_MS = 2000

/** visible = está en la sección Marcador (ahí se consulta aunque no esté conectado) */
export function useDialer({ api, campaigns, enabled, visible, storageKey, sp }) {
  const active = campaigns.filter((c) => c.status === 'active')
  const [picked, setPicked] = useState(null)
  const [s, setS] = useState(null)
  const [tab, setTab] = useState(null)
  const [busy, run] = useAction()
  const draft = useRef(null)
  const last = useRef({ joined: false, call: null })
  const camp = (picked && active.some((c) => c.id === picked) ? picked : active[0]?.id) || ''
  const now = useRef({})
  now.current = { camp, visible, joined: Boolean(s?.joined) }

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
      toast('Se cerró tu conexión al marcador. Vuelve a conectarte para recibir llamadas.')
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
    return id ? api.get(`cc/dialer/session?campaign=${id}`).then((r) => apply(r, id)).catch(() => null) : Promise.resolve()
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
    api.post('cc/dialer/join', { campaign_id: id }).then(load).catch(() => save(null))
  }, [enabled])

  // Fuera de Marcador solo se consulta si está conectado, en llamada o con un contacto por tipificar
  const polling = enabled && Boolean(camp) && (visible || Boolean(s && (s.joined || s.call?.live || s.contact)))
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
  const join = async (on) => {
    // Salió a propósito: sin el aviso de conexión perdida
    if (!on) last.current.joined = false
    if (await run(() => api.post(on ? 'cc/dialer/join' : 'cc/dialer/leave', { campaign_id: camp }), on ? 'Conectado al marcador' : 'Saliste del marcador')) {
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
  return { active, camp, pick, s, load, join, hangup, quit, busy, run, sp, draft, tab, setTab }
}

/** Barra del marcador en las demás secciones */
export function DialerDock({ dialer, me, go, readOnly }) {
  useTick(1000)
  const { s, sp, busy } = dialer
  if (!s || !(s.joined || s.call?.live || s.contact)) return null
  const live = s.call?.live
  const since = s.call?.bridged_at || s.call?.answered_at || s.call?.created_at
  const state = me.states.find((x) => x.id === s.state)?.label || 'Desconectado'
  const title = live ? s.call.label : s.contact ? 'Falta el resultado del contacto' : 'Conectado al marcador'
  const detail = live
    ? `${s.call.direction === 'in' ? 'Entrante de ' : ''}${s.call.to || ''}`
    : s.contact
      ? `${s.inbound?.waiting ? `${s.inbound.waiting} en espera. ` : ''}Guarda el resultado para recibir la siguiente llamada`
      : s.state === 'available'
        ? 'Esperando llamada…'
        : `Tu estado es «${state}»: no te llegan llamadas`
  return (
    <div class={'cc-phone cc-dock' + (live ? ' on' : '')} role="status" aria-label="Marcador">
      <span class="cc-phone-ic"><Icon name="phone" size={16} /></span>
      <div class="cc-phone-main">
        <b>{title}</b>
        <span class="small muted">{s.campaign.name} · {detail}</span>
      </div>
      {live && since && <span class="mono cc-phone-time">{clock(serverNow() - since)}</span>}
      {live && sp.mode === 'twilio' && <button type="button" class="b b-outline b-sm" onClick={sp.mute} aria-pressed={sp.muted}>{sp.muted ? 'Activar micrófono' : 'Silenciar'}</button>}
      <button type="button" class={'b b-sm ' + (live || s.contact ? 'b-primary' : 'b-outline')} onClick={() => go('marcador')}>{live ? 'Ver llamada' : s.contact ? 'Poner resultado' : 'Ir al marcador'}</button>
      {live && <button type="button" class="b b-danger b-sm" disabled={busy} onClick={dialer.hangup}>Colgar</button>}
      {!live && s.joined && !readOnly && <button type="button" class="b b-outline b-sm" disabled={busy} onClick={() => dialer.join(false)}>Salir del marcador</button>}
    </div>
  )
}
