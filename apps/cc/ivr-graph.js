/*
  Mapa del IVR: convierte la configuración (menús, teclas y destinos) en cajas y líneas ya acomodadas, y dice qué
  está mal. No guarda nada propio: el mapa y la lista editan la misma configuración.
    Cajas: in = entrada · m:<menú> · c:<campaña> · t:<menú>:<n> o t:fail = mensaje y colgar
*/
export const W = 184
const GAP = 48
const PAD = 16
const VGAP = 28
export const HEAD = 30
export const TITLE = 28
export const ROW = 26
const FOOT = 8

/** Destino de una acción: id de su caja, o null si le falta elegirlo */
function target(a, own, menus, campaigns) {
  if (a.type === 'message') return own
  if (a.type === 'menu') return menus.some((m) => m.id === a.menu_id) ? `m:${a.menu_id}` : null
  return campaigns.some((c) => c.id === a.campaign_id) ? `c:${a.campaign_id}` : null
}

/** extra: campañas puestas en el mapa que todavía no tienen línea */
export function ivrGraph(cfg, campaigns, extra = []) {
  const menus = cfg.menus
  const nodes = new Map()
  const edges = []
  const issues = []
  const bad = (node, text) => {
    issues.push({ node, text })
    nodes.get(node).bad ??= text
  }

  // Qué tan lejos queda cada menú de la entrada; sin número = nadie llega
  const depth = new Map([[menus[0].id, 1]])
  for (const queue = [menus[0]]; queue.length; ) {
    const m = queue.shift()
    for (const { action: a } of m.options) {
      const next = a.type === 'menu' && !depth.has(a.menu_id) && menus.find((x) => x.id === a.menu_id)
      if (!next) continue
      depth.set(next.id, depth.get(m.id) + 1)
      queue.push(next)
    }
  }
  const last = Math.max(...depth.values()) + 1

  const leaf = (id, action) => {
    if (nodes.has(id)) return
    if (id.startsWith('c:')) {
      const c = campaigns.find((x) => `c:${x.id}` === id)
      nodes.set(id, { id, kind: 'campaign', title: c.name, campaign: c, col: last, exits: [] })
      if (c.status !== 'active') bad(id, `La campaña «${c.name}» no está activa: no contesta llamadas.`)
    } else {
      nodes.set(id, { id, kind: 'message', title: action.text || 'Sin texto', col: last, exits: [] })
      if (!action.text) bad(id, 'Hay un mensaje sin texto.')
    }
  }
  const link = (from, row, action, own, label) => {
    const to = target(action, own, menus, campaigns)
    const exit = nodes.get(from).exits[row]
    if (!to) {
      exit.bad = true
      return bad(from, `${label}: falta elegir a dónde va.`)
    }
    if (!to.startsWith('m:')) leaf(to, action)
    edges.push({ id: `${from}|${row}`, from, row, to })
  }

  const main = menus[0]
  nodes.set('in', { id: 'in', kind: 'in', title: 'Entra la llamada', col: 0, exits: [{ label: 'Saludo y menú', fixed: true }, { label: 'Si no marca nada' }] })
  for (const m of menus) nodes.set(`m:${m.id}`, { id: `m:${m.id}`, kind: 'menu', title: m === main ? 'Menú principal' : m.name, col: depth.get(m.id) ?? 1, exits: m.options.map((o) => ({ digit: o.digit, label: o.label })) })
  edges.push({ id: 'in|0', from: 'in', row: 0, to: `m:${main.id}` })
  // Primero los menús por cercanía, para que sus destinos queden en el mismo orden y las líneas se crucen poco
  for (const m of [...menus].sort((a, b) => (depth.get(a.id) ?? 99) - (depth.get(b.id) ?? 99))) {
    const id = `m:${m.id}`
    const name = nodes.get(id).title
    if (!depth.has(m.id)) bad(id, `A «${name}» no llega ninguna tecla.`)
    if (!m.prompt.text && !m.prompt.audio_url) bad(id, `A «${name}» le falta el texto o el audio con las opciones.`)
    if (!m.options.length) bad(id, `«${name}» no tiene teclas.`)
    m.options.forEach((o, i) => {
      if (m.options.findIndex((x) => x.digit === o.digit) < i) {
        nodes.get(id).exits[i].bad = true
        bad(id, `En «${name}», la tecla ${o.digit} está repetida.`)
      }
      if (!o.label.trim()) {
        nodes.get(id).exits[i].bad = true
        bad(id, `En «${name}», la tecla ${o.digit} no tiene nombre.`)
      }
      link(id, i, o.action, `t:${m.id}:${i}`, `«${name}», tecla ${o.digit}`)
    })
  }
  link('in', 1, cfg.on_fail, 't:fail', 'Si no marca nada')
  for (const id of extra) if (campaigns.some((c) => c.id === id)) leaf(`c:${id}`)

  // Acomodo por columnas: entrada → menús → destinos
  const bottom = []
  for (const n of nodes.values()) {
    n.h = HEAD + TITLE + n.exits.length * ROW + FOOT
    n.x = PAD + n.col * (W + GAP)
    n.y = bottom[n.col] ?? PAD
    bottom[n.col] = n.y + n.h + VGAP
  }
  let floor = Math.max(...bottom.filter(Boolean))
  const lanes = []
  for (const e of edges) {
    const a = nodes.get(e.from)
    const b = nodes.get(e.to)
    const p = exitPoint(a, e.row)
    const q = { x: b.x, y: b.y + HEAD / 2 }
    e.back = b.x <= a.x
    // Una línea que se salta columnas pasa por un hueco, no por detrás de las cajas de en medio
    const mid = [...nodes.values()].filter((n) => n.col > a.col && n.col < b.col)
    if (e.back || !mid.length) {
      e.d = path(p, q, Math.max(a.y + a.h, b.y + b.h) + VGAP / 2)
      continue
    }
    const free = (y) => mid.every((n) => y < n.y - 5 || y > n.y + n.h + 5) && lanes.every((l) => Math.abs(l - y) >= 5)
    const spots = [p.y, q.y, ...mid.flatMap((n) => [0, 1, 2, 3, 4, 5, 6, 7].map((k) => n.y + n.h + 6 + k * 6))].filter(free)
    const y = spots.length ? spots.reduce((best, s) => (Math.abs(s - q.y) < Math.abs(best - q.y) ? s : best)) : Math.max(floor, ...lanes) + 6
    lanes.push(y)
    const x1 = PAD + (a.col + 1) * (W + GAP) - 4
    const x2 = b.x - GAP + 4
    e.d = `${path(p, { x: x1, y }, null, 20)} H${x2} ${path({ x: x2, y }, q, null, 20).replace(/^M\S+ /, '')}`
  }
  floor = Math.max(floor, ...lanes)
  return { nodes: [...nodes.values()], edges, issues, width: PAD * 2 + (last + 1) * (W + GAP) - GAP, height: floor + PAD }
}

