/*
  Campañas del Contact Center (v13).

  Una campaña agrupa canales (chat web y WhatsApp de un Contact Center), equipo, horario, metas, el árbol de
  tipificaciones, el formulario que llena el agente, el marcador y el MODO DE ATENCIÓN por canal:
    human     Sin IA: todo entra a la cola de personas
    ai_first  IA primero: contesta la IA y pasa a una persona cuando el cliente lo pide (o por máximo de turnos)
    copilot   Copiloto: atiende una persona; la IA sugiere respuesta, resumen y tipificación
    ai_only   Solo IA: no hay traspaso a personas (salvo que la IA falle)
  Regla de seguridad: si la IA falla o no está configurada, la conversación sigue por la cola humana.

  Un canal solo puede estar en UNA campaña activa. Las conversaciones toman la campaña de su canal al entrar a la
  bandeja (conversations.campaign_id) y de ahí salen las colas, el horario, la tipificación y los reportes.
*/
import { RECOMMENDED_CODES } from './sip-codes'
import { z } from 'zod'
import type { Env } from '../env'
import { parseJson, type AgentConfig, type AgentRow, type ContactCenterRow, type TenantRow } from '../db/types'
import { ChannelRepo } from '../db/channel-repo'
import { CcOpsRepo, type CampaignRow } from '../db/cc-ops-repo'
import { ContactCenterRepo } from '../db/cc-repo'
import { productsOf } from './products'
import { localToUtc } from './tz'
import { checkRules, formValues, isMark, visibleFields } from './form-rules'
import type { NumberRow } from '../db/numbers-repo'
import { propValue, type PersonRow, type PropDef } from '../db/people-repo'

export const MODES = ['human', 'ai_first', 'copilot', 'ai_only'] as const
export type Mode = (typeof MODES)[number]
export const AI_MODES: Mode[] = ['ai_first', 'ai_only']
export type ChannelKind = 'web' | 'whatsapp' | 'voice' | 'email'

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'usa HH:MM')
const code = z.string().trim().min(1).max(60).regex(/^[a-z0-9_]+$/, 'usa minúsculas, números y guion bajo')

const dispositionLeaf = z.object({ code, label: z.string().trim().min(1).max(80) })
const disposition = z.object({
  code,
  label: z.string().trim().min(1).max(80),
  outcome: z.enum(['effective', 'no_contact', 'callback', 'other']).default('other'),
  children: z.array(dispositionLeaf).max(30).default([]),
})
const formField = z.object({
  key: z.string().trim().min(1).max(40).regex(/^[a-z0-9_]+$/, 'usa minúsculas, números y guion bajo'),
  label: z.string().trim().min(1).max(80),
  /** tab y section acomodan los campos que siguen: no se llenan */
  type: z.enum(['text', 'number', 'date', 'list', 'textarea', 'phone', 'email', 'tab', 'section']),
  /** Ancho en pantallas grandes (null = el de siempre para su tipo) */
  width: z.enum(['full', 'half', 'third']).nullable().default(null),
  required: z.boolean().default(false),
  options: z.array(z.string().trim().min(1).max(80)).max(5000).default([]),
  /** Dato del contacto con el que se llena: phone, name, email o una propiedad personalizada */
  prop: z.string().max(40).nullable().default(null),
  /** Al guardar, lo que escriba el asesor actualiza ese dato del contacto (el teléfono nunca cambia) */
  sync: z.boolean().default(true),
  /** Campos dependientes: lib/form-rules.ts */
  show_if: z
    .object({ field: z.string().max(40), op: z.enum(['is', 'not', 'filled']).default('is'), values: z.array(z.string().trim().min(1).max(80)).max(50).default([]) })
    .nullable()
    .default(null),
  options_by: z
    .object({ field: z.string().max(40), map: z.record(z.string().max(500), z.array(z.string().trim().min(1).max(80)).max(1000)), strict: z.boolean().default(false) })
    .nullable()
    .default(null),
})

