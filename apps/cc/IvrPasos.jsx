/*
  Pasos del IVR (v25): pedir un dato con el teclado, consultar la API del cliente, decir algo con esos datos y comparar.
  Cada paso termina en un destino: otro paso, una campaña, su buzón, un menú, o mensaje y colgar.

  Los datos se nombran solos a partir de su etiqueta («Número de cliente» → {numero_de_cliente}); si se le cambia el
  nombre a uno, se cambia también en los textos que lo usan (renameVar).
*/
import { useRef, useState } from 'preact/hooks'
import { Field, useAction } from '../portal/sections/common.jsx'
import { Icon } from '../portal/sections/icons.jsx'
import { EXITS } from './ivr-graph.js'
import { slug } from './lib.jsx'

export const STEP_KIND = {
  ask: { icon: 'grid', label: 'Pedir dato', name: 'Pedir dato' },
  api: { icon: 'hook', label: 'Consultar API', name: 'Consultar' },
  say: { icon: 'voz', label: 'Decir', name: 'Decir' },
  check: { icon: 'filter', label: 'Comparar', name: 'Comparar' },
}
export const FORMATS = [['text', 'Texto'], ['money', 'Pesos'], ['date', 'Fecha'], ['digits', 'Dígito por dígito']]
const OPS = [['eq', 'es igual a'], ['neq', 'es distinto de'], ['gt', 'es mayor que'], ['lt', 'es menor que'], ['phone', 'es el mismo teléfono que'], ['filled', 'tiene algún valor']]
const BUILTIN = [{ name: 'telefono', label: 'Teléfono de quien llama' }, { name: 'telefono_internacional', label: 'Teléfono con +52' }, { name: 'numero_marcado', label: 'Número al que llamó' }]
const HIDDEN = ['telefono_internacional', 'numero_marcado']

/** Datos que se pueden usar entre llaves: los de siempre y los que crean los pasos */
export function varsOf(cfg) {
  const made = cfg.steps.flatMap((s) => (s.kind === 'ask' ? [{ name: s.var, label: s.label }] : s.kind === 'api' ? s.fields.map((f) => ({ name: f.var, label: f.label })) : []))
  return [...made.filter((v, i) => made.findIndex((x) => x.name === v.name) === i), ...BUILTIN]
}
const placeholders = (text) => [...new Set([...text.matchAll(/\{([a-z][a-z0-9_]*)(:numero)?\}/g)].map((m) => m[1]))]

/** Nombre libre para un dato, a partir de su etiqueta */
function freeVar(cfg, label, mine) {
  const base = (/^[a-z]/.test(slug(label)) ? slug(label) : `dato_${slug(label)}`).slice(0, 26)
  const taken = varsOf(cfg).map((v) => v.name).filter((n) => n !== mine)
  let name = base
  for (let i = 2; taken.includes(name); i++) name = `${base}_${i}`
  return name
}
/** Cambia el nombre de un dato en todos los textos, consultas y comparaciones que lo usan */
function renameVar(cfg, from, to) {
  if (from === to) return cfg
  const next = JSON.parse(JSON.stringify(cfg).replaceAll(`{${from}}`, `{${to}}`).replaceAll(`{${from}:numero}`, `{${to}:numero}`))
  for (const s of next.steps) if (s.kind === 'check' && s.var === from) s.var = to
  return next
}

