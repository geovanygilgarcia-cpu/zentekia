/*
  Borrador del formulario del asesor. Cada cambio queda al momento en este equipo y, un segundo después, en el servidor:
  si se cierra la pestaña, se cae la red o sigue en otra computadora, vuelve a encontrar lo que llevaba escrito.
  Se borra al guardar el resultado y, en este equipo, al cerrar sesión.
*/
import { useEffect, useRef, useState } from 'preact/hooks'
import { date, serverNow } from '../shared/api.js'

const PREFIX = 'zk_draft_'
const WAIT_MS = 1000
const RETRY_MS = 10_000

const local = {
  get(k) {
    try {
      return JSON.parse(localStorage.getItem(PREFIX + k))
    } catch {
      return null
    }
  },
  set(k, v) {
    try {
      v ? localStorage.setItem(PREFIX + k, JSON.stringify(v)) : localStorage.removeItem(PREFIX + k)
    } catch {}
  },
}
/** Al cerrar sesión: que la siguiente persona de este equipo no vea lo que se escribió */
export function clearDrafts() {
  try {
    for (const k of Object.keys(localStorage)) if (k.startsWith(PREFIX)) localStorage.removeItem(k)
  } catch {}
}

/** refId = contact:<id> o conv:<id>. on = la persona puede guardar aquí */
export function useDraft(api, userId, refId, on) {
  const key = `${userId}_${refId}`
  const [state, setState] = useState('')
  const box = useRef({ data: null, timer: null, sending: null })
  const send = () => {
    const b = box.current
    clearTimeout(b.timer)
    const data = b.data
    if (!data) return
    b.data = null
    b.sending = api
      .put('cc/form-draft', { ref: refId, data })
      .then(() => !b.data && setState('saved'))
      .catch((e) => {
        // El servidor lo rechazó (ya se guardó o ya no es suyo): no tiene caso insistir
        if (e.status && e.status < 500) return
        b.data ??= data
        setState('offline')
        clearTimeout(b.timer)
        b.timer = setTimeout(send, RETRY_MS)
      })
  }
  useEffect(() => {
    const bye = () => {
      if (box.current.data) api.postOnExit('cc/form-draft', { ref: refId, data: box.current.data })
    }
    window.addEventListener('online', send)
    window.addEventListener('pagehide', bye)
    return () => {
      window.removeEventListener('online', send)
      window.removeEventListener('pagehide', bye)
      send()
      clearTimeout(box.current.timer)
    }
  }, [refId])
  return {
    state,
    put(d) {
      if (!on) return
      const data = { form: d.form, code: d.code, note: d.note, cb: d.cb || '' }
      local.set(key, { ...data, at: serverNow() })
      box.current.data = data
      clearTimeout(box.current.timer)
      box.current.timer = setTimeout(send, WAIT_MS)
    },
    /** El más reciente entre el de este equipo y el del servidor. since = lo anterior es de otra llamada, ya cerrada */
    newest(remote, since = 0) {
      let mine = local.get(key)
      if (mine && mine.at < since) {
        local.set(key, null)
        mine = null
      }
      return mine && (!remote || mine.at > remote.at) ? mine : remote || null
    },
    /** Antes de guardar el resultado: espera al envío en curso y frena el que sigue, para que no reviva al borrarse.
        Regresa cómo reanudarlo si no se pudo guardar */
    async hold() {
      const b = box.current
      await b.sending
      clearTimeout(b.timer)
      const data = b.data
      b.data = null
      return () => {
        if (!data || b.data) return
        b.data = data
        send()
      }
    },
    drop() {
      clearTimeout(box.current.timer)
      box.current.data = null
      local.set(key, null)
      setState('')
    },
  }
}

export function DraftNote({ draft, restored }) {
  if (draft.state === 'offline') return <p class="small cc-draft warn" role="status">Sin conexión. Lo que escribes queda en este equipo y se envía al volver.</p>
  if (restored) return <p class="small cc-draft" role="status">Recuperamos lo que dejaste escrito el {date(restored)}</p>
  if (draft.state === 'saved') return <p class="small muted cc-draft">Borrador guardado</p>
  return null
}
