/*
  Constructor del formulario de una campaña: campos, vínculo con los datos del contacto y campos dependientes.
  Las reglas las aplica lib/form-rules.ts, el mismo código que usa el servidor; «Vista previa» es el formulario real.
*/
import { useState } from 'preact/hooks'
import { visibleFields } from '../../worker/src/lib/form-rules.ts'
import { Field, useLoad } from '../portal/sections/common.jsx'
import { FormFields } from './FormFields.jsx'
import { slug } from './lib.jsx'

const TYPES = { text: 'Texto', number: 'Número', date: 'Fecha', list: 'Lista', textarea: 'Texto largo', phone: 'Teléfono', email: 'Correo' }
const STD = [
  { key: 'phone', label: 'Teléfono', type: 'phone', options: [] },
  { key: 'name', label: 'Nombre', type: 'text', options: [] },
  { key: 'email', label: 'Correo', type: 'email', options: [] },
]
const OPS = { is: 'es', not: 'no es', filled: 'tiene cualquier valor' }
const split = (t) => [...new Set(t.split(',').map((x) => x.trim()).filter(Boolean))]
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
  const facts = [...STD, ...(data?.items || [])]
  const put = (i, patch) => {
    const old = form[i].key
    let next = form.map((f, k) => (k === i ? { ...f, ...patch } : f))
    // Cambió la clave de un campo nuevo: los que dependen de él lo siguen
    if (patch.key && patch.key !== old)
      next = next.map((f) => ({ ...f, show_if: f.show_if?.field === old ? { ...f.show_if, field: patch.key } : f.show_if, options_by: f.options_by?.field === old ? { ...f.options_by, field: patch.key } : f.options_by }))
    set(next)
  }
  const add = (f) => {
    set([...form, { ...EMPTY, key: `campo_${form.length + 1}`, label: '', type: 'text', ...f }])
    setOpen(null)
  }
  const move = (i, d) => {
    const l = [...form]
    ;[l[i], l[i + d]] = [l[i + d], l[i]]
    set(l)
    setOpen(open === i ? i + d : open === i + d ? i : open)
  }
  const free = facts.filter((p) => !form.some((f) => f.prop === p.key))
  return (
    <div class="cols">
      <div class="col-main">
        <div class="card">
          <div class="card-title">Formulario del agente</div>
          <p class="small muted" style="margin-top:0">Lo llena el agente al guardar el resultado. Un campo puede llenarse solo con un dato del contacto y aparecer según lo que se conteste antes.</p>
          {form.length === 0 && <p class="small muted">Sin campos.</p>}
          {form.map((f, i) => (
            <div key={i} class="cc-fb">
              <div class="cc-field-row">
                <input value={f.label} maxLength={80} disabled={ro} placeholder="Etiqueta" aria-label="Etiqueta" onInput={(e) => put(i, { label: e.target.value, ...(f._new ? { key: slug(e.target.value) } : {}) })} />
                <select value={f.type} disabled={ro} onChange={(e) => put(i, { type: e.target.value, ...(e.target.value !== 'list' ? { options_by: null } : {}) })} aria-label="Tipo">{Object.entries(TYPES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>
                <label class="check small"><input type="checkbox" checked={f.required} disabled={ro} onChange={(e) => put(i, { required: e.target.checked })} /> Obligatorio</label>
                <span class="cc-fb-acts">
                  <button type="button" class="b b-outline b-sm" aria-expanded={open === i} onClick={() => setOpen(open === i ? null : i)}>Reglas</button>
                  {!ro && (
                    <>
                      <button type="button" class="icon-x" aria-label={`Subir ${f.label}`} disabled={!i} onClick={() => move(i, -1)}>↑</button>
                      <button type="button" class="icon-x" aria-label={`Bajar ${f.label}`} disabled={i === form.length - 1} onClick={() => move(i, 1)}>↓</button>
                      <button type="button" class="icon-x" aria-label={`Quitar ${f.label}`} onClick={() => { set(form.filter((_, k) => k !== i)); setOpen(null) }}>✕</button>
                    </>
                  )}
                </span>
                {f.type === 'list' && !f.options_by && <Options class="cc-field-opts" value={f.options} disabled={ro} placeholder="Opciones separadas por coma" aria-label="Opciones" onChange={(options) => put(i, { options })} />}
              </div>
              {open !== i && <Summary f={f} form={form} data={facts} />}
              {open === i && <Rules f={f} before={form.slice(0, i)} put={(patch) => put(i, patch)} data={facts} ro={ro} />}
            </div>
          ))}
          {!ro && (
            <div class="cc-toolbar" style="margin:12px 0 0">
              <button type="button" class="b b-outline b-sm" onClick={() => add({})}>Agregar campo</button>
              {free.length > 0 && (
                <select class="cc-fb-add" value="" aria-label="Agregar un dato del contacto" onChange={(e) => { const p = facts.find((x) => x.key === e.target.value); if (p) add({ key: slug(p.label), label: p.label, type: p.type, options: p.options, prop: p.key }) }}>
                  <option value="">Agregar un dato del contacto…</option>
                  {free.map((p) => <option key={p.key} value={p.key}>{p.label}</option>)}
                </select>
              )}
            </div>
          )}
        </div>
      </div>
      <div class="col-side"><Preview form={form} /></div>
    </div>
  )
}

function Summary({ f, form, data }) {
  const by = (k) => form.find((x) => x.key === k)?.label || k
  const out = []
  if (f.prop) out.push(`Dato del contacto: ${data.find((p) => p.key === f.prop)?.label || f.prop}${f.prop !== 'phone' && f.sync ? ' (se actualiza al guardar)' : ''}`)
  if (f.show_if) out.push(`Aparece si «${by(f.show_if.field)}» ${OPS[f.show_if.op]}${f.show_if.op === 'filled' ? '' : ` ${f.show_if.values.join(' o ') || '…'}`}`)
  if (f.options_by) out.push(`Opciones según «${by(f.options_by.field)}»`)
  return out.length ? <p class="small muted cc-fb-sum">{out.join(' · ')}</p> : null
}

function Rules({ f, before, put, data, ro }) {
  const s = f.show_if
  const o = f.options_by
  const ctl = s && before.find((x) => x.key === s.field)
  const lists = before.filter((x) => x.type === 'list')
  const byField = o && lists.find((x) => x.key === o.field)
  // La lista completa es la suma de las opciones de cada valor
  const setMap = (map) => put({ options_by: { ...o, map }, options: [...new Set(Object.values(map).flat())] })
  return (
    <div class="cc-fb-rules">
      <Field label="Dato del contacto" hint={f.prop ? 'El campo se abre con lo que dice la ficha del contacto.' : undefined}>
        <select value={f.prop || ''} disabled={ro} onChange={(e) => {
          const p = data.find((x) => x.key === e.target.value)
          put({ prop: p?.key || null, ...(p && { type: p.type, ...(p.type === 'list' && !f.options.length ? { options: p.options } : {}) }) })
        }}>
          <option value="">Ninguno: solo se guarda en la interacción</option>
          {data.map((p) => <option key={p.key} value={p.key}>{p.label}</option>)}
        </select>
      </Field>
      {f.prop && f.prop !== 'phone' && <label class="check small"><input type="checkbox" checked={f.sync} disabled={ro} onChange={(e) => put({ sync: e.target.checked })} /> Al guardar, actualizar la ficha del contacto</label>}
      <Field label="Cuándo aparece">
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
      {byField && (
        <div class="cc-fb-map">
          {byField.options.map((v) => (
            <label key={v} class="small"><span>{v}</span><Options value={o.map[v] || []} disabled={ro} placeholder="Opciones separadas por coma" onChange={(l) => setMap({ ...Object.fromEntries(Object.entries(o.map).filter(([k]) => byField.options.includes(k))), [v]: l })} /></label>
          ))}
        </div>
      )}
    </div>
  )
}

function Preview({ form }) {
  const [v, setV] = useState({})
  const named = form.filter((f) => f.label)
  const hidden = named.length - visibleFields(named, v).length
  return (
    <div class="card cc-fb-prev">
      <div class="card-title">Vista previa</div>
      {!named.length && <p class="small muted">Agrega campos para verlos aquí.</p>}
      <FormFields fields={named} values={v} set={setV} />
      {hidden > 0 && <p class="small muted">{hidden === 1 ? '1 campo oculto' : `${hidden} campos ocultos`} con estas respuestas.</p>}
    </div>
  )
}
