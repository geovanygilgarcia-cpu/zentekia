/*
  Canales del Contact Center: chat web, WhatsApp y teléfono (IVR y números directos a una campaña).
  Los de teléfono solo se muestran y se crean aquí; se configuran en «IVR» y «Números».
  Cada canal de chat reutiliza el editor del widget, la instalación y la conexión de WhatsApp del portal.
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

/** Canales de teléfono: cada IVR, y cada campaña que recibe llamadas directo en su número */
function PhoneChannels({ phone }) {
  const { ivrs, numbers } = phone
  const direct = new Map()
  for (const n of numbers) if (n.dest?.type === 'campaign') direct.set(n.dest.id, { name: n.dest.name, numbers: [...(direct.get(n.dest.id)?.numbers || []), n.number] })
  return (
    <>
      {ivrs.map((i) => (
        <a key={i.id} class="card cc-channel" href={`#/ivr/${i.id}`}>
          <div class="cc-channel-top">
            <b>{i.name}</b>
            <span class="cc-tag">IVR</span>
            <span class={'cc-pill ' + (i.status === 'active' ? 'st-ok' : 'st-off')}>{i.status === 'active' ? 'Activo' : 'En pausa'}</span>
          </div>
          <div class="cc-channel-chs">
            {i.numbers.length ? i.numbers.map((n) => <span key={n} class="cc-pill on"><Icon name="phone" size={14} /> {n}</span>) : <span class="cc-pill on"><Icon name="phone" size={14} /> Todos los números sin otro destino</span>}
          </div>
          <span class="link small cc-channel-go">Configurar IVR</span>
        </a>
      ))}
      {[...direct].map(([id, c]) => (
        <a key={id} class="card cc-channel" href="#/numeros">
          <div class="cc-channel-top">
            <b>{c.name}</b>
            <span class="cc-tag">Directo a campaña</span>
          </div>
          <div class="cc-channel-chs">{c.numbers.map((n) => <span key={n} class="cc-pill on"><Icon name="phone" size={14} /> {n}</span>)}</div>
          <span class="link small cc-channel-go">Cambiar en Números</span>
        </a>
      ))}
      {!ivrs.length && !direct.size && (
        <a class="card cc-channel" href="#/ivr">
          <div class="cc-channel-top"><b>Telefonía</b></div>
          <div class="cc-channel-chs"><span class="cc-pill"><Icon name="phone" size={14} /> Sin IVR</span></div>
          <span class="small muted">Las llamadas entran directo al primer asesor libre.</span>
          <span class="link small cc-channel-go">Configurar IVR</span>
        </a>
      )}
    </>
  )
}

/** Enciende o apaga el chat del Contact Center; de eso depende que la Bandeja salga en el menú */
function ChatSwitch({ api, chat, canEdit, onDone }) {
  const [busy, run] = useAction()
  const set = async (e) => {
    const el = e.currentTarget
    const enabled = el.checked
    if (await run(() => api.put('cc/chat', { enabled }), enabled ? 'Chat encendido: la Bandeja ya está en el menú' : 'Chat apagado')) onDone()
    else el.checked = chat.enabled
  }
  const text = chat.enabled
    ? 'Encendido: la Bandeja está en el menú de quienes atienden.'
    : chat.open
      ? `Apagado: no entran chats nuevos. La Bandeja sigue visible hasta cerrar ${chat.open === 1 ? 'la conversación abierta' : `las ${chat.open} conversaciones abiertas`}.`
      : chat.chosen
        ? 'Apagado: la burbuja no se muestra en tu sitio y la Bandeja no sale en el menú.'
        : 'Sin usar: la Bandeja no sale en el menú. Enciéndelo aquí, o aparece sola con el primer mensaje.'
  return (
    <div class="cc-chat-sw">
      <span class="switch"><input type="checkbox" id="cc-chat-on" checked={chat.enabled} disabled={busy || !canEdit} onChange={set} /><i /></span>
      <label for="cc-chat-on"><b>Canal de chat</b><span class="small muted">{text}</span></label>
    </div>
  )
}

export default function Canales({ api, me, readOnly, go, channelId, tab, cc, onChat }) {
  const { data, error, reload } = useLoad(() => api.get('cc/channels'))
  const { data: phone } = useLoad(() => Promise.all([api.get('cc/ivrs'), api.get('cc/numbers')]).then(([i, n]) => ({ ivrs: i.items, numbers: n.items })))
  const [kind, setKind] = useState('chat')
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
        {t.id === 'whatsapp' && <WhatsApp api={api} agent={agent} me={me} readOnly={readOnly} reload={() => { reload(); onChat?.() }} />}
      </>
    )
  }

  const create = async (e) => {
    e.preventDefault()
    if (kind === 'phone') {
      const ivr = await run(() => api.post('cc/ivrs', { name }), 'IVR creado, en pausa')
      if (ivr) location.hash = `#/ivr/${ivr.id}`
      return
    }
    const r = await run(() => api.post('cc/channels', { name, ai: Boolean(cc?.ai && ai) }), 'Canal creado')
    if (r) {
      setName('')
      reload()
      onChat?.()
      location.hash = `#/canales/${r.id}/widget`
    }
  }
  const admin = ['owner', 'editor'].includes(me.user.role) && !readOnly
  return (
    <>
      <PageHead title="Canales" sub="Por dónde te escriben y te llaman tus clientes. Los chats y WhatsApp llegan a la Bandeja; las llamadas, al Marcador." />
      <div class="cols">
        <div class="col-main">
          {data.chat && <ChatSwitch api={api} chat={data.chat} canEdit={admin} onDone={() => { reload(); onChat?.() }} />}
          {data.items.length === 0 ? (
            <div class="card"><p style="margin:0">Todavía no hay canales de chat. Crea el primero.</p></div>
          ) : (
            <>
              <h2 class="cc-channels-t">Chat web y WhatsApp</h2>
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
            </>
          )}
          {phone && (
            <>
              <h2 class="cc-channels-t">Telefonía</h2>
              <div class="cc-channels"><PhoneChannels phone={phone} /></div>
            </>
          )}
        </div>
        {admin && (
          <div class="col-side">
            <form class="card" onSubmit={create}>
              <div class="card-title">Nuevo canal</div>
              <p class="small muted" style="margin-top:0">Por ejemplo uno por marca, sucursal o área (Ventas, Soporte).</p>
              <Field label="Tipo">
                <select value={kind} onChange={(e) => setKind(e.target.value)}>
                  <option value="chat">Chat web y WhatsApp</option>
                  <option value="phone">Telefonía (IVR)</option>
                </select>
              </Field>
              <Field label="Nombre"><input value={name} maxLength={80} required onInput={(e) => setName(e.target.value)} placeholder={kind === 'phone' ? 'Línea principal' : 'Soporte'} /></Field>
              {kind === 'phone' ? (
                <p class="small muted" style="margin:8px 0 0">Se crea en pausa con un menú de ejemplo. Ahí eliges su número y lo activas.</p>
              ) : cc?.ai ? (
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
