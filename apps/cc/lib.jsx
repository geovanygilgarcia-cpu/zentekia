/* Piezas compartidas del Contact Center: estados del agente, KPIs, tiempos, modales y gráficas simples */
import { createContext } from 'preact'
import { useContext, useEffect, useRef, useState } from 'preact/hooks'
import { serverNow } from '../shared/api.js'
import { useAction } from '../portal/sections/common.jsx'

/** Datos de la persona en este Contact Center (permisos, estado, campañas): cc/me */
export const CcCtx = createContext(null)
export const useCc = () => useContext(CcCtx)
export const can = (me, perm) => Boolean(me?.perms?.includes(perm))

export const STATE_CLS = { available: 'st-ok', wrap: 'st-wrap', break: 'st-warn', lunch: 'st-warn', training: 'st-info', meeting: 'st-info', away: 'st-warn', offline: 'st-off' }
/** Clase del estado (los motivos de pausa propios, p_…, se pintan como pausa) */
export const stateCls = (s) => STATE_CLS[s] || (String(s || '').startsWith('p_') ? 'st-warn' : '')

/** 125000 → 02:05 · 4000000 → 1:06:40 */
export function clock(ms) {
  if (ms == null || !Number.isFinite(ms)) return '—'
  const s = Math.max(0, Math.round(ms / 1000))
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const r = s % 60
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`
}
export const hms = (ms) => {
  const s = Math.max(0, Math.round((ms || 0) / 1000))
  return `${String(Math.floor(s / 3600)).padStart(2, '0')}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`
}
export const pct = (v) => (v == null ? '—' : `${v}%`)

/** Re-render cada `ms` (relojes de tiempo en estado) */
export function useTick(ms = 1000) {
  const [, set] = useState(0)
  useEffect(() => {
    const t = setInterval(() => set((x) => x + 1), ms)
    return () => clearInterval(t)
  }, [ms])
}

/** Selector de estado del agente (Disponible, Postllamada, Descanso…) con reloj de postllamada */
export function StateSelect({ api, me, reload, readOnly }) {
  const [busy, run] = useAction()
  useTick(1000)
  const left = me.wrap_until ? me.wrap_until - serverNow() : null
  // Al terminar la postllamada se vuelve a «Disponible» (el servidor también lo hace en el siguiente reparto)
  useEffect(() => {
    if (me.state !== 'wrap' || !me.wrap_until) return
    const t = setTimeout(() => api.put('cc/state', { state: 'available' }).catch(() => {}).finally(reload), Math.max(0, me.wrap_until - serverNow()) + 300)
    return () => clearTimeout(t)
  }, [me.state, me.wrap_until])
  if (!can(me, 'workspace')) return null
  const set = (state) => run(() => api.put('cc/state', { state })).then(reload)
  return (
    <div class="cc-state">
      <span class={'cc-state-dot ' + stateCls(me.state)} aria-hidden="true" />
      <label class="sr-only" for="cc-state">Tu estado</label>
      <select id="cc-state" value={me.state} disabled={busy || readOnly} onChange={(e) => set(e.target.value)}>
        {me.states.map((s) => <option key={s.id} value={s.id}>{s.label}</option>)}
      </select>
      {me.state === 'wrap' && left != null && left > 0 && <span class="cc-wrap-clock" title="Postllamada">{clock(left)}</span>}
    </div>
  )
}

/**
 * Indicador. trend = { cur, prev, better: 'up' | 'down', fmt } muestra la diferencia contra el periodo anterior
 * en verde si mejora y en rojo si empeora.
 */
export function Kpi({ label, value, sub, tone, trend }) {
  return (
    <div class={'kpi cc-kpi' + (tone ? ` cc-kpi-${tone}` : '')}>
      <div class="k">{label}</div>
      <div class="v">{value}</div>
      {sub && <div class="s">{sub}</div>}
      {trend && <Trend {...trend} />}
    </div>
  )
}

function Trend({ cur, prev, better = 'up', fmt = (x) => x }) {
  if (cur == null || prev == null) return <div class="s cc-trend">Periodo anterior: {prev == null ? 'sin datos' : fmt(prev)}</div>
  const d = cur - prev
  if (!d) return <div class="s cc-trend">= periodo anterior</div>
  const good = better === 'up' ? d > 0 : d < 0
  return (
    <div class={'s cc-trend ' + (good ? 'cc-up' : 'cc-down')} title={`Periodo anterior: ${fmt(prev)}`}>
      {d > 0 ? '▲' : '▼'} {fmt(Math.abs(Math.round(d * 10) / 10))} vs. periodo anterior
    </div>
  )
}

/** Embudo horizontal: cada paso con su cantidad y el % contra el primero */
export function Funnel({ steps }) {
  const top = steps[0]?.n || 0
  if (!top) return <p class="small muted">Sin datos en el periodo.</p>
  return (
    <div class="cc-funnel">
      {steps.map((s, i) => (
        <div key={s.label} class="cc-funnel-step">
          <span>{s.label}</span>
          <span class="cc-hbar-track"><span style={`width:${Math.max(2, (s.n / top) * 100)}%`} /></span>
          <b>{s.n}</b>
          <span class="small muted">{i === 0 ? '100%' : `${Math.round((s.n / top) * 1000) / 10}%`}</span>
        </div>
      ))}
    </div>
  )
}

/** Clave interna a partir de una etiqueta («Tipo de producto» → tipo_de_producto) */
export const slug = (s) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40) || 'opcion'

/** Teléfono para mostrar: los contactos lo guardan sin «+» */
export const phoneText = (p) => (!p ? '' : p.startsWith('+') || p.length <= 10 ? p : `+${p}`)

/** Datos que marcó quien llama o que respondió la API en el IVR */
export function IvrData({ items, title }) {
  if (!items?.length) return null
  return (
    <div class="cc-ivr-data">
      <b class="small">{title}</b>
      <dl>{items.map((x) => <div key={x.key}><dt>{x.label}</dt><dd>{x.value}</dd></div>)}</dl>
    </div>
  )
}

/** Nombre de un resultado: «Contacto efectivo · Resuelto». Los que pone el sistema no están en el árbol */
const SYSTEM_CODES = { agenda_cancelada: 'Agenda cancelada', reemplazado: 'Reemplazado por otra carga', plantilla_enviada: 'Plantilla enviada', envio_fallido: 'No se pudo enviar la plantilla', envio_sin_confirmar: 'Envío sin confirmar', duplicado: 'Teléfono repetido' }
export function resultLabel(tree, code) {
  const [a, b] = code.split('/')
  const p = tree.find((d) => d.code === a)
  if (!p) return SYSTEM_CODES[code] || (code.charAt(0).toUpperCase() + code.slice(1)).replace(/[_/]+/g, ' ')
  const c = b && p.children.find((x) => x.code === b)
  return c ? `${p.label} · ${c.label}` : p.label
}

/** Un clic fuera no la cierra: se perdería lo capturado (también al seleccionar texto y soltar afuera). Se cierra con ✕, Cancelar o Escape */
export function Modal({ title, onClose, children, wide }) {
  const box = useRef(null)
  const close = useRef(onClose)
  close.current = onClose
  useEffect(() => {
    // El navegador solo respeta autofocus al cargar la página, no en una ventana que se abre después
    box.current.querySelector('[autofocus]')?.focus()
    const k = (e) => e.key === 'Escape' && close.current()
    document.addEventListener('keydown', k)
    return () => document.removeEventListener('keydown', k)
  }, [])
  return (
    <div class="modal-bg">
      <div ref={box} class={'modal' + (wide ? ' cc-modal-wide' : '')} role="dialog" aria-modal="true" aria-label={title}>
        <div class="cc-modal-head">
          <h3>{title}</h3>
          <button type="button" class="icon-x" onClick={onClose} aria-label="Cerrar">✕</button>
        </div>
        {children}
      </div>
    </div>
  )
}

/** Barras agrupadas (ofrecidas / atendidas / abandonadas por intervalo) */
export function BarChart({ rows, series }) {
  if (!rows.length) return <p class="small muted">Sin datos en el periodo.</p>
  const max = Math.max(1, ...rows.flatMap((r) => series.map((s) => r[s.key] || 0)))
  const W = Math.max(600, rows.length * (series.length * 10 + 14))
  const H = 180
  const bw = 9
  return (
    <div class="cc-chart">
      <svg viewBox={`0 0 ${W} ${H + 34}`} role="img" aria-label="Gráfica por intervalo" preserveAspectRatio="none" style={`min-width:${Math.min(W, 1400)}px`}>
        {[0.25, 0.5, 0.75, 1].map((g) => <line key={g} x1="0" x2={W} y1={H - g * H} y2={H - g * H} class="cc-grid" />)}
        {rows.map((r, i) => {
          const x0 = i * (series.length * (bw + 1) + 14) + 8
          return (
            <g key={r.t}>
              {series.map((s, j) => {
                const h = ((r[s.key] || 0) / max) * (H - 8)
                return <rect key={s.key} x={x0 + j * (bw + 1)} y={H - h} width={bw} height={Math.max(h, 0.5)} rx="2" class={'cc-bar ' + s.cls}><title>{`${r.t} · ${s.label}: ${r[s.key] || 0}`}</title></rect>
              })}
              {(rows.length <= 24 || i % Math.ceil(rows.length / 24) === 0) && <text x={x0} y={H + 16} class="cc-axis">{r.t.length > 10 ? r.t.slice(11) : r.t.slice(5)}</text>}
            </g>
          )
        })}
      </svg>
      <div class="cc-legend">{series.map((s) => <span key={s.key}><i class={'cc-bar ' + s.cls} />{s.label}</span>)}</div>
    </div>
  )
}

/** CSV/TSV pegado o leído de archivo → renglones de celdas, sin los vacíos */
export function csvRows(text) {
  const t = text.replace(/^﻿/, '').trim()
  if (!t) return []
  const sep = (t.split('\n')[0].match(/\t/g) || []).length > (t.split('\n')[0].match(/,/g) || []).length ? '\t' : t.split('\n')[0].includes(';') && !t.split('\n')[0].includes(',') ? ';' : ','
  const rows = []
  let row = []
  let cell = ''
  let q = false
  for (let i = 0; i < t.length; i++) {
    const c = t[i]
    if (q) {
      if (c === '"' && t[i + 1] === '"') {
        cell += '"'
        i++
      } else if (c === '"') q = false
      else cell += c
    } else if (c === '"') q = true
    else if (c === sep) {
      row.push(cell)
      cell = ''
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && t[i + 1] === '\n') i++
      row.push(cell)
      rows.push(row)
      row = []
      cell = ''
    } else cell += c
  }
  row.push(cell)
  rows.push(row)
  return rows.filter((r) => r.some((x) => x.trim()))
}

/** Lo mismo → objetos (primera fila = encabezados) */
export function parseCsv(text) {
  const rows = csvRows(text)
  if (!rows.length) return []
  const head = rows.shift().map((h) => h.trim().toLowerCase())
  return rows.map((r) => Object.fromEntries(head.map((h, i) => [h, (r[i] ?? '').trim()])))
}

/** Celda para un CSV que abre Excel: que un dato no se ejecute como fórmula */
export const csvCell = (v) => {
  const s = v == null ? '' : String(v)
  const safe = /^[=+\-@\t\r]/.test(s) && !/^\+\d+$/.test(s) ? `'${s}` : s
  return /[",\n\r]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe
}

export const download = (name, text, type = 'text/csv;charset=utf-8') => {
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob(['﻿' + text], { type }))
  a.download = name
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 2000)
}

/** Fecha local (yyyy-mm-dd) ↔ ms */
export const dayStart = (d) => new Date(`${d}T00:00:00`).getTime()
export const isoDay = (t) => {
  const d = new Date(t)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}
