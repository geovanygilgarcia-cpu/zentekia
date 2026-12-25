/*
  Listas que dependen una de otra (Marca → Modelo → Año): una columna por lista. Al elegir «Honda» en la primera, la segunda
  muestra sus modelos, y así. Abajo se prueba como la verá el asesor. Pegar de Excel y CSV quedan como opción aparte.
*/
import { useState } from 'preact/hooks'
import { buildCatalog, catalogChain, catalogRows } from '../../worker/src/lib/form-catalog.ts'
import { toast } from '../shared/toast.jsx'
import { Field } from '../portal/sections/common.jsx'
import { Icon } from '../portal/sections/icons.jsx'
import { FormFields } from './FormFields.jsx'
import { Modal, csvCell, csvRows, download } from './lib.jsx'

const MAX = 5
const EXAMPLE = [['Honda', 'Civic', '2019-2024'], ['Honda', 'CR-V', '2020-2024'], ['Nissan', 'Versa', '2018-2023'], ['Nissan', 'Sentra', '2021-2024']]
const YEAR = /^(a[ñn]os?|year|modelo a[ñn]o)\b/i
const same = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase()
const quote = (s) => (/[",;\t\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s)
const toText = (rows, cell = quote) => rows.map((r) => r.map(cell).join(',')).join('\n')
/** Lo que se pega de Excel viene separado con tabuladores */
const noTabs = (t) => (t.includes('\t') ? t.split('\n').map((l) => (l.includes('\t') ? l.replace(/\r$/, '').split('\t').map(quote).join(',') : l)).join('\n') : t)

/* Opciones en árbol: [{ v: 'Honda', kids: [{ v: 'Civic', kids: [...] }] }] */
const at = (tree, path) => path.reduce((l, v) => l?.find((n) => n.v === v)?.kids, tree) || []
/** Cambia la lista que está en path */
const edit = (tree, path, fn) => (path.length ? tree.map((n) => (n.v === path[0] ? { ...n, kids: edit(n.kids, path.slice(1), fn) } : n)) : fn(tree))
const addTo = (list, values) => values.reduce((l, v) => (l.some((n) => same(n.v, v)) ? l : [...l, { v, kids: [] }]), list)
/** Un renglón por opción final */
const rowsOf = (tree, before = []) => tree.flatMap((n) => (n.kids.length ? rowsOf(n.kids, [...before, n.v]) : [[...before, n.v]]))
function treeOf(rows, count) {
  const { levels } = buildCatalog(rows, count)
  const grow = (i, path) => (i >= count ? [] : (i ? levels[i].map[path] || [] : levels[0].options).map((v) => ({ v, kids: grow(i + 1, path ? `${path} › ${v}` : v) })))
  return grow(0, '')
}

/** form = campos del formulario · field = clave de una de sus listas (null = nuevas) · onSave(form nuevo) */
export function CatalogDialog({ form, field, blank, freeKey, onSave, onClose }) {
  const chain = field ? catalogChain(form, field) : []
  const [names, setNames] = useState(chain.length ? chain.map((f) => f.label) : ['Marca', 'Modelo', 'Año'])
  const [tree, setTree] = useState(() => treeOf(catalogRows(chain), chain.length || 3))
  const [start] = useState({ names, tree })
  const cancel = () => {
    const changed = JSON.stringify({ names, tree }) !== JSON.stringify(start)
    if (!changed || confirm('¿Salir sin guardar los cambios de estas listas?')) onClose()
  }
  const [sel, setSel] = useState(() => (tree[0] ? [tree[0].v] : []))
  const [test, setTest] = useState({})
  const { levels, error } = buildCatalog(rowsOf(tree), names.length)
  const problem = names.some((n) => !n.trim()) ? 'Ponle nombre a cada lista.' : error || (tree.length ? null : `Agrega al menos una opción en «${names[0]}».`)

  const make = () => {
    const keys = chain.map((f) => f.key)
    const taken = [...form]
    return names.map((label, i) => {
      const f = chain[i] || { ...blank, type: 'list', key: freeKey(taken, label || `lista_${i + 1}`), width: 'third' }
      if (!chain[i]) taken.push(f)
      keys[i] = f.key
      return { ...f, label: label.trim(), options: levels[i].options, options_by: i ? { field: keys[i - 1], map: levels[i].map, strict: chain[i]?.options_by?.strict ?? true } : f.options_by || null }
    })
  }
  const made = make()
  const save = () => onSave(chain.length ? form.map((f) => made.find((x) => x.key === f.key) || f) : [...form, ...made])

  const add = (i, raw) => {
    // En la última lista también se entiende «2019-2024»
    const values = i === names.length - 1 ? buildCatalog(raw.map((v) => [v]), 1).levels[0].options : raw
    if (!values.length) return
    const path = sel.slice(0, i)
    const old = at(tree, path)
    setTree(edit(tree, path, (l) => addTo(l, values)))
    // Lo recién agregado queda elegido, listo para llenar la lista que sigue
    if (i < names.length - 1) setSel([...path, old.find((n) => same(n.v, values[0]))?.v || values[0]])
  }
  const remove = (i, v) => {
    const n = at(tree, sel.slice(0, i)).find((x) => x.v === v)
    if (n.kids.length && !confirm(`¿Quitar «${v}» con todo lo que tiene adentro?`)) return
    setTree(edit(tree, sel.slice(0, i), (l) => l.filter((x) => x.v !== v)))
    if (sel[i] === v) setSel(sel.slice(0, i))
  }
  const rename = (i, v, to) => {
    if (!to || to === v) return
    const l = at(tree, sel.slice(0, i))
    if (l.some((n) => n.v !== v && same(n.v, to))) return toast(`«${to}» ya está en la lista.`, true)
    setTree(edit(tree, sel.slice(0, i), (x) => x.map((n) => (n.v === v ? { ...n, v: to } : n))))
    if (sel[i] === v) setSel([...sel.slice(0, i), to, ...sel.slice(i + 1)])
  }
  /** Las mismas opciones para los hermanos que no tienen */
  const share = (i) => {
    const kids = at(tree, sel.slice(0, i))
    const bare = (n) => ({ v: n.v, kids: [] })
    setTree(edit(tree, sel.slice(0, i - 1), (l) => l.map((n) => (n.kids.length ? n : { ...n, kids: kids.map(bare) }))))
  }
  const load = (rows, replace, head) => {
    const count = head ? head.length : names.length
    const all = replace ? rows : [...rowsOf(tree), ...rows]
    const r = buildCatalog(all, count)
    if (r.error) return toast(r.error, true), false
    const t = treeOf(all, count)
    if (head) setNames(head)
    setTree(t)
    setSel(t[0] ? [t[0].v] : [])
    return true
  }
  const resize = (n) => {
    if (n < names.length) {
      const cut = (l, d) => l.map((x) => ({ ...x, kids: d > 1 ? cut(x.kids, d - 1) : [] }))
      if (tree.length && at(tree, sel.slice(0, n)).length && !confirm(`¿Quitar la lista «${names.at(-1)}» y sus opciones?`)) return
      setTree(cut(tree, n))
      setNames(names.slice(0, n))
      setSel(sel.slice(0, n))
    } else setNames([...names, ''])
  }
  return (
    <Modal title={chain.length ? `Opciones de ${names.join(', ')}` : 'Listas que dependen una de otra'} onClose={cancel} wide>
      <p class="small muted" style="margin-top:0">Agrega una opción, dale clic y llena lo que le toca en la lista de al lado.</p>
      <div class="cc-cat-cols" style={`--n:${names.length}`}>
        {names.map((n, i) => {
          const parent = i ? sel[i - 1] : null
          return (
            <Column
              key={i}
              i={i}
              name={n}
              setName={(v) => setNames(names.map((x, k) => (k === i ? v : x)))}
              parent={parent}
              parentName={names[i - 1]}
              items={i && !parent ? [] : at(tree, sel.slice(0, i))}
              locked={i > 0 && !parent}
              last={i === names.length - 1}
              picked={sel[i]}
              pick={(v) => setSel([...sel.slice(0, i), v])}
              next={names[i + 1]}
              add={(v) => add(i, v)}
              remove={(v) => remove(i, v)}
              rename={(v, to) => rename(i, v, to)}
              empty={i ? at(tree, sel.slice(0, i - 1)).filter((x) => !x.kids.length).length : 0}
              share={() => share(i)}
              grand={i > 1 ? sel[i - 2] : null}
            />
          )
        })}
      </div>
      <div class="cc-page-acts" style="margin-top:10px">
        {!tree.length && !chain.length && <button type="button" class="b b-outline b-sm" onClick={() => load(EXAMPLE, true, ['Marca', 'Modelo', 'Año'])}>Ver un ejemplo</button>}
        {!chain.length && names.length < MAX && <button type="button" class="b b-outline b-sm" onClick={() => resize(names.length + 1)}><Icon name="plus" size={14} /> Otra lista</button>}
        {!chain.length && names.length > 2 && <button type="button" class="link" onClick={() => resize(names.length - 1)}>Quitar «{names.at(-1) || 'la última'}»</button>}
      </div>
      {tree.length > 0 && !error && (
        <div class="cc-cat-test">
          <b class="small">Pruébalo como lo verá el asesor</b>
          <FormFields fields={made.map((f) => ({ ...f, show_if: null, label: f.label || 'Sin nombre', ...(f === made[0] && { options_by: null }) }))} values={test} set={setTest} />
        </div>
      )}
      <Paste names={names} tree={tree} chain={chain} load={load} />
      {error && <p class="small cc-bad" role="status">{error}</p>}
      <div class="cc-modal-foot">
        <button type="button" class="b b-outline" onClick={cancel}>Cancelar</button>
        <button type="button" class="b b-primary" disabled={Boolean(problem)} title={problem || undefined} onClick={save}>{chain.length ? 'Aplicar' : 'Agregar al formulario'}</button>
      </div>
    </Modal>
  )
}

function Column({ i, name, setName, parent, parentName, items, locked, last, picked, pick, next, add, remove, rename, empty, share, grand }) {
  const [text, setText] = useState('')
  const [range, setRange] = useState({ from: '', to: '' })
  const [editing, setEditing] = useState(null)
  const go = () => {
    const l = text.split(/[,\n]/).map((x) => x.trim().slice(0, 80)).filter(Boolean)
    if (l.length) add(l)
    setText('')
  }
  const from = Number(range.from)
  const to = Number(range.to || range.from)
  const okRange = from >= 1900 && to <= 2100 && to >= from
  const years = () => {
    if (!okRange) return
    add(Array.from({ length: to - from + 1 }, (_, k) => String(from + k)))
    setRange({ from: '', to: '' })
  }
  const enter = (fn) => (e) => {
    if (e.key !== 'Enter') return
    e.preventDefault()
    fn()
  }
  const what = (name || 'opción').toLowerCase()
  return (
    <section class={'cc-cat-col' + (locked ? ' locked' : '')} aria-label={name || `Lista ${i + 1}`}>
      <input class="cc-cat-name" value={name} maxLength={80} placeholder={`Nombre de la lista ${i + 1}`} aria-label={`Nombre de la lista ${i + 1}`} onInput={(e) => setName(e.target.value)} />
      {i > 0 && <div class="cc-cat-of small">{parent ? <>de <b>{grand ? `${grand} ${parent}` : parent}</b></> : `Elige primero en «${parentName || `Lista ${i}`}»`}</div>}
      <ul class="cc-cat-list">
        {items.map((n) => (
          <li key={n.v} class={picked === n.v && !last ? 'on' : ''}>
            {editing === n.v ? (
              <input
                defaultValue={n.v}
                maxLength={80}
                aria-label={`Cambiar ${n.v}`}
                ref={(el) => el && el !== document.activeElement && el.focus()}
                onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); setEditing(null) } enter(() => e.target.blur())(e) }}
                onBlur={(e) => { rename(n.v, e.target.value.trim()); setEditing(null) }}
              />
            ) : last ? <span class="cc-cat-v">{n.v}</span> : (
              <button type="button" class="cc-cat-v" aria-pressed={picked === n.v} onClick={() => pick(n.v)}>
                <span>{n.v}</span>
                <small>{n.kids.length || 'vacío'} ›</small>
              </button>
            )}
            <button type="button" class="cc-cat-act" title="Cambiar el nombre" aria-label={`Cambiar el nombre de ${n.v}`} onClick={() => setEditing(n.v)}>✎</button>
            <button type="button" class="cc-cat-act" title="Quitar" aria-label={`Quitar ${n.v}`} onClick={() => remove(n.v)}>✕</button>
          </li>
        ))}
        {!items.length && !locked && <li class="small muted cc-cat-none">{i ? `Agrega aquí: ${what} de ${parent}.` : `Empieza aquí. Escribe ${what === 'marca' ? 'una marca, por ejemplo Honda' : 'una opción'}.`}</li>}
      </ul>
      {!locked && (
        <>
          <div class="cc-cat-add">
            <input value={text} placeholder={`Agregar ${what}…`} aria-label={`Agregar ${what}`} title="Varias a la vez: sepáralas con comas" onInput={(e) => setText(e.target.value)} onKeyDown={enter(go)} onPaste={(e) => { const t = e.clipboardData.getData('text'); if (/\n./.test(t)) { e.preventDefault(); setText(t.split(/[\t\r\n]+/).filter(Boolean).join(', ')) } }} />
            <button type="button" class="b b-outline b-sm" disabled={!text.trim()} aria-label={`Agregar a ${name}`} onClick={go}>Agregar</button>
          </div>
          {YEAR.test(name.trim()) && (
            <div class="cc-cat-add cc-cat-years">
              <span class="small">del</span>
              <input inputMode="numeric" maxLength={4} value={range.from} placeholder="2019" aria-label="Desde el año" onInput={(e) => setRange({ ...range, from: e.target.value.replace(/\D/g, '') })} onKeyDown={enter(years)} />
              <span class="small">al</span>
              <input inputMode="numeric" maxLength={4} value={range.to} placeholder="2024" aria-label="Hasta el año" onInput={(e) => setRange({ ...range, to: e.target.value.replace(/\D/g, '') })} onKeyDown={enter(years)} />
              <button type="button" class="b b-outline b-sm" disabled={!okRange} onClick={years}>Poner años</button>
            </div>
          )}
          {i > 0 && items.length > 0 && empty > 0 && <button type="button" class="link small" onClick={share}>Poner lo mismo en {empty === 1 ? 'el que está vacío' : `los ${empty} que están vacíos`}{grand ? ` de ${grand}` : ''}</button>}
        </>
      )}
    </section>
  )
}