const retryRule = (retry: boolean) => z.object({ retry: z.boolean().default(retry), gap_min: z.number().int().min(0).max(43_200).nullable().default(null) }).prefault({})

export const campaignConfigSchema = z.object({
  /** Para quién es o qué se atiende; solo la ve el equipo */
  description: z.string().trim().max(300).default(''),
  channel_ids: z.array(z.string().max(64)).max(20).default([]),
  voice: z.boolean().default(false),
  email: z.boolean().default(false),
  queue_id: z.string().max(64).nullable().default(null),
  user_ids: z.array(z.string().max(64)).max(500).default([]),
  skills: z.array(z.string().trim().min(1).max(40)).max(20).default([]),
  schedule: z
    .object({
      tz: z.string().max(60).default('America/Mexico_City'),
      days: z.array(z.object({ d: z.number().int().min(0).max(6), from: hhmm, to: hhmm })).max(14).default([]),
      off_hours: z.enum(['queue', 'message', 'close']).default('message'),
      off_message: z.string().trim().max(500).default('Estamos fuera de horario. Te responderemos en cuanto abramos.'),
    })
    .prefault({}),
  goals: z
    .object({
      sl_pct: z.number().min(1).max(100).default(80),
      sl_sec: z.number().int().min(5).max(3600).default(20),
      contact_rate: z.number().min(0).max(100).default(35),
      aht_sec: z.number().int().min(0).max(36_000).default(0),
    })
    .prefault({}),
  dispositions: z.array(disposition).max(40).default([]),
  require_disposition: z.boolean().default(true),
  /** Copia del formulario elegido en form_id: se cambia en Formularios (routes/cc-forms.ts), no aquí */
  form: z.array(formField).max(80).default([]),
  wrap_sec: z.number().int().min(0).max(1800).default(0),
  /** Mismo teléfono dentro de la ventana = duplicado (0 = siempre), al cargar listas, crear a mano o por API */
  dedup: z
    .object({
      window: z.number().int().min(0).max(100_000).default(30),
      unit: z.enum(['minutes', 'hours', 'days']).default('days'),
      /** skip = se omite · update = actualiza sus datos · retry = además vuelve a la lista con intentos nuevos */
      action: z.enum(['skip', 'update', 'retry']).default('update'),
    })
    .prefault({}),
  /** Llamadas agendadas: avisar al asesor (él marca) o marcar solas a la hora */
  agenda: z.object({ action: z.enum(['notify', 'dial']).default('notify') }).prefault({}),
  /** Entrantes que nadie contesta (v25): quien llama deja un mensaje o pide que le devuelvan la llamada; queda en la Agenda */
  mailbox: z
    .object({
      /** Al estar fuera de horario */
      closed: z.boolean().default(false),
      /** Sin nadie conectado, o cuando se cumple la espera máxima */
      busy: z.boolean().default(false),
      mode: z.enum(['both', 'voicemail', 'callback']).default('both'),
      /** Vacío = el texto de cada modo */
      text: z.string().trim().max(500).default(''),
      max_sec: z.number().int().min(10).max(300).default(120),
    })
    .prefault({}),
  /** WhatsApp por llamada perdida: plantilla aprobada por Meta. Uno por número al día */
  missed_wa: z
    .object({ enabled: z.boolean().default(false), channel_id: z.string().max(64).default(''), name: z.string().max(512).default(''), language: z.string().max(15).default('es_MX'), params: z.array(z.string().max(60)).max(20).default([]) })
    .prefault({}),
  modes: z
    .object({
      web: z.enum(MODES).default('human'),
      whatsapp: z.enum(MODES).default('human'),
      voice: z.enum(MODES).default('human'),
      email: z.enum(MODES).default('human'),
    })
    .prefault({}),
  ai: z
    .object({
      agent_label: z.string().trim().max(80).default(''),
      max_turns: z.number().int().min(0).max(50).default(6),
    })
    .prefault({}),
  dialer: z
    .object({
      mode: z.enum(['preview', 'progressive', 'predictive', 'auto', 'inbound']).default('progressive'),
      channel: z.enum(['phone', 'whatsapp']).default('phone'),
      abandon_target: z.number().min(0).max(100).default(3),
      retries: z.number().int().min(1).max(20).default(4),
      retry_gap_min: z.number().int().min(0).max(10_080).default(120),
      /* Telefonía (v15): predictivo y automático */
      /** Tope de llamadas por asesor libre en predictivo */
      max_ratio: z.number().min(1).max(5).default(2.5),
      /** Segundos que timbra antes de darla por «no contesta» */
      ring_sec: z.number().int().min(10).max(60).default(25),
      /** Detección de buzón de voz (AMD) */
      amd: z.boolean().default(true),
      machine_action: z.enum(['hangup', 'message']).default('hangup'),
      machine_message: z.string().trim().max(500).default(''),
      /** Segundos que espera una persona que contestó antes de contar como abandono */
      abandon_wait_sec: z.number().int().min(0).max(10).default(2),
      abandon_message: z.string().trim().max(500).default('Gracias por contestar. En este momento nuestros asesores están ocupados; le volveremos a llamar en breve.'),
      /** Hasta v22: un solo número de salida. Ahora out_numbers */
      caller_id: z.string().trim().max(20).regex(/^(\+\d{8,15})?$/, 'usa formato +52…').default(''),
      /** Números con los que sale la campaña (del inventario del Contact Center); vacío = el de la cuenta de telefonía */
      out_numbers: z.array(z.string().trim().regex(/^\+\d{8,15}$/, 'usa formato +52…')).max(50).default([]),
      /** rotate = uno por llamada, en orden · priority = siempre el primero que esté disponible */
      out_pick: z.enum(['rotate', 'priority']).default('rotate'),
      /** Volver a llamar (o llamar a un número suelto) desde la ficha o el marcador */
      redial: z.object({ enabled: z.boolean().default(false), number: z.string().trim().regex(/^(\+\d{8,15})?$/, 'usa formato +52…').default('') }).prefault({}),
      /** Reintento según cómo terminó la llamada; gap_min vacío = retry_gap_min */
      retry_rules: z
        .object({
          no_answer: retryRule(true),
          busy: retryRule(true),
          machine: retryRule(true),
          failed: retryRule(false),
        })
        .prefault({}),
      /** Excepciones por código SIP (lib/sip-codes.ts): mandan sobre retry_rules. Sin entrada, vale la regla del resultado */
      retry_codes: z.record(z.string().regex(/^[456]\d\d$/, 'no es un código SIP de falla'), z.object({ retry: z.boolean(), gap_min: z.number().int().min(0).max(43_200).nullable().default(null) })).default({}),
      record: z.boolean().default(false),
      /** Horario permitido para llamar (además del horario de la campaña), en la zona de la campaña */
      legal_hours: z
        .object({
          enabled: z.boolean().default(true),
          weekdays: z.object({ from: hhmm, to: hhmm }).default({ from: '09:00', to: '21:00' }),
          weekend: z.object({ from: hhmm, to: hhmm }).default({ from: '09:00', to: '18:00' }),
        })
        .prefault({}),
      /** Máximo de intentos al mismo contacto en un día */
      daily_max: z.number().int().min(1).max(10).default(3),
      /** Modo automático: líneas simultáneas y mensaje que escucha quien contesta */
      auto_lines: z.number().int().min(1).max(100).default(5),
      auto_message: z.string().trim().max(1000).default(''),
      /** Tipificación automática por resultado (código del árbol; vacío = la del sistema) */
      auto_codes: z
        .object({
          no_answer: z.string().max(130).default(''),
          busy: z.string().max(130).default(''),
          machine: z.string().max(130).default(''),
          failed: z.string().max(130).default(''),
          abandoned: z.string().max(130).default(''),
          delivered: z.string().max(130).default(''),
        })
        .prefault({}),
      template: z
        .object({ channel_id: z.string().max(64).default(''), name: z.string().max(512).default(''), language: z.string().max(15).default('es_MX'), params: z.array(z.string().max(60)).max(20).default([]) })
        .nullable()
        .default(null),
    })
    .prefault({}),
})
export type CampaignConfig = z.infer<typeof campaignConfigSchema>