/** Paso nuevo. Sus salidas van a la primera campaña, para que nadie se quede sin asesor mientras se configura */
export function newStep(cfg, kind, campaigns) {
  let n = cfg.steps.length + 1
  while (cfg.steps.some((s) => s.id === `paso_${n}`)) n++
  const go = campaigns[0] ? { type: 'campaign', campaign_id: campaigns[0].id } : { type: 'message', text: '' }
  const base = { id: `paso_${n}`, kind, name: `${STEP_KIND[kind].name} ${n}`, ...Object.fromEntries(EXITS[kind].map(([k]) => [k, go])) }
  if (kind === 'ask') return { ...base, var: freeVar(cfg, 'Dato'), label: 'Dato', prompt: { text: '', audio_url: '' }, min: 4, max: 10, secret: false }
  if (kind === 'api') return { ...base, connection_id: '', method: 'GET', path: '', body_type: 'json', body: '', fields: [], wait_text: 'Un momento, por favor.' }
  if (kind === 'check') return { ...base, var: varsOf(cfg)[0].name, op: 'eq', value: '' }
  return { ...base, prompt: { text: '', audio_url: '' } }
}

/** Consulta completa: pedir el dato, consultar, decirlo y pasar con un asesor; solo falta conectar la API */
export function newQuery(cfg, campaigns, connections) {
  const add = (c, kind, patch) => {
    const s = { ...newStep(c, kind, campaigns), ...patch }
    return [{ ...c, steps: [...c.steps, s] }, s.id]
  }
  const to = (id) => ({ type: 'step', step_id: id })
  const say = (text) => ({ text, audio_url: '' })
  let a, q, y, x
  let c = cfg
  const v = freeVar(cfg, 'Número de cliente')
  ;[c, a] = add(c, 'ask', { name: 'Pedir número de cliente', var: v, label: 'Número de cliente', prompt: say('Marque su número de cliente y después la tecla gato.') })
  ;[c, q] = add(c, 'api', { name: 'Consultar cliente', connection_id: connections.length === 1 ? connections[0].id : '', path: `/clientes/{${v}}` })
  ;[c, y] = add(c, 'say', { name: 'Decir resultado' })
  ;[c, x] = add(c, 'say', { name: 'No se encontró', prompt: say('No encontramos ese número. Le comunicamos con un asesor.') })
  const link = { [a]: { next: to(q) }, [q]: { next: to(y), not_found: to(x) } }
  return { cfg: { ...c, steps: c.steps.map((s) => ({ ...s, ...link[s.id] })) }, id: a }
}

/** Texto con botones para meter los datos de la llamada donde está el cursor */
export function TextVars({ value, vars = [], ro, onChange, rows = 2, max = 1000, placeholder, mono, label }) {
  const box = useRef(null)
  const put = (name) => {
    const el = box.current
    const at = document.activeElement === el || el.selectionStart ? el.selectionStart : value.length
    onChange(`${value.slice(0, at)}{${name}}${value.slice(el.selectionEnd > at ? el.selectionEnd : at)}`)
    setTimeout(() => {
      el.focus()
      el.setSelectionRange(at + name.length + 2, at + name.length + 2)
    })
  }
  const show = vars.filter((v) => !HIDDEN.includes(v.name))
  const props = { ref: box, value, maxLength: max, disabled: ro, placeholder, 'aria-label': label, class: mono ? 'mono' : undefined, onInput: (e) => onChange(e.target.value) }
  return (
    <>
      {rows > 1 ? <textarea rows={rows} {...props} /> : <input {...props} />}
      {!ro && show.length > 0 && (
        <span class="cc-vars">
          {show.map((v) => <button key={v.name} type="button" title={`Insertar: ${v.label}`} onMouseDown={(e) => e.preventDefault()} onClick={(e) => { e.preventDefault(); put(v.name) }}>{`{${v.name}}`}</button>)}
        </span>
      )}
    </>
  )
}

/** Texto que lee la voz o, si se pone, un audio grabado */
export function Prompt({ label, hint, value, vars, ro, onChange }) {
  const [audio, setAudio] = useState(Boolean(value.audio_url))
  return (
    <>
      <div class="l">{label}<TextVars value={value.text} vars={vars} ro={ro} label={label} onChange={(text) => onChange({ ...value, text })} />{(value.audio_url || hint) && <span class="hint">{value.audio_url ? 'Se usa el audio; el texto queda como referencia.' : hint}</span>}</div>
      {audio ? (
        <Field label="Audio grabado (URL https de MP3 o WAV)"><input type="url" value={value.audio_url} placeholder="https://…" disabled={ro} onInput={(e) => onChange({ ...value, audio_url: e.target.value.trim() })} /></Field>
      ) : (
        !ro && <button type="button" class="link small cc-ivr-audio" onClick={() => setAudio(true)}>Usar un audio grabado</button>
      )}
    </>
  )
}

