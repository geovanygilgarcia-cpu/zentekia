/*
  «¿Por qué no entra mi llamada?»: revisa, en este momento, todo lo que hace falta para que una llamada a la campaña
  llegue a un asesor. Solo consulta. Sigue el mismo orden que una llamada real (routes/telephony.ts → handleInbound):

    Twilio manda el número aquí → número directo o IVR → horario → campaña → cola → asesor libre

  Cada revisión termina en ok, warn (entra, pero hay algo que saber), bad (aquí se detiene) o unknown (no se puede
  comprobar desde aquí: nunca se da por bueno).
*/
import type { CampaignRow } from '../db/cc-ops-repo'
import { NumbersRepo, type NumberRow } from '../db/numbers-repo'
import { campaignConfig, inSchedule, localClock, type CampaignConfig } from '../lib/cc-campaign'
import { stateLabel, stateOf } from '../inbox/cc-runtime'
import { AGENT_STALE_MS, CALL_LABEL, LIVE_STATUSES, publicBase, type CallRow, type Dialer } from './dialer'
import { ivrCampaigns, ivrConfig, type IvrConfig, type IvrRow } from './ivr'
import { telephonyStatus } from './provider'
import { TwilioProvider, type NumberWebhooks } from './twilio'

export type CheckState = 'ok' | 'warn' | 'bad' | 'unknown'
export interface Check {
  key: string
  state: CheckState
  title: string
  detail?: string
  /** Pantalla donde se arregla */
  fix?: { label: string; href: string }
  /** Dirección para pegar en Twilio (solo administradores) */
  copy?: string
}
export interface CheckRoute {
  type: 'number' | 'ivr'
  title: string
  state: CheckState
  checks: Check[]
}

type Schedule = Pick<CampaignConfig['schedule'], 'tz' | 'days'>
const DAYS = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado']
/** Consultas a Twilio por revisión */
const MAX_LOOKUPS = 10

const RANK: CheckState[] = ['ok', 'warn', 'unknown', 'bad']
export const worst = (list: Array<{ state: CheckState }>): CheckState => list.reduce<CheckState>((a, x) => (RANK.indexOf(x.state) > RANK.indexOf(a) ? x.state : a), 'ok')
const names = (list: string[]) => (list.length > 4 ? `${list.slice(0, 4).join(', ')} y ${list.length - 4} más` : list.join(', '))

/** «hoy atiende de 09:00 a 19:00» · «abre el lunes a las 09:00» */
export function scheduleText(s: Schedule, at = Date.now()): string {
  const { d, now } = localClock(s.tz, at)
  const on = (day: number) => s.days.filter((x) => x.d === day).sort((a, b) => a.from.localeCompare(b.from))
  const today = on(d)
  const open = today.find((x) => now >= x.from && now < x.to)
  if (open) return `Son las ${now} y hoy cierra a las ${open.to}.`
  const base = today.length ? `Son las ${now} y hoy atiende ${today.map((x) => `de ${x.from} a ${x.to}`).join(' y ')}.` : `Son las ${now} y los ${plural(d)} no atiende.`
  for (let i = 0; i <= 7; i++) {
    const next = on((d + i) % 7).find((x) => i > 0 || x.from > now)
    if (next) return `${base} Abre ${i === 0 ? 'hoy' : i === 1 ? 'mañana' : `el ${DAYS[(d + i) % 7]}`} a las ${next.from}.`
  }
  return base
}
const plural = (d: number) => (d === 0 || d === 6 ? `${DAYS[d]}s` : DAYS[d])

/** Ratos en que `a` está abierto y `b` ya no (misma zona horaria). Menos de 2 minutos no cuenta: 23:59 = fin del día */
export function scheduleGaps(a: Schedule['days'], b: Schedule['days']): Array<{ d: number; from: string; to: string }> {
  if (!b.length) return []
  const all = [0, 1, 2, 3, 4, 5, 6].map((d) => ({ d, from: '00:00', to: '24:00' }))
  const min = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3))
  const out: Array<{ d: number; from: string; to: string }> = []
  for (const x of [...(a.length ? a : all)].sort((p, q) => ((p.d + 6) % 7) - ((q.d + 6) % 7) || p.from.localeCompare(q.from))) {
    let cur = x.from
    const add = (to: string) => min(to) - min(cur) > 1 && out.push({ d: x.d, from: cur, to })
    for (const y of b.filter((z) => z.d === x.d).sort((p, q) => p.from.localeCompare(q.from))) {
      if (y.to <= cur || y.from >= x.to) continue
      if (y.from > cur) add(y.from)
      cur = y.to
    }
    if (cur < x.to) add(x.to)
  }
  return out
}