/** Configuración con valores por defecto (también para campañas guardadas con versiones anteriores) */
export function campaignConfig(row: Pick<CampaignRow, 'config_json'> | null | undefined): CampaignConfig {
  const raw = parseJson<unknown>(row?.config_json, {})
  const r = campaignConfigSchema.safeParse(raw)
  return r.success ? r.data : campaignConfigSchema.parse({})
}

/** Campos de un formulario compartido, con valores por defecto (también los guardados con versiones anteriores) */
export function formFields(row: { form_json: string }): CampaignConfig['form'] {
  const r = campaignConfigSchema.shape.form.safeParse(parseJson<unknown>(row.form_json, []))
  return r.success ? r.data : []
}

/** Plantilla de campaña nueva: horario de oficina y un árbol de tipificaciones de ejemplo */
/** Problema del horario (null = está bien) */
export function scheduleProblem(schedule: Pick<CampaignConfig['schedule'], 'tz' | 'days'>): string | null {
  for (const d of schedule.days) if (d.from >= d.to) return 'En el horario, la hora de inicio debe ser antes de la de fin.'
  try {
    new Intl.DateTimeFormat('es-MX', { timeZone: schedule.tz }).format(0)
  } catch {
    return 'La zona horaria no es válida.'
  }
  return null
}

