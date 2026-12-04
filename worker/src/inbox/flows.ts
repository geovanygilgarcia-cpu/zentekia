/*
  Flujos del Contact Center (v13): menús, preguntas, condiciones y traspasos que atienden ANTES que la IA o
  la cola de personas. Se dibujan en el editor de flujos, se publican con versión y se asignan a un canal
  (agents.config_json.flow_id). Funcionan igual con o sin IA.

  Nodos:
    message    manda un texto y sigue
    menu       manda opciones numeradas y espera la respuesta (número o texto de la opción)
    question   pregunta un dato, lo valida (texto, correo, teléfono, número) y lo guarda en una variable
    condition  decide por el modo de la campaña (¿con IA?), el horario o una variable
    template   plantilla de WhatsApp (en chat web se manda su texto de vista previa)
    ai         pasa al agente de IA (si la IA no está disponible, sigue por «fallback»: por defecto, cola humana)
    human      pasa a la cola de personas (opcionalmente a una cola concreta)
    wait       espera el siguiente mensaje del cliente y lo guarda (opcional) en una variable
    end        manda un texto de despedida y cierra la conversación
  Regla: un nodo sin salida termina en la cola humana; un nodo de IA siempre tiene salida alternativa a personas.

  El motor es puro (stepFlow): recibe la definición, el estado y el mensaje, y devuelve qué decir y qué hacer.
  El estado vive en conversations.flow_json.
*/
import { z } from 'zod'

const id = z.string().trim().min(1).max(40)
const next = id.nullable().optional()
export const flowNodeSchema = z.object({
  id,
  type: z.enum(['message', 'menu', 'question', 'condition', 'template', 'ai', 'human', 'wait', 'end']),
  title: z.string().trim().max(80).optional(),
  text: z.string().max(2000).optional(),
  options: z.array(z.object({ label: z.string().trim().min(1).max(80), next })).max(10).optional(),
  var: z.string().trim().max(40).regex(/^[a-z0-9_]*$/).optional(),
  validate: z.enum(['text', 'email', 'phone', 'number']).optional(),
  cond: z
    .object({
      source: z.enum(['ai_mode', 'hours', 'var']),
      var: z.string().max(40).optional(),
      op: z.enum(['eq', 'neq', 'contains', 'filled', 'empty']).optional(),
      value: z.string().max(200).optional(),
    })
    .optional(),
  yes: next,
  no: next,
  queue_id: z.string().max(64).nullable().optional(),
  template: z.object({ name: z.string().max(512), language: z.string().max(15), params: z.array(z.string().max(200)).max(20) }).optional(),
  fallback: next,
  next,
  x: z.number().optional(),
  y: z.number().optional(),
})
export const flowSchema = z.object({ start: id, nodes: z.array(flowNodeSchema).min(1).max(80) })
export type FlowNode = z.infer<typeof flowNodeSchema>
export type FlowDef = z.infer<typeof flowSchema>

export interface FlowState {
  fid: string
  v: number
  /** Nodo que espera respuesta (menu · question · wait); null = terminado */
  node: string | null
  vars: Record<string, string>
  retries: number
  done: boolean
}

export interface FlowContext {
  /** ¿La campaña atiende con IA en este canal? */
  aiMode: boolean
  /** ¿Está en horario? */
  open: boolean
  /** ¿Es WhatsApp? (los nodos de plantilla se mandan como plantilla real) */
  whatsapp: boolean
}

export type FlowAction = 'wait' | 'ai' | 'human' | 'end'

export interface FlowOutcome {
  messages: string[]
  templates: Array<{ name: string; language: string; params: string[]; preview: string }>
  action: FlowAction
  queue_id: string | null
  state: FlowState
}

const MAX_STEPS = 40
const MAX_RETRIES = 2

const norm = (s: string) =>
  s
    .toLowerCase()
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/\s+/g, ' ')
    .trim()

/** {{variable}} → valor capturado */
export const fill = (text: string, vars: Record<string, string>) => text.replace(/\{\{\s*([a-z0-9_]+)\s*\}\}/gi, (_m, k: string) => vars[k.toLowerCase()] ?? '')

