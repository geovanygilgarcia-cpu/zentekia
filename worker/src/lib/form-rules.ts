/*
  Reglas de los formularios de campaña (v22). Las usan el servidor (validar y guardar) y las pantallas (dibujar), para
  que un campo dependiente se comporte igual en los dos lados.
    show_if     el campo solo aparece si otro campo cumple la condición
    options_by  las opciones de la lista dependen del valor de otra lista. Se encadenan (Marca → Modelo → Año): la clave
                del mapa es el valor de la lista de la que depende o, si esa también depende de otra, el camino completo
                («Honda › Civic»), para no mezclar modelos que se llaman igual en dos marcas. strict = sin elegir antes
                la otra lista no hay opciones, y si su valor no tiene ninguna o la otra lista está oculta,
                el campo no aparece
  Pestañas y secciones (type tab | section) van en la misma lista: abarcan los campos que siguen, hasta la próxima. No
  guardan valor, y si no cumplen su show_if se oculta todo lo que abarcan.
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
  options_by?: { field: string; map: Record<string, string[]>; strict?: boolean } | null
  width?: 'full' | 'half' | 'third' | null
}

export const PATH_SEP = ' › '
/** Pestaña o sección: acomoda, no se llena */
export const isMark = (f: { type: string }) => f.type === 'tab' || f.type === 'section'

const text = (v: unknown) => (v == null ? '' : String(v).trim())

/** ¿Se cumple la condición con ese valor del campo que la controla? */
export function ruleMet(r: ShowIf, value: string): boolean {
  if (!value) return false
  if (r.op === 'filled') return true
  const hit = r.values.some((x) => x.toLowerCase() === value.toLowerCase())
  return r.op === 'is' ? hit : !hit
}

/** Campos que se ven con estos valores (con sus pestañas y secciones), cada uno con las opciones que le tocan */
export function visibleFields<F extends FormRuleField>(fields: F[], values: Record<string, unknown>): F[] {
  const seen = new Map<string, string>()
  const path = new Map<string, string>()
  const out: F[] = []
  // Lo que está oculto por su encabezado: 0 nada · 1 una sección · 2 una pestaña completa
  let hidden = 0
  for (const f of fields) {
    const level = f.type === 'tab' ? 2 : f.type === 'section' ? 1 : 0
    if (hidden > level) continue
    if (level) hidden = 0
    if (f.show_if && !ruleMet(f.show_if, seen.get(f.show_if.field) ?? '')) {
      if (level) hidden = level
      continue
    }
    if (level) {
      out.push(f)
      continue
    }
    const by = f.options_by
    const parent = by ? (seen.get(by.field) ?? '') : ''
    const own = by ? (by.map[path.get(by.field) ?? ''] ?? by.map[parent]) : undefined
    if (by?.strict && (!seen.has(by.field) || (parent && !own?.length))) continue
    // Sin valor en la otra lista, o sin opciones propias para ese valor: todas (en las estrictas, ninguna)
    const options = own?.length ? own : by?.strict ? [] : f.options
    const v = text(values[f.key])
    // Una opción que ya no toca (cambió el campo del que depende) cuenta como vacía
    const val = f.type === 'list' && !options.includes(v) ? '' : v
    seen.set(f.key, val)
    path.set(f.key, val && by && parent ? (path.get(by.field) ?? parent) + PATH_SEP + val : val)
    out.push(by ? { ...f, options } : f)
  }
  return out
}

/** Valores que se guardan: solo campos visibles, con valor y, en las listas, con una opción vigente */
export function formValues(fields: FormRuleField[], values: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const f of visibleFields(fields, values)) {
    if (isMark(f)) continue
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
      const [theirs, mine] = [new Set(c.options), new Set(f.options)]
      for (const [k, opts] of Object.entries(o.map)) {
        const last = k.split(PATH_SEP).pop()!
        if (!theirs.has(k) && !theirs.has(last)) return `Las opciones de «${f.label}» dependen de «${last}», que ya no es una opción de «${c.label}».`
        if (opts.some((x) => !mine.has(x))) return `«${f.label}» tiene opciones para «${last}» que no están en su lista.`
      }
    }
    if (!isMark(f)) before.set(f.key, f)
  }
  return null
}
