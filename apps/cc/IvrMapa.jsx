/*
  Vista de mapa del IVR: cada menú y cada paso es una caja, y cada tecla o salida una línea a su destino. Se arrastra el punto
  a otra caja para cambiarle el destino; con un clic se edita la caja. En rojo, lo que falta. Las cajas se acomodan
  solas (ivr-graph.js). Sin arrastrar (teclado, celular) el destino se elige en el panel de la caja.
*/
import { useEffect, useRef, useState } from 'preact/hooks'
import { toast } from '../shared/toast.jsx'
import { Icon } from '../portal/sections/icons.jsx'
import { AddStep, STEP_KIND } from './IvrPasos.jsx'
import { ROW, TITLE, W, exitPoint, ivrGraph, path } from './ivr-graph.js'

const KIND = { in: ['phone', 'Entrada'], menu: ['list', 'Menú'], campaign: ['users', 'Campaña'], message: ['chat', 'Mensaje y colgar'], mailbox: ['inbox', 'Buzón de voz'], ...Object.fromEntries(Object.entries(STEP_KIND).map(([k, v]) => [k, [v.icon, v.label]])) }

export function IvrMap({ cfg, campaigns, connections, ro, trail, setAction, addMenu, addStep, renderPanel, tester }) {
  const [sel, setSel] = useState(null)
  const [extra, setExtra] = useState([])
  const [drag, setDrag] = useState(null)
  const [room, setRoom] = useState(0)
  const area = useRef(null)
  const canvas = useRef(null)
  const g = ivrGraph(cfg, campaigns, connections, extra)
  // Se encoge un poco para que quepa completo; más chico ya no se leería, y entonces se recorre
  const scale = room ? Math.min(1, Math.max(0.8, room / g.width)) : 1
  useEffect(() => {
    const o = new ResizeObserver(() => setRoom(canvas.current.clientWidth))
    o.observe(canvas.current)
    return () => o.disconnect()
  }, [])
  const byId = Object.fromEntries(g.nodes.map((n) => [n.id, n]))
  const node = byId[sel]
  const lit = new Set(trail.flatMap((id) => g.edges.filter((e) => e.id === id).flatMap((e) => [e.id, e.from, e.to])))
  const loose = campaigns.filter((c) => !byId[`c:${c.id}`])
  const boxes = campaigns.filter((c) => !byId[`v:${c.id}`])

  const at = (e) => {
    const r = area.current.getBoundingClientRect()
    const k = r.width / area.current.offsetWidth || 1 // mapa encogido, o página con letra grande (zoom)
    return { x: (e.clientX - r.left) / k, y: (e.clientY - r.top) / k }
  }
  const over = (e) => document.elementFromPoint(e.clientX, e.clientY)?.closest('[data-node]')?.dataset.node ?? null
  useEffect(() => {
    if (!drag) return
    const cancel = (e) => e.key === 'Escape' && setDrag(null)
    document.addEventListener('keydown', cancel)
    return () => document.removeEventListener('keydown', cancel)
  }, [Boolean(drag)])
  const move = (e) => {
    if (!drag) return
    // Cerca de la orilla, el mapa se recorre solo
    const box = canvas.current
    const b = box.getBoundingClientRect()
    box.scrollLeft += e.clientX > b.right - 36 ? 14 : e.clientX < b.left + 36 ? -14 : 0
    box.scrollTop += e.clientY > b.bottom - 36 ? 14 : e.clientY < b.top + 36 ? -14 : 0
    setDrag({ ...drag, p: at(e), to: over(e) })
  }
  const drop = (e) => {
    if (!drag) return
    const to = byId[over(e)]
    const { from, row } = drag
    setDrag(null)
    setSel(from)
    if (!to || to.kind === 'in' || to.id === from) return
    if (from === 'in' && to.kind === 'menu') return toast('Si no marca nada, elige una campaña o un mensaje: con un menú se quedaría dando vueltas.', true)
    if (to.kind === 'message') {
      if (!g.edges.some((x) => x.from === from && x.row === row && x.to === to.id)) setAction(from, row, { type: 'message', text: to.title === 'Sin texto' ? '' : to.title })
      return
    }
    const id = to.id.slice(2)
    setAction(from, row, to.kind === 'menu' ? { type: 'menu', menu_id: id } : to.kind in STEP_KIND ? { type: 'step', step_id: id } : { type: to.kind, campaign_id: id })
  }

  return (
    <>
      {!ro && (
        <div class="cc-im-bar">
          {cfg.menus.length < 20 && <button type="button" class="b b-outline b-sm" onClick={() => setSel(`m:${addMenu()}`)}><Icon name="plus" size={14} /> Submenú</button>}
          {cfg.steps.length < 37 && <AddStep onAdd={(kind) => setSel(addStep(kind))} />}
          {loose.length + boxes.length > 0 && (
            <select value="" aria-label="Poner una campaña o su buzón en el mapa" onChange={(e) => { if (e.target.value) { setExtra([...extra, e.target.value]); setSel(e.target.value) } }}>
              <option value="">+ Campaña o buzón</option>
              {loose.map((c) => <option key={c.id} value={`c:${c.id}`}>{c.name}{c.status === 'active' ? '' : ' (no activa)'}</option>)}
              {boxes.map((c) => <option key={c.id} value={`v:${c.id}`}>Buzón de {c.name}</option>)}
            </select>
          )}
          <span class="small muted">Arrastra el punto de una tecla o salida a otra caja para cambiar a dónde va.</span>
        </div>
      )}
      {g.issues.length > 0 && (
        <ul class="cc-im-issues" aria-label="Por arreglar">
          {g.issues.map((x, i) => <li key={i}><button type="button" class="link link-danger small" onClick={() => setSel(x.node)}>{x.text}</button></li>)}
        </ul>
      )}
      <div class="cc-im">
        <div ref={canvas} class="card cc-flow-canvas cc-im-canvas">
          <div style={`width:${g.width * scale}px;height:${g.height * scale}px;overflow:hidden`}>
            <div ref={area} class={'cc-flow-area' + (drag ? ' dragging' : '')} style={`width:${g.width}px;height:${g.height}px;transform:scale(${scale});transform-origin:0 0`} onPointerMove={move} onPointerUp={drop} onPointerCancel={() => setDrag(null)}>
              <svg class="cc-flow-edges" width={g.width} height={g.height} aria-hidden="true">
                <defs><marker id="cc-im-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerUnits="userSpaceOnUse" markerWidth="11" markerHeight="11" orient="auto"><path d="M0,0 L10,5 L0,10 z" class="cc-flow-arrow" /></marker></defs>
                {g.edges.map((e) => (
                  <path key={e.id} d={e.d} data-edge={e.id} marker-end="url(#cc-im-arrow)" class={'cc-flow-edge' + (e.back ? ' back' : '') + (lit.has(e.id) ? ' lit' : '') + (sel === e.from || sel === e.to ? ' near' : '') + (drag && drag.from === e.from && drag.row === e.row ? ' moving' : '')} />
                ))}
                {drag && <path d={path(exitPoint(byId[drag.from], drag.row), drag.p)} class="cc-flow-edge near" />}
              </svg>
              {g.nodes.map((n) => (
                <div
                  key={n.id} data-node={n.id} role="button" tabIndex={0} aria-pressed={sel === n.id} aria-label={`${KIND[n.kind][1]}: ${n.title}${n.bad ? `. ${n.bad}` : ''}`} title={n.bad}
                  class={`cc-node cc-im-node cc-im-${n.kind}` + (sel === n.id ? ' on' : '') + (n.bad ? ' bad' : '') + (lit.has(n.id) ? ' lit' : '') + (drag?.to === n.id && n.kind !== 'in' ? ' drop' : '')}
                  style={`left:${n.x}px;top:${n.y}px;width:${W}px;height:${n.h}px`}
                  onClick={() => setSel(n.id)}
                  onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); setSel(n.id) } }}
                >
                  <div class="cc-node-head"><Icon name={KIND[n.kind][0]} size={12} /> {KIND[n.kind][1]}{n.bad && <span class="cc-im-warn" aria-hidden="true">!</span>}</div>
                  <div class="cc-node-title" style={`height:${TITLE}px`}>{n.title}</div>
                  {n.exits.map((x, i) => (
                    <div key={i} class={'cc-im-exit' + (x.bad ? ' bad' : '')} style={`height:${ROW}px`}>
                      {x.digit && <kbd>{x.digit}</kbd>}<span>{x.label}</span>
                      {!ro && !x.fixed && (
                        <i class="cc-im-dot" title="Arrastra a otra caja" onPointerDown={(e) => {
                          e.preventDefault()
                          // En pantallas táctiles el dedo queda «pegado» al punto: se suelta para que el mapa siga el arrastre
                          e.currentTarget.releasePointerCapture?.(e.pointerId)
                          area.current.setPointerCapture(e.pointerId)
                          setDrag({ from: n.id, row: i, p: at(e), to: null })
                        }} />
                      )}
                    </div>
                  ))}
                </div>
              ))}
            </div>
          </div>
        </div>
        <div class="cc-im-side">
          {node ? renderPanel(node, () => setSel(null)) : <div class="card"><p class="small muted" style="margin:0">Elige una caja para editarla.</p></div>}
          {tester}
        </div>
      </div>
    </>
  )
}
