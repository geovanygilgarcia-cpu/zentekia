/*
  IVR de entrada (v16): menú por teclas y cola de espera ANTES del asesor. Solo personas, sin IA.

  Llamada entrante → IVR del número → horario → menú (o submenús) → campaña → cola de espera → asesor libre.

  El motor no sabe nada de Twilio: recibe la tecla y devuelve pasos neutros (VoiceStep) que cada proveedor
  traduce a lo suyo. Hoy los usan:
    - Twilio (twiml.ts → renderSteps), desde los webhooks de routes/telephony.ts
    - el simulador de la pantalla «IVR» (routes/cc-ivr.ts), que corre el mismo motor sin hacer llamadas
  Otro proveedor SIP o un servidor Linux propio (Asterisk, FreeSWITCH): ver TELEFONIA.md, «Otra troncal».

  El estado de la llamada vive en cc_calls: status 'ivr' (en el menú) → 'waiting' (en cola, ya con campaña) →
  'bridged' (con asesor). La cola la reparte Dialer.matchWaiting, igual que las llamadas del marcador.

  v25: además de menús hay PASOS (config.steps), que se encadenan: pedir un dato, consultar la API del cliente
  (lib/cc-api.ts), decir algo y comparar. cc_calls.ivr_menu dice dónde va: el id de un menú, «s:<paso>» o, con la
  llamada en 'mailbox', «mb:…» (buzón de voz y «te devolvemos la llamada»; se configura en cada campaña).
*/
import { z } from 'zod'
import { parseJson } from '../db/types'
import { AgendaRepo } from '../db/agenda-repo'
import { phoneKey, type CampaignRow } from '../db/cc-ops-repo'
import { PeopleRepo } from '../db/people-repo'
import { normPhone } from '../lib/phone'
import { bodyProblem, callApi, METHODS, pick, type ApiConnRow } from '../lib/cc-api'
import { campaignConfig, inSchedule, nextOpening } from '../lib/cc-campaign'
import { BUILTIN, CallVars, FORMATS, placeholders, toNumber, VAR_NAME } from './ivr-vars'
import { e164, publicBase, type CallRow, type Dialer } from './dialer'

/* ---------- configuración ---------- */

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'usa HH:MM')
const audioUrl = z.string().trim().max(500).regex(/^(https:\/\/\S+)?$/, 'usa una URL https').default('')
const prompt = z.object({ text: z.string().trim().max(1000).default(''), audio_url: audioUrl })
const menuId = z.string().trim().min(1).max(40).regex(/^[a-z0-9_]+$/)

const action = z.discriminatedUnion('type', [
  z.object({ type: z.literal('campaign'), campaign_id: z.string().max(64) }),
  z.object({ type: z.literal('menu'), menu_id: menuId }),
  z.object({ type: z.literal('message'), text: z.string().trim().max(1000) }),
  /** Seguir con un paso: pedir dato, consultar API, decir o comparar */
  z.object({ type: z.literal('step'), step_id: menuId }),
  /** Buzón de voz o «te devolvemos la llamada», como lo tenga la campaña */
  z.object({ type: z.literal('mailbox'), campaign_id: z.string().max(64) }),
])
export type IvrAction = z.infer<typeof action>

