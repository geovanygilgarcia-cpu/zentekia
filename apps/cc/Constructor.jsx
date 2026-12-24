/*
  Constructor de un formulario (sección «Formularios»): campos, pestañas, secciones y anchos, vínculo con los datos del
  contacto, campos dependientes y listas en cascada. Las reglas las aplica lib/form-rules.ts, el mismo código que usa el
  servidor; «Vista previa» es el formulario real.
*/
import { useRef, useState } from 'preact/hooks'
import { isMark, visibleFields } from '../../worker/src/lib/form-rules.ts'
import { Field, useLoad } from '../portal/sections/common.jsx'
import { Icon } from '../portal/sections/icons.jsx'
import { CatalogDialog } from './Catalogo.jsx'
import { contactFields } from '../../worker/src/lib/contact-fields.ts'
import { FormFields, widthOf } from './FormFields.jsx'
import { BrandMark } from './Marca.jsx'
import { slug } from './lib.jsx'

const TYPES = { text: 'Texto', number: 'Número', date: 'Fecha', list: 'Lista', textarea: 'Texto largo', phone: 'Teléfono', email: 'Correo' }
const STD = [
  { key: 'phone', label: 'Teléfono', type: 'phone', options: [] },
  { key: 'name', label: 'Nombre', type: 'text', options: [] },
  { key: 'email', label: 'Correo', type: 'email', options: [] },
]
const OPS = { is: 'es', not: 'no es', filled: 'tiene cualquier valor' }
const split = (t) => [...new Set(t.split(',').map((x) => x.trim()).filter(Boolean))]
const WIDTHS = { full: 'Ancho completo', half: 'Media línea', third: 'Un tercio' }
const MARKS = { tab: 'Pestaña', section: 'Sección' }
/** Con más valores que estos, las opciones dependientes se editan como lista en cascada y no una por una */
const MAP_INPUTS = 12
/** Clave libre a partir de una etiqueta */
const freeKey = (list, label) => {
  const base = slug(label)
  let k = base
  for (let i = 2; list.some((f) => f.key === k); i++) k = `${base.slice(0, 36)}_${i}`
  return k
}
const EMPTY = { required: false, options: [], prop: null, sync: true, show_if: null, options_by: null, _new: true }

/** Lista separada por comas: conserva lo que se escribe (también la coma recién puesta) */
function Options({ value, onChange, ...p }) {
  const [t, setT] = useState(value.join(', '))
  const shown = split(t).join() === value.join() ? t : value.join(', ')
  return <input value={shown} onInput={(e) => { setT(e.target.value); onChange(split(e.target.value)) }} {...p} />
}

