/*
  «Qué decir»: sugerencias para el asesor, por campaña (worker/src/lib/script.ts).
    ScriptPanel   lo que ve el asesor junto al formulario: pasos, objeciones y datos ya puestos
    ScriptHint    la ayuda de un campo o de un resultado
    ScriptEditor  donde el cliente las escribe, con la vista del asesor a un lado
*/
import { useEffect, useRef, useState } from 'preact/hooks'
import { fillScript } from '../../worker/src/lib/script.ts'
import { isMark } from '../../worker/src/lib/form-rules.ts'
import { toast } from '../shared/toast.jsx'
import { Field, Loading, useAction } from '../portal/sections/common.jsx'
import { Icon } from '../portal/sections/icons.jsx'

/** Datos que se llenan solos. fields y values = el formulario como va en ese momento */
export const scriptData = ({ name, me, campaign, phone, fields = [], values = {} }) => ({
  ...Object.fromEntries(fields.filter((f) => !isMark(f)).map((f) => [f.label, values[f.key]])),
  Nombre: name,
  Asesor: me?.name || me?.email?.split('@')[0],
  Campaña: campaign,
  Teléfono: phone,
})

function Filled({ text, data }) {
  return fillScript(text, data).map((p, i) => (p.data ? <b key={i} class={p.missing ? 'cc-say-miss' : ''} title={p.missing ? 'Todavía no se sabe' : undefined}>{p.missing ? `(${p.text.toLowerCase()})` : p.text}</b> : p.text))
}

export function ScriptPanel({ script, data }) {
  const steps = script.filter((b) => b.at === 'step')
  const objections = script.filter((b) => b.at === 'objection')
  const [at, setAt] = useState(0)
  const [obj, setObj] = useState(null)
  if (!steps.length && !objections.length) return null
  const o = objections[obj]
  return (
    <div class="card cc-say">
      <div class="card-title">Qué decir</div>
      {steps.length > 0 && (
        <ol class="cc-say-steps">
          {steps.map((s, i) => (
            <li key={i} class={i === at ? 'on' : i < at ? 'done' : ''}>
              <button type="button" aria-expanded={i === at} onClick={() => setAt(i === at ? -1 : i)}><i>{i + 1}</i>{s.title || `Paso ${i + 1}`}</button>
              {i === at && (
                <div class="cc-say-text">
                  <p><Filled text={s.text} data={data} /></p>
                  {i < steps.length - 1 && <button type="button" class="b b-outline b-sm" onClick={() => setAt(i + 1)}>Siguiente: {steps[i + 1].title || `Paso ${i + 2}`}</button>}
                </div>
              )}
            </li>
          ))}
        </ol>
      )}
      {objections.length > 0 && (
        <div class="cc-say-obj">
          <span class="small muted">Si te dice…</span>
          <div class="cc-say-chips">
            {objections.map((x, i) => <button key={i} type="button" class={i === obj ? 'on' : ''} aria-pressed={i === obj} onClick={() => setObj(i === obj ? null : i)}>{x.title}</button>)}
          </div>
          {o && <div class="cc-say-answer" role="status"><p><Filled text={o.text} data={data} /></p></div>}
        </div>
      )}
    </div>
  )
}

/** Ayuda junto a un campo (at = field) o al resultado elegido (at = result; también vale la del resultado que lo abarca) */
export function ScriptHint({ script, at, of, data }) {
  const list = (script || []).filter((b) => b.at === at && of && (b.ref === of || (at === 'result' && b.ref === of.split('/')[0])))
  return list.map((b, i) => <p key={i} class="cc-say-hint"><Icon name="chat" size={13} /><span><Filled text={b.text} data={data} /></span></p>)
}

