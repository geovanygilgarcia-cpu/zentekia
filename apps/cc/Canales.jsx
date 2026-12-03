/*
  Canales del Contact Center: chat web y WhatsApp que entran directo a la cola de personas (sin IA).
  Cada canal reutiliza el editor del widget, la instalación y la conexión de WhatsApp del portal.
*/
import { useState } from 'preact/hooks'
import { date } from '../shared/api.js'
import { Field, Loading, PageHead, useAction, useLoad } from '../portal/sections/common.jsx'
import { Icon } from '../portal/sections/icons.jsx'
import { WidgetEditor } from '../portal/sections/Widget.jsx'
import Instalacion from '../portal/sections/Instalacion.jsx'
import WhatsApp from '../portal/sections/WhatsApp.jsx'
import Qr from '../shared/Qr.jsx'
import { toast } from '../shared/toast.jsx'

/** Liga pública de la página de prueba del canal (el portal del cliente con la burbuja instalada) */
const demoUrl = (key) => `${location.origin}${document.getElementById('root').dataset.portal || '/'}prueba/${encodeURIComponent(key)}`

/** Página de prueba: para enseñar el chat en una demo o abrirlo desde el celular con el QR */
function DemoCard({ widgetKey }) {
  if (!widgetKey) return null
  const url = demoUrl(widgetKey)
  return (
    <div class="card cc-demo">
      <div class="card-title">Página de prueba</div>
      <p class="small muted" style="margin-top:0">Un sitio de ejemplo con este chat ya instalado. Ábrelo (o escanea el QR con el celular), escribe y contesta desde la Bandeja.</p>
      <div class="cc-demo-qr"><Qr text={url} label="Código QR de la página de prueba" /></div>
      <div class="mono small" style="word-break:break-all;margin:10px 0">{url}</div>
      <div class="row" style="gap:8px">
        <a class="b b-primary b-sm" href={url} target="_blank" rel="noopener">Abrir página de prueba</a>
        <button type="button" class="b b-outline b-sm" onClick={() => navigator.clipboard?.writeText(url).then(() => toast('Liga copiada'))}>Copiar liga</button>
      </div>
    </div>
  )
}

const TABS = [
  { id: 'widget', label: 'Chat web' },
  { id: 'ia', label: 'IA', ai: true },
  { id: 'instalacion', label: 'Instalación' },
  { id: 'whatsapp', label: 'WhatsApp' },
]

/** Instrucciones del asistente de un canal con IA (cuándo pasa a un asesor lo decide con la marca [HUMANO]) */
function AiTab({ api, ch, readOnly, reload }) {
  const [text, setText] = useState(ch.instructions || '')
  const [welcome, setWelcome] = useState(ch.welcome_message || '')
  const [busy, run] = useAction()
  const save = async (e) => {
    e.preventDefault()
    if (await run(() => api.put(`cc/channels/${ch.id}`, { instructions: text, welcome_message: welcome }), 'Guardado')) reload()
  }
  return (
    <form class="card" onSubmit={save} style="max-width:760px">
      <div class="card-title">Asistente con IA</div>
      <p class="small muted" style="margin-top:0">La IA contesta primero. Cuando el cliente pide hablar con una persona (o la IA no puede resolver), la conversación pasa a la Bandeja de este Contact Center con un resumen.</p>
      <Field label="Mensaje de bienvenida"><input value={welcome} maxLength={600} disabled={readOnly} onInput={(e) => setWelcome(e.target.value)} /></Field>
      <Field label="Instrucciones de la IA">
        <textarea rows={12} value={text} maxLength={8000} disabled={readOnly} onInput={(e) => setText(e.target.value)} />
      </Field>
      <p class="small muted">Describe tu negocio, horarios, productos y qué debe hacer. Para pasar a un asesor, la IA agrega la marca <span class="mono">[HUMANO]</span> (el cliente no la ve).</p>
      {!readOnly && <button class="b b-primary" style="margin-top:12px" disabled={busy}>Guardar</button>}
    </form>
  )
}