export const menuText = (n: FlowNode, vars: Record<string, string>) => [fill(n.text || '¿En qué te ayudamos?', vars), ...(n.options ?? []).map((o, i) => `${i + 1}. ${o.label}`)].join('\n')

function valid(kind: FlowNode['validate'], v: string): string | null {
  const s = v.trim()
  if (!s) return null
  switch (kind) {
    case 'email':
      return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(s) ? s.toLowerCase() : null
    case 'phone': {
      const d = s.replace(/\D/g, '')
      return d.length >= 8 && d.length <= 15 ? d : null
    }
    case 'number': {
      const n = Number(s.replace(/[,$\s]/g, ''))
      return Number.isFinite(n) ? String(n) : null
    }
    default:
      return s.slice(0, 500)
  }
}

function evalCond(n: FlowNode, ctx: FlowContext, vars: Record<string, string>): boolean {
  const c = n.cond
  if (!c) return false
  if (c.source === 'ai_mode') return ctx.aiMode
  if (c.source === 'hours') return ctx.open
  const v = norm(vars[c.var ?? ''] ?? '')
  const want = norm(c.value ?? '')
  switch (c.op ?? 'eq') {
    case 'eq':
      return v === want
    case 'neq':
      return v !== want
    case 'contains':
      return Boolean(want) && v.includes(want)
    case 'filled':
      return Boolean(v)
    case 'empty':
      return !v
  }
  return false
}

/** Errores de estructura que impiden publicar (salidas a nodos que no existen, inicio inválido…) */
export function checkFlow(f: FlowDef): string | null {
  const ids = new Set<string>()
  for (const n of f.nodes) {
    if (ids.has(n.id)) return `El nodo «${n.id}» está repetido.`
    ids.add(n.id)
  }
  if (!ids.has(f.start)) return 'El nodo de inicio no existe.'
  const ref = (t: string | null | undefined, n: FlowNode) => (t && !ids.has(t) ? `«${n.title || n.id}» apunta a un nodo que no existe.` : null)
  for (const n of f.nodes) {
    for (const t of [n.next, n.yes, n.no, n.fallback, ...(n.options ?? []).map((o) => o.next)]) {
      const e = ref(t, n)
      if (e) return e
    }
    if (n.type === 'menu' && !(n.options ?? []).length) return `El menú «${n.title || n.id}» no tiene opciones.`
    if (n.type === 'question' && !n.var) return `La pregunta «${n.title || n.id}» necesita una variable donde guardar la respuesta.`
    if (n.type === 'condition' && !n.cond) return `La condición «${n.title || n.id}» no tiene qué evaluar.`
    if (n.type === 'template' && !n.template?.name) return `El nodo de plantilla «${n.title || n.id}» no tiene plantilla.`
  }
  return null
}

/**
 * Avanza el flujo. state null = la conversación empieza (el primer mensaje del cliente solo lo dispara).
 * Termina cuando un nodo espera respuesta o cuando el flujo pasa a la IA, a personas o cierra.
 */