const menu = z.object({
  id: menuId,
  name: z.string().trim().min(1).max(60),
  prompt,
  options: z.array(z.object({ digit: z.string().regex(/^[0-9*#]$/, 'usa 0-9, * o #'), label: z.string().trim().min(1).max(60), action })).max(12).default([]),
})
export type IvrMenu = z.infer<typeof menu>

const varName = z.string().trim().regex(VAR_NAME, 'usa minúsculas, números y guion bajo')
const label = z.string().trim().min(1).max(60)
const stepBase = { id: menuId, name: z.string().trim().min(1).max(60) }
const step = z.discriminatedUnion('kind', [
  /** Pedir un dato con el teclado */
  z.object({ ...stepBase, kind: z.literal('ask'), var: varName, label, prompt, min: z.number().int().min(1).max(20), max: z.number().int().min(1).max(20), secret: z.boolean().default(false), next: action, fail: action }),
  /** Consultar la API del cliente y guardar datos de la respuesta */
  z.object({
    ...stepBase,
    kind: z.literal('api'),
    connection_id: z.string().max(64).default(''),
    method: z.enum(METHODS).default('GET'),
    path: z.string().trim().max(500).default(''),
    body_type: z.enum(['json', 'form']).default('json'),
    body: z.string().max(4000).default(''),
    fields: z.array(z.object({ var: varName, label, path: z.string().trim().min(1).max(200), format: z.enum(FORMATS).default('text'), required: z.boolean().default(true), show: z.boolean().default(true) })).max(20).default([]),
    /** Se dice antes de consultar, para que no haya silencio */
    wait_text: z.string().trim().max(300).default('Un momento, por favor.'),
    next: action,
    not_found: action,
    error: action,
  }),
  z.object({ ...stepBase, kind: z.literal('say'), prompt, next: action }),
  /** Dos caminos según un dato (validar el NIP o el teléfono registrado, saldo mayor que…) */
  z.object({ ...stepBase, kind: z.literal('check'), var: varName, op: z.enum(['eq', 'neq', 'gt', 'lt', 'phone', 'filled']).default('eq'), value: z.string().trim().max(200).default(''), yes: action, no: action }),
])
export type IvrStep = z.infer<typeof step>
/** Salidas de un paso, con el nombre que ve quien lo configura */
export function stepExits(s: IvrStep): Array<{ key: string; label: string; action: IvrAction }> {
  if (s.kind === 'ask') return [{ key: 'next', label: 'Lo marcó', action: s.next }, { key: 'fail', label: 'No lo marcó', action: s.fail }]
  if (s.kind === 'api') return [{ key: 'next', label: 'Encontrado', action: s.next }, { key: 'not_found', label: 'No encontrado', action: s.not_found }, { key: 'error', label: 'No responde', action: s.error }]
  if (s.kind === 'check') return [{ key: 'yes', label: 'Sí', action: s.yes }, { key: 'no', label: 'No', action: s.no }]
  return [{ key: 'next', label: 'Después', action: s.next }]
}

export const ivrConfigSchema = z.object({
  /** Números (DID) que atiende este IVR; vacío = todos los que no tengan uno propio */
  numbers: z.array(z.string().trim().regex(/^\+\d{8,15}$/, 'usa formato +52…')).max(50).default([]),
  greeting: prompt.prefault({}),
  /** El primero es el menú principal */
  menus: z.array(menu).min(1).max(20),
  /** Pasos que se encadenan desde una tecla u otro paso */
  steps: z.array(step).max(40).default([]),
  timeout_sec: z.number().int().min(2).max(20).default(6),
  max_tries: z.number().int().min(1).max(5).default(3),
  invalid_message: z.string().trim().max(300).default('Esa opción no es válida.'),
  /** Qué hacer si no marca nada válido después de max_tries */
  on_fail: action,
  schedule: z
    .object({
      tz: z.string().max(60).default('America/Mexico_City'),
      days: z.array(z.object({ d: z.number().int().min(0).max(6), from: hhmm, to: hhmm })).max(14).default([]),
      closed_message: z.string().trim().max(500).default('Gracias por llamar. En este momento estamos fuera de horario. Por favor llame más tarde.'),
      /** Fuera de horario, en vez de colgar se ofrece el buzón de esta campaña. Vacío = mensaje y colgar */
      closed_campaign_id: z.string().max(64).default(''),
    })
    .prefault({}),
  queue: z
    .object({
      message: z.string().trim().max(500).default('Todos nuestros asesores están ocupados. Por favor espere en la línea.'),
      announce_position: z.boolean().default(true),
      /** Audio que se repite en la espera; vacío = la música incluida */
      music_url: audioUrl,
      max_wait_sec: z.number().int().min(15).max(3600).default(300),
      timeout_message: z.string().trim().max(500).default('No pudimos atenderle en este momento. Por favor intente más tarde.'),
    })
    .prefault({}),
})
export type IvrConfig = z.infer<typeof ivrConfigSchema>

/** Cola de espera de los números que entran directo a una campaña */
export const QUEUE = ivrConfigSchema.shape.queue.parse({})

export interface IvrRow {
  id: string
  tenant_id: string
  cc_id: string
  name: string
  status: 'active' | 'paused'
  config_json: string
  created_at: number
  updated_at: number
}

export function ivrConfig(row: Pick<IvrRow, 'config_json'> | null | undefined): IvrConfig | null {
  const r = ivrConfigSchema.safeParse(parseJson<unknown>(row?.config_json, null))
  return r.success ? r.data : null
}

/** IVR nuevo: un menú con las primeras campañas activas (para editarlo, no empezar en blanco) */
export function sampleIvr(ccName: string, campaigns: Array<{ id: string; name: string }>): IvrConfig {
  const picks = campaigns.slice(0, 3)
  const first: IvrAction = picks[0] ? { type: 'campaign', campaign_id: picks[0].id } : { type: 'message', text: 'Gracias por llamar.' }
  return ivrConfigSchema.parse({
    greeting: { text: `Gracias por llamar a ${ccName}.` },
    menus: [
      {
        id: 'principal',
        name: 'Menú principal',
        prompt: { text: picks.length ? picks.map((c, i) => `Para ${c.name}, marque ${i + 1}.`).join(' ') : 'Marque 1 para continuar.' },
        options: picks.length ? picks.map((c, i) => ({ digit: String(i + 1), label: c.name.slice(0, 60), action: { type: 'campaign', campaign_id: c.id } })) : [{ digit: '1', label: 'Continuar', action: first }],
      },
    ],
    on_fail: first,
  })
}

/** Menú de ejemplo que nadie ha tocado (nació sin campañas): su única tecla no lleva a ningún lado */
const isStarter = (cfg: IvrConfig) => {
  const [m] = cfg.menus
  const o = m!.options[0]
  return cfg.menus.length === 1 && m!.options.length === 1 && o!.label === 'Continuar' && o!.action.type === 'message' && m!.prompt.text === 'Marque 1 para continuar.'
}

/** Tecla que le toca a la próxima campaña del menú principal (null = ya no hay libres) */
export function nextKey(cfg: IvrConfig): string | null {
  if (isStarter(cfg)) return '1'
  return [...'1234567890'].find((k) => !cfg.menus[0]!.options.some((o) => o.digit === k)) ?? null
}

/** Agrega la campaña al menú principal, con su tecla y su frase. null = no hay teclas libres */
export function addCampaign(cfg: IvrConfig, c: { id: string; name: string }): { config: IvrConfig; digit: string } | null {
  const digit = nextKey(cfg)
  if (!digit) return null
  const [main, ...rest] = cfg.menus
  const starter = isStarter(cfg)
  const go: IvrAction = { type: 'campaign', campaign_id: c.id }
  const text = `${starter ? '' : main!.prompt.text} Para ${c.name}, marque ${digit}.`.trim()
  const menu: IvrMenu = { ...main!, prompt: { ...main!.prompt, text }, options: [...(starter ? [] : main!.options), { digit, label: c.name.slice(0, 60), action: go }] }
  // En el de ejemplo, quien no marca nada también oía solo una despedida
  return { digit, config: { ...cfg, menus: [menu, ...rest], on_fail: starter && cfg.on_fail.type === 'message' && cfg.on_fail.text === 'Gracias por llamar.' ? go : cfg.on_fail } }
}

/** Campañas a las que manda el IVR y cómo se llega a cada una */
export function ivrCampaigns(cfg: IvrConfig): Array<{ id: string; via: string[] }> {
  const out = new Map<string, string[]>()
  const steps = new Set<string>()
  const add = (a: IvrAction, via: string) => {
    const st = a.type === 'step' ? cfg.steps.find((x) => x.id === a.step_id) : null
    if (st && !steps.has(st.id)) {
      steps.add(st.id)
      for (const e of stepExits(st)) add(e.action, `${via} › ${st.name}`)
    }
    if (a.type === 'campaign') out.set(a.campaign_id, [...(out.get(a.campaign_id) ?? []), via])
  }
  cfg.menus.forEach((m, i) => m.options.forEach((o) => add(o.action, i ? `${m.name}, tecla ${o.digit}` : `tecla ${o.digit}`)))
  add(cfg.on_fail, 'si no marca nada')
  return [...out].map(([id, via]) => ({ id, via }))
}

/** Problema de la configuración que no es de forma (null = se puede activar) */
/** conns: conexiones a API del Contact Center (sin pasarlas no se revisan) */
export function checkIvr(cfg: IvrConfig, campaignIds: Set<string>, conns?: Set<string>): string | null {
  const ids = new Set<string>()
  for (const m of cfg.menus) {
    if (ids.has(m.id)) return `El menú «${m.name}» está repetido.`
    ids.add(m.id)
  }
  const stepIds = new Set<string>()
  const vars = new Set<string>(BUILTIN)
  for (const st of cfg.steps) {
    if (stepIds.has(st.id)) return `El paso «${st.name}» está repetido.`
    stepIds.add(st.id)
    const made = st.kind === 'ask' ? [st.var] : st.kind === 'api' ? st.fields.map((f) => f.var) : []
    const taken = made.find((v) => (BUILTIN as readonly string[]).includes(v))
    if (taken) return `En «${st.name}», el dato {${taken}} ya existe: ponle otro nombre.`
    made.forEach((v) => vars.add(v))
  }
  const unknown = (...texts: string[]) => {
    const v = texts.flatMap(placeholders).find((x) => !vars.has(x))
    return v ? `usa {${v}}, pero ningún paso lo pide ni lo consulta` : null
  }
  const bad = (a: IvrAction): string | null => {
    if (a.type === 'step' && !stepIds.has(a.step_id)) return 'elige un paso'
    if (a.type === 'mailbox' && !campaignIds.has(a.campaign_id)) return 'elige la campaña del buzón'
    if (a.type === 'message' && unknown(a.text)) return unknown(a.text)
    if (a.type === 'campaign' && !campaignIds.has(a.campaign_id)) return 'elige una campaña'
    if (a.type === 'menu' && !ids.has(a.menu_id)) return 'elige un submenú'
    if (a.type === 'message' && !a.text) return 'escribe el mensaje'
    return null
  }
  for (const m of cfg.menus) {
    if (!m.prompt.text && !m.prompt.audio_url) return `Al menú «${m.name}» le falta el texto o el audio con las opciones.`
    const mv = unknown(m.prompt.text)
    if (mv) return `El menú «${m.name}» ${mv}.`
    if (!m.options.length) return `El menú «${m.name}» no tiene opciones.`
    const digits = new Set<string>()
    for (const o of m.options) {
      if (digits.has(o.digit)) return `En «${m.name}», la tecla ${o.digit} está repetida.`
      digits.add(o.digit)
      const b = bad(o.action)
      if (b) return `En «${m.name}», tecla ${o.digit} (${o.label}): ${b}.`
    }
  }
  for (const st of cfg.steps) {
    const at = `En «${st.name}»`
    if (st.kind === 'ask') {
      if (!st.prompt.text && !st.prompt.audio_url) return `${at} falta el texto con el que se pide el dato.`
      if (st.min > st.max) return `${at}, el mínimo de dígitos no puede ser mayor que el máximo.`
      if (unknown(st.prompt.text)) return `${at}: ${unknown(st.prompt.text)}.`
      if (st.fail.type === 'step' && st.fail.step_id === st.id) return `${at}, si no lo marca elige otro destino: se quedaría dando vueltas.`
    }
    if (st.kind === 'say') {
      if (!st.prompt.text && !st.prompt.audio_url) return `${at} falta el texto que se dice.`
      if (unknown(st.prompt.text)) return `${at}: ${unknown(st.prompt.text)}.`
    }
    if (st.kind === 'api') {
      if (!st.connection_id || (conns && !conns.has(st.connection_id))) return `${at} elige la conexión a tu API.`
      if (unknown(st.path, st.body, st.wait_text)) return `${at}: ${unknown(st.path, st.body, st.wait_text)}.`
      const b = bodyProblem(st)
      if (b) return `${at}: ${b}`
    }
    if (st.kind === 'check') {
      if (!vars.has(st.var)) return `${at} elige el dato que se compara.`
      if (st.op !== 'filled' && !st.value) return `${at} escribe con qué se compara.`
      if (unknown(st.value)) return `${at}: ${unknown(st.value)}.`
      if ((st.op === 'gt' || st.op === 'lt') && !placeholders(st.value).length && toNumber(st.value) == null) return `${at}, para «mayor» o «menor» escribe un número.`
    }
    for (const e of stepExits(st)) {
      const b = bad(e.action)
      if (b) return `${at}, salida «${e.label}»: ${b}.`
    }
  }
  if (cfg.schedule.closed_campaign_id && !campaignIds.has(cfg.schedule.closed_campaign_id)) return 'En el horario, elige la campaña que recibe los mensajes del buzón.'
  if (cfg.on_fail.type === 'menu') return 'Si no marca nada válido, elige una campaña o un mensaje (no un menú: se quedaría dando vueltas).'
  const f = bad(cfg.on_fail)
  if (f) return `Si no marca nada válido: ${f}.`
  for (const d of cfg.schedule.days) if (d.from >= d.to) return 'En el horario, la hora de inicio debe ser antes de la de fin.'
  try {
    new Intl.DateTimeFormat('es-MX', { timeZone: cfg.schedule.tz }).format(0)
  } catch {
    return 'La zona horaria no es válida.'
  }
  return null
}

/** IVR activo que atiende un número: el que lo tiene en su lista o, si ninguno, el que no tiene lista */
export function pickIvr<T extends Pick<IvrRow, 'config_json'>>(rows: T[], did: string | null): T | null {
  const parsed = rows.map((r) => ({ r, cfg: ivrConfig(r) })).filter((x) => x.cfg)
  const key = phoneKey(did)
  return (key && parsed.find((x) => x.cfg!.numbers.some((n) => phoneKey(n) === key))?.r) || parsed.find((x) => !x.cfg!.numbers.length)?.r || null
}

/** Número de un From/To: E.164 o URI SIP (sip:+5255…@dominio). null = privado o sin número */
export function partyNumber(raw: string | null | undefined): string | null {
  const user = decodeURIComponentSafe((raw ?? '').trim().replace(/^sips?:/i, '').split(/[@;]/)[0]!)
  const d = user.replace(/\D/g, '')
  // +266696687 («anonymous» en el teclado) es como Twilio manda los números privados
  if (!d || /[a-z]/i.test(user) || d === '266696687') return null
  return d.length >= 8 ? e164(user) : d
}
const decodeURIComponentSafe = (s: string) => {
  try {
    return decodeURIComponent(s)
  } catch {
    return s
  }
}

/* ---------- pasos neutros ---------- */

export type VoiceStep =
  | { do: 'say'; text: string }
  | { do: 'play'; url: string }
  /** Espera una tecla (los say/play de prompt se interrumpen al marcar) */
  | { do: 'gather'; prompt: Array<{ do: 'say'; text: string } | { do: 'play'; url: string }>; timeout_sec: number; hash: boolean; /** Más de un dígito: termina al llegar al máximo o con «#» */ digits?: number }
  /** Vuelve a preguntar qué sigue (después de decir «un momento») */
  | { do: 'next' }
  /** Graba el mensaje de quien llama, después del tono. back: marcar 1 ahí también pide que le devuelvan la llamada */
  | { do: 'record'; max_sec: number; back?: boolean }
  /** Entra a la sala de espera de la llamada; lo que se oye ahí lo da hold() */
  | { do: 'queue' }
  | { do: 'hangup' }

type Spoken = { do: 'say'; text: string } | { do: 'play'; url: string }
const speak = (p: { text: string; audio_url: string }, v?: CallVars): Spoken[] => (p.audio_url ? [{ do: 'play', url: p.audio_url }] : p.text ? [{ do: 'say', text: v ? v.say(p.text) : p.text }] : [])
const sayStep = (text: string) => (text ? [{ do: 'say' as const, text }] : [])

export interface IvrResult {
  steps: VoiceStep[]
  /** Campaña a la que acaba de entrar en cola: el que llama reparte con Dialer.matchWaiting */
  queued: CampaignRow | null
}

/** Pasos y menús que recorre una llamada, a lo más: un IVR mal armado no puede dejarla dando vueltas */
const MAX_MOVES = 80
/** Consultas a la API del cliente por llamada */
const MAX_API = 15
/** Grabación tan corta que, si la terminó con el 1, no es un mensaje */
const SHORT_MSG_SEC = 3

/** Tiempo para que el softphone del asesor entre a la llamada antes de devolver al cliente a la cola */
const AGENT_JOIN_MS = 20_000

export class IvrEngine {
  /** dry: prueba con telefonía real conectada; llega hasta la campaña pero no entra a la cola ni suena a nadie */
  constructor(
    private d: Dialer,
    private o: { dry?: boolean } = {},
  ) {}
  /** Salidas de los pasos que se recorrieron (`s:<paso>|<n>`): el mapa de la prueba las pinta */
  readonly trace: string[] = []
  private took(st: IvrStep, a: IvrAction): IvrAction {
    this.trace.push(`s:${st.id}|${stepExits(st).findIndex((e) => e.action === a)}`)
    return a
  }
  private q(sql: string, ...params: unknown[]) {
    return this.d.env.DB.prepare(sql).bind(...params)
  }

  ivr(id: string) {
    return this.q('SELECT * FROM cc_ivrs WHERE tenant_id = ? AND id = ?', this.d.tenantId, id).first<IvrRow>()
  }
  async forNumber(ccId: string, did: string | null) {
    const rows = await this.q("SELECT * FROM cc_ivrs WHERE tenant_id = ? AND cc_id = ? AND status = 'active' ORDER BY created_at", this.d.tenantId, ccId).all<IvrRow>()
    return pickIvr(rows.results, did)
  }

  /** Llamada nueva: la registra y contesta con el saludo y el menú (o el aviso de fuera de horario) */
  async start(i: { ivr: IvrRow; provider: string; sid: string | null; from: string | null; did: string | null; callerId: string | null }): Promise<IvrResult & { call: CallRow }> {
    const cfg = ivrConfig(i.ivr)!
    const id = crypto.randomUUID()
    const t = Date.now()
    await this.q(
      `INSERT INTO cc_calls (id, tenant_id, cc_id, direction, kind, provider, provider_sid, from_num, to_num, did, status, ivr_id, ivr_menu, answered_at, created_at)
       VALUES (?, ?, ?, 'in', 'inbound', ?, ?, ?, ?, ?, 'ivr', ?, ?, ?, ?)`,
      id, this.d.tenantId, i.ivr.cc_id, i.provider, i.sid, i.callerId, i.from ?? 'privado', i.did, i.ivr.id, cfg.menus[0]!.id, t, t,
    ).run()
    const call = (await this.d.call(id))!
    if (!inSchedule({ schedule: cfg.schedule }, t)) {
      const box = cfg.schedule.closed_campaign_id ? await this.d.ops.campaign(call.cc_id, cfg.schedule.closed_campaign_id) : null
      if (box?.status === 'active') return { call, ...(await this.mailbox(call, box, 'closed', cfg.schedule.closed_message, 'Fuera de horario')) }
      return { call, ...(await this.bye(call, cfg.schedule.closed_message, 'Fuera de horario')) }
    }
    return { call, steps: [...speak(cfg.greeting, new CallVars(call)), this.gather(cfg, cfg.menus[0]!, call)], queued: null }
  }

  /** Número que entra directo a una campaña, sin menú: a su cola (o el aviso de fuera de horario) */
  async direct(i: { campaign: CampaignRow; provider: string; sid: string | null; from: string | null; did: string | null; callerId: string | null }): Promise<IvrResult & { call: CallRow }> {
    const id = crypto.randomUUID()
    const t = Date.now()
    const cfg = campaignConfig(i.campaign)
    await this.q(
      `INSERT INTO cc_calls (id, tenant_id, cc_id, campaign_id, direction, kind, provider, provider_sid, from_num, to_num, did, status, queued_at, wait_until, answered_at, created_at)
       VALUES (?, ?, ?, ?, 'in', 'inbound', ?, ?, ?, ?, ?, 'waiting', ?, ?, ?, ?)`,
      id, this.d.tenantId, i.campaign.cc_id, i.campaign.id, i.provider, i.sid, i.callerId, i.from ?? 'privado', i.did, t, t + QUEUE.max_wait_sec * 1000, t, t,
    ).run()
    const call = (await this.d.call(id))!
    if (!inSchedule(cfg) && cfg.schedule.off_hours !== 'queue') return { call, ...(await this.closed(call, i.campaign, 'Fuera de horario')) }
    if (await this.nobody(i.campaign)) return { call, ...(await this.mailbox(call, i.campaign, 'busy', '')) }
    return { call, steps: [{ do: 'queue' }], queued: i.campaign }
  }

  /** El cliente marcó algo (null = nada a tiempo). rec = terminó de grabar su mensaje */
  async key(call: CallRow, digit: string | null, rec: { duration_sec: number | null } | null = null): Promise<IvrResult> {
    const fresh = await this.d.call(call.id)
    // Si colgó al grabar, el aviso de «terminó la llamada» puede llegar antes que el del mensaje: no se pierde
    if (fresh && fresh.ivr_menu === 'mb:rec' && rec && !fresh.voicemail) return this.mailboxKey(fresh, digit, rec)
    if (!fresh || fresh.ended_at) return { steps: [{ do: 'hangup' }], queued: null }
    if (fresh.status === 'mailbox') return this.mailboxKey(fresh, digit, rec)
    // Reintento del proveedor: ya había pasado a la cola
    if (fresh.status !== 'ivr') return { steps: [{ do: 'queue' }], queued: null }
    const cfg = ivrConfig(await this.ivr(fresh.ivr_id ?? ''))
    if (!cfg) return this.bye(fresh, 'Este número no está disponible.', 'IVR no disponible')
    if (fresh.ivr_menu?.startsWith('s:')) {
      const st = cfg.steps.find((x) => `s:${x.id}` === fresh.ivr_menu)
      if (!st) return this.bye(fresh, cfg.queue.timeout_message, 'Paso no disponible')
      return st.kind === 'ask' ? this.answer(fresh, cfg, st, digit) : this.walk(fresh, cfg, st.id, true)
    }
    const m = cfg.menus.find((x) => x.id === fresh.ivr_menu) ?? cfg.menus[0]!
    const opt = digit ? m.options.find((o) => o.digit === digit) : null
    if (opt) return this.run(fresh, cfg, m, opt.action, `${opt.digit} ${opt.label}`)
    return this.retry(fresh, cfg, m, digit ? cfg.invalid_message : '')
  }

  /** Lo que se oye en la cola. Se pide otra vez cada vez que termina el audio, mientras no entre el asesor */
  async hold(call: CallRow): Promise<{ steps: Array<{ do: 'say'; text: string } | { do: 'play'; url: string }>; tick: CampaignRow | null }> {
    let c = await this.d.call(call.id)
    if (!c || c.ended_at) return { steps: [], tick: null }
    // Si el cliente sigue oyendo la espera, el asesor no entró (cerró la pestaña, sin internet…): regresa a la cola
    if (c.status === 'bridged' && (c.bridged_at ?? 0) < Date.now() - (Number(this.d.env.TELEPHONY_JOIN_MS) || AGENT_JOIN_MS)) {
      await this.d.requeue(c)
      c = (await this.d.call(c.id))!
    }
    // Sin IVR (número directo a la campaña): la cola de siempre
    const queue = ivrConfig(await this.ivr(c.ivr_id ?? ''))?.queue ?? QUEUE
    const music = { do: 'play' as const, url: queue.music_url || `${publicBase(this.d.env, this.d.origin)}/v1/tel/hold.mp3` }
    if (c.status !== 'waiting') return { steps: [music], tick: null }
    const steps = [...sayStep(queue.message)]
    if (queue.announce_position) steps.push({ do: 'say', text: `Usted es el número ${await this.position(c)} en la fila.` })
    return { steps: [...steps, music], tick: c.campaign_id ? await this.d.ops.campaign(null, c.campaign_id) : null }
  }

  /** Lugar en la cola de su campaña (1 = sigue) */
  async position(c: CallRow): Promise<number> {
    const r = await this.q("SELECT COUNT(*) AS n FROM cc_calls WHERE tenant_id = ? AND campaign_id = ? AND kind = 'inbound' AND status = 'waiting' AND queued_at < ?", this.d.tenantId, c.campaign_id, c.queued_at ?? 0).first<{ n: number }>()
    return (r?.n ?? 0) + 1
  }

  private gather(cfg: IvrConfig, m: IvrMenu, call: CallRow): VoiceStep {
    return { do: 'gather', prompt: speak(m.prompt, new CallVars(call)), timeout_sec: cfg.timeout_sec, hash: m.options.some((o) => o.digit === '#') }
  }

  /** Mensaje de despedida y colgar */
  private async bye(call: CallRow, text: string, path?: string): Promise<IvrResult> {
    if (path) await this.path(call, path)
    await this.d.finish(call, 'completed', null)
    return { steps: [...sayStep(text), { do: 'hangup' }], queued: null }
  }

  /** Recorrido legible para la bitácora: «2 Soporte › 1 Internet» */
  private path(call: CallRow, step: string) {
    return this.q("UPDATE cc_calls SET ivr_path = substr(CASE WHEN ivr_path IS NULL THEN ? ELSE ivr_path || ' › ' || ? END, 1, 400) WHERE tenant_id = ? AND id = ?", step, step, this.d.tenantId, call.id).run()
  }
  /** Deja la llamada en un menú o un paso, con los intentos en cero */
  private async at(call: CallRow, place: string) {
    await this.q('UPDATE cc_calls SET ivr_menu = ?, ivr_tries = 0 WHERE tenant_id = ? AND id = ?', place, this.d.tenantId, call.id).run()
    call.ivr_menu = place
    call.ivr_tries = 0
  }
  private async saveVars(call: CallRow, vars: CallVars) {
    const j = vars.json()
    await this.q('UPDATE cc_calls SET ivr_data = ?, ivr_secret = ? WHERE tenant_id = ? AND id = ?', j.data, j.secret, this.d.tenantId, call.id).run()
    call.ivr_data = j.data
    call.ivr_secret = j.secret
  }
  /** Cuenta algo por llamada; false = ya pasó del tope */
  private count(vars: CallVars, key: string, max: number) {
    const n = Number(vars.get(key)) + 1
    vars.set(key, String(n), { label: key, show: false })
    return n <= max
  }

  /** Tecla inválida, silencio o campaña cerrada al público: repite el menú hasta max_tries y luego on_fail */
  private async retry(call: CallRow, cfg: IvrConfig, m: IvrMenu, message: string): Promise<IvrResult> {
    const tries = call.ivr_tries + 1
    if (tries >= cfg.max_tries) return this.run(call, cfg, null, cfg.on_fail, 'Sin opción válida')
    await this.q('UPDATE cc_calls SET ivr_tries = ? WHERE tenant_id = ? AND id = ?', tries, this.d.tenantId, call.id).run()
    return { steps: [...sayStep(message), this.gather(cfg, m, call)], queued: null }
  }

  /** from = menú donde eligió (null = on_fail o un paso: si no se puede, se despide en vez de repetir) */
  private async run(call: CallRow, cfg: IvrConfig, from: IvrMenu | null, a: IvrAction, label?: string): Promise<IvrResult> {
    const via = (x: string) => (label ? `${label} › ${x}` : x)
    if (a.type === 'message') return this.bye(call, new CallVars(call).say(a.text), label)
    if (a.type === 'step') {
      if (label) await this.path(call, label)
      return this.walk(call, cfg, a.step_id)
    }
    if (a.type === 'menu') {
      const next = cfg.menus.find((x) => x.id === a.menu_id)
      if (!next) return this.bye(call, cfg.queue.timeout_message, label)
      if (label) await this.path(call, label)
      await this.at(call, next.id)
      return { steps: [this.gather(cfg, next, call)], queued: null }
    }
    const camp = await this.d.ops.campaign(call.cc_id, a.campaign_id)
    if (!camp || camp.status !== 'active') {
      if (from) return this.retry(call, cfg, from, 'Esa opción no está disponible por el momento.')
      return this.bye(call, cfg.queue.timeout_message, via('campaña no disponible'))
    }
    if (a.type === 'mailbox') return this.mailbox(call, camp, 'menu', '', label)
    const cc = campaignConfig(camp)
    if (!inSchedule(cc) && cc.schedule.off_hours !== 'queue') return this.closed(call, camp, via(`${camp.name} fuera de horario`))
    if (await this.nobody(camp)) return this.mailbox(call, camp, 'busy', '', label)
    if (label) await this.path(call, label)
    const t = Date.now()
    if (this.o.dry) {
      await this.q('UPDATE cc_calls SET campaign_id = ? WHERE tenant_id = ? AND id = ?', camp.id, this.d.tenantId, call.id).run()
      await this.d.finish(call, 'completed', null)
      return { steps: [{ do: 'queue' }], queued: null }
    }
    // Un NIP ya no hace falta: no espera en la cola ni le llega al asesor
    await this.q("UPDATE cc_calls SET status = 'waiting', campaign_id = ?, queued_at = ?, wait_until = ?, ivr_secret = NULL WHERE tenant_id = ? AND id = ? AND status = 'ivr'", camp.id, t, t + cfg.queue.max_wait_sec * 1000, this.d.tenantId, call.id).run()
    return { steps: [{ do: 'queue' }], queued: camp }
  }

  /* ---------- pasos ---------- */

  /** Corre los pasos desde `id` hasta que haya que esperar a quien llama (o a la API). ready = ya se le dijo «un momento» */
  private async walk(call: CallRow, cfg: IvrConfig, id: string, ready = false): Promise<IvrResult> {
    const said: VoiceStep[] = []
    const vars = new CallVars(call)
    for (let cur: string | null = id; cur; ) {
      const st = cfg.steps.find((x) => x.id === cur)
      if (!st) return this.join(said, await this.bye(call, cfg.queue.timeout_message, 'Paso no disponible'))
      if (!this.count(vars, '_pasos', MAX_MOVES)) return this.join(said, await this.bye(call, cfg.queue.timeout_message, 'Demasiadas vueltas en el IVR'))
      let go: IvrAction
      if (st.kind === 'ask') {
        await this.saveVars(call, vars)
        await this.at(call, `s:${st.id}`)
        return { steps: [...said, this.ask(cfg, st, vars)], queued: null }
      }
      if (st.kind === 'say') {
        said.push(...speak(st.prompt, vars))
        go = st.next
      } else if (st.kind === 'check') {
        go = compare(st, vars) ? st.yes : st.no
      } else {
        if (!ready && st.wait_text) {
          await this.saveVars(call, vars)
          await this.at(call, `s:${st.id}`)
          return { steps: [...said, ...sayStep(vars.say(st.wait_text)), { do: 'next' }], queued: null }
        }
        go = await this.query(call, st, vars)
      }
      ready = false
      this.took(st, go)
      await this.saveVars(call, vars)
      if (go.type !== 'step') return this.join(said, await this.run(call, cfg, null, go))
      cur = go.step_id
    }
    return { steps: said, queued: null }
  }
  private join(said: VoiceStep[], r: IvrResult): IvrResult {
    return { ...r, steps: [...said, ...r.steps] }
  }
  private ask(cfg: IvrConfig, st: Extract<IvrStep, { kind: 'ask' }>, vars: CallVars): VoiceStep {
    return { do: 'gather', prompt: speak(st.prompt, vars), timeout_sec: cfg.timeout_sec, hash: false, digits: st.max }
  }

  /** Lo que marcó en «Pedir dato» */
  private async answer(call: CallRow, cfg: IvrConfig, st: Extract<IvrStep, { kind: 'ask' }>, digits: string | null): Promise<IvrResult> {
    const vars = new CallVars(call)
    if (digits && /^\d+$/.test(digits) && digits.length >= st.min && digits.length <= st.max) {
      vars.set(st.var, digits, { label: st.label, secret: st.secret })
      await this.saveVars(call, vars)
      await this.path(call, st.name)
      return this.run(call, cfg, null, this.took(st, st.next))
    }
    const tries = call.ivr_tries + 1
    if (tries >= cfg.max_tries) return this.run(call, cfg, null, this.took(st, st.fail), `${st.name}: no lo marcó`)
    await this.q('UPDATE cc_calls SET ivr_tries = ? WHERE tenant_id = ? AND id = ?', tries, this.d.tenantId, call.id).run()
    return { steps: [...sayStep(digits ? cfg.invalid_message : ''), this.ask(cfg, st, vars)], queued: null }
  }

  /** «Consultar API»: guarda los datos elegidos y dice por dónde sigue. El motivo de una falla queda en el recorrido */
  private async query(call: CallRow, st: Extract<IvrStep, { kind: 'api' }>, vars: CallVars): Promise<IvrAction> {
    for (const f of st.fields) vars.clear(f.var)
    const conn = await this.q('SELECT * FROM cc_api_conns WHERE tenant_id = ? AND cc_id = ? AND id = ?', this.d.tenantId, call.cc_id, st.connection_id).first<ApiConnRow>()
    if (!conn || !this.count(vars, '_api', MAX_API)) {
      await this.path(call, `${st.name}: ${conn ? 'demasiadas consultas' : 'la conexión ya no existe'}`)
      return st.error
    }
    const r = await callApi(this.d.env, conn, st, vars)
    if (!r.ok && r.status !== 404) {
      await this.path(call, `${st.name}: ${r.error}`)
      return st.error
    }
    const got = st.fields.map((f) => ({ f, v: r.ok ? pick(r.data, f.path) : null }))
    if (r.status === 404 || got.some((x) => x.f.required && x.v == null)) {
      await this.path(call, `${st.name}: no encontrado`)
      return st.not_found
    }
    for (const { f, v } of got) if (v != null) vars.set(f.var, v, f)
    await this.path(call, st.name)
    return st.next
  }

  /* ---------- buzón de voz y «te devolvemos la llamada» ---------- */

  /** Campaña fuera de horario: su aviso y colgar, o el buzón si lo tiene */
  private async closed(call: CallRow, camp: CampaignRow, path: string): Promise<IvrResult> {
    const cfg = campaignConfig(camp)
    if (cfg.mailbox.closed) return this.mailbox(call, camp, 'closed', cfg.schedule.off_message, path)
    const r = await this.bye(call, cfg.schedule.off_message, path)
    await this.d.missed(call, camp)
    return r
  }
  /** Con el buzón encendido y nadie conectado, no tiene caso esperar en la cola */
  private async nobody(camp: CampaignRow): Promise<boolean> {
    return campaignConfig(camp).mailbox.busy && !(await this.d.connected(camp.id))
  }
  private async mailbox(call: CallRow, camp: CampaignRow, why: 'closed' | 'busy' | 'menu', intro: string, path?: string): Promise<IvrResult> {
    if (path) await this.path(call, path)
    const lost = why === 'busy' ? 1 : 0
    await this.q("UPDATE cc_calls SET status = 'mailbox', campaign_id = ?, ivr_menu = ?, ivr_secret = NULL, abandoned = ?, queued_at = CASE WHEN ? = 1 THEN COALESCE(queued_at, ?) ELSE NULL END WHERE tenant_id = ? AND id = ? AND ended_at IS NULL", camp.id, `mb:${why}`, lost, lost, Date.now(), this.d.tenantId, call.id).run()
    return this.offer((await this.d.call(call.id))!, intro)
  }
  /** Lo que se ofrece al entrar al buzón. También lo pide el proveedor al sacar de la cola a quien ya esperó de más */
  async offer(call: CallRow, intro = ''): Promise<IvrResult> {
    const camp = call.campaign_id ? await this.d.ops.campaign(null, call.campaign_id) : null
    if (!camp || call.status !== 'mailbox') return { steps: [{ do: 'hangup' }], queued: null }
    const { mode, text, max_sec } = campaignConfig(camp).mailbox
    const lead = sayStep(intro || (call.abandoned ? 'En este momento no podemos contestarle.' : ''))
    // Sin número (privado) no hay a quién devolverle la llamada
    const back = mode !== 'voicemail' && Boolean(normPhone(call.to_num))
    if (!back && mode === 'callback') {
      const r = await this.bye(call, 'Por favor llame de nuevo desde un número que no sea privado.', 'Número privado')
      return { ...r, steps: [...lead, ...r.steps] }
    }
    const say = (back === (mode !== 'voicemail') && text) || (!back ? 'Deje su mensaje después del tono.' : mode === 'callback' ? 'Marque 1 y le devolvemos la llamada.' : 'Deje su mensaje después del tono, o marque 1 y le devolvemos la llamada.')
    const place = back ? `mb:${mode}` : 'mb:rec'
    await this.at(call, place)
    if (!back) return { steps: [...lead, ...sayStep(say), { do: 'record', max_sec }], queued: null }
    // El aviso va dentro de la captura: así el 1 cuenta desde la primera palabra
    return { steps: [{ do: 'gather', prompt: [...lead, ...sayStep(say)], timeout_sec: mode === 'callback' ? 6 : 2, hash: false }], queued: null }
  }
  private async mailboxKey(call: CallRow, digit: string | null, rec: { duration_sec: number | null } | null): Promise<IvrResult> {
    const camp = call.campaign_id ? await this.d.ops.campaign(null, call.campaign_id) : null
    const end = async (text: string): Promise<IvrResult> => {
      await this.d.closeMailbox(call, camp)
      return { steps: [...sayStep(text), { do: 'hangup' }], queued: null }
    }
    if (!camp) return end('')
    const place = call.ivr_menu ?? ''
    const { mode, max_sec } = campaignConfig(camp).mailbox
    // Recién sacado de la cola: el proveedor todavía no pide el buzón
    if (['mb:closed', 'mb:busy', 'mb:menu'].includes(place)) return this.offer(call)
    // Después del tono, el 1 pide la llamada; si antes habló, se queda el mensaje (que también deja pendiente)
    if (digit === '1' && (place !== 'mb:rec' || (mode === 'both' && (rec?.duration_sec ?? 0) < SHORT_MSG_SEC))) {
      await this.leave(call, camp, 'callback', null)
      return end('Listo. Le devolvemos la llamada a este número lo antes posible. Hasta luego.')
    }
    if (place === 'mb:both') {
      await this.at(call, 'mb:rec')
      return { steps: [{ do: 'record', max_sec, back: true }], queued: null }
    }
    // Un tono suelto o silencio (Twilio lo recorta a 0 s) no es un mensaje
    if (place === 'mb:rec' && rec && (rec.duration_sec == null || rec.duration_sec >= 1)) {
      await this.leave(call, camp, 'message', rec.duration_sec)
      return end('Gracias. Recibimos su mensaje. Hasta luego.')
    }
    return end('Hasta luego.')
  }
  /** Deja el pendiente en la Agenda del equipo, para cuando la campaña esté abierta */
  private async leave(call: CallRow, camp: CampaignRow, kind: 'message' | 'callback', sec: number | null) {
    const r = await this.q('UPDATE cc_calls SET voicemail = ? WHERE tenant_id = ? AND id = ? AND voicemail IS NULL', kind, this.d.tenantId, call.id).run()
    if (!r.meta.changes) return
    call.voicemail = kind
    await this.path(call, kind === 'message' ? 'Dejó mensaje de voz' : 'Pidió que le devuelvan la llamada')
    const phone = normPhone(call.to_num)
    if (!phone || this.o.dry) return
    const person = await new PeopleRepo(this.d.env.DB, this.d.tenantId, call.cc_id).upsert(phone, { keep: true })
    const cfg = campaignConfig(camp)
    const ivr = ivrConfig(await this.ivr(call.ivr_id ?? ''))
    const t = Date.now()
    const due = Math.max(nextOpening(cfg.schedule, t), ivr ? nextOpening(ivr.schedule, t) : t)
    const note = kind === 'message' ? `Dejó un mensaje de voz${sec ? ` (${Math.floor(sec / 60)}:${String(Math.round(sec) % 60).padStart(2, '0')})` : ''}` : 'Pidió que le devolvamos la llamada'
    await new AgendaRepo(this.d.env.DB, this.d.tenantId, call.cc_id).fromCall({ campaign_id: camp.id, person_id: person.id, due_at: due, tz: cfg.schedule.tz, note, source: kind === 'message' ? 'voicemail' : 'callback', call_id: call.id })
  }
}

/** «Comparar» */
export function compare(s: Extract<IvrStep, { kind: 'check' }>, vars: CallVars): boolean {
  const a = vars.get(s.var).trim()
  if (s.op === 'filled') return a !== ''
  const b = vars.fill(s.value).trim()
  if (s.op === 'phone') return phoneKey(a).length >= 8 && phoneKey(a) === phoneKey(b)
  if (s.op === 'gt' || s.op === 'lt') {
    const [x, y] = [toNumber(a), toNumber(b)]
    return x != null && y != null && (s.op === 'gt' ? x > y : x < y)
  }
  // Vacío nunca es igual: un NIP que la API no mandó no puede darse por bueno
  const same = a !== '' && a.toLowerCase() === b.toLowerCase()
  return s.op === 'eq' ? same : !same
}
