/*
  Catálogos para listas en cascada (Marca, Modelo, Año): de renglones pegados o de un CSV a las opciones de cada lista
  (options y options_by, ver form-rules.ts) y de regreso, para editarlos. Los usa el creador de formularios.
    Honda, Civic, 2019-2021        un rango de años
    Honda, Accord, EX | Touring    varias opciones de la última lista
*/
import { PATH_SEP, type FormRuleField } from './form-rules'

export interface CatalogLevel {
  options: string[]
  /** null en la primera lista */
  map: Record<string, string[]> | null
}

const clean = (s: string | undefined) => (s ?? '').split(PATH_SEP).join(' - ').replace(/\s+/g, ' ').trim()
const YEARS = /^((?:19|20)\d{2})\s*[-–]\s*((?:19|20)\d{2})$/

/** Opciones de la última columna: «2019-2021» o «EX | Touring» */
function lastCell(s: string): string[] {
  return s.split('|').flatMap((x) => {
    const y = x.trim().match(YEARS)
    if (!y || y[1]! > y[2]!) return [clean(x)]
    return Array.from({ length: Number(y[2]) - Number(y[1]) + 1 }, (_, i) => String(Number(y[1]) + i))
  }).filter(Boolean)
}

/** Al revés: los años seguidos vuelven a ser un rango */
function joinCell(options: string[]): string {
  const run = options.length > 2 && options.every((x, i) => /^(19|20)\d{2}$/.test(x) && Number(x) === Number(options[0]) + i)
  return run ? `${options[0]}-${options.at(-1)}` : options.join(' | ')
}

/** Renglones → opciones de cada lista. Lo repetido se junta, aunque cambien mayúsculas */
export function buildCatalog(rows: string[][], count: number): { levels: CatalogLevel[]; error: string | null } {
  const levels = Array.from({ length: count }, (_, i): CatalogLevel => ({ options: [], map: i ? {} : null }))
  const all = levels.map(() => new Set<string>())
  const spelling = new Map<string, string>()
  const inPath = new Set<string>()
  for (const [n, row] of rows.entries()) {
    let path = ''
    for (let i = 0; i < count; i++) {
      const cells = i === count - 1 ? lastCell(row[i] ?? '') : [clean(row[i])].filter(Boolean)
      if (!cells.length) {
        if (row.slice(i + 1, count).some((x) => clean(x))) return { levels, error: `Renglón ${n + 1}: falta un valor en la columna ${i + 1}.` }
        break
      }
      for (const cell of cells) {
        if (cell.length > 80) return { levels, error: `Renglón ${n + 1}: «${cell.slice(0, 40)}…» pasa de 80 letras.` }
        const id = `${i}|${cell.toLowerCase()}`
        const v = spelling.get(id) ?? cell
        spelling.set(id, v)
        if (!all[i]!.has(v)) {
          all[i]!.add(v)
          levels[i]!.options.push(v)
        }
        const here = path ? path + PATH_SEP + v : v
        if (path && !inPath.has(`${i}|${here}`)) {
          inPath.add(`${i}|${here}`)
          ;(levels[i]!.map![path] ??= []).push(v)
        }
        if (i < count - 1) path = here
      }
    }
  }
  return { levels, error: null }
}

/** Las listas encadenadas a las que pertenece un campo, de la primera a la última */
export function catalogChain<F extends FormRuleField>(fields: F[], key: string): F[] {
  const get = (k: string | undefined) => fields.find((f) => f.key === k)
  const out: F[] = []
  for (let f = get(key); f && !out.includes(f); f = get(f.options_by?.field)) out.unshift(f)
  for (;;) {
    const next = fields.find((f) => f.options_by?.field === out.at(-1)?.key)
    if (!next || out.includes(next)) return out
    out.push(next)
  }
}

/** Catálogo guardado → renglones. La última columna junta sus opciones («2019-2021» o «EX | Touring») */
export function catalogRows(chain: FormRuleField[]): string[][] {
  const out: string[][] = []
  const walk = (i: number, row: string[], path: string) => {
    const f = chain[i]
    const options = !f ? [] : i === 0 ? f.options : (f.options_by!.map[path] ?? f.options_by!.map[row.at(-1)!] ?? [])
    if (!options.length) return void (row.length && out.push(row))
    if (i === chain.length - 1 && i > 0) return void out.push([...row, joinCell(options)])
    for (const v of options) walk(i + 1, [...row, v], path ? path + PATH_SEP + v : v)
  }
  walk(0, [], '')
  return out
}