export function stepFlow(fid: string, version: number, f: FlowDef, state: FlowState | null, input: string | null, ctx: FlowContext): FlowOutcome {
  const byId = new Map(f.nodes.map((n) => [n.id, n]))
  const st: FlowState = state ? { ...state, vars: { ...state.vars } } : { fid, v: version, node: null, vars: {}, retries: 0, done: false }
  const out: FlowOutcome = { messages: [], templates: [], action: 'human', queue_id: null, state: st }
  const finish = (action: FlowAction, queueId: string | null = null): FlowOutcome => {
    st.node = null
    st.done = true
    out.action = action
    out.queue_id = queueId
    return out
  }

  let cur: string | null | undefined
  if (!state) cur = f.start
  else {
    // Hay un nodo esperando la respuesta del cliente
    const n = st.node ? byId.get(st.node) : null
    if (!n || st.done) return finish('human')
    const text = (input ?? '').trim()
    if (n.type === 'menu') {
      const opts = n.options ?? []
      const t = norm(text)
      const num = Number(t)
      let pick = Number.isInteger(num) && num >= 1 && num <= opts.length ? opts[num - 1] : opts.find((o) => norm(o.label) === t) ?? opts.find((o) => t.length >= 3 && norm(o.label).includes(t))
      if (!pick) {
        if (st.retries >= MAX_RETRIES) return finish('human')
        st.retries++
        out.messages.push(`No entendí tu respuesta. Escribe el número de una opción:\n${menuText(n, st.vars)}`)
        out.action = 'wait'
        return out
      }
      if (n.var) st.vars[n.var] = pick.label
      cur = pick.next
    } else if (n.type === 'question') {
      const v = valid(n.validate, text)
      if (v == null) {
        if (st.retries >= MAX_RETRIES) return finish('human')
        st.retries++
        out.messages.push(`Ese dato no parece válido. ${fill(n.text || 'Escríbelo de nuevo, por favor.', st.vars)}`)
        out.action = 'wait'
        return out
      }
      if (n.var) st.vars[n.var] = v
      cur = n.next
    } else {
      // wait
      if (n.var) st.vars[n.var] = text.slice(0, 500)
      cur = n.next
    }
    st.retries = 0
  }

  for (let i = 0; i < MAX_STEPS; i++) {
    // Sin salida: cola humana
    if (!cur) return finish('human')
    const n = byId.get(cur)
    if (!n) return finish('human')
    switch (n.type) {
      case 'message':
        if (n.text) out.messages.push(fill(n.text, st.vars))
        cur = n.next
        break
      case 'template': {
        const preview = fill(n.text || `Plantilla ${n.template?.name ?? ''}`, st.vars)
        if (ctx.whatsapp && n.template) out.templates.push({ name: n.template.name, language: n.template.language, params: n.template.params.map((p) => fill(p, st.vars)), preview })
        else out.messages.push(preview)
        cur = n.next
        break
      }
      case 'menu':
        out.messages.push(menuText(n, st.vars))
        st.node = n.id
        out.action = 'wait'
        return out
      case 'question':
        out.messages.push(fill(n.text || 'Escribe tu respuesta.', st.vars))
        st.node = n.id
        out.action = 'wait'
        return out
      case 'wait':
        if (n.text) out.messages.push(fill(n.text, st.vars))
        st.node = n.id
        out.action = 'wait'
        return out
      case 'condition':
        cur = evalCond(n, ctx, st.vars) ? n.yes : n.no
        break
      case 'ai':
        if (n.text) out.messages.push(fill(n.text, st.vars))
        if (ctx.aiMode) return finish('ai')
        // IA no disponible: la salida alternativa (por defecto, personas)
        cur = n.fallback
        if (!cur) return finish('human')
        break
      case 'human':
        if (n.text) out.messages.push(fill(n.text, st.vars))
        return finish('human', n.queue_id ?? null)
      case 'end':
        if (n.text) out.messages.push(fill(n.text, st.vars))
        return finish('end')
    }
  }
  // Un ciclo sin preguntas: no se queda dando vueltas
  return finish('human')
}

/** Flujo de ejemplo del mockup («Bienvenida ventas»): menú, pregunta con validación y condición de IA */
export function sampleFlow(): FlowDef {
  return {
    start: 'menu',
    nodes: [
      { id: 'menu', type: 'menu', title: 'Menú', text: '¡Hola! ¿En qué te ayudamos?', options: [{ label: 'Ventas', next: 'correo' }, { label: 'Soporte', next: 'soporte' }, { label: 'Hablar con una persona', next: 'humano' }], var: 'motivo', x: 40, y: 40 },
      { id: 'correo', type: 'question', title: 'Correo', text: '¿Cuál es tu correo?', var: 'correo', validate: 'email', next: 'cond', x: 300, y: 40 },
      { id: 'cond', type: 'condition', title: '¿Campaña con IA?', cond: { source: 'ai_mode' }, yes: 'ia', no: 'humano', x: 560, y: 40 },
      { id: 'ia', type: 'ai', title: 'Agente IA ventas', text: 'Te atiende nuestro asistente.', fallback: 'humano', x: 820, y: 0 },
      { id: 'soporte', type: 'message', title: 'Soporte', text: 'Te paso con el equipo de soporte.', next: 'humano', x: 300, y: 200 },
      { id: 'humano', type: 'human', title: 'Cola humana', text: 'En un momento te atiende una persona.', queue_id: null, x: 820, y: 160 },
    ],
  }
}