const EXAMPLE = [
  { at: 'step', title: 'Saludo', text: 'Hola, ¿hablo con {Nombre}? Soy {Asesor}, de {Campaña}. ¿Tiene un minuto?' },
  { at: 'step', title: 'Preguntas', text: '¿Qué está buscando?\n¿Para cuándo lo necesita?' },
  { at: 'step', title: 'Cierre', text: 'Entonces quedamos así. Le confirmo por WhatsApp a este número: {Teléfono}. ¡Gracias, {Nombre}!' },
  { at: 'objection', title: 'Está muy caro', text: 'Lo entiendo. ¿Le muestro una opción que se ajuste mejor a su presupuesto?' },
  { at: 'objection', title: 'Déjeme pensarlo', text: 'Claro. ¿Qué día le llamo para resolver sus dudas?' },
]
const PARTS = [
  { at: 'step', title: 'El guion, paso a paso', sub: 'En el orden en que va la plática: saludo, preguntas, cierre.', name: 'Nombre del paso', text: 'Lo que dice el asesor', add: 'Agregar paso' },
  { at: 'objection', title: 'Si el cliente dice…', sub: 'El asesor le da clic a la frase y ve qué contestar.', name: 'Lo que dice el cliente, p. ej. «Está muy caro»', text: 'Qué contestarle', add: 'Agregar respuesta' },
  { at: 'field', title: 'Ayuda en un campo o resultado', sub: 'Sale justo debajo de ese campo, o al elegir ese resultado.', text: 'La sugerencia', add: 'Agregar ayuda' },
]
let seq = 0
const withId = (list) => list.map((b) => ({ ref: null, title: '', ...b, id: ++seq }))
/** Lo que se guarda: sin renglones vacíos */
const clean = (list) => list.filter((b) => b.text.trim() && (b.ref || (b.at !== 'field' && b.at !== 'result'))).map(({ id, ...b }) => ({ ...b, title: b.title.trim() || (b.at === 'objection' ? 'Otra duda' : '') }))

