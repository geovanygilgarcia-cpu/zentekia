/*
  Formulario de la campaña tal como lo llena el asesor: pestañas, secciones y columnas, y solo los campos que tocan según
  lo que va contestando. En un espacio angosto (celular, panel de chat) queda en una columna.
*/
import { useState } from 'preact/hooks'
import { isMark, visibleFields } from '../../worker/src/lib/form-rules.ts'
import { Field } from '../portal/sections/common.jsx'

/** Ancho de un campo: el elegido o el de siempre para su tipo */
export const widthOf = (f) => f.width || (f.type === 'textarea' ? 'full' : 'half')
const blank = (values, f) => !String(values[f.key] ?? '').trim() || (f.type === 'list' && !f.options.includes(values[f.key]))

/** Campos a la vista que siguen vacíos */
export const emptyFields = (fields, values) => visibleFields(fields, values).filter((f) => !isMark(f) && blank(values, f))

/** Campos visibles repartidos en pestañas. Lo que va antes de la primera queda en «General» */
function tabsOf(shown) {
  const tabs = [{ key: '', label: 'General', items: [] }]
  for (const f of shown) f.type === 'tab' ? tabs.push({ key: f.key, label: f.label, items: [] }) : tabs.at(-1).items.push(f)
  return tabs.filter((t) => t.items.length)
}

/** hint(campo) = lo que va debajo de cada uno */
export function FormFields({ fields, values, set, disabled, hint }) {
  const [tab, setTab] = useState(null)
  const tabs = tabsOf(visibleFields(fields, values))
  if (!tabs.length) return null
  const at = tabs.find((t) => t.key === tab) || tabs[0]
  return (
    <div class="cc-ff">
      {(tabs.length > 1 || at.key) && (
        <div class="tabs" role="tablist" aria-label="Partes del formulario">
          {tabs.map((t) => {
            const left = t.items.some((f) => f.required && blank(values, f))
            return <button key={t.key} type="button" role="tab" aria-selected={t === at} class={t === at ? 'on' : ''} onClick={() => setTab(t.key)}>{t.label}{left && <span class="cc-ff-left" title="Faltan datos obligatorios"><span class="sr-only"> (faltan datos obligatorios)</span></span>}</button>
          })}
        </div>
      )}
      <div class="cc-ff-grid">
        {at.items.map((f) => f.type === 'section'
          ? <h4 key={f.key} class="cc-ff-sec">{f.label}</h4>
          : <div key={f.key} class={`cc-ff-${widthOf(f)}`}><Input f={f} fields={fields} v={values[f.key] ?? ''} on={(e) => set({ ...values, [f.key]: e.target.value })} disabled={disabled} />{hint?.(f)}</div>)}
      </div>
    </div>
  )
}

function Input({ f, fields, v, on, disabled }) {
  // Lista en cascada que espera a la anterior
  const waits = f.type === 'list' && f.options_by?.strict && !f.options.length && fields.find((x) => x.key === f.options_by.field)
  return (
    <Field label={`${f.label}${f.required ? ' *' : ''}`}>
      {f.type === 'list' ? (
        <select value={f.options.includes(v) ? v : ''} disabled={disabled || Boolean(waits)} onChange={on}>
          <option value="">{waits ? `Primero elige «${waits.label}»` : 'Elige…'}</option>
          {f.options.map((o) => <option key={o}>{o}</option>)}
        </select>
      ) : f.type === 'textarea' ? (
        <textarea rows="3" value={v} disabled={disabled} maxLength={2000} onInput={on} />
      ) : (
        <input
          type={f.type === 'date' ? 'date' : f.type === 'email' ? 'email' : f.type === 'phone' ? 'tel' : 'text'}
          inputMode={f.type === 'number' ? 'decimal' : undefined}
          value={v}
          disabled={disabled}
          maxLength={2000}
          onInput={on}
        />
      )}
    </Field>
  )
}
