/*
  Alta de contactos en una campaña: carga de un archivo con mapeo de columnas a propiedades, y uno por uno a mano.
  Las dos aplican la regla de duplicados de la campaña y dicen qué pasó con cada quien.
*/
import { useState } from 'preact/hooks'
import { toast } from '../shared/toast.jsx'
import { Field, Loading, useAction, useLoad } from '../portal/sections/common.jsx'
import { PROP_TYPES, PersonFields } from './Contactos.jsx'
import { Modal, download, parseCsv } from './lib.jsx'

const slug = (s) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40)
const FIXED = [['phone', 'Teléfono'], ['name', 'Nombre'], ['email', 'Correo']]
const ALIAS = {
  phone: ['telefono', 'tel', 'celular', 'cel', 'movil', 'phone', 'numero', 'numero_de_telefono', 'telefono_celular', 'whatsapp'],
  name: ['nombre', 'name', 'nombre_completo', 'cliente', 'contacto'],
  email: ['correo', 'email', 'e_mail', 'mail', 'correo_electronico'],
}
export const DUP_TEXT = { skip: 'se omiten', update: 'se actualizan sus datos', retry: 'se actualizan y vuelven a la lista con intentos nuevos' }
const DUP_DONE = { skip: 'omitidos', update: 'actualizados', retry: 'actualizados y de vuelta en la lista' }
const UNIT = { minutes: ['minuto', 'minutos'], hours: ['hora', 'horas'], days: ['día', 'días'] }
export const dedupText = (d) => `Un teléfono que ya está en la campaña${d.window ? ` desde hace menos de ${d.window} ${UNIT[d.unit][d.window === 1 ? 0 : 1]}` : ''} es duplicado: ${d.window ? '' : 'siempre '}${DUP_TEXT[d.action]}.`

const cell = (v) => {
  const s = v == null ? '' : String(v)
  const safe = /^[=+\-@\t\r]/.test(s) && !/^\+\d+$/.test(s) ? `'${s}` : s
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe
}

/** A qué dato va cada columna, por su nombre */
function guess(cols, props) {
  const used = new Set()
  return Object.fromEntries(
    cols.map((c) => {
      const s = slug(c)
      const f = FIXED.map(([k]) => k).find((k) => !used.has(k) && ALIAS[k].includes(s))
      if (f) return used.add(f), [c, f]
      const p = props.find((x) => x.key === s || slug(x.label) === s)
      return [c, p && !used.has(`p:${p.key}`) ? (used.add(`p:${p.key}`), `p:${p.key}`) : 'data']
    }),
  )
}