export const exitPoint = (n, row) => ({ x: n.x + W, y: n.y + HEAD + TITLE + row * ROW + ROW / 2 })

/** Línea entre dos puntos; si regresa a un menú anterior, da la vuelta por debajo de las cajas */
export function path(a, b, under, bend = 32) {
  if (under != null && b.x <= a.x) return `M${a.x},${a.y} h16 V${under} H${b.x - 16} V${b.y} H${b.x}`
  const dx = Math.max(bend, Math.abs(b.x - a.x) / 2)
  return `M${a.x},${a.y} C${a.x + dx},${a.y} ${b.x - dx},${b.y} ${b.x},${b.y}`
}

/** Líneas que recorrió la prueba al marcar una tecla. r = respuesta de la prueba; menuId = menú donde estaba */
export function stepEdge(cfg, menuId, digit, r) {
  if ((r.call.ivr_path || '').includes('Sin opción válida')) return 'in|1'
  const m = cfg.menus.find((x) => x.id === menuId)
  const i = m ? m.options.findIndex((o) => o.digit === digit) : -1
  if (i < 0) return null
  const a = m.options[i].action
  // Sigue en el menú: la campaña no estaba disponible y se repitió
  if (r.call.status === 'ivr' && a.type !== 'menu') return null
  return `m:${m.id}|${i}`
}