/** Para catálogos largos: pegar columnas de Excel o cargar un CSV */
function Paste({ names, tree, chain, load }) {
  const [text, setText] = useState('')
  const [head, setHead] = useState(null)
  let rows = csvRows(text)
  // Pegado con encabezado: esa fila son los nombres, no una opción
  if (rows.length && names.every((n, i) => same(n, rows[0][i] || ''))) rows = rows.slice(1)
  const read = async (e) => {
    const f = e.target.files[0]
    e.target.value = ''
    if (!f) return
    const r = csvRows(await f.text())
    if (r.length < 2) return toast('El archivo necesita una fila de títulos y al menos un renglón.', true)
    if (!chain.length) {
      const h = r[0].map((x) => x.trim().slice(0, 80)).filter(Boolean)
      if (h.length < 2 || h.length > MAX) return toast(`El archivo debe tener de 2 a ${MAX} columnas, una por lista.`, true)
      setHead(h)
    }
    setText(toText(r.slice(1)))
  }
  const use = (replace) => {
    if (!load(rows, replace, replace || !tree.length ? head : null)) return
    setText('')
    setHead(null)
    toast('Listo: revisa las listas de arriba')
  }
  return (
    <details class="cc-cat-paste">
      <summary>¿Ya las tienes en Excel? Pégalas o carga un archivo</summary>
      <Field label={`Copia en Excel las columnas ${(head || names).filter(Boolean).join(', ')} y pégalas aquí`}>
        <textarea rows="5" value={text} spellcheck={false} onInput={(e) => setText(noTabs(e.target.value))} />
      </Field>
      <div class="cc-page-acts" style="margin-top:8px">
        <button type="button" class="b b-primary b-sm" disabled={!rows.length} onClick={() => use(false)}>{tree.length ? 'Agregar a lo que ya está' : 'Usar estas opciones'}</button>
        {tree.length > 0 && <button type="button" class="b b-outline b-sm" disabled={!rows.length} onClick={() => confirm('¿Cambiar todas las opciones por estas?') && use(true)}>Reemplazar todo</button>}
        <label class="b b-outline b-sm">Cargar CSV<input type="file" accept=".csv,.txt,.tsv,text/csv" hidden onChange={read} /></label>
        <button type="button" class="b b-outline b-sm" disabled={!tree.length} onClick={() => download('opciones.csv', toText([names, ...rowsOf(tree)], csvCell))}>Descargar CSV</button>
      </div>
    </details>
  )
}