export function ImportDialog({ api, c, onClose, done }) {
  const { data: pd, error } = useLoad(() => api.get('cc/props'))
  const [name, setName] = useState('')
  const [rows, setRows] = useState([])
  const [map, setMap] = useState({})
  const [types, setTypes] = useState({})
  const [res, setRes] = useState(null)
  const [busy, run] = useAction()
  if (!pd) return <Modal title="Importar lista de contactos" onClose={onClose}><Loading error={error} /></Modal>
  const cols = rows.length ? Object.keys(rows[0]).filter(Boolean) : []
  const read = async (f) => {
    if (!f) return
    const r = parseCsv(await f.text())
    if (!r.length) return toast('El archivo no tiene renglones')
    setName(f.name.replace(/\.(csv|txt|tsv)$/i, ''))
    setRows(r)
    setMap(guess(Object.keys(r[0]).filter(Boolean), pd.items))
  }
  const pick = (col, v) =>
    setMap((m) => {
      const n = { ...m, [col]: v }
      // Cada dato sale de una sola columna
      if (!['data', 'skip', 'new'].includes(v)) for (const k of cols) if (k !== col && n[k] === v) n[k] = 'data'
      return n
    })
  const hasPhone = Object.values(map).includes('phone')
  const go = async (e) => {
    e.preventDefault()
    const r = await run(async () => {
      const m = { ...map }
      for (const col of cols.filter((x) => m[x] === 'new')) {
        const type = types[col] || 'text'
        const options = type === 'list' ? [...new Set(rows.map((x) => x[col]).filter(Boolean))].slice(0, 100) : []
        const p = await api.post('cc/props', { label: col.charAt(0).toUpperCase() + col.slice(1, 60), type, options })
        m[col] = `p:${p.key}`
        // Si algo falla después, la propiedad ya existe: no se intenta crear otra vez
        setMap({ ...m })
        pd.items.push(p)
      }
      const out = rows.map((x) => Object.fromEntries(cols.filter((k) => m[k] !== 'skip' && x[k]).map((k) => [m[k] === 'data' ? slug(k) || k : m[k].replace(/^p:/, ''), x[k]])))
      return api.post(`cc/campaigns/${c.id}/lists`, { name, rows: out })
    })
    if (r) setRes(r)
  }
  const report = () => {
    const issues = [...res.errors.map((x) => ({ ...x, r: 'No se importó' })), ...res.warnings.map((x) => ({ ...x, r: 'Se importó sin ese dato' }))].sort((a, b) => a.row - b.row)
    // El renglón se cuenta como en Excel: el 1 es el encabezado
    download(`${name}-errores.csv`, [['renglon', 'campo', 'valor', 'motivo', 'resultado', ...cols], ...issues.map((x) => [x.row + 1, x.field, x.value, x.reason, x.r, ...cols.map((k) => rows[x.row - 1]?.[k])])].map((l) => l.map(cell).join(',')).join('\r\n'))
  }
  if (res)
    return (
      <Modal title="Carga terminada" onClose={done}>
        <dl class="cc-imp-res">
          <div><dt>Contactos nuevos en la campaña</dt><dd>{res.total}</dd></div>
          <div><dt>Duplicados {DUP_DONE[res.duplicate_action]}</dt><dd>{res.duplicates}</dd></div>
          <div><dt>Con teléfono inválido o sin teléfono (no entraron)</dt><dd class={res.skipped ? 'cc-bad' : ''}>{res.skipped}</dd></div>
          {res.warnings.length > 0 && <div><dt>Datos que no se pudieron leer (el contacto sí entró)</dt><dd>{res.warnings.length}</dd></div>}
          {res.excluded > 0 && <div><dt>En la lista de exclusión (no se marcan)</dt><dd>{res.excluded}</dd></div>}
        </dl>
        <div class="cc-modal-foot">
          {res.errors.length + res.warnings.length > 0 && <button type="button" class="b b-outline" onClick={report}>Descargar errores</button>}
          <button type="button" class="b b-primary" onClick={done}>Listo</button>
        </div>
      </Modal>
    )
  return (
    <Modal title="Importar lista de contactos" onClose={onClose} wide>
      <form onSubmit={go}>
        <Field label="Archivo CSV" hint="La primera fila son los encabezados. Separado por coma, punto y coma o tabulador.">
          <input type="file" style="display:block;margin-top:6px" accept=".csv,.txt,.tsv" onChange={(e) => read(e.target.files[0])} />
        </Field>
        {rows.length > 0 && (
          <>
            <Field label="Nombre de la lista"><input value={name} required maxLength={120} onInput={(e) => setName(e.target.value)} /></Field>
            <div class="card-title" style="margin:16px 0 6px">Qué es cada columna · {rows.length} {rows.length === 1 ? 'renglón' : 'renglones'}</div>
            <div class="cc-map">
              {cols.map((col) => (
                <div key={col} class="cc-map-row">
                  <div class="cc-map-col"><b>{col}</b><span class="small muted">{rows.map((r) => r[col]).filter(Boolean).slice(0, 2).join(' · ') || 'vacía'}</span></div>
                  <select value={map[col]} aria-label={`Dato de la columna ${col}`} onChange={(e) => pick(col, e.target.value)}>
                    <optgroup label="Datos fijos">{FIXED.map(([k, t]) => <option key={k} value={k}>{t}{k === 'phone' ? ' (obligatorio)' : ''}</option>)}</optgroup>
                    {pd.items.length > 0 && <optgroup label="Propiedades">{pd.items.map((p) => <option key={p.key} value={`p:${p.key}`}>{p.label}</option>)}</optgroup>}
                    <optgroup label="Otra cosa">
                      {pd.manage && <option value="new">Crear propiedad «{col}»</option>}
                      <option value="data">Dato solo de esta carga</option>
                      <option value="skip">No importar</option>
                    </optgroup>
                  </select>
                  {map[col] === 'new' && <select value={types[col] || 'text'} aria-label={`Tipo de ${col}`} onChange={(e) => setTypes({ ...types, [col]: e.target.value })}>{Object.entries(PROP_TYPES).map(([k, v]) => <option key={k} value={k}>{v}</option>)}</select>}
                </div>
              ))}
            </div>
            {!hasPhone && <div class="alert alert-warn small">Elige qué columna es el teléfono: es obligatorio.</div>}
            <p class="small muted">{dedupText(c.config.dedup)}</p>
          </>
        )}
        <div class="cc-modal-foot">
          <button type="button" class="b" onClick={onClose}>Cancelar</button>
          <button class="b b-primary" disabled={busy || !rows.length || !name.trim() || !hasPhone}>{busy ? 'Importando…' : 'Importar'}</button>
        </div>
      </form>
    </Modal>
  )
}