const REF = { campaign: ['c', 'campaign_id'], mailbox: ['v', 'campaign_id'], menu: ['m', 'menu_id'], step: ['s', 'step_id'] }
/** Destino de una tecla o de la salida de un paso */
export function ActionEdit({ a, campaigns, menus = [], steps = [], ro, onChange }) {
  const [p, key] = REF[a.type] ?? []
  const list = { campaign: campaigns, mailbox: campaigns, menu: menus, step: steps }[a.type]
  const known = a.type === 'message' || list.some((x) => x.id === a[key])
  const pick = (x) => {
    const type = Object.keys(REF).find((t) => x.startsWith(`${REF[t][0]}:`))
    onChange(type ? { type, [REF[type][1]]: x.slice(2) } : { type: 'message', text: '' })
  }
  const off = (c) => (c.status === 'active' ? '' : ' (no activa)')
  return (
    <div class="cc-ivr-action">
      <select value={!known ? '' : p ? `${p}:${a[key]}` : 'msg'} disabled={ro} onChange={(e) => e.target.value && pick(e.target.value)} aria-label="Destino">
        {!known && <option value="">Elige un destino…</option>}
        <optgroup label="Campaña">{campaigns.map((c) => <option key={c.id} value={`c:${c.id}`}>{c.name}{off(c)}</option>)}</optgroup>
        {steps.length > 0 && <optgroup label="Paso">{steps.map((s) => <option key={s.id} value={`s:${s.id}`}>{s.name}</option>)}</optgroup>}
        {menus.length > 0 && <optgroup label="Menú">{menus.map((m) => <option key={m.id} value={`m:${m.id}`}>{m.name}</option>)}</optgroup>}
        <optgroup label="Buzón de voz">{campaigns.map((c) => <option key={c.id} value={`v:${c.id}`}>Buzón de {c.name}{off(c)}</option>)}</optgroup>
        <option value="msg">Mensaje y colgar</option>
      </select>
      {a.type === 'message' && <input value={a.text} maxLength={1000} disabled={ro} placeholder="Qué se le dice antes de colgar" aria-label="Mensaje" onInput={(e) => onChange({ type: 'message', text: e.target.value })} />}
    </div>
  )
}

/** Botón para agregar pasos: la consulta completa o uno suelto */
export function AddStep({ onAdd }) {
  return (
    <select value="" aria-label="Agregar un paso" onChange={(e) => { if (e.target.value) onAdd(e.target.value); e.target.value = '' }}>
      <option value="">+ Paso</option>
      <option value="query">Consulta completa a tu API</option>
      {Object.entries(STEP_KIND).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}
    </select>
  )
}