export function defaultCampaignConfig(): CampaignConfig {
  return campaignConfigSchema.parse({
    dialer: { retry_codes: RECOMMENDED_CODES },
    schedule: { tz: 'America/Mexico_City', days: [1, 2, 3, 4, 5].map((d) => ({ d, from: '09:00', to: '19:00' })).concat([{ d: 6, from: '09:00', to: '14:00' }]) },
    dispositions: [
      { code: 'contacto_efectivo', label: 'Contacto efectivo', outcome: 'effective', children: [{ code: 'resuelto', label: 'Resuelto' }, { code: 'venta', label: 'Venta' }] },
      { code: 'no_contacto', label: 'No contacto', outcome: 'no_contact', children: [{ code: 'no_contesta', label: 'No contesta' }, { code: 'numero_invalido', label: 'Número inválido' }] },
      { code: 'volver_a_llamar', label: 'Volver a llamar', outcome: 'callback', children: [] },
    ],
  })
}

/** La campaña lleva una copia de su formulario y se lee en cada llamada: un catálogo enorme la haría lenta */
const MAX_FORM_CHARS = 200_000

/** Problema de un formulario: campos repetidos, listas vacías, vínculos y reglas rotas (null = está bien) */
export function formProblem(form: CampaignConfig['form'], props: PropDef[]): string | null {
  if (JSON.stringify(form).length > MAX_FORM_CHARS) return 'El formulario pesa demasiado. Acorta las listas en cascada o divídelas en dos formularios.'
  const keys = new Set<string>()
  for (const f of form) {
    if (keys.has(f.key)) return `El campo «${f.key}» está repetido en el formulario.`
    keys.add(f.key)
    if (f.type === 'list' && !f.options.length) return `El campo «${f.label}» es una lista: agrega sus opciones.`
    if (f.prop && !STD_PROPS.includes(f.prop) && !props.some((p) => p.key === f.prop)) return `El campo «${f.label}» está ligado a una propiedad del contacto que ya no existe.`
  }
  return checkRules(form)
}