export function AddContactDialog({ api, c, onClose, done }) {
  const { data: pd, error } = useLoad(() => api.get('cc/props'))
  const [phone, setPhone] = useState('')
  const [f, set] = useState({ name: '', email: '', props: {} })
  const [busy, run] = useAction()
  const save = async (e) => {
    e.preventDefault()
    const r = await run(() => api.post(`cc/campaigns/${c.id}/contacts`, { phone, name: f.name || null, email: f.email || null, props: Object.fromEntries(Object.entries(f.props).filter(([, v]) => v)) }))
    if (!r) return
    toast(r.duplicate ? `Ya estaba en la campaña: ${DUP_DONE[r.duplicate_action].replace(/s( |$)/, '$1').replace('actualizados', 'actualizado')}` : r.excluded ? 'Agregado, pero está en la lista de exclusión: no se marcará' : 'Contacto agregado')
    done()
  }
  return (
    <Modal title="Agregar contacto a la campaña" onClose={onClose}>
      {!pd ? (
        <Loading error={error} />
      ) : (
        <form onSubmit={save}>
          <Field label="Teléfono *" hint="10 dígitos (México) o +código de país."><input type="tel" required autoFocus maxLength={40} value={phone} onInput={(e) => setPhone(e.target.value)} /></Field>
          <PersonFields f={f} set={set} defs={pd.items} />
          <p class="small muted">{dedupText(c.config.dedup)}</p>
          <div class="cc-modal-foot">
            <button type="button" class="b" onClick={onClose}>Cancelar</button>
            <button class="b b-primary" disabled={busy || !phone.trim()}>Agregar</button>
          </div>
        </form>
      )}
    </Modal>
  )
}

/** Regla de duplicados de la campaña (pestaña Marcador y listas) */
export function DedupCard({ cfg, up, ro }) {
  const d = cfg.dedup
  const set = (patch) => up({ dedup: { ...d, ...patch } })
  return (
    <div class="card">
      <div class="card-title">Contactos duplicados</div>
      <p class="small muted" style="margin-top:0">Se aplica al cargar listas, agregar a mano y recibir contactos por API. Un contacto es el mismo si tiene el mismo teléfono.</p>
      <div class="cc-grid2">
        <Field label="Es duplicado si entró o se le llamó hace menos de" hint="0 = siempre es duplicado">
          <div class="cc-dedup">
            <input type="number" min="0" max="100000" value={d.window} disabled={ro} aria-label="Cantidad" onInput={(e) => set({ window: Number(e.target.value) })} />
            <select value={d.unit} disabled={ro} aria-label="Unidad" onChange={(e) => set({ unit: e.target.value })}><option value="minutes">minutos</option><option value="hours">horas</option><option value="days">días</option></select>
          </div>
        </Field>
        <Field label="Qué hacer con el duplicado">
          <select value={d.action} disabled={ro} onChange={(e) => set({ action: e.target.value })}>
            <option value="skip">Omitirlo</option>
            <option value="update">Actualizar sus datos</option>
            <option value="retry">Actualizar y volver a marcarle</option>
          </select>
        </Field>
      </div>
    </div>
  )
}