export function FormBuilder({ api, form, set, ro }) {
  const { data } = useLoad(() => api.get('cc/props'), [])
  const [open, setOpen] = useState(null)
  const [catalog, setCatalog] = useState(null) // { field } = listas en cascada abiertas
  const [drag, setDrag] = useState(null)
  const [over, setOver] = useState(null)
  const list = useRef(null)
  const facts = [...STD, ...(data?.items || [])]
  const put = (i, patch) => {
    const old = form[i].key
    let next = form.map((f, k) => (k === i ? { ...f, ...patch } : f))
    // Cambió la clave de un campo nuevo: los que dependen de él lo siguen
    if (patch.key && patch.key !== old)
      next = next.map((f) => ({ ...f, show_if: f.show_if?.field === old ? { ...f.show_if, field: patch.key } : f.show_if, options_by: f.options_by?.field === old ? { ...f.options_by, field: patch.key } : f.options_by }))
    set(next)
  }
  const rename = (i, label) => put(i, { label, ...(form[i]._new ? { key: freeKey(form.filter((_, k) => k !== i), label || 'campo') } : {}) })
  const add = (f) => {
    set([...form, { ...EMPTY, key: freeKey(form, f.label || 'campo'), label: '', type: 'text', ...f }])
    setOpen(null)
    // Listo para escribir su nombre
    setTimeout(() => list.current?.querySelector('.cc-fb:last-child input')?.focus())
  }
  const move = (from, to) => {
    if (from === to || to < 0 || to >= form.length) return
    const l = [...form]
    l.splice(to, 0, ...l.splice(from, 1))
    set(l)
    setOpen(null)
  }
  const drop = () => {
    if (drag != null && over != null) move(drag, over)
    setDrag(null)
    setOver(null)
  }
  // Los que se usan como nombre, teléfono o correo aunque nadie los haya ligado
  const seen = contactFields({ form })
  const role = (f) => (f.prop ? null : STD.find((p) => seen[p.key] === f.key))
  const free = facts.filter((p) => !form.some((f) => f.prop === p.key))
  return (
    <>
      <div class="card">
        <p class="small muted" style="margin-top:0">Arrastra para ordenar. Una pestaña o una sección abarca los campos que van debajo, hasta la siguiente. En «Reglas» eliges cuándo aparece un campo y con qué dato del contacto se llena.</p>
        {form.length === 0 && <p class="small muted">Sin campos todavía.</p>}
        <div ref={list}>
          {form.map((f, i) => {
            const mark = MARKS[f.type]
            return (
              <div
                key={i}
                class={'cc-fb' + (mark ? ` cc-fb-${f.type}` : '') + (drag === i ? ' dragging' : '') + (over === i && drag !== i ? (drag < i ? ' over-down' : ' over-up') : '')}
                onDragOver={(e) => { if (drag == null) return; e.preventDefault(); if (over !== i) setOver(i) }}
                onDrop={(e) => { e.preventDefault(); drop() }}
              >
                <div class="cc-fb-row">
                  {!ro && <span class="cc-fb-grip" draggable aria-hidden="true" title="Arrastra para mover" onDragStart={(e) => { e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', f.key); setDrag(i) }} onDragEnd={() => { setDrag(null); setOver(null) }}>⠿</span>}
                  <input class="cc-fb-label" value={f.label} maxLength={80} disabled={ro} placeholder={mark ? `Nombre de la ${mark.toLowerCase()}` : 'Nombre del campo'} aria-label={mark || 'Nombre del campo'} onInput={(e) => rename(i, e.target.value)} />
                  {mark ? <span class="cc-tag">{mark}</span> : (
                    <>
                      <select value={f.type} disabled={ro} onChange={(e) => put(i, { type: e.target.value, ...(e.target.value !== 'list' ? { options_by: null } : {}) })} aria-label="Tipo">{Object.entries(TYPES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
                      <select value={widthOf(f)} disabled={ro} onChange={(e) => put(i, { width: e.target.value })} aria-label="Ancho">{Object.entries(WIDTHS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
                      <label class="check small"><input type="checkbox" checked={f.required} disabled={ro} onChange={(e) => put(i, { required: e.target.checked })} /> Obligatorio</label>
                    </>
                  )}
                  <span class="cc-fb-acts">
                    <button type="button" class="b b-outline b-sm" aria-expanded={open === i} onClick={() => setOpen(open === i ? null : i)}>Reglas</button>
                    {!ro && (
                      <>
                        <button type="button" class="icon-x" aria-label={`Subir ${f.label}`} disabled={!i} onClick={() => move(i, i - 1)}>↑</button>
                        <button type="button" class="icon-x" aria-label={`Bajar ${f.label}`} disabled={i === form.length - 1} onClick={() => move(i, i + 1)}>↓</button>
                        <button type="button" class="icon-x" aria-label={`Quitar ${f.label}`} onClick={() => { set(form.filter((_, k) => k !== i)); setOpen(null) }}>✕</button>
                      </>
                    )}
                  </span>
                </div>
                {f.type === 'list' && !f.options_by && !form.some((x) => x.options_by?.strict && x.options_by.field === f.key) && <Options class="cc-field-opts" value={f.options} disabled={ro} placeholder="Opciones separadas por coma" aria-label="Opciones" onChange={(options) => put(i, { options })} />}
                {open !== i && <Summary f={f} role={role(f)} form={form} data={facts} ro={ro} onCatalog={() => setCatalog({ field: f.key })} />}
                {open === i && <Rules f={f} role={role(f)} before={form.slice(0, i).filter((x) => !isMark(x))} put={(patch) => put(i, patch)} data={facts} ro={ro} onCatalog={() => setCatalog({ field: f.key })} />}
              </div>
            )
          })}
        </div>
        {!ro && (
          <div class="cc-fb-new">
            <button type="button" class="b b-primary b-sm" onClick={() => add({})}><Icon name="plus" size={14} /> Campo</button>
            <button type="button" class="b b-outline b-sm" title="Por ejemplo: marca, modelo y año" onClick={() => setCatalog({ field: null })}>Listas dependientes</button>
            <button type="button" class="b b-outline b-sm" onClick={() => add({ type: 'section' })}>Sección</button>
            <button type="button" class="b b-outline b-sm" onClick={() => add({ type: 'tab' })}>Pestaña</button>
            {free.length > 0 && (
              <select class="cc-fb-add" value="" aria-label="Agregar un dato del contacto" onChange={(e) => { const p = facts.find((x) => x.key === e.target.value); if (p) add({ label: p.label, type: p.type, options: p.options, prop: p.key }) }}>
                <option value="">Agregar un dato del contacto…</option>
                {free.map((p) => <option key={p.key} value={p.key}>{p.label}</option>)}
              </select>
            )}
          </div>
        )}
      </div>
      {/* Fuera de la tarjeta: su desenfoque atraparía la ventana */}
      {catalog && <CatalogDialog form={form} field={catalog.field} blank={EMPTY} freeKey={freeKey} onClose={() => setCatalog(null)} onSave={(f) => { set(f); setCatalog(null) }} />}
    </>
  )
}

function Summary({ f, role, form, data, ro, onCatalog }) {
  const by = (k) => form.find((x) => x.key === k)?.label || k
  const out = []
  if (f.prop) out.push(`Dato del contacto: ${data.find((p) => p.key === f.prop)?.label || f.prop}${f.prop !== 'phone' && f.sync ? ' (se actualiza al guardar)' : ''}`)
  if (role) out.push(role.key === 'phone' ? 'Se llena con el teléfono del contacto' : `Se guarda como ${role.key === 'name' ? 'nombre' : 'correo'} del contacto`)
  if (f.show_if) out.push(`Aparece si «${by(f.show_if.field)}» ${OPS[f.show_if.op]}${f.show_if.op === 'filled' ? '' : ` ${f.show_if.values.join(' o ') || '…'}`}`)
  if (f.options_by) out.push(`${f.options.length} opciones según «${by(f.options_by.field)}»`)
  const first = !f.options_by && form.some((x) => x.options_by?.strict && x.options_by.field === f.key)
  if (first) out.push(`${f.options.length} opciones`)
  if (!out.length) return null
  return <p class="small muted cc-fb-sum">{out.join(' · ')}{(first || f.options_by?.strict) && !ro && <> · <button type="button" class="link" onClick={onCatalog}>Editar opciones</button></>}</p>
}

function Rules({ f, role, before, put, data, ro, onCatalog }) {
  const mark = isMark(f)
  const s = f.show_if
  const o = f.options_by
  const ctl = s && before.find((x) => x.key === s.field)
  const lists = before.filter((x) => x.type === 'list')
  const byField = o && lists.find((x) => x.key === o.field)
  // La lista completa es la suma de las opciones de cada valor
  const setMap = (map) => put({ options_by: { ...o, map }, options: [...new Set(Object.values(map).flat())] })
  return (
    <div class="cc-fb-rules">
      {!mark && (
        <>
          <Field label="Dato del contacto" hint={f.prop ? 'El campo se abre con lo que dice la ficha del contacto.' : role ? 'Lo reconocimos por el nombre del campo. Puedes elegir otro dato o ninguno.' : undefined}>
            <select value={f.prop || (role || f.auto !== false ? '' : '-')} disabled={ro} onChange={(e) => {
              if (e.target.value === '-') return put({ prop: null, auto: false })
              const p = data.find((x) => x.key === e.target.value)
              put({ prop: p?.key || null, auto: true, ...(p && { type: p.type, ...(p.type === 'list' && !f.options.length ? { options: p.options } : {}) }) })
            }}>
              <option value="">{role ? `Automático: ${role.label.toLowerCase()} del contacto` : f.auto === false ? 'Automático: según el nombre del campo' : 'Ninguno: solo se guarda en la interacción'}</option>
              {(role || f.auto === false) && <option value="-">Ninguno: solo se guarda en la interacción</option>}
              {data.map((p) => <option key={p.key} value={p.key}>{p.label}</option>)}
            </select>
          </Field>
          {f.prop && f.prop !== 'phone' && <label class="check small"><input type="checkbox" checked={f.sync} disabled={ro} onChange={(e) => put({ sync: e.target.checked })} /> Al guardar, actualizar la ficha del contacto</label>}
        </>
      )}
      <Field label="Cuándo aparece" hint={mark ? 'Si no aparece, tampoco salen los campos que abarca.' : undefined}>
        <select value={s?.field || ''} disabled={ro || (!before.length && !s)} onChange={(e) => put({ show_if: e.target.value ? { field: e.target.value, op: 'is', values: [] } : null })}>
          <option value="">Siempre</option>
          {before.map((x) => <option key={x.key} value={x.key}>Según «{x.label || x.key}»</option>)}
        </select>
      </Field>
      {s && (
        <div class="cc-fb-if">
          <select value={s.op} disabled={ro} aria-label="Condición" onChange={(e) => put({ show_if: { ...s, op: e.target.value } })}>{Object.entries(OPS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
          {s.op !== 'filled' &&
            (ctl?.type === 'list' ? (
              <div class="cc-fb-vals">
                {[...new Set([...ctl.options, ...s.values])].map((v) => (
                  <label key={v} class="check small"><input type="checkbox" checked={s.values.includes(v)} disabled={ro} onChange={(e) => put({ show_if: { ...s, values: e.target.checked ? [...s.values, v] : s.values.filter((x) => x !== v) } })} /> {v}</label>
                ))}
              </div>
            ) : (
              <Options value={s.values} disabled={ro} placeholder="Valores separados por coma" aria-label="Valores" onChange={(values) => put({ show_if: { ...s, values } })} />
            ))}
        </div>
      )}
      {f.type === 'list' && (lists.length > 0 || o) && (
        <Field label="Opciones de la lista">
          <select value={o?.field || ''} disabled={ro} onChange={(e) => {
            const c = lists.find((x) => x.key === e.target.value)
            put({ options_by: c ? { field: c.key, map: {} } : null })
          }}>
            <option value="">Siempre las mismas</option>
            {lists.map((x) => <option key={x.key} value={x.key}>Según «{x.label || x.key}»</option>)}
          </select>
        </Field>
      )}
      {byField && (o.strict || byField.options_by || byField.options.length > MAP_INPUTS) && <div><button type="button" class="b b-outline b-sm" disabled={ro} onClick={onCatalog}>Editar opciones de la cascada</button></div>}
      {byField && !o.strict && !byField.options_by && byField.options.length <= MAP_INPUTS && (
        <div class="cc-fb-map">
          {byField.options.map((v) => (
            <label key={v} class="small"><span>{v}</span><Options value={o.map[v] || []} disabled={ro} placeholder="Opciones separadas por coma" onChange={(l) => setMap({ ...Object.fromEntries(Object.entries(o.map).filter(([k]) => byField.options.includes(k))), [v]: l })} /></label>
          ))}
        </div>
      )}
    </div>
  )
}

/** El formulario como lo ve el asesor. Lo que se escribe aquí no se guarda */
export function FormPreview({ form, name, logo }) {
  const [v, setV] = useState({})
  const named = form.filter((f) => f.label)
  const hidden = named.filter((f) => !isMark(f)).length - visibleFields(named, v).filter((f) => !isMark(f)).length
  return (
    <div class="card">
      <div class="cc-form-head">
        <BrandMark src={logo} name={name || 'F'} size={52} wide />
        <div><div class="cc-dial-name">Nombre del cliente</div><div class="small muted">{name} · así lo ve el asesor; lo que escribas aquí no se guarda</div></div>
      </div>
      {!named.length && <p class="small muted">Agrega campos para verlos aquí.</p>}
      <FormFields fields={named} values={v} set={setV} />
      {hidden > 0 && <p class="small muted">{hidden === 1 ? '1 campo oculto' : `${hidden} campos ocultos`} con estas respuestas.</p>}
    </div>
  )
}