/** Errores de una configuración que no tienen que ver con la forma (canales de otro Contact Center, IA no contratada…) */
export async function validateCampaign(env: Env, tenant: TenantRow, cc: ContactCenterRow, cfg: CampaignConfig, selfId: string | null, own: { agents: AgentRow[]; props: PropDef[]; numbers: NumberRow[] }): Promise<string | null> {
  const { agents, props, numbers } = own
  const mine = agents.filter((a) => a.cc_id === cc.id)
  for (const id of cfg.channel_ids) if (!mine.some((a) => a.id === id)) return 'Uno de los canales no pertenece a este Contact Center.'
  if (!aiCapable(tenant, cc)) {
    for (const [k, m] of Object.entries(cfg.modes)) if (m !== 'human') return `El modo «${MODE_LABEL[m as Mode]}» (${k}) necesita el módulo de IA. Pide a Zentekia que active la IA en ${cc.name}.`
  }
  const codes = new Set<string>()
  for (const d of cfg.dispositions) {
    for (const c of [d.code, ...d.children.map((x) => `${d.code}/${x.code}`)]) {
      if (codes.has(c)) return `El resultado «${c}» está repetido.`
      codes.add(c)
    }
  }
  const form = formProblem(cfg.form, props)
  if (form) return form
  const canOut = (n: string) => numbers.some((x) => x.number === n && x.can_out)
  const badOut = [...cfg.dialer.out_numbers, cfg.dialer.caller_id].find((n) => n && !canOut(n))
  if (badOut) return `El número ${badOut} no está habilitado para llamadas de salida en este Contact Center.`
  const rd = cfg.dialer.redial
  if (rd.enabled && !rd.number) return 'Para activar el remarcado elige el número con el que se marca.'
  if (rd.enabled && !canOut(rd.number)) return `El número de remarcado ${rd.number} no está habilitado para llamadas de salida.`
  if (cfg.missed_wa.enabled && (!cfg.missed_wa.channel_id || !cfg.missed_wa.name)) return 'Para el WhatsApp por llamada perdida elige el número de WhatsApp y la plantilla.'
  if (cfg.missed_wa.enabled) {
    const ch = await new ChannelRepo(env.DB, tenant.id).get(cfg.missed_wa.channel_id)
    if (!ch || !mine.some((a) => a.id === ch.agent_id)) return 'El número de WhatsApp para llamadas perdidas ya no está conectado a este Contact Center.'
  }
  const sch = scheduleProblem(cfg.schedule)
  if (sch) return sch
  for (const [k, v] of Object.entries(cfg.dialer.auto_codes)) if (v && !findDisposition(cfg, v)) return `El resultado automático «${k}» (${v}) no está en la lista de resultados de la campaña.`
  for (const w of [cfg.dialer.legal_hours.weekdays, cfg.dialer.legal_hours.weekend]) if (w.from >= w.to) return 'En el horario permitido para llamar, la hora de inicio debe ser antes de la de fin.'
  // Un canal solo en una campaña activa
  const active = await new CcOpsRepo(env.DB, tenant.id).activeCampaigns()
  for (const c of active) {
    if (c.id === selfId) continue
    const used = campaignConfig(c).channel_ids.find((id) => cfg.channel_ids.includes(id))
    if (used) return `El canal «${agents.find((a) => a.id === used)?.name ?? used}» ya está en la campaña activa «${c.name}».`
  }
  return null
}

export const MODE_LABEL: Record<Mode, string> = { human: 'Sin IA', ai_first: 'IA primero', copilot: 'Copiloto', ai_only: 'Solo IA' }

/** ¿Este Contact Center puede usar IA? (Contact Center «con IA» o cliente con agentes virtuales) */
export function aiCapable(tenant: Pick<TenantRow, 'products_json'>, cc: Pick<ContactCenterRow, 'ai'> | null): boolean {
  return Boolean(cc?.ai) || productsOf(tenant).va
}

