/*
  Zentekia Contact Center (/cc/ del portal de cada cliente).
  Producto aparte de los agentes virtuales: aquí entran los agentes humanos, se ponen en línea y atienden
  chat web y WhatsApp. Mismo inicio de sesión y misma API que el portal (cookie del cliente + /v1).
    #/inicio                 llamadas de hoy, alertas, guía de primeros pasos y campañas activas (dueño, administradores y supervisión)
    #/bandeja                (con el canal de chat encendido o chats abiertos) espacio del agente: bandeja + gestión (formulario, tipificación, copiloto, casos)
    #/mis-campanas[/<id>/<parte>]  las campañas del asesor: sus llamadas y sus chats (parte = llamadas | chats). Antes, #/marcador
    #/agenda                 llamadas agendadas: las propias y las de la cola
    #/llamadas               historial de llamadas y grabaciones (el asesor, las suyas)
    #/contactos[/<id>]       directorio, ficha e historial de cada persona
    #/supervision            supervisión en vivo, colas y respuestas rápidas
    #/supervision/tv[/<id>]  modo TV para la pantalla del piso (id = una campaña)
    #/campanas[/<id>/<tab>]  proyectos y campañas: canales, equipo, horario, tipificaciones, formulario, metas, modos, marcador
    #/formularios[/<id>]     formularios que llenan los asesores; cada uno sirve para varias campañas
    #/flujos[/<id>]          editor de flujos
    #/numeros                a dónde entra cada número y con cuáles se marca
    #/ivr[/<id>]             IVR de entrada: menú por teclas, consultas a la API del cliente, cola de espera, horario y troncal
    #/ivr/conexiones         las API del cliente
    #/plantillas             plantillas de WhatsApp (HSM)
    #/reportes               reportería
    #/backoffice[/<id>]      casos derivados
    #/calidad                muestreo y evaluaciones
    #/canales[/<id>/<tab>]   canales: chat web (widget e instalación), WhatsApp e IA
    #/acceso                 roles personalizados, MFA, sesión única y alta masiva
    #/marca                  nombre y logo del Contact Center
    #/equipo · #/seguridad · #/cuenta
  En el menú, «Canales y números» y «Equipo y accesos» juntan varias secciones: se cambia entre ellas con pestañas.
  Lo que ve cada quien sale de sus permisos (cc/me): rol base o rol personalizado del Contact Center.
*/
import { render } from 'preact'
import { useEffect, useRef, useState } from 'preact/hooks'
import { createApi } from '../shared/api.js'
import { AuthGate } from '../shared/Auth.jsx'
import { Toasts, toast } from '../shared/toast.jsx'
import UserMenu from '../shared/UserMenu.jsx'
import { ThemeSwitch, ThemeToggle } from '../shared/Theme.jsx'
import { stackTablesOnMobile } from '../shared/tableStack.js'
import { DialerDock, useDialer } from './dialer.jsx'
import { useSoftphone } from './Softphone.jsx'
import { Inbox, Presence, beep, useInboxSocket } from '../portal/sections/Bandeja.jsx'
import Equipo from '../portal/sections/Equipo.jsx'
import Seguridad from '../portal/sections/Seguridad.jsx'
import MiCuenta from '../portal/sections/MiCuenta.jsx'
import { Icon } from '../portal/sections/icons.jsx'
import Canales from './Canales.jsx'
import Inicio from './Inicio.jsx'
import Marca, { BrandMark } from './Marca.jsx'
import { CcCtx, StateSelect, can } from './lib.jsx'
import { WorkPanel } from './Workspace.jsx'
import ModoTV from './ModoTV.jsx'
import Supervision from './Supervision.jsx'
import Campanas from './Campanas.jsx'
import MisCampanas, { campaignIcon, channelsText, myCampaigns, partsOf } from './MisCampanas.jsx'
import Llamadas from './Llamadas.jsx'
import Agenda, { AgendaDock, useAgenda } from './Agenda.jsx'
import Numeros from './Numeros.jsx'
import { clearDrafts } from './draft.jsx'
import Contactos from './Contactos.jsx'
import Formularios from './Formularios.jsx'
import Flujos from './Flujos.jsx'
import Ivr from './Ivr.jsx'
import Plantillas from './Plantillas.jsx'
import Reportes from './Reportes.jsx'
import Backoffice from './Backoffice.jsx'
import Calidad from './Calidad.jsx'
import Acceso from './Acceso.jsx'
import '../portal/portal.css'
import './cc.css'

