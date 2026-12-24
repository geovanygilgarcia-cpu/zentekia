/*
  Listas en cascada (Marca → Modelo → Año): se escriben, se pegan de Excel o se cargan de un CSV, un renglón por
  combinación. Sirve para crearlas y para editar las que ya están en el formulario.
*/
import { useState } from 'preact/hooks'
import { buildCatalog, catalogChain, catalogRows } from '../../worker/src/lib/form-catalog.ts'
import { toast } from '../shared/toast.jsx'
import { Field } from '../portal/sections/common.jsx'
import { Icon } from '../portal/sections/icons.jsx'
import { Modal, csvCell, csvRows, download } from './lib.jsx'

const MAX = 5
const same = (a, b) => a.trim().toLowerCase() === b.trim().toLowerCase()
const quote = (s) => (/[",;\t\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s)
const toText = (rows, cell = quote) => rows.map((r) => r.map(cell).join(',')).join('\n')
/** Lo que se pega de Excel viene separado con tabuladores */
const noTabs = (t) => (t.includes('\t') ? t.split('\n').map((l) => (l.includes('\t') ? l.replace(/\r$/, '').split('\t').map(quote).join(',') : l)).join('\n') : t)

/** form = campos del formulario · field = clave de una de sus listas (null = nuevas) · onSave(form nuevo) */
export function CatalogDialog({ form, field, blank, freeKey, onSave, onClose }) {
  const chain = field ? catalogChain(form, field) : []
  const [names, setNames] = useState(chain.length ? chain.map((f) => f.label) : ['Marca', 'Modelo', 'Año'])
  const [text, setText] = useState(() => toText(catalogRows(chain)))
  let rows = csvRows(text)
  // Pegado con encabezado: esa fila son los nombres, no una opción
  if (rows.length && names.every((n, i) => same(n, rows[0][i] || ''))) rows = rows.slice(1)
  const { levels, error } = buildCatalog(rows, names.length)
  const wide = rows.some((r) => r.slice(names.length).some((x) => x.trim()))
  const problem = names.some((n) => !n.trim()) ? 'Ponle nombre a cada lista.' : error || (levels[0].options.length ? null : 'Escribe al menos un renglón.')
  const read = async (e) => {
    const f = e.target.files[0]
    e.target.value = ''
    if (!f) return
    const r = csvRows(await f.text())
    if (r.length < 2) return toast('El archivo necesita una fila de títulos y al menos un renglón.', true)
    if (!chain.length) {
      const head = r[0].map((x) => x.trim()).filter(Boolean)
      if (head.length < 2 || head.length > MAX) return toast(`El archivo debe tener de 2 a ${MAX} columnas, una por lista.`, true)
      setNames(head.map((x) => x.slice(0, 80)))
    }
    setText(toText(r.slice(1)))
  }
  const save = () => {
    const keys = chain.map((f) => f.key)
    const taken = [...form]
    const made = names.map((label, i) => {
      const f = chain[i] || { ...blank, type: 'list', key: freeKey(taken, label), width: 'third' }
      if (!chain[i]) taken.push(f)
      keys[i] = f.key
      return { ...f, label: label.trim(), options: levels[i].options, options_by: i ? { field: keys[i - 1], map: levels[i].map, strict: chain[i]?.options_by?.strict ?? true } : f.options_by || null }
    })
    onSave(chain.length ? form.map((f) => made.find((x) => x.key === f.key) || f) : [...form, ...made])
  }
  return (
    <Modal title={chain.length ? `Opciones de ${names.join(', ')}` : 'Listas en cascada'} onClose={onClose} wide>
      <p class="small muted" style="margin-top:0">Lo que el asesor elige en una lista decide qué opciones salen en la siguiente.</p>
      <div class="cc-cat-names">
        {names.map((n, i) => (
          <Field key={i} label={`Lista ${i + 1}`}><input value={n} maxLength={80} onInput={(e) => setNames(names.map((x, k) => (k === i ? e.target.value : x)))} /></Field>
        ))}
        {!chain.length && (
          <div class="cc-page-acts">
            {names.length < MAX && <button type="button" class="b b-outline b-sm" onClick={() => setNames([...names, ''])}>Otra lista</button>}
            {names.length > 2 && <button type="button" class="b b-outline b-sm" onClick={() => setNames(names.slice(0, -1))}>Quitar la última</button>}
          </div>
        )}
      </div>
      <Field label="Opciones: un renglón por combinación" hint="Puedes pegar las columnas desde Excel. En la última lista caben varias: «2019 | 2021» o un rango de años, «2019-2024».">
        <textarea class="mono" rows="10" value={text} spellcheck={false} placeholder={'Honda, Civic, 2019-2024\nHonda, CR-V, 2020 | 2022\nNissan, Versa, 2018-2023'} onInput={(e) => setText(noTabs(e.target.value))} />
      </Field>
      <div class="cc-page-acts" style="margin-top:10px">
        <label class="b b-outline b-sm"><Icon name="plus" size={14} /> Cargar CSV<input type="file" accept=".csv,.txt,.tsv,text/csv" hidden onChange={read} /></label>
        <button type="button" class="b b-outline b-sm" disabled={!rows.length} onClick={() => download('opciones.csv', toText([names, ...rows], csvCell))}>Descargar CSV</button>
      </div>
      <p class={'small ' + (error ? 'cc-bad' : 'muted')} role="status">
        {error || names.map((n, i) => `${n || `Lista ${i + 1}`}: ${levels[i].options.length}`).join(' · ')}
        {!error && wide && <span class="cc-warn"> · Hay más columnas que listas: las que sobran no se usan.</span>}
      </p>
      <div class="cc-modal-foot">
        <button type="button" class="b b-outline" onClick={onClose}>Cancelar</button>
        <button type="button" class="b b-primary" disabled={Boolean(problem)} title={problem || undefined} onClick={save}>{chain.length ? 'Aplicar' : 'Agregar al formulario'}</button>
      </div>
    </Modal>
  )
}