/** Menús a los que de verdad se puede llegar desde el principal */
function reachable(cfg: IvrConfig): IvrConfig {
  const seen = new Set([cfg.menus[0]!.id])
  for (const id of seen) for (const o of cfg.menus.find((m) => m.id === id)?.options ?? []) if (o.action.type === 'menu') seen.add(o.action.menu_id)
  return { ...cfg, menus: cfg.menus.filter((m) => seen.has(m.id)) }
}

export async function inboundCheck(d: Dialer, campaign: CampaignRow, o: { pauses: Array<{ id: string; label: string }>; showUrls: boolean }) {
  const t = Date.now()
  const q = (sql: string, ...v: unknown[]) => d.env.DB.prepare(sql).bind(...v)
  const cfg = campaignConfig(campaign)
  const page = (tab: string) => `#/campanas/${campaign.id}/${tab}`
  const [inv, ivrRows] = await Promise.all([
    new NumbersRepo(d.env.DB, d.tenantId, campaign.cc_id).list(),
    q('SELECT * FROM cc_ivrs WHERE tenant_id = ? AND cc_id = ? ORDER BY created_at', d.tenantId, campaign.cc_id).all<IvrRow>().then((r) => r.results),
  ])

  /* ---------- lo que es igual para todos los caminos ---------- */
  const checks: Check[] = []
  checks.push(
    campaign.status === 'active'
      ? { key: 'campaign', state: 'ok', title: 'La campaña está activa' }
      : { key: 'campaign', state: 'bad', title: 'La campaña no está activa', detail: 'Mientras no se active, quien llama oye que no está disponible. Usa «Activar campaña», arriba a la derecha.' },
  )
  const tel = telephonyStatus(d.env)
  checks.push(
    !tel.live
      ? { key: 'telephony', state: 'bad', title: 'La telefonía es simulada', detail: 'Este ambiente no está conectado a Twilio: aquí solo funcionan las pruebas del IVR, no las llamadas reales. Lo conecta Zentekia.' }
      : tel.softphone
        ? { key: 'telephony', state: 'ok', title: 'Twilio está conectado' }
        : { key: 'telephony', state: 'bad', title: 'Falta conectar el softphone de los asesores', detail: 'Twilio está conectado, pero sin la llave de API y la TwiML App nadie puede contestar desde el navegador. Lo configura Zentekia.' },
  )
  const open = inSchedule(cfg, t)
  const queueOff = cfg.schedule.off_hours === 'queue'
  checks.push(
    !cfg.schedule.days.length
      ? { key: 'schedule', state: 'ok', title: 'La campaña atiende las 24 horas' }
      : open
        ? { key: 'schedule', state: 'ok', title: 'La campaña está en horario', detail: scheduleText(cfg.schedule, t) }
        : queueOff
          ? { key: 'schedule', state: 'warn', title: 'La campaña está fuera de horario, pero las llamadas sí pasan a la cola', detail: scheduleText(cfg.schedule, t), fix: { label: 'Ver horario', href: page('equipo') } }
          : { key: 'schedule', state: 'bad', title: 'La campaña está fuera de horario', detail: `${scheduleText(cfg.schedule, t)} Quien llama oye el mensaje de fuera de horario y se corta.`, fix: { label: 'Cambiar horario', href: page('equipo') } },
  )
  checks.push(await agentsCheck())

  /* ---------- por dónde llegan las llamadas ---------- */
  const direct = inv.filter((n) => n.can_in && n.dest_type === 'campaign' && n.dest_id === campaign.id)
  const ivrs = ivrRows.flatMap((r) => {
    const c = ivrConfig(r)
    const to = c && ivrCampaigns(reachable(c)).find((x) => x.id === campaign.id)
    return c && to ? [{ r, c, via: to.via }] : []
  })
  const free = inv.filter((n) => n.can_in && !n.dest_type)
  const lookup = await twilioLookups([...direct, ...ivrs.flatMap((i) => numbersOf(i.r, i.c))])

  const routes: CheckRoute[] = []
  const route = (type: CheckRoute['type'], title: string, list: Check[]) => routes.push({ type, title, state: worst(list), checks: list })
  for (const n of direct) {
    const list: Check[] = [
      ivrs.length
        ? { key: 'direct', state: 'warn', title: 'Este número se salta el IVR', detail: `Entra directo a la campaña: quien llama no oye el menú de «${ivrs[0]!.r.name}». Si quieres que lo oiga, libera el número y asígnalo al IVR.`, fix: { label: 'Ir a Números', href: '#/numeros' } }
        : { key: 'direct', state: 'ok', title: 'Entra directo a la campaña, sin menú' },
    ]
    list.push(...twilioCheck(n))
    route('number', n.number, list)
  }
  for (const { r, c, via } of ivrs) {
    const edit = { label: 'Abrir el IVR', href: `#/ivr/${r.id}` }
    const nums = numbersOf(r, c)
    const list: Check[] = [
      r.status === 'active'
        ? { key: 'ivr', state: 'ok', title: 'El IVR está activo', detail: `Llega a esta campaña con: ${via.join(', ')}.` }
        : { key: 'ivr', state: 'bad', title: 'El IVR está en pausa', detail: 'Mientras esté en pausa no contesta ni se oye su menú. Ábrelo, actívalo y guarda.', fix: edit },
    ]
    const ivrOpen = inSchedule({ schedule: c.schedule }, t)
    const gaps = queueOff || c.schedule.tz !== cfg.schedule.tz ? [] : scheduleGaps(c.schedule.days, cfg.schedule.days)
    if (!ivrOpen) list.push({ key: 'ivr_schedule', state: 'bad', title: 'El IVR está fuera de horario', detail: `${scheduleText(c.schedule, t)} El IVR tiene su propio horario, aparte del de la campaña.`, fix: edit })
    else if (!queueOff && c.schedule.tz !== cfg.schedule.tz && (c.schedule.days.length || cfg.schedule.days.length))
      list.push({ key: 'ivr_schedule', state: 'warn', title: 'El IVR y la campaña usan zonas horarias distintas', detail: `El IVR usa ${c.schedule.tz} y la campaña ${cfg.schedule.tz}: pueden abrir y cerrar a horas diferentes.`, fix: edit })
    else if (gaps.length) {
      const g = gaps[0]!
      list.push({ key: 'ivr_schedule', state: 'warn', title: 'El IVR atiende a horas en que la campaña está cerrada', detail: `Por ejemplo, los ${plural(g.d)} de ${g.from} a ${g.to}: se oye el menú, pero al elegir esta campaña la llamada se corta.`, fix: { label: 'Cambiar horario de la campaña', href: page('equipo') } })
    } else list.push({ key: 'ivr_schedule', state: 'ok', title: c.schedule.days.length ? 'El IVR está en horario' : 'El IVR atiende las 24 horas' })
    if (!nums.length)
      list.push(
        ivrOwnsNothing(c)
          ? { key: 'ivr_numbers', state: 'unknown', title: 'El IVR no tiene un número propio', detail: 'Contesta cualquier número que no tenga otro destino, pero no hay ninguno dado de alta así: no puedo comprobar por dónde le llegan.', fix: { label: 'Ir a Números', href: '#/numeros' } }
          : { key: 'ivr_numbers', state: 'bad', title: 'Los números del IVR ya no reciben llamadas', fix: { label: 'Ir a Números', href: '#/numeros' } },
      )
    for (const n of nums) list.push(...twilioCheck(n))
    route('ivr', `IVR «${r.name}»${nums.length ? ` · ${names(nums.map((n) => n.number))}` : ''}`, list)
  }
  if (!routes.length) checks.push({ key: 'route', state: 'bad', title: 'Ningún número ni IVR manda llamadas a esta campaña', detail: 'Elige un número de entrada en «Canales» → «Telefonía», o agrega la campaña a un IVR.', fix: { label: 'Elegir número', href: page('general') } })

  /* ---------- la última que sí llegó ---------- */
  const keys = [...new Set([...direct, ...ivrs.flatMap((i) => numbersOf(i.r, i.c))].map((n) => n.number.slice(-10)))].slice(0, 50)
  const last = await q(
    `SELECT * FROM cc_calls WHERE tenant_id = ? AND cc_id = ? AND direction = 'in' AND provider = 'twilio' AND (campaign_id = ?${keys.length ? ` OR substr(did, -10) IN (${keys.map(() => '?').join(',')})` : ''}) ORDER BY created_at DESC LIMIT 1`,
    d.tenantId, campaign.cc_id, campaign.id, ...keys,
  ).first<CallRow>()

  // Un camino roto no impide que entre por otro
  const common = worst(checks)
  const alive = routes.filter((r) => r.state !== 'bad')
  const state: CheckState = common === 'bad' || !alive.length ? 'bad' : worst([{ state: common }, ...alive, ...(alive.length < routes.length ? [{ state: 'warn' as const }] : [])])
  return { state, checks, routes, last: last && { at: last.created_at, label: CALL_LABEL[last.status] ?? last.status, path: last.ivr_path }, checked_at: t }

  /** Números que contesta un IVR: los suyos o, si no tiene, los que no van a otro lado */
  function numbersOf(r: IvrRow, c: IvrConfig): NumberRow[] {
    return ivrOwnsNothing(c) ? free : inv.filter((n) => n.can_in && n.dest_type === 'ivr' && n.dest_id === r.id)
  }

  /** Asesores conectados a esta campaña, y por qué no están libres */
  async function agentsCheck(): Promise<Check> {
    const marks = LIVE_STATUSES.map(() => '?').join(',')
    const [freeIds, rows] = await Promise.all([
      d.freeAgents(campaign.id),
      q(
        `SELECT a.user_id, a.campaign_id, a.idle_since, COALESCE(u.name, u.email) AS name, p.status, p.aux, c.name AS campaign,
           EXISTS (SELECT 1 FROM cc_calls k WHERE k.tenant_id = a.tenant_id AND (k.agent_user_id = a.user_id OR k.reserved_user_id = a.user_id) AND k.status IN (${marks})) AS in_call,
           EXISTS (SELECT 1 FROM cc_contacts x WHERE x.tenant_id = a.tenant_id AND x.campaign_id = a.campaign_id AND x.status = 'in_progress' AND x.assigned_user_id = a.user_id) AS open_contact
         FROM cc_dialer_agents a
           JOIN users u ON u.tenant_id = a.tenant_id AND u.id = a.user_id
           JOIN cc_campaigns c ON c.tenant_id = a.tenant_id AND c.id = a.campaign_id
           LEFT JOIN agent_presence p ON p.tenant_id = a.tenant_id AND p.user_id = a.user_id
         WHERE a.tenant_id = ? AND c.cc_id = ? AND a.seen_at > ? ORDER BY a.joined_at`,
        ...LIVE_STATUSES, d.tenantId, campaign.cc_id, t - AGENT_STALE_MS,
      )
        .all<{ user_id: string; campaign_id: string; idle_since: number; name: string; status: string | null; aux: string | null; campaign: string; in_call: number; open_contact: number }>()
        .then((r) => r.results),
    ])
    const here = rows.filter((r) => r.campaign_id === campaign.id)
    const fix = { label: 'Abrir la campaña como asesor', href: `#/mis-campanas/${campaign.id}/llamadas` }
    if (freeIds.length) return { key: 'agents', state: 'ok', title: freeIds.length === 1 ? 'Hay 1 asesor libre' : `Hay ${freeIds.length} asesores libres`, detail: names(here.filter((r) => freeIds.includes(r.user_id)).map((r) => r.name)) }
    if (!here.length) {
      const away = rows.map((r) => `${r.name} está en «${r.campaign}»`)
      return { key: 'agents', state: 'bad', title: 'Nadie está conectado a esta campaña', detail: `La llamada se queda en la cola hasta que se acaba la espera. El asesor debe abrir la campaña en su menú, pulsar «Conectarme a la campaña» y ponerse «Disponible».${away.length ? ` Conectados en otra campaña: ${names(away)}.` : ''}`, fix }
    }
    const why = here.map((r) => {
      const s = stateOf(r.status ? { status: r.status, aux: r.aux } : null)
      if (r.in_call) return { text: `${r.name}: en una llamada`, soon: true }
      if (s !== 'available') return { text: `${r.name}: su estado es «${stateLabel(s, o.pauses)}»`, soon: s === 'wrap' }
      if (r.open_contact) return { text: `${r.name}: le falta guardar el resultado de su último contacto`, soon: false }
      return { text: `${r.name}: en postllamada`, soon: true }
    })
    const soon = why.some((w) => w.soon)
    return { key: 'agents', state: soon ? 'warn' : 'bad', title: soon ? 'Los asesores están ocupados: la llamada espera en la cola' : 'Hay asesores conectados, pero ninguno puede recibir', detail: `${names(why.map((w) => w.text))}.`, fix }
  }

  /** Configuración en Twilio de cada número (undefined = no se consultó) */
  async function twilioLookups(list: NumberRow[]) {
    const out = new Map<string, NumberWebhooks | null | 'error'>()
    const api = d.tel
    if (!(api instanceof TwilioProvider)) return out
    const nums = [...new Set(list.filter((n) => n.source !== 'external').map((n) => n.number))].slice(0, MAX_LOOKUPS)
    await Promise.all(
      nums.map(async (n) =>
        out.set(n, await api.inboundConfig(n).catch((e) => (console.error(JSON.stringify({ level: 'error', msg: 'inbound_check', error: e instanceof Error ? e.message : String(e) })), 'error' as const))),
      ),
    )
    return out
  }

  /** ¿Twilio manda las llamadas de este número a este Contact Center? */
  function twilioCheck(n: NumberRow): Check[] {
    if (!tel.live) return []
    const base = `${publicBase(d.env, d.origin)}/v1/tel/twilio`
    const want = `${base}/inbound/${d.tenantId}/${campaign.cc_id}`
    const urlCopy = o.showUrls ? { copy: want } : {}
    const how = 'En Twilio, abre el número y pega la dirección de este Contact Center en «A call comes in», con POST.'
    const say = (state: CheckState, title: string, detail?: string, copy: { copy?: string } = {}): Check => ({ key: 'twilio', state, title, detail, ...copy })
    if (n.source === 'external') return [say('unknown', `${n.number} llega por otro proveedor`, 'No puedo ver su configuración desde aquí. Confirma con tu proveedor que manda las llamadas a la dirección de este Contact Center.', urlCopy)]
    const w = lookup.get(n.number)
    if (w === undefined) return [say('unknown', `No se revisó ${n.number} en Twilio`, `Se revisan hasta ${MAX_LOOKUPS} números a la vez.`)]
    if (w === 'error') return [say('unknown', `No pude consultar ${n.number} en Twilio`, 'Twilio no contestó. Vuelve a revisar en un momento; si sigue igual, revisa en Twilio a dónde manda las llamadas.', urlCopy)]
    if (!w) return [say('bad', `${n.number} no está en la cuenta de Twilio conectada`, 'Está dado de alta aquí, pero Twilio no lo tiene como número propio, así que sus llamadas no llegan.')]
    if (w.trunk_sid) return [say('bad', `${n.number} está en una troncal SIP de Twilio`, `Twilio manda sus llamadas a la troncal y no a este Contact Center. Quítalo de la troncal. ${how}`, urlCopy)]
    if (w.voice_application_sid) return [say('bad', `${n.number} usa una TwiML App en Twilio`, `Con eso Twilio ignora «A call comes in». Cambia «Configure with» a Webhook. ${how}`, urlCopy)]
    const got = (w.voice_url ?? '').trim().split('?')[0]!.replace(/\/+$/, '')
    if (!got) return [say('bad', `${n.number} no tiene a dónde mandar las llamadas en Twilio`, how, urlCopy)]
    if (got !== want) {
      const other = got.startsWith(`${base}/inbound/`)
      return [say('bad', other ? `Twilio manda ${n.number} a otro Contact Center` : `Twilio manda ${n.number} a otra dirección`, `${other ? '' : `Hoy apunta a ${hostOf(got)}. `}${how}`, urlCopy)]
    }
    if ((w.voice_method ?? 'POST').toUpperCase() !== 'POST') return [say('bad', `${n.number} llama con GET en Twilio`, 'La dirección es la correcta, pero el método debe ser POST. Cámbialo junto a «A call comes in».')]
    const out = [say('ok', `Twilio manda ${n.number} a este Contact Center`)]
    const status = `${base}/inbound-status`
    if ((w.status_callback ?? '').trim() !== status) out.push({ key: 'twilio_status', state: 'warn', title: `A ${n.number} le falta «Call status changes» en Twilio`, detail: 'La llamada sí entra, pero si el cliente cuelga antes de tiempo puede tardar en verse como terminada.', ...(o.showUrls ? { copy: status } : {}) })
    return out
  }
}

const ivrOwnsNothing = (c: IvrConfig) => !c.numbers.length
const hostOf = (u: string) => {
  try {
    return new URL(u).host
  } catch {
    return 'una dirección que no es válida'
  }
}