const root = document.getElementById('root')
const api = createApi(root.dataset.base)
const PORTAL = root.dataset.portal
const HAS_VA = root.dataset.va === '1'

const ROLE_LABEL = { owner: 'Propietario', editor: 'Administrador', supervisor: 'Supervisor', agent: 'Agente', backoffice: 'Backoffice' }
const ADMIN = ['owner', 'editor']

/** Entradas del menú que juntan varias secciones (se cambia entre ellas con pestañas) */
const HUBS = {
  lines: { label: 'Canales y números', icon: 'phone', group: 'Configuración' },
  people: { label: 'Equipo y accesos', icon: 'users', group: 'Configuración' },
}

/** Secciones: perm = permiso del Contact Center; roles = roles base (para las secciones de siempre) */
const SECTIONS = [
  { id: 'inicio', label: 'Inicio', icon: 'home', anyPerm: ['supervision.view', 'campaigns.manage'], group: null },
  // En el menú sale cada campaña por su nombre (ver MENU_CAMPAIGNS)
  { id: 'mis-campanas', label: 'Mis campañas', icon: 'phone', perm: 'workspace', group: 'Mis campañas', needsMine: true },
  { id: 'bandeja', label: 'Bandeja', icon: 'inbox', perm: 'workspace', group: 'Atención', needsChat: true },
  { id: 'agenda', label: 'Agenda', icon: 'calendar', perm: 'workspace', group: 'Atención', needsCampaign: true },
  { id: 'llamadas', label: 'Llamadas', own: 'Mis llamadas', icon: 'clock', anyPerm: ['recordings.listen', 'workspace'], group: 'Atención' },
  { id: 'contactos', label: 'Contactos', icon: 'user', perm: 'workspace', group: 'Atención' },
  { id: 'backoffice', label: 'Backoffice', icon: 'list', perm: 'backoffice.cases', group: 'Atención' },
  { id: 'supervision', label: 'Supervisión', icon: 'users', perm: 'supervision.view', group: 'Gestión' },
  { id: 'reportes', label: 'Reportes', icon: 'chart', perm: 'reports.view', group: 'Gestión' },
  { id: 'calidad', label: 'Calidad', icon: 'target', perm: 'quality.evaluate', group: 'Gestión' },
  { id: 'campanas', label: 'Proyectos y campañas', icon: 'bolt', perm: 'campaigns.manage', group: 'Configuración' },
  { id: 'numeros', label: 'Números', anyPerm: ['campaigns.manage', 'flows.manage'], hub: 'lines' },
  { id: 'ivr', label: 'IVR', perm: 'flows.manage', hub: 'lines' },
  { id: 'canales', label: 'Canales', roles: ADMIN, hub: 'lines' },
  { id: 'flujos', label: 'Flujos', perm: 'flows.manage', hub: 'lines' },
  { id: 'plantillas', label: 'Plantillas de WhatsApp', perm: 'templates.manage', hub: 'lines' },
  { id: 'equipo', label: 'Equipo y licencias', roles: ['owner'], hub: 'people' },
  { id: 'acceso', label: 'Roles y acceso', perm: 'access.manage', hub: 'people' },
  { id: 'seguridad', label: 'Seguridad', roles: ['owner'], hub: 'people' },
  { id: 'marca', label: 'Marca', roles: ADMIN, hub: 'people' },
  { id: 'formularios', label: 'Formularios', icon: 'report', perm: 'campaigns.manage', group: 'Configuración' },
  // No va en la lista: se abre desde el menú de la persona, abajo
  { id: 'cuenta', label: 'Mi cuenta', menu: false, roles: ['owner', 'editor', 'supervisor', 'agent', 'backoffice'], group: null },
]

