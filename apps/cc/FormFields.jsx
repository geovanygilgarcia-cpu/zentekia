/* Formulario de la campaña tal como lo llena el asesor: solo los campos que tocan según lo que va contestando */
import { visibleFields } from '../../worker/src/lib/form-rules.ts'
import { Field } from '../portal/sections/common.jsx'

export function FormFields({ fields, values, set, disabled }) {
  return visibleFields(fields, values).map((f) => {
    const v = values[f.key] ?? ''
    const on = (e) => set({ ...values, [f.key]: e.target.value })
    return (
      <Field key={f.key} label={`${f.label}${f.required ? ' *' : ''}`}>
        {f.type === 'list' ? (
          <select value={f.options.includes(v) ? v : ''} disabled={disabled} onChange={on}>
            <option value="">Elige…</option>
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
  })
}
