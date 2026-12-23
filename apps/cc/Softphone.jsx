/*
  Softphone del Contact Center.
    - Con Twilio (TWILIO_* en el Worker): carga /assets/softphone.js (Twilio Voice SDK), registra el teléfono del
      navegador con un token del Worker y contesta solo las llamadas que le pasa el marcador.
    - Sin Twilio: softphone simulado. Se ve y se usa igual (estado, cronómetro, colgar) pero no hay audio.
*/
import { useEffect, useRef, useState } from 'preact/hooks'
import { serverNow } from '../shared/api.js'
import { Icon } from '../portal/sections/icons.jsx'
import { clock, useTick } from './lib.jsx'

let sdkPromise = null
const loadSdk = () =>
  (sdkPromise ??= new Promise((ok, ko) => {
    if (window.ZkTwilio) return ok(window.ZkTwilio)
    const s = document.createElement('script')
    s.src = '/assets/softphone.js'
    s.onload = () => (window.ZkTwilio ? ok(window.ZkTwilio) : ko(new Error('No cargó el softphone')))
    s.onerror = () => ko(new Error('No cargó el softphone'))
    document.head.appendChild(s)
  }))

/** Un solo softphone para toda la app (dos registrados a la vez sonarían doble). Arranca la primera vez que enabled es true.
 *  Estado: { mode: 'twilio' | 'simulated', ready, error, muted, onCall, mute(), hangup() } */
export function useSoftphone(api, enabled) {
  const [st, setSt] = useState({ mode: null, ready: false, error: null, muted: false, onCall: false, provider: null })
  const dev = useRef(null)
  const cur = useRef(null)
  const [on, setOn] = useState(false)
  useEffect(() => {
    if (enabled) setOn(true)
  }, [enabled])
  useEffect(() => {
    if (!on) return
    let alive = true
    ;(async () => {
      const s = await api.get('cc/tel/status').catch((e) => ({ error: e.message }))
      if (!alive) return
      if (s.error) return setSt((x) => ({ ...x, error: s.error }))
      if (!s.token) return setSt((x) => ({ ...x, mode: 'simulated', provider: s.provider, ready: true, live: s.live }))
      try {
        const { Device } = await loadSdk()
        const d = new Device(s.token, { codecPreferences: ['opus', 'pcmu'], closeProtection: true })
        dev.current = d
        d.on('registered', () => alive && setSt((x) => ({ ...x, ready: true, error: null })))
        d.on('error', (e) => alive && setSt((x) => ({ ...x, error: e?.message || 'Error del softphone' })))
        d.on('tokenWillExpire', async () => {
          const r = await api.get('cc/tel/status').catch(() => null)
          if (r?.token) d.updateToken(r.token)
        })
        // El marcador agrega al asesor a la conferencia: la llamada entra y se contesta sola
        d.on('incoming', (call) => {
          cur.current = call
          call.on('disconnect', () => {
            cur.current = null
            alive && setSt((x) => ({ ...x, onCall: false, muted: false }))
          })
          call.accept()
          alive && setSt((x) => ({ ...x, onCall: true }))
        })
        await d.register()
        setSt((x) => ({ ...x, mode: 'twilio', provider: 'twilio', live: true }))
      } catch (e) {
        setSt((x) => ({ ...x, mode: 'twilio', error: e?.message || 'No se pudo activar el micrófono' }))
      }
    })()
    return () => {
      alive = false
      dev.current?.destroy?.()
    }
  }, [on])
  return {
    ...st,
    mute: () => {
      const m = !st.muted
      cur.current?.mute(m)
      setSt((x) => ({ ...x, muted: m }))
    },
    hangupLocal: () => cur.current?.disconnect(),
  }
}

/** Barra del softphone con la llamada en curso */
export function SoftphoneBar({ sp, call, onHangup, busy }) {
  useTick(1000)
  const live = call?.live
  const since = call?.bridged_at || call?.answered_at || call?.created_at
  return (
    <div class={'cc-phone' + (live ? ' on' : '')} role="status" aria-live="polite">
      <span class="cc-phone-ic"><Icon name="phone" size={16} /></span>
      <div class="cc-phone-main">
        <b>{call ? call.label : sp.ready ? 'Listo para recibir llamadas' : sp.error ? 'Softphone sin conexión' : 'Conectando softphone…'}</b>
        <span class="small muted">
          {call?.trial ? 'Número de prueba de Twilio: sin audio.' : sp.mode === 'simulated' ? 'Telefonía simulada (sin audio). Se activa con las credenciales de Twilio.' : sp.error ? sp.error : 'Twilio · micrófono del navegador'}
          {call?.to ? ` · ${call.direction === 'in' ? 'Entrante de ' : ''}${call.to}` : ''}
        </span>
      </div>
      {live && since && <span class="mono cc-phone-time">{clock(serverNow() - since)}</span>}
      {live && sp.mode === 'twilio' && (
        <button type="button" class="b b-outline b-sm" onClick={sp.mute} aria-pressed={sp.muted}>{sp.muted ? 'Activar micrófono' : 'Silenciar'}</button>
      )}
      {live && <button type="button" class="b b-danger b-sm" disabled={busy} onClick={onHangup}>Colgar</button>}
    </div>
  )
}