/** Un paso, igual en el mapa que en la lista. setCfg recibe la configuración completa: cambiar el nombre de un dato toca otros textos */
export function StepCard({ s, cfg, api, campaigns, connections, canManage, ro, setCfg, remove }) {
  const vars = varsOf(cfg)
  const K = STEP_KIND[s.kind]
  const put = (patch, c = cfg) => setCfg({ ...c, steps: c.steps.map((x) => (x.id === s.id ? { ...x, ...patch } : x)) })
  const others = cfg.steps.filter((x) => x.id !== s.id)
  const relabel = (label) => {
    if (!label.trim()) return put({})
    const v = freeVar(cfg, label, s.var)
    put({ label: label.trim(), var: v }, renameVar(cfg, s.var, v))
  }
  return (
    <div class="card cc-step">
      <div class="card-title" style="display:flex;justify-content:space-between;gap:10px;align-items:center">
        <span class={`cc-step-kind cc-step-${s.kind}`}><Icon name={K.icon} size={14} /> {K.label}</span>
        {!ro && <button type="button" class="link link-danger" onClick={remove}>Quitar</button>}
      </div>
      <Field label="Nombre del paso"><input value={s.name} maxLength={60} disabled={ro} onInput={(e) => put({ name: e.target.value })} /></Field>

      {s.kind === 'ask' && (
        <>
          <Field label="Qué dato es" hint={`En los textos se usa como {${s.var}}.`}><input key={s.label} value={s.label} maxLength={60} disabled={ro} onChange={(e) => relabel(e.target.value)} /></Field>
          <Prompt label="Cómo se pide" hint="Termina al llegar al máximo de dígitos o con la tecla gato (#)." value={s.prompt} vars={vars} ro={ro} onChange={(prompt) => put({ prompt })} />
          <div class="cc-grid2">
            <Field label="Mínimo de dígitos"><input type="number" min="1" max="20" value={s.min} disabled={ro} onInput={(e) => put({ min: Number(e.target.value) })} /></Field>
            <Field label="Máximo"><input type="number" min="1" max="20" value={s.max} disabled={ro} onInput={(e) => put({ max: Number(e.target.value) })} /></Field>
          </div>
          <label class="check small"><input type="checkbox" checked={s.secret} disabled={ro} onChange={(e) => put({ secret: e.target.checked })} /> Es privado (NIP): no lo ve el asesor ni queda guardado</label>
        </>
      )}
      {s.kind === 'say' && <Prompt label="Qué se dice" hint="Por ejemplo: «Tu saldo es de {saldo}.»" value={s.prompt} vars={vars} ro={ro} onChange={(prompt) => put({ prompt })} />}
      {s.kind === 'check' && (
        <>
          <Field label="Dato"><select value={s.var} disabled={ro} onChange={(e) => put({ var: e.target.value })}>{!vars.some((v) => v.name === s.var) && <option value={s.var}>Elige un dato…</option>}{vars.map((v) => <option key={v.name} value={v.name}>{v.label}</option>)}</select></Field>
          <Field label="Condición"><select value={s.op} disabled={ro} onChange={(e) => put({ op: e.target.value })}>{OPS.map(([v, t]) => <option key={v} value={v}>{t}</option>)}</select></Field>
          {s.op !== 'filled' && <div class="l">Contra qué<TextVars rows={1} max={200} value={s.value} vars={vars.filter((v) => v.name !== s.var)} ro={ro} label="Contra qué" onChange={(value) => put({ value })} /><span class="hint">Un valor fijo u otro dato. Para validar un NIP, compara el que marcó con el que mandó tu API.</span></div>}
        </>
      )}
      {s.kind === 'api' && <ApiStep key={s.id} s={s} cfg={cfg} api={api} connections={connections} canManage={canManage} vars={vars} ro={ro} put={put} />}

      <div class="cc-step-exits">
        {EXITS[s.kind].map(([k, label]) => (
          <div key={k} class="l">{EXIT_HELP[`${s.kind}.${k}`] ?? label}<ActionEdit a={s[k]} campaigns={campaigns} menus={cfg.menus} steps={others} ro={ro} onChange={(a) => put({ [k]: a })} /></div>
        ))}
      </div>
    </div>
  )
}
const EXIT_HELP = { 'ask.next': 'Cuando lo marca, sigue con', 'ask.fail': 'Si no lo marca bien, va a', 'say.next': 'Después sigue con', 'api.next': 'Si lo encuentra, sigue con', 'api.not_found': 'Si no lo encuentra, va a', 'api.error': 'Si tu API no responde, va a', 'check.yes': 'Si se cumple, sigue con', 'check.no': 'Si no se cumple, va a' }