/* ---------- horario ---------- */
const dayIdx: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }
/** Día de la semana (0 = domingo) y hora «HH:MM» en una zona */
export function localClock(tz: string, at = Date.now()): { d: number; now: string } {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date(at))
      .map((x) => [x.type, x.value]),
  )
  return { d: dayIdx[p.weekday ?? ''] ?? -1, now: `${p.hour}:${p.minute}` }
}
/** ¿Está abierta la campaña en este momento? Sin días configurados = siempre abierta. */
export function inSchedule(cfg: { schedule: Pick<CampaignConfig['schedule'], 'tz' | 'days'> }, at = Date.now()): boolean {
  if (!cfg.schedule.days.length) return true
  const { d, now } = localClock(cfg.schedule.tz, at)
  return cfg.schedule.days.some((x) => x.d === d && now >= x.from && now < x.to)
}

/** Desde `at`, cuándo está abierto: ya, o al inicio del siguiente turno */
export function nextOpening(schedule: Pick<CampaignConfig['schedule'], 'tz' | 'days'>, at = Date.now()): number {
  if (inSchedule({ schedule }, at)) return at
  const opens: number[] = []
  for (let i = 0; i < 8; i++) {
    const day = at + i * 86_400_000
    const date = new Intl.DateTimeFormat('en-CA', { timeZone: schedule.tz }).format(day)
    const { d } = localClock(schedule.tz, day)
    for (const x of schedule.days) if (x.d === d) opens.push(localToUtc(`${date}T${x.from}`, schedule.tz) ?? 0)
  }
  const next = opens.filter((t) => t > at)
  return next.length ? Math.min(...next) : at
}

/* ---------- ruta de una conversación ---------- */
export interface ChannelRoute {
  campaign: CampaignRow | null
  cfg: CampaignConfig | null
  /** Modo de atención para este tipo de canal (null = no hay campaña: se usa la configuración del canal) */
  mode: Mode | null
  /** ¿Contesta la IA? */
  ai: boolean
  /** ¿Se escala a personas por petición del cliente o máximo de turnos? */
  handoff: boolean
  cc: ContactCenterRow | null
}

/** Campaña activa que tiene este canal */
export async function campaignOfAgent(env: Env, tenantId: string, agentId: string): Promise<CampaignRow | null> {
  const list = await new CcOpsRepo(env.DB, tenantId).activeCampaigns()
  return list.find((c) => campaignConfig(c).channel_ids.includes(agentId)) ?? null
}

/**
 * Decide quién atiende en un canal: la campaña activa del canal (si tiene) o la configuración del canal.
 * legacyAi = lo que diría la configuración del canal sin campaña (aiAllowed).
 */
export async function channelRoute(env: Env, tenant: TenantRow, agent: AgentRow, kind: ChannelKind, legacyAi: boolean): Promise<ChannelRoute> {
  const campaign = agent.cc_id ? await campaignOfAgent(env, tenant.id, agent.id) : null
  const cc = agent.cc_id ? await new ContactCenterRepo(env.DB).byId(tenant.id, agent.cc_id) : null
  if (!campaign) return { campaign: null, cfg: null, mode: null, ai: legacyAi, handoff: true, cc }
  const cfg = campaignConfig(campaign)
  const mode = cfg.modes[kind === 'voice' || kind === 'email' ? kind : kind] ?? 'human'
  // Sin el módulo de IA, los modos con IA caen a personas: la regla de seguridad
  const capable = aiCapable(tenant, cc)
  const ai = capable && AI_MODES.includes(mode)
  return { campaign, cfg, mode: ai || !AI_MODES.includes(mode) ? mode : 'human', ai, handoff: mode !== 'ai_only', cc }
}

/**
 * Al activar una campaña: los canales con IA quedan listos para pasar a la bandeja (la herramienta «pasar a una
 * persona» en modo bandeja agrega la marca [HUMANO] a las instrucciones). Quién contesta lo decide channelRoute.
 */