/** Editor de una campaña. others = de dónde se puede copiar */
export function ScriptEditor({ api, campaignId, others = [], me, ro }) {
  const [c, setC] = useState(null)
  const [err, setErr] = useState(null)
  const [list, setList] = useState([])
  const [dirty, setDirty] = useState(false)
  const [busy, run] = useAction()
  const last = useRef(null) // el último cuadro de texto en uso, para insertar datos
  const now = useRef({})
  now.current = { list, dirty }
  const put = (l) => api.put(`cc/campaigns/${campaignId}/script`, { script: clean(l) })
  useEffect(() => {
    api.get(`cc/campaigns/${campaignId}`).then((x) => { setC(x); setList(withId(x.config.script)) }).catch((e) => setErr(e.message))
    // Cambió de pestaña sin guardar: no se pierde
    return () => {
      if (now.current.dirty) put(now.current.list).then(() => toast('Se guardó «Qué decir»')).catch((e) => toast(`No se guardó «Qué decir»: ${e.message}`, true))
    }
  }, [])
  useEffect(() => {
    if (!dirty) return
    const warn = (e) => e.preventDefault()
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [dirty])
  if (!c) return <Loading error={err} />
  const fields = c.config.form.filter((f) => !isMark(f))
  const results = c.config.dispositions.flatMap((d) => [{ code: d.code, label: d.label }, ...d.children.map((x) => ({ code: `${d.code}/${x.code}`, label: `${d.label} · ${x.label}` }))])
  const change = (l) => {
    setList(l)
    setDirty(true)
  }
  const up = (id, patch) => change(list.map((b) => (b.id === id ? { ...b, ...patch } : b)))
  const part = (b) => (b.at === 'result' ? 'field' : b.at)
  const move = (b, by) => {
    const mine = list.filter((x) => part(x) === part(b))
    const other = mine[mine.indexOf(b) + by]
    if (other) change(list.map((x) => (x === b ? other : x === other ? b : x)))
  }
  const add = (at) => {
    const [b] = withId([{ at, text: '' }])
    change([...list, b])
    setTimeout(() => document.querySelector(`#say-${b.id} input, #say-${b.id} select`)?.focus())
  }
  const insert = (name) => {
    const el = last.current
    const b = el && list.find((x) => `t-${x.id}` === el.id)
    if (!b) return toast('Primero haz clic en el texto donde lo quieres poner.', true)
    const at = el.selectionStart ?? b.text.length
    const t = `{${name}}`
    up(b.id, { text: b.text.slice(0, at) + t + b.text.slice(el.selectionEnd ?? at) })
    setTimeout(() => { el.focus(); el.setSelectionRange(at + t.length, at + t.length) })
  }
  const save = async () => {
    if (await run(() => put(list), 'Guardado. Tus asesores lo ven en su siguiente contacto')) setDirty(false)
  }
  const copyFrom = async (id) => {
    const x = await run(() => api.get(`cc/campaigns/${id}`))
    if (!x) return
    if (!x.config.script.length) return toast('Esa campaña todavía no tiene sugerencias.', true)
    change([...list.filter((b) => b.text.trim()), ...withId(x.config.script)])
  }
  const copies = others.filter((x) => x.id !== campaignId)
  const shown = clean(list)
  const sample = scriptData({ name: 'Ana Torres', me, campaign: c.name, phone: '+52 55 1234 5678', fields })
  const hints = shown.filter((b) => b.at === 'field' || b.at === 'result')
  const refName = (b) => (b.at === 'field' ? fields.find((f) => f.key === b.ref)?.label : results.find((r) => r.code === b.ref)?.label)
  return (
    <div class="cc-split">
      <div>
        <div class="card">
          <div class="cc-say-bar">
            <p class="small muted">Lo que escribas aquí lo ve el asesor junto al formulario, solo en <b>{c.name}</b>.</p>
            {!ro && <button type="button" class="b b-primary b-sm" disabled={busy || !dirty} onClick={save}>Guardar</button>}
          </div>
          {!ro && (
            <div class="cc-say-bar">
              {!list.length && <button type="button" class="b b-outline b-sm" onClick={() => change(withId(EXAMPLE))}>Empezar con un ejemplo</button>}
              {copies.length > 0 && (
                <select value="" aria-label="Copiar de otra campaña" disabled={busy} onChange={(e) => e.target.value && copyFrom(e.target.value)}>
                  <option value="">Copiar de otra campaña…</option>
                  {copies.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
                </select>
              )}
            </div>
          )}
          {!ro && list.length > 0 && (
            <div class="cc-say-vars">
              <span class="small muted">Datos que se llenan solos:</span>
              {['Nombre', 'Asesor', 'Campaña', 'Teléfono'].map((n) => <button key={n} type="button" onClick={() => insert(n)}>+ {n}</button>)}
              {fields.length > 0 && (
                <select value="" aria-label="Insertar un campo del formulario" onChange={(e) => e.target.value && insert(e.target.value)}>
                  <option value="">+ Campo del formulario</option>
                  {fields.map((f) => <option key={f.key}>{f.label}</option>)}
                </select>
              )}
            </div>
          )}
        </div>
        {PARTS.map((p) => {
          const mine = list.filter((b) => part(b) === p.at)
          return (
            <div class="card" key={p.at}>
              <div class="card-title">{p.title}</div>
              <p class="small muted" style="margin-top:0">{p.sub}</p>
              {mine.map((b, i) => (
                <div class="cc-say-edit" key={b.id} id={`say-${b.id}`}>
                  <div class="cc-fb-row">
                    {p.at === 'field' ? (
                      <select class="cc-fb-label" value={b.ref ? `${b.at}:${b.ref}` : ''} disabled={ro} aria-label="Dónde sale" onChange={(e) => { const [at, ...ref] = e.target.value.split(':'); up(b.id, at ? { at, ref: ref.join(':') } : { ref: null }) }}>
                        <option value="">¿Dónde sale?</option>
                        {b.ref && !refName(b) && <option value={`${b.at}:${b.ref}`}>Ya no existe: elige otro</option>}
                        <optgroup label="Campos del formulario">{fields.map((f) => <option key={f.key} value={`field:${f.key}`}>{f.label}</option>)}</optgroup>
                        <optgroup label="Al elegir el resultado">{results.map((r) => <option key={r.code} value={`result:${r.code}`}>{r.label}</option>)}</optgroup>
                      </select>
                    ) : <input class="cc-fb-label" value={b.title} maxLength={120} disabled={ro} placeholder={p.name} aria-label={p.name} onInput={(e) => up(b.id, { title: e.target.value })} />}
                    {!ro && (
                      <span class="cc-fb-acts">
                        <button type="button" class="icon-x" aria-label="Subir" disabled={!i} onClick={() => move(b, -1)}>↑</button>
                        <button type="button" class="icon-x" aria-label="Bajar" disabled={i === mine.length - 1} onClick={() => move(b, 1)}>↓</button>
                        <button type="button" class="icon-x" aria-label="Quitar" onClick={() => change(list.filter((x) => x !== b))}>✕</button>
                      </span>
                    )}
                  </div>
                  <textarea id={`t-${b.id}`} rows="3" maxLength={2000} value={b.text} disabled={ro} placeholder={p.text} aria-label={p.text} onFocus={(e) => (last.current = e.target)} onInput={(e) => up(b.id, { text: e.target.value })} />
                </div>
              ))}
              {!ro && <button type="button" class="b b-outline b-sm" disabled={list.length >= 60} onClick={() => add(p.at)}><Icon name="plus" size={14} /> {p.add}</button>}
            </div>
          )
        })}
      </div>
      <div class="cc-split-side">
        <p class="small muted cc-split-t">Así lo ve el asesor</p>
        {shown.length ? <ScriptPanel script={shown} data={sample} /> : <div class="card small muted">Escribe algo y aquí lo verás como le sale al asesor.</div>}
        {hints.length > 0 && <div class="card">{hints.map((b, i) => <div key={i} style="margin-bottom:10px"><span class="l">{refName(b) || 'Ya no existe'}</span><ScriptHint script={[b]} at={b.at} of={b.ref} data={sample} /></div>)}</div>}
      </div>
    </div>
  )
}
