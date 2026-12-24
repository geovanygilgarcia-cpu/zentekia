/*
  Reglas de los formularios de campaña (v22). Las usan el servidor (validar y guardar) y las pantallas (dibujar), para
  que un campo dependiente se comporte igual en los dos lados.
    show_if     el campo solo aparece si otro campo cumple la condición
    options_by  las opciones de la lista dependen del valor de otra lista (Estado → Ciudad)
  Quien controla va siempre antes en el formulario, así que basta recorrerlo una vez y en orden. Un campo oculto cuenta
  como vacío para los que dependen de él, y no se valida ni se guarda.
*/
export interface ShowIf {
  field: string
  /** is = es uno de los valores · not = tiene valor y no es ninguno de ellos · filled = tiene cualquier valor */
  op: 'is' | 'not' | 'filled'
  values: string[]
}
export interface FormRuleField {
  key: string
  type: string
  options: string[]
  show_if?: ShowIf | null
  options_by?: { field: string; map: Record<string, string[]> } | null
}

const text = (v: unknown) => (v == null ? '' : String(v).trim())

/** ¿Se cumple la condición con ese valor del campo que la controla? */
export function ruleMet(r: ShowIf, value: string): boolean {
  if (!value) return false
  if (r.op === 'filled') return true
  const hit = r.values.some((x) => x.toLowerCase() === value.toLowerCase())
  return r.op === 'is' ? hit : !hit
}

/** Campos que se ven con estos valores, cada uno con las opciones que le tocan */
export function visibleFields<F extends FormRuleField>(fields: F[], values: Record<string, unknown>): F[] {
  const seen = new Map<string, string>()
  const out: F[] = []
  for (const f of fields) {
    if (f.show_if && !ruleMet(f.show_if, seen.get(f.show_if.field) ?? '')) continue
    const by = f.options_by
    const own = by?.map[seen.get(by.field) ?? '']
    // Sin valor en la otra lista, o sin opciones propias para ese valor: todas
    const options = own?.length ? own : f.options
    const v = text(values[f.key])
    // Una opción que ya no toca (cambió el campo del que depende) cuenta como vacía
    seen.set(f.key, f.type === 'list' && !options.includes(v) ? '' : v)
    out.push(by ? { ...f, options } : f)
  }
  return out
}

/** Valores que se guardan: solo campos visibles, con valor y, en las listas, con una opción vigente */
export function formValues(fields: FormRuleField[], values: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const f of visibleFields(fields, values)) {
    const v = text(values[f.key]).slice(0, 2000)
    if (v && (f.type !== 'list' || f.options.includes(v))) out[f.key] = v
  }
  return out
}

/** Revisa las reglas de un formulario. Devuelve el mensaje de error o null */
export function checkRules(fields: Array<FormRuleField & { label: string }>): string | null {
  const before = new Map<string, FormRuleField & { label: string }>()
  for (const f of fields) {
    const s = f.show_if
    if (s) {
      const c = before.get(s.field)
      if (!c) return `«${f.label}» depende de un campo que ya no existe o que va después. Ponlo debajo del campo del que depende.`
      if (s.op !== 'filled' && !s.values.length) return `«${f.label}»: elige con qué valor de «${c.label}» se muestra.`
      const gone = c.type === 'list' && s.op !== 'filled' ? s.values.find((v) => !c.options.includes(v)) : undefined
      if (gone) return `«${f.label}» depende de «${gone}», que ya no es una opción de «${c.label}».`
    }
    const o = f.options_by
    if (o) {
      const c = before.get(o.field)
      if (f.type !== 'list') return `«${f.label}» no es una lista: sus opciones no pueden depender de otro campo.`
      if (!c || c.type !== 'list') return `Las opciones de «${f.label}» dependen de una lista que ya no existe o que va después.`
      for (const [k, opts] of Object.entries(o.map)) {
        if (!c.options.includes(k)) return `Las opciones de «${f.label}» dependen de «${k}», que ya no es una opción de «${c.label}».`
        if (opts.some((x) => !f.options.includes(x))) return `«${f.label}» tiene opciones para «${k}» que no están en su lista.`
      }
    }
    before.set(f.key, f)
  }
  return null
}