export default function Canales({ api, me, readOnly, go, channelId, tab, cc }) {
  const { data, error, reload } = useLoad(() => api.get('cc/channels'))
  const [name, setName] = useState('')
  const [ai, setAi] = useState(Boolean(cc?.ai))
  const [busy, run] = useAction()
  if (!data) return <Loading error={error} />
  const ch = channelId ? data.items.find((x) => x.id === channelId) : null

  if (ch) {
    const tabs = TABS.filter((x) => !x.ai || ch.ai)
    const t = tabs.find((x) => x.id === tab) || tabs[0]
    const agent = { id: ch.id, name: ch.name, widget_key: ch.widget_key }
    return (
      <>
        <div class="crumbs" style="margin-bottom:10px"><a href="#/canales">Canales</a> / <span>{ch.name}</span></div>
        <div class="tabs" role="tablist">
          {tabs.map((x) => (
            <button key={x.id} role="tab" aria-selected={t.id === x.id} class={t.id === x.id ? 'on' : ''} onClick={() => (location.hash = `#/canales/${ch.id}/${x.id}`)}>
              {x.label}
              {x.id === 'whatsapp' && ch.whatsapp && <span class="ch-live" style="margin-left:6px">Activo</span>}
            </button>
          ))}
        </div>
        {t.id === 'widget' && (
          <>
            <PageHead title="Chat web" sub={ch.ai ? 'Así se ve la burbuja de chat de este canal. La IA contesta primero y pasa a la Bandeja cuando el cliente pide una persona.' : 'Así se ve la burbuja de chat de este canal. Lo que escriben tus visitantes llega directo a la Bandeja: sin IA.'} />
            <div style="margin-bottom:16px;max-width:520px"><DemoCard widgetKey={ch.widget_key} /></div>
            <WidgetEditor api={api} agentId={ch.id} readOnly={readOnly} />
          </>
        )}
        {t.id === 'ia' && <AiTab api={api} ch={ch} readOnly={readOnly} reload={reload} />}
        {t.id === 'instalacion' && <Instalacion api={api} agent={agent} agentId={ch.id} me={me} go={(id) => go(id === 'seguridad' ? 'seguridad' : id)} />}
        {t.id === 'whatsapp' && <WhatsApp api={api} agent={agent} me={me} readOnly={readOnly} reload={reload} />}
      </>
    )
  }

  const create = async (e) => {
    e.preventDefault()
    const r = await run(() => api.post('cc/channels', { name, ai: Boolean(cc?.ai && ai) }), 'Canal creado')
    if (r) {
      setName('')
      reload()
      location.hash = `#/canales/${r.id}/widget`
    }
  }
  const admin = ['owner', 'editor'].includes(me.user.role) && !readOnly
  return (
    <>
      <PageHead title="Canales" sub="Por dónde te escriben tus clientes. Cada canal tiene su chat web y puede tener un número de WhatsApp; todo llega a la Bandeja y lo atienden personas." />
      <div class="cols">
        <div class="col-main">
          {data.items.length === 0 ? (
            <div class="card"><p style="margin:0">Todavía no hay canales. Crea el primero.</p></div>
          ) : (
            <div class="cc-channels">
              {data.items.map((c) => (
                <a key={c.id} class="card cc-channel" href={`#/canales/${c.id}/widget`}>
                  <div class="cc-channel-top">
                    <b>{c.name}</b>
                    <span class={'cc-tag' + (c.ai ? ' ai' : '')}>{c.ai ? 'Con IA' : 'Sin IA'}</span>
                    <span class="small muted">desde {date(c.created_at)}</span>
                  </div>
                  <div class="cc-channel-chs">
                    <span class="cc-pill on"><Icon name="chat" size={14} /> Chat web</span>
                    <span class={'cc-pill' + (c.whatsapp ? ' on' : '')}><Icon name="whatsapp" size={14} /> {c.whatsapp ? c.whatsapp.display_phone || `+${c.whatsapp.phone}` : 'WhatsApp sin conectar'}</span>
                  </div>
                  {c.widget_key && (
                    <span class="link small" style="margin-top:8px;display:inline-block" onClick={(e) => { e.preventDefault(); window.open(demoUrl(c.widget_key), '_blank', 'noopener') }}>Abrir página de prueba ↗</span>
                  )}
                </a>
              ))}
            </div>
          )}
        </div>
        {admin && (
          <div class="col-side">
            <form class="card" onSubmit={create}>
              <div class="card-title">Nuevo canal</div>
              <p class="small muted" style="margin-top:0">Por ejemplo uno por marca, sucursal o área (Ventas, Soporte).</p>
              <Field label="Nombre"><input value={name} maxLength={80} required onInput={(e) => setName(e.target.value)} placeholder="Soporte" /></Field>
              {cc?.ai ? (
                <div style="margin-top:10px">
                  <label class="check"><input type="radio" name="chai" checked={ai} onChange={() => setAi(true)} /> <span><b>Con IA</b>: la IA contesta y pasa a un asesor cuando el cliente lo pide</span></label>
                  <label class="check"><input type="radio" name="chai" checked={!ai} onChange={() => setAi(false)} /> <span><b>Sin IA</b>: directo a los asesores</span></label>
                </div>
              ) : (
                <p class="small muted" style="margin:8px 0 0">Este Contact Center es sin IA: todo llega directo a los asesores.</p>
              )}
              <button class="b b-primary" style="margin-top:14px" disabled={busy || !name.trim()}><Icon name="plus" size={14} /> Crear canal</button>
            </form>
          </div>
        )}
      </div>
    </>
  )
}