export function agentConfigForCampaign(agent: AgentRow, cfg: CampaignConfig): string | null {
  const usesAi = (['web', 'whatsapp'] as const).some((k) => AI_MODES.includes(cfg.modes[k]))
  const c = parseJson<AgentConfig>(agent.config_json, {})
  if (!usesAi) return null
  // mode no se toca: si la campaña se pausa, el canal vuelve a su comportamiento de siempre
  const next: AgentConfig = { ...c, cc_ai: true }
  next.tools = { ...(c.tools ?? {}), handoff: { ...(c.tools?.handoff ?? {}), enabled: true, mode: 'inbox', max_ai_turns: cfg.ai.max_turns, queue_id: cfg.queue_id ?? c.tools?.handoff?.queue_id ?? null } }
  return JSON.stringify(next)
}

/** Tipificación por código: «padre» o «padre/hijo». Devuelve la etiqueta completa y el resultado. */
export function findDisposition(cfg: CampaignConfig, code: string): { code: string; label: string; outcome: string } | null {
  const [a, b] = code.split('/')
  const p = cfg.dispositions.find((d) => d.code === a)
  if (!p) return null
  if (!b) return p.children.length ? null : { code: p.code, label: p.label, outcome: p.outcome }
  const c = p.children.find((x) => x.code === b)
  return c ? { code: `${p.code}/${c.code}`, label: `${p.label} · ${c.label}`, outcome: p.outcome } : null
}

/** Valida los valores del formulario de la campaña (solo los campos que se ven). Devuelve el mensaje de error o null. */
export function validateForm(cfg: CampaignConfig, values: Record<string, unknown>): string | null {
  for (const f of visibleFields(cfg.form, values)) {
    if (isMark(f)) continue
    const v = values[f.key]
    const empty = v == null || String(v).trim() === ''
    if (f.required && empty) return `Falta «${f.label}».`
    if (empty) continue
    const s = String(v).trim()
    if (s.length > 2000) return `«${f.label}» es demasiado largo.`
    if (f.type === 'number' && !Number.isFinite(Number(s.replace(/,/g, '')))) return `«${f.label}» debe ser un número.`
    if (f.type === 'date' && !/^\d{4}-\d{2}-\d{2}$/.test(s)) return `«${f.label}» debe ser una fecha.`
    if (f.type === 'list' && !f.options.includes(s)) return `«${f.label}»: elige una opción de la lista.`
    if (f.type === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) return `«${f.label}» no es un correo válido.`
    if (f.type === 'phone' && s.replace(/\D/g, '').length < 8) return `«${f.label}» no es un teléfono válido.`
  }
  return null
}

/** Solo los campos del formulario que se ven (no se guarda nada que no esté definido) */
export const cleanForm = (cfg: Pick<CampaignConfig, 'form'>, values: Record<string, unknown>): Record<string, string> => formValues(cfg.form, values)

/* ---------- datos del contacto dentro del formulario ---------- */
/** Datos que todo contacto tiene, además de sus propiedades personalizadas */
const STD_PROPS = ['phone', 'name', 'email']
const plain = (s: string) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim()
const PHONE_LABEL = /^((numero|no|num)( de)? )?(telefono|tel|celular|cel|movil|phone)( (celular|movil|principal|de contacto|del cliente))?$/
const NAME_LABEL = /^(nombre|nombre completo|nombre y apellidos?|nombre del (cliente|contacto)|cliente|name)$/
const EMAIL_LABEL = /^(e ?mail|mail|correo( electronico)?)$/
/** Otro teléfono u otro correo del cliente: no es el número desde el que llama */
const SECONDARY = /\b([2-9]|dos|tres|segundo|secundari[oa]|altern[oa]|alternativ[oa]|adicional|referencia|otro|aval|trabajo|oficina)\b/