/** Hasta aquí las campañas salen por su nombre en el menú; con más, una sola entrada a la lista */
const MENU_CAMPAIGNS = 5

/** Lo que se ve en el menú: las secciones de un mismo grupo de pestañas ocupan un solo lugar */
function menuOf(sections) {
  const out = []
  for (const x of sections) {
    if (x.menu === false) continue
    if (!x.hub) out.push({ ...x, on: [x.id] })
    else {
      const h = out.find((y) => y.hub === x.hub)
      if (h) h.on.push(x.id)
      else out.push({ ...HUBS[x.hub], id: x.id, hub: x.hub, on: [x.id] })
    }
  }
  return out
}

function parseHash() {
  const parts = location.hash.replace(/^#\/?/, '').split('/').filter(Boolean).map(decodeURIComponent)
  // Ligas guardadas de cuando la pantalla se llamaba Marcador
  if (parts[0] === 'marcador') parts[0] = 'mis-campanas'
  return { section: parts[0] || '', a: parts[1] || null, b: parts[2] || null }
}

function ContactCenter({ me, logout, reloadMe }) {
  const [r, setR] = useState(parseHash())
  const [boot, setBoot] = useState(null)
  const [ccMe, setCcMe] = useState(null)
  const [error, setError] = useState(null)
  const [dialerOn, setDialerOn] = useState(false)
  const [agendaSoon, setAgendaSoon] = useState(false)
  // Con el chat apagado, la Bandeja que apareció por chats abiertos se queda para alcanzar a tipificar el último
  const [keepInbox, setKeepInbox] = useState(false)
  const role = me.impersonating ? 'owner' : me.user.role
  const readOnly = Boolean(me.read_only)
  const ccKey = `zk_cc_${root.dataset.slug}`
  const loadMe = () => api.get('cc/me').then(setCcMe).catch((e) => setError(e.message))
  const loadBoot = () =>
    api
      .get('inbox/bootstrap')
      .then((b) => {
        // El dueño del cliente trabaja sobre un Contact Center a la vez (el último que eligió o el primero)
        if (b.can_switch_cc && b.ccs.length && !b.cc.id) {
          let want = null
          try {
            want = localStorage.getItem(ccKey)
          } catch {}
          const pick = b.ccs.find((x) => x.id === want) || b.ccs[0]
          api.setHeader('X-CC', pick.id)
          return api.get('inbox/bootstrap').then(setBoot)
        }
        setBoot(b)
      })
      .then(loadMe)
      .catch((e) => setError(e.message))
  const switchCc = async (id) => {
    await dialer.quit()
    try {
      localStorage.setItem(ccKey, id)
    } catch {}
    api.setHeader('X-CC', id)
    setBoot(null)
    setCcMe(null)
    setKeepInbox(false)
    api.get('inbox/bootstrap').then(setBoot).then(loadMe).catch((e) => setError(e.message))
  }
  useEffect(() => {
    loadBoot()
    const onHash = () => setR(parseHash())
    const onMe = () => loadMe()
    window.addEventListener('hashchange', onHash)
    window.addEventListener('zk:me', onMe)
    // El estado del agente se refresca cada minuto (postllamada, cambios forzados por supervisión)
    const t = setInterval(loadMe, 60_000)
    return () => {
      window.removeEventListener('hashchange', onHash)
      window.removeEventListener('zk:me', onMe)
      clearInterval(t)
    }
  }, [])
  const cme = boot && ccMe ? { ...ccMe, user_id: boot.me.id, name: boot.me.name, email: boot.me.email, lead: boot.me.lead } : null
  useEffect(() => {
    if (boot?.chat.open) setKeepInbox(true)
  }, [boot])
  const inboxOn = Boolean(boot && (boot.chat.enabled || boot.chat.open || keepInbox))
  const mine = myCampaigns(cme)
  const allowed = (s) => (!s.needsChat || inboxOn) && (!s.needsMine || mine.length > 0) && (s.anyPerm ? s.anyPerm.some((p) => can(cme, p)) : s.perm ? can(cme, s.perm) : s.roles.includes(role)) && (!s.needsCampaign || cme.campaigns.some((c) => c.status === 'active'))
  const sections = cme ? SECTIONS.filter(allowed) : []
  const s = sections.find((x) => x.id === r.section) || sections[0]
  // Campaña abierta y su parte: la que diga la liga o, sin decirla, llamadas antes que chats
  const camp = s?.id === 'mis-campanas' ? mine.find((c) => c.id === r.a) || (mine.length === 1 ? mine[0] : null) : null
  const parts = camp && partsOf(camp, inboxOn)
  const part = camp && (r.b === 'llamadas' || !parts.chats ? 'llamadas' : r.b === 'chats' || !parts.calls ? 'chats' : 'llamadas')
  const onCalls = part === 'llamadas'
  // La conexión a la campaña y el softphone viven aquí para que el asesor siga conectado (y en su llamada) al cambiar de sección
  const softphone = useSoftphone(api, onCalls || s?.id === 'supervision' || dialerOn || agendaSoon)
  const dialer = useDialer({ api, campaigns: mine, enabled: can(cme, 'workspace'), viewing: onCalls ? camp.id : null, storageKey: `zk_dialer_${root.dataset.slug}`, sp: softphone })
  useEffect(() => setDialerOn(Boolean(dialer.s?.joined)), [dialer.s?.joined])
  const agenda = useAgenda(api, can(cme, 'workspace') && cme.campaigns.some((c) => c.status === 'active'))
  // Una agenda que se marca sola necesita el softphone listo antes de la hora
  useEffect(() => setAgendaSoon(agenda.soon), [agenda.soon])
  const toDialer = async (campaignId) => {
    // Primero la pantalla: si siguiera abierta la campaña anterior, volvería a elegirla
    location.hash = `#/mis-campanas/${campaignId}/llamadas`
    setR(parseHash())
    if (dialer.camp !== campaignId) await dialer.pick(campaignId)
    dialer.load()
    agenda.load()
  }
  /** Llama (remarcado o agenda) y lleva al asesor a la campaña con su contacto abierto */
  const callNow = async (b) => {
    const r = await api.post(b.agenda_id ? `cc/agenda/${b.agenda_id}/call` : 'cc/redial', b.agenda_id ? {} : b).catch((e) => (toast(e.message, true), null))
    if (!r) return (agenda.load(), false)
    toast('Marcando…')
    await toDialer(r.campaign_id || b.campaign_id)
    return true
  }
  // Un solo WebSocket para toda la app: si dependiera de la bandeja, el asesor quedaría «Desconectado» al pasar a otra sección
  const listener = useRef(null)
  const live = useInboxSocket(
    api,
    (ev) => {
      onEvent(ev)
      listener.current?.(ev)
    },
    Boolean(boot?.ready),
  )
  const hub = {
    live,
    listen: (fn) => {
      listener.current = fn
      return () => (listener.current = null)
    },
  }
  // Avisos de supervisión y cambios de estado: llegan en cualquier sección
  function onEvent(ev) {
    // Con el chat apagado o sin usar, un evento de chat puede hacer aparecer la Bandeja o cambiar su contador
    if (boot && !boot.chat.enabled && ev.conversation_id) loadBoot()
    if (ev.type === 'supervisor.message') toast(`💬 ${ev.from}: ${ev.text}`)
    if (ev.type === 'supervisor.whisper') toast(`🔈 ${ev.from}: ${ev.text}`)
    if (ev.type === 'supervisor.state') {
      toast(`${ev.by} cambió tu estado a ${ev.label}`)
      loadMe()
      loadBoot()
    }
    if (ev.type === 'dialer.call') dialer.load()
    if (ev.type === 'agenda.due') {
      beep()
      agenda.load()
    }
    if (ev.type === 'agenda.call') {
      beep()
      toast(`Llamando a ${ev.name}: estaba agendado para esta hora`)
      toDialer(ev.campaign_id)
    }
    // Al reconectar pudo haber quedado «Desconectado» por el corte
    if (ev.type === 'reconnected' || (ev.type === 'presence.changed' && ev.user_id === boot?.me.id)) loadMe()
  }
  if (!cme) return <div class="loading" style="padding:40px">{error || 'Cargando el Contact Center…'}</div>

  const roleLabel = me.impersonating ? 'Soporte · solo lectura' : ROLE_LABEL[role] || role
  const go = (id) => (location.hash = `#/${id}`)
  const props = { api, me, readOnly, reloadMe, go }
  const signOut = async () => {
    await dialer.quit()
    clearDrafts()
    await logout()
  }
  // El nombre que eligió el cliente; sin él, el del cliente si solo tiene este Contact Center
  const brand = {
    name: boot.cc.label || (boot.ccs.length > 1 || !root.dataset.tenant ? boot.cc.name : root.dataset.tenant),
    logo: boot.cc.logo_v ? `${api.base}/cc/logo?cc=${boot.cc.id}&v=${boot.cc.logo_v}` : null,
  }
  const sees = (href) => sections.some((x) => x.id === href.replace(/^#\/?/, '').split('/')[0])
  // Dentro de un IVR, un flujo o un canal ya hay otras pestañas y su propio regreso
  const tabs = s.hub && !r.a ? sections.filter((x) => x.hub === s.hub) : []
  const inbox = (campaign) => (
    <Inbox key={campaign || 'all'} campaign={campaign} api={api} boot={boot} reloadBoot={loadBoot} readOnly={readOnly} hub={hub} renderWork={(d, reload) => <WorkPanel key={d.conversation.id} api={api} me={cme} agenda={agenda} d={d} reload={reload} readOnly={readOnly} />} />
  )
  let view
  if (s.id === 'inicio') view = <Inicio key={boot.cc.id} api={api} me={cme} chat={inboxOn} brand={brand.name} sees={sees} readOnly={readOnly} />
  else if (s.id === 'marca') view = <Marca key={`${boot.cc.id}${boot.cc.logo_v}${brand.name}`} api={api} brand={brand} onSaved={loadBoot} readOnly={readOnly} />
  else if (s.id === 'bandeja') view = inbox()
  else if (s.id === 'mis-campanas') view = <MisCampanas api={api} me={cme} list={mine} c={camp} part={part} chatOn={inboxOn} dialer={dialer} agenda={agenda} callNow={callNow} readOnly={readOnly} chats={part === 'chats' && inbox(camp.id)} />
  else if (s.id === 'agenda') view = <Agenda api={api} me={cme} agenda={agenda} callNow={callNow} readOnly={readOnly} />
  else if (s.id === 'numeros') view = <Numeros api={api} readOnly={readOnly} />
  else if (s.id === 'llamadas') view = <Llamadas api={api} me={cme} readOnly={readOnly} />
  else if (s.id === 'contactos') view = <Contactos key={r.a || 'list'} api={api} me={cme} personId={r.a} readOnly={readOnly} agenda={agenda} callNow={callNow} />
  else if (s.id === 'supervision') view = <Supervision api={api} me={cme} sp={softphone} boot={boot} chat={inboxOn} reloadBoot={loadBoot} readOnly={readOnly} />
  else if (s.id === 'campanas') view = <Campanas key={r.a || 'list'} api={api} me={cme} campaignId={r.a} tab={r.b} readOnly={readOnly} />
  else if (s.id === 'formularios') view = <Formularios me={cme} key={`${boot.cc.id}${r.a || 'list'}`} api={api} id={r.a} campaignId={r.b} readOnly={readOnly} />
  else if (s.id === 'flujos') view = <Flujos key={r.a || 'list'} api={api} flowId={r.a} readOnly={readOnly} />
  else if (s.id === 'ivr') view = <Ivr key={r.a || 'list'} api={api} ivrId={r.a} readOnly={readOnly} />
  else if (s.id === 'plantillas') view = <Plantillas api={api} readOnly={readOnly} />
  else if (s.id === 'reportes') view = <Reportes api={api} me={cme} />
  else if (s.id === 'backoffice') view = <Backoffice api={api} readOnly={readOnly} caseId={r.a} />
  else if (s.id === 'calidad') view = <Calidad api={api} me={cme} readOnly={readOnly} />
  else if (s.id === 'acceso') view = <Acceso api={api} me={cme} readOnly={readOnly} />
  else if (s.id === 'canales') view = <Canales key={boot.cc.id} {...props} cc={boot.cc} onChat={() => { setKeepInbox(false); loadBoot() }} channelId={r.a} tab={r.b} />
  else if (s.id === 'equipo') view = <Equipo key={boot.cc.id} {...props} />
  else if (s.id === 'seguridad') view = <Seguridad {...props} />
  else view = <MiCuenta {...props} offerVa={!HAS_VA && role === 'owner'} />

  // Pantalla del piso: sin menú ni avisos de quien la dejó abierta
  if (s.id === 'supervision' && r.a === 'tv') return <ModoTV api={api} me={cme} brand={brand.name} campaignId={r.b} />

  let lastGroup
  return (
    <CcCtx.Provider value={cme}>
      {me.impersonating && <div class="banner">Estás viendo el Contact Center como soporte de Zentekia, en modo solo lectura.</div>}
      <div class={'app cc-app' + (s.id === 'bandeja' ? ' cc-full' : part === 'chats' ? ' cc-full cc-full-camp' : '')}>
        <aside class="side">
          <div class="cc-brand">
            <BrandMark src={brand.logo} name={brand.name} />
            <div><b title={brand.name}>{brand.name}</b><span>Contact Center{boot.cc.ai ? ' · con IA' : ''}</span></div>
          </div>
          {boot.can_switch_cc && boot.ccs.length > 1 && (
            <label class="cc-switch">
              <span class="sr-only">Contact Center</span>
              <select value={boot.cc.id || ''} onChange={(e) => switchCc(e.target.value)} aria-label="Contact Center">
                {boot.ccs.map((x) => <option key={x.id} value={x.id}>{x.display_name}{x.ai ? ' · con IA' : ''}</option>)}
              </select>
            </label>
          )}
          <div class="side-acct">
            <ThemeToggle />
            <UserMenu variant="icon" user={me.user} roleLabel={roleLabel} onLogout={signOut} onAccount={() => go('cuenta')} />
          </div>
          <div class="cc-presence">
            {can(cme, 'workspace') ? <StateSelect api={api} me={cme} reload={() => { loadMe(); loadBoot() }} readOnly={readOnly} /> : role !== 'backoffice' && <Presence api={api} boot={boot} reload={loadBoot} readOnly={readOnly} />}
            {boot.cc?.concurrent?.limit != null && can(cme, 'workspace') && <span class="small muted" title="Personas en línea / usuarios simultáneos permitidos"> {boot.cc.concurrent.online}/{boot.cc.concurrent.limit} en línea</span>}
          </div>
          <nav aria-label="Secciones">
            {menuOf(sections).map((x) => {
              const head = x.group && x.group !== lastGroup ? <div class="nv-group">{x.group}</div> : null
              lastGroup = x.group ?? lastGroup
              if (x.id === 'mis-campanas' && mine.length <= MENU_CAMPAIGNS)
                return [
                  head,
                  ...mine.map((c) => (
                    <a key={c.id} class={'nv cc-nv-camp' + (camp?.id === c.id ? ' on' : '')} href={`#/mis-campanas/${c.id}`} title={c.name} aria-current={camp?.id === c.id ? 'page' : undefined}>
                      <span class="nv-ic" aria-hidden="true"><Icon name={campaignIcon(c, inboxOn)} /></span>
                      <span class="cc-nv-txt"><span>{c.name}</span><small>{channelsText(c, inboxOn)}</small></span>
                      {dialer.engaged && dialer.camp === c.id && <span class="cc-nv-on" role="img" aria-label="Estás en esta campaña" title="Estás en esta campaña" />}
                    </a>
                  )),
                ]
              return [
                head,
                <a key={x.id} class={'nv' + (x.on.includes(s.id) ? ' on' : '')} href={`#/${x.id}`} aria-current={x.on.includes(s.id) ? 'page' : undefined}>
                  <span class="nv-ic" aria-hidden="true"><Icon name={x.icon} /></span>
                  {x.own && !can(cme, x.anyPerm[0]) ? x.own : x.label}
                  {x.id === 'agenda' && agenda.due.length > 0 && <span class="ib-n" style="margin-left:auto">{agenda.due.length}</span>}
                  {x.id === 'bandeja' && boot.counts.unassigned > 0 && <span class="ib-n" style="margin-left:auto">{boot.counts.unassigned}</span>}
                </a>,
              ]
            })}
            {HAS_VA && ADMIN.includes(role) && (
              <>
                <div class="nv-group">Otros productos</div>
                <a class="nv" href={PORTAL}>
                  <span class="nv-ic" aria-hidden="true"><Icon name="spark" /></span>
                  Agentes virtuales
                </a>
              </>
            )}
          </nav>
          <div class="foot">
            <ThemeSwitch />
            <UserMenu variant="card" user={me.user} roleLabel={roleLabel} onLogout={signOut} onAccount={() => go('cuenta')} />
            <div class="cc-by">con tecnología de <b>zentekia<i>.</i></b></div>
          </div>
        </aside>
        <main class="main" id="main">
          {s.id === 'bandeja' && (
            <div class="cc-top">
              <h1 class="cc-title">Espacio del agente</h1>
              <span class="small muted">{boot.me.name || boot.me.email} · {roleLabel}{mine.length ? ` · Campañas: ${mine.map((c) => c.name).join(', ')}` : ''}</span>
            </div>
          )}
          {!dialer.visible && <DialerDock dialer={dialer} me={cme} go={go} readOnly={readOnly} />}
          {s.id !== 'agenda' && !readOnly && <AgendaDock agenda={agenda} busy={Boolean(dialer.s?.call?.live || dialer.s?.contact)} callNow={callNow} go={go} />}
          {tabs.length > 1 && (
            <nav class="tabs cc-hub" aria-label={HUBS[s.hub].label}>
              {tabs.map((x) => <a key={x.id} class={'cc-tab' + (s.id === x.id ? ' on' : '')} href={`#/${x.id}`} aria-current={s.id === x.id ? 'page' : undefined}>{x.label}</a>)}
            </nav>
          )}
          {view}
        </main>
      </div>
    </CcCtx.Provider>
  )
}

stackTablesOnMobile(root)

function App() {
  return (
    <>
      <AuthGate api={api} title="Contact Center" subtitle={root.dataset.tenant} userLogin recover="portal">
        {({ me, logout, reload }) => <ContactCenter me={me} logout={logout} reloadMe={reload} />}
      </AuthGate>
      <Toasts />
    </>
  )
}

render(<App />, root)