/** Etiqueta y formato que se proponen al elegir un dato de la respuesta */
const guess = (path, value) => {
  const key = path.replace(/\[\d+\]/g, '').split('.').filter(Boolean).pop() || 'dato'
  const label = key.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').toLowerCase().trim()
  const money = /saldo|monto|total|adeudo|importe|precio|pago|deuda|balance|amount/i.test(key) && value !== '' && !Number.isNaN(Number(value))
  return { label: (label.charAt(0).toUpperCase() + label.slice(1)).slice(0, 60), format: money ? 'money' : /^\d{4}-\d{2}-\d{2}/.test(value) ? 'date' : 'text' }
}

function ApiStep({ s, cfg, api, connections, canManage, vars, ro, put }) {
  const [test, setTest] = useState({})
  const [res, setRes] = useState(null)
  const [busy, run] = useAction()
  const sends = s.method !== 'GET'
  const need = placeholders(`${s.path} ${sends ? s.body : ''}`)
  const mine = s.fields.map((f) => f.var)
  const usable = vars.filter((v) => !mine.includes(v.name))
  const probe = async () => {
    setRes(null)
    setRes(await run(() => api.post(`cc/api-conns/${s.connection_id}/test`, { method: s.method, path: s.path, body_type: s.body_type, body: sends ? s.body : '', vars: Object.fromEntries(need.filter((n) => test[n]).map((n) => [n, test[n]])) })))
  }
  const setField = (i, patch, c) => put({ fields: s.fields.map((f, k) => (k === i ? { ...f, ...patch } : f)) }, c)
  const addField = (path, value) => {
    const g = guess(path, value)
    put({ fields: [...s.fields, { var: freeVar(cfg, g.label), label: g.label, path, format: g.format, required: s.fields.length === 0, show: true }] })
  }
  const relabel = (i, label) => {
    if (!label.trim()) return put({})
    const f = s.fields[i]
    const v = freeVar(cfg, label, f.var)
    setField(i, { label: label.trim(), var: v }, renameVar(cfg, f.var, v))
  }
  return (
    <>
      <Field label="Conexión a tu API">
        <select value={connections.some((c) => c.id === s.connection_id) ? s.connection_id : ''} disabled={ro} onChange={(e) => { put({ connection_id: e.target.value }); setRes(null) }}>
          <option value="">Elige la conexión…</option>
          {connections.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
      </Field>
      {!connections.length && <p class="small muted">{canManage ? <>Todavía no das de alta tu API. Guarda el IVR y <a href="#/ivr/conexiones">agrega una conexión</a>.</> : 'Pide a un administrador que dé de alta la conexión a tu API.'}</p>}
      <div class="cc-api-path">
        <Field label="Método"><select value={s.method} disabled={ro} onChange={(e) => put({ method: e.target.value })}>{['GET', 'POST', 'PUT', 'PATCH'].map((m) => <option key={m}>{m}</option>)}</select></Field>
        <div class="l">Ruta<TextVars rows={1} max={500} mono value={s.path} vars={usable} ro={ro} label="Ruta" placeholder="/clientes/{cliente}" onChange={(path) => put({ path })} /></div>
      </div>
      {sends && (
        <>
          <Field label="Se envía como"><select value={s.body_type} disabled={ro} onChange={(e) => put({ body_type: e.target.value })}><option value="json">JSON</option><option value="form">Formulario</option></select></Field>
          <div class="l">Datos que se envían<TextVars rows={3} max={4000} mono value={s.body} vars={usable} ro={ro} label="Datos que se envían" placeholder={s.body_type === 'json' ? '{"cliente": "{cliente}"}' : 'cliente={cliente}'} onChange={(body) => put({ body })} />{s.body_type === 'json' && <span class="hint">Los datos van entre comillas. Para mandarlo como número: "{'{cliente:numero}'}".</span>}</div>
        </>
      )}
      <Field label="Qué se dice mientras consulta" hint="Para que no haya silencio. Vacío = nada."><input value={s.wait_text} maxLength={300} disabled={ro} onInput={(e) => put({ wait_text: e.target.value })} /></Field>

      {!ro && s.connection_id && (
        <div class="cc-probe">
          <b class="small">Probar la consulta</b>
          {need.map((n) => <Field key={n} label={`{${n}} de prueba`}><input value={test[n] ?? ''} maxLength={300} placeholder={n === 'telefono' ? '5512345678' : ''} onInput={(e) => setTest({ ...test, [n]: e.target.value })} /></Field>)}
          <button type="button" class="b b-outline b-sm" disabled={busy || need.some((n) => !HIDDEN.includes(n) && n !== 'telefono' && !test[n])} onClick={probe}><Icon name="play" size={13} /> {busy ? 'Consultando…' : 'Probar'}</button>
          {res && (
            <div role="status">
              <p class={'small ' + (res.ok ? 'cc-ok' : 'cc-bad')}>{res.ok ? `Respondió bien (${res.ms} ms).` : res.error}{res.status === 404 ? ' En una llamada cuenta como «no lo encontró».' : ''}</p>
              {res.fields.length > 0 && <p class="small muted">Elige los datos que quieres usar:</p>}
              <ul class="cc-probe-list">
                {res.fields.map((f) => {
                  const used = s.fields.some((x) => x.path === f.path)
                  return <li key={f.path}><button type="button" disabled={used || s.fields.length >= 20} onClick={() => addField(f.path, f.value)}><span class="mono">{f.path}</span><b>{f.value === '' ? '(vacío)' : f.value}</b><i>{used ? 'Agregado' : 'Usar'}</i></button></li>
                })}
              </ul>
              {res.text && <details class="small"><summary>Ver la respuesta completa</summary><pre class="cc-probe-raw">{res.text}</pre></details>}
            </div>
          )}
        </div>
      )}

      <div class="l" style="margin-top:12px">Datos que se usan de la respuesta</div>
      {!s.fields.length && <p class="small muted">Ninguno todavía. Prueba la consulta y elige los datos con un clic.</p>}
      {s.fields.map((f, i) => (
        <div key={f.var} class="cc-api-field">
          <input value={f.label} maxLength={60} disabled={ro} aria-label="Nombre del dato" onChange={(e) => relabel(i, e.target.value)} />
          <select value={f.format} disabled={ro} aria-label="Cómo se dice" onChange={(e) => setField(i, { format: e.target.value })}>{FORMATS.map(([v, t]) => <option key={v} value={v}>{t}</option>)}</select>
          {!ro && <button type="button" class="icon-x" aria-label={`Quitar ${f.label}`} onClick={() => put({ fields: s.fields.filter((_, k) => k !== i) })}>✕</button>}
          <input class="mono" value={f.path} maxLength={200} disabled={ro} aria-label={`Lugar de ${f.label} en la respuesta`} title="Lugar en la respuesta" onChange={(e) => (e.target.value.trim() ? setField(i, { path: e.target.value.trim() }) : put({}))} />
          <div class="cc-api-flags small">
            <span class="mono muted">{`{${f.var}}`}</span>
            <label class="check"><input type="checkbox" checked={f.required} disabled={ro} onChange={(e) => setField(i, { required: e.target.checked })} /> Si falta, «no encontrado»</label>
            <label class="check"><input type="checkbox" checked={f.show} disabled={ro} onChange={(e) => setField(i, { show: e.target.checked })} /> Lo ve el asesor</label>
          </div>
        </div>
      ))}
      {!ro && s.fields.length < 20 && <button type="button" class="link small" onClick={() => put({ fields: [...s.fields, { var: freeVar(cfg, 'Dato'), label: 'Dato', path: 'dato', format: 'text', required: false, show: true }] })}>Agregar un dato a mano</button>}
    </>
  )
}