/**
 * Qué campos del formulario son el teléfono, el nombre y el correo del contacto. Manda el vínculo que se puso en el
 * constructor; en los formularios que no lo tienen, la etiqueta («Teléfono», aunque su tipo sea texto) y, si ninguna
 * coincide, el primer campo de ese tipo.
 */
export function contactFields(cfg: Pick<CampaignConfig, 'form'>): { phone: string | null; name: string | null; email: string | null } {
  const free = cfg.form.filter((f) => !f.prop)
  const linked = (prop: string) => cfg.form.find((f) => f.prop === prop)?.key
  const find = (label: RegExp, types: string[], type?: string) =>
    (free.find((f) => types.includes(f.type) && label.test(plain(f.label))) ?? free.find((f) => f.type === type && !SECONDARY.test(plain(f.label))))?.key ?? null
  return {
    phone: linked('phone') ?? find(PHONE_LABEL, ['phone', 'text', 'number'], 'phone'),
    name: linked('name') ?? find(NAME_LABEL, ['text']),
    email: linked('email') ?? find(EMAIL_LABEL, ['email', 'text'], 'email'),
  }
}

export interface FormContact {
  phone: string | null
  name: string | null
  email: string | null
  /** Propiedades personalizadas de su ficha */
  props?: Record<string, string>
}

/**
 * Formulario con el que se abre un contacto: lo último que se guardó de él en la campaña, lo que dice su ficha en los
 * campos ligados y el número actual.
 */
export function prefillForm(cfg: CampaignConfig, contact: FormContact, saved: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const f of cfg.form) {
    const v = saved[f.key]
    if (v != null && String(v).trim()) out[f.key] = String(v).trim().slice(0, 2000)
    const own = f.prop === 'name' ? contact.name : f.prop === 'email' ? contact.email : f.prop && f.prop !== 'phone' ? contact.props?.[f.prop] : null
    // Si el campo actualiza la ficha, la ficha tiene lo más reciente; si no, solo llena lo vacío
    if (own && (f.sync || !out[f.key])) out[f.key] = own
    // La lista pudo cambiar desde entonces: una opción que ya no existe no se puede mostrar ni guardar
    if (f.type === 'list' && out[f.key] && !f.options.includes(out[f.key]!)) delete out[f.key]
  }
  const k = contactFields(cfg)
  if (k.name && contact.name && contact.phone) out[k.name] ||= contact.name
  if (k.email && contact.email) out[k.email] ||= contact.email
  if (k.phone && contact.phone) {
    const d = contact.phone.replace(/^\+/, '')
    out[k.phone] = cfg.form.find((f) => f.key === k.phone)?.type === 'number' ? d : d.length > 10 ? `+${d}` : contact.phone
  }
  return out
}

/** Lo que el formulario guardado cambia en la ficha del contacto: campos ligados con «actualizar» y con valor */
export function personPatch(cfg: Pick<CampaignConfig, 'form'>, form: Record<string, string>, defs: PropDef[], person: PersonRow): { name?: string; email?: string; props?: Record<string, string> } | null {
  const now = parseJson<Record<string, string>>(person.props_json, {})
  const props: Record<string, string> = {}
  const out: { name?: string; email?: string; props?: Record<string, string> } = {}
  for (const f of cfg.form) {
    const v = form[f.key]
    if (!f.prop || !f.sync || f.prop === 'phone' || !v) continue
    if (f.prop === 'name') {
      if (v.slice(0, 120) !== person.name) out.name = v.slice(0, 120)
    } else if (f.prop === 'email') {
      const e = v.toLowerCase()
      if (e !== person.email && e.length <= 200 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) out.email = e
    } else {
      const def = defs.find((d) => d.key === f.prop)
      const val = def ? propValue(def, v) : null
      if (val && val !== now[f.prop]) props[f.prop] = val
    }
  }
  if (Object.keys(props).length) out.props = props
  return Object.keys(out).length ? out : null
}
