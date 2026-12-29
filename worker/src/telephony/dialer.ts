/*
  Motor del marcador (v15): llamadas salientes del marcador, click-to-call y entrada al asesor libre.
  También reparte la cola de entrantes que arma el IVR (v16, ivr.ts): matchWaiting, abandon y requeue.

  Ciclo (tickCampaign), como máximo cada 1.5 s por campaña. Lo disparan el softphone de cada asesor conectado
  (consulta su sesión cada 2 s), los webhooks de Twilio y el cron:
    1. Simulado: avanza las llamadas que ya «timbraron» (simulated.ts).
    2. Personas que contestaron y esperan: se entregan al asesor libre que lleva más tiempo sin llamada; si pasa
       abandon_wait_sec sin asesor → mensaje de abandono, se cuelga y se tipifica sola (abandonada).
    3. Si el marcador corre, la campaña está en horario y dentro del horario permitido: calcula el ritmo
       (pacing.ts), toma contactos (pendientes, que ya les toca, con intentos, fuera de la lista de exclusión y
       sin pasar el máximo diario) y lanza las llamadas.

  Resultados sin asesor (no contesta, ocupado, buzón, inválido, abandono, mensaje entregado) se tipifican solos
  (usuario «system») y reprograman el contacto con las reglas de reintento de la campaña. Las llamadas que
  atendió un asesor las tipifica él desde «Marcador» (el contacto queda en sus manos).
*/
import type { Env } from '../env'
import { CALLS_TODAY, CcOpsRepo, phoneKey, type CampaignRow, type ContactRow } from '../db/cc-ops-repo'
import { campaignConfig, findDisposition, inSchedule, nextOpening, type CampaignConfig } from '../lib/cc-campaign'
import { AgendaRepo, type AgendaItem } from '../db/agenda-repo'
import { NumbersRepo } from '../db/numbers-repo'
import { PeopleRepo, type PersonRow } from '../db/people-repo'
import { normPhone, storedPhone } from '../lib/phone'
import { parseJson } from '../db/types'
import { missedCallWhatsApp } from '../lib/cc-missed'
import { stateOf } from '../inbox/cc-runtime'
import { userEvent } from '../inbox/core'
import { pacing, withinLegalHours, type PacingResult } from './pacing'
import { identityOf, telephonyFor, type MonitorMode, type TelephonyProvider } from './provider'
import { SIM_SIP, simOutcome, type SimOutcome } from './simulated'
import { sipCode } from '../lib/sip-codes'

export interface CallRow {
  id: string
  tenant_id: string
  cc_id: string
  campaign_id: string | null
  contact_id: string | null
  direction: 'out' | 'in'
  kind: 'predictive' | 'progressive' | 'auto' | 'manual' | 'inbound'
  provider: string
  provider_sid: string | null
  agent_leg_sid: string | null
  from_num: string | null
  to_num: string
  status: CallStatus
  amd: string | null
  agent_user_id: string | null
  reserved_user_id: string | null
  abandoned: number
  auto_code: string | null
  recording_url: string | null
  sim_outcome: string | null
  sim_at: number | null
  wait_until: number | null
  created_at: number
  answered_at: number | null
  bridged_at: number | null
  ended_at: number | null
  /* Entrantes con IVR (v16) */
  did: string | null
  ivr_id: string | null
  ivr_menu: string | null
  ivr_tries: number
  ivr_path: string | null
  queued_at: number | null
  /* v25: datos del IVR (ivr-vars.ts), mensaje de voz o «devuélvanme la llamada», y el WhatsApp por llamada perdida */
  ivr_data: string | null
  ivr_secret: string | null
  voicemail: 'message' | 'callback' | null
  missed_wa: string | null
  /** v27: respuesta SIP final que reportó el proveedor (lib/sip-codes.ts) */
  sip_code: number | null
}

export type CallStatus = 'ivr' | 'mailbox' | 'queued' | 'ringing' | 'answered' | 'waiting' | 'bridged' | 'completed' | 'no_answer' | 'busy' | 'failed' | 'machine' | 'abandoned' | 'delivered'
export const LIVE_STATUSES: CallStatus[] = ['ivr', 'mailbox', 'queued', 'ringing', 'answered', 'waiting', 'bridged']
export const CALL_LABEL: Record<CallStatus, string> = {
  ivr: 'En el menú (IVR)',
  mailbox: 'En el buzón de voz',
  queued: 'En cola de marcación',
  ringing: 'Timbrando',
  answered: 'Contestó (detectando buzón)',
  waiting: 'Esperando asesor',
  bridged: 'En llamada',
  completed: 'Terminada',
  no_answer: 'No contesta',
  busy: 'Ocupado',
  failed: 'Fallida',
  machine: 'Buzón de voz',
  abandoned: 'Abandonada',
  delivered: 'Mensaje entregado',
}

type AutoKey = 'no_answer' | 'busy' | 'machine' | 'failed' | 'abandoned' | 'delivered'
/** Tipificaciones del sistema cuando la campaña no eligió una de su árbol */
const SYSTEM_CODES: Record<AutoKey, { code: string; label: string; outcome: 'no_contact' | 'callback' | 'effective' }> = {
  no_answer: { code: 'auto_no_contesta', label: 'No contesta (automático)', outcome: 'no_contact' },
  busy: { code: 'auto_ocupado', label: 'Ocupado (automático)', outcome: 'no_contact' },
  machine: { code: 'auto_buzon', label: 'Buzón de voz (automático)', outcome: 'no_contact' },
  failed: { code: 'auto_numero_invalido', label: 'Llamada fallida (automático)', outcome: 'no_contact' },
  abandoned: { code: 'auto_abandonada', label: 'Abandonada: sin asesor libre (automático)', outcome: 'callback' },
  delivered: { code: 'auto_mensaje_entregado', label: 'Mensaje entregado (automático)', outcome: 'effective' },
}

const TICK_MS = 1500
/**
 * Asesor que no consulta su sesión en este tiempo se considera desconectado del marcador. Mayor a 1 min: con la pestaña
 * en segundo plano el navegador consulta una vez por minuto (al cerrarla, la app avisa y sale de inmediato).
 */
export const AGENT_STALE_MS = 75_000
/** Ventana de la estadística del ritmo */
const WINDOW_MS = 60 * 60_000
const NO_CALLER_ID = 'La campaña no tiene un número de salida disponible. Se elige en la campaña, en «Canales» → «Telefonía».'
/** Una agenda que se marca sola se intenta durante este tiempo; después queda vencida para que la vea una persona */
const AGENDA_DIAL_MS = 15 * 60_000

export class DialerError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
  ) {
    super(message)
  }
}

/** URL pública de los webhooks */
/** Origen público de los webhooks: TELEPHONY_PUBLIC_URL, o chat.<dominio> en producción, o el mismo host (dev) */
export const publicBase = (env: Env, origin: string) => (env.TELEPHONY_PUBLIC_URL || (env.BASE_DOMAIN?.trim() ? `https://chat.${env.BASE_DOMAIN.trim()}` : origin)).replace(/\/+$/, '')
export const hookUrls = (env: Env, origin: string, callId: string) => {
  const b = `${publicBase(env, origin)}/v1/tel/twilio`
  return { answer: `${b}/voice/${callId}`, status: `${b}/status/${callId}`, amd: `${b}/amd/${callId}`, recording: `${b}/recording/${callId}` }
}

export class Dialer {
  readonly ops: CcOpsRepo
  readonly tel: TelephonyProvider
  constructor(
    readonly env: Env,
    readonly tenantId: string,
    readonly origin: string,
  ) {
    this.ops = new CcOpsRepo(env.DB, tenantId)
    this.tel = telephonyFor(env)
  }
  /** Lo que puede correr después de contestarle al proveedor (ctx.waitUntil). Sin esto, se espera */
  defer: ((p: Promise<unknown>) => void) | null = null
  private q(sql: string, ...params: unknown[]) {
    return this.env.DB.prepare(sql).bind(...params)
  }

  call(id: string) {
    return this.q('SELECT * FROM cc_calls WHERE tenant_id = ? AND id = ?', this.tenantId, id).first<CallRow>()
  }
  liveCalls(ccId: string, campaignId?: string | null) {
    return this.q(
      `SELECT * FROM cc_calls WHERE tenant_id = ? AND cc_id = ? AND status IN (${LIVE_STATUSES.map(() => '?').join(',')})${campaignId ? ' AND campaign_id = ?' : ''} ORDER BY created_at`,
      this.tenantId, ccId, ...LIVE_STATUSES, ...(campaignId ? [campaignId] : []),
    ).all<CallRow>().then((r) => r.results)
  }
  recentCalls(ccId: string, f: { campaignId?: string | null; limit?: number }) {
    return this.q(`SELECT * FROM cc_calls WHERE tenant_id = ? AND cc_id = ?${f.campaignId ? ' AND campaign_id = ?' : ''} ORDER BY created_at DESC LIMIT ?`, this.tenantId, ccId, ...(f.campaignId ? [f.campaignId] : []), f.limit ?? 100)
      .all<CallRow>()
      .then((r) => r.results)
  }

  /* ---------- sesión del asesor ---------- */

  async join(campaignId: string, userId: string) {
    const t = Date.now()
    // Un asesor está en el marcador de una sola campaña a la vez
    await this.q('DELETE FROM cc_dialer_agents WHERE tenant_id = ? AND user_id = ? AND campaign_id <> ? AND call_id IS NULL', this.tenantId, userId, campaignId).run()
    await this.q(
      'INSERT INTO cc_dialer_agents (tenant_id, campaign_id, user_id, joined_at, seen_at, idle_since) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(tenant_id, campaign_id, user_id) DO UPDATE SET seen_at = excluded.seen_at',
      this.tenantId, campaignId, userId, t, t, t,
    ).run()
  }
  async leave(campaignId: string, userId: string) {
    await this.q('DELETE FROM cc_dialer_agents WHERE tenant_id = ? AND campaign_id = ? AND user_id = ? AND call_id IS NULL', this.tenantId, campaignId, userId).run()
  }
  async seen(campaignId: string, userId: string) {
    const r = await this.q('UPDATE cc_dialer_agents SET seen_at = ? WHERE tenant_id = ? AND campaign_id = ? AND user_id = ?', Date.now(), this.tenantId, campaignId, userId).run()
    return r.meta.changes > 0
  }
  /** Después de tipificar: la postllamada de la campaña antes de recibir otra llamada */
  async afterResult(campaignId: string, userId: string, wrapSec: number) {
    await this.q('UPDATE cc_dialer_agents SET idle_since = ? WHERE tenant_id = ? AND campaign_id = ? AND user_id = ?', Date.now() + wrapSec * 1000, this.tenantId, campaignId, userId).run()
  }
  agents(campaignId: string) {
    return this.q('SELECT * FROM cc_dialer_agents WHERE tenant_id = ? AND campaign_id = ?', this.tenantId, campaignId)
      .all<{ user_id: string; joined_at: number; seen_at: number; call_id: string | null; idle_since: number }>()
      .then((r) => r.results)
  }

  /** Asesores libres de la campaña: conectados, «Disponible», sin llamada, sin contacto por tipificar y fuera de postllamada */
  async freeAgents(campaignId: string): Promise<string[]> {
    const t = Date.now()
    const rows = await this.q(
      `SELECT a.user_id, p.status, p.aux FROM cc_dialer_agents a
         LEFT JOIN agent_presence p ON p.tenant_id = a.tenant_id AND p.user_id = a.user_id
       WHERE a.tenant_id = ? AND a.campaign_id = ? AND a.call_id IS NULL AND a.seen_at > ? AND a.idle_since <= ?
         AND NOT EXISTS (SELECT 1 FROM cc_contacts c WHERE c.tenant_id = a.tenant_id AND c.campaign_id = a.campaign_id AND c.status = 'in_progress' AND c.assigned_user_id = a.user_id)
         -- En una llamada de otra campaña (remarcado o agenda) tampoco está libre
         AND NOT EXISTS (SELECT 1 FROM cc_calls k WHERE k.tenant_id = a.tenant_id AND (k.agent_user_id = a.user_id OR k.reserved_user_id = a.user_id) AND k.status IN (${LIVE_STATUSES.map(() => '?').join(',')}))
       ORDER BY a.idle_since`,
      this.tenantId, campaignId, t - AGENT_STALE_MS, t, ...LIVE_STATUSES,
    ).all<{ user_id: string; status: string | null; aux: string | null }>()
    return rows.results.filter((r) => stateOf(r.status ? { status: r.status, aux: r.aux } : null) === 'available').map((r) => r.user_id)
  }

  /* ---------- ciclo ---------- */

  /** Corre un ciclo si toca (o siempre con force). Devuelve el ritmo calculado, si se calculó. */
  async tick(campaign: CampaignRow & { dialer_running?: number; dialer_tick_at?: number }, o: { force?: boolean } = {}): Promise<PacingResult | null> {
    const t = Date.now()
    if (!o.force) {
      const r = await this.q('UPDATE cc_campaigns SET dialer_tick_at = ? WHERE tenant_id = ? AND id = ? AND dialer_tick_at < ?', t, this.tenantId, campaign.id, t - TICK_MS).run()
      if (!r.meta.changes) return null
    }
    const cfg = campaignConfig(campaign)
    if (this.tel.name === 'simulated') await this.advanceSimulated(campaign.id)
    await this.matchWaiting(campaign, cfg)
    // Asesores que cerraron la pestaña sin salir
    await this.q('DELETE FROM cc_dialer_agents WHERE tenant_id = ? AND campaign_id = ? AND call_id IS NULL AND seen_at < ?', this.tenantId, campaign.id, t - AGENT_STALE_MS * 4).run()
    if (!campaign.dialer_running || campaign.status !== 'active') return null
    const mode = cfg.dialer.mode
    if (mode === 'preview' || mode === 'inbound') return null
    if (!inSchedule(cfg, t) || !withinLegalHours(cfg.dialer.legal_hours, cfg.schedule.tz, t)) return null
    // Con Twilio, los webhooks necesitan una URL pública https (cron sin TELEPHONY_PUBLIC_URL en dev: no marca)
    if (this.tel.live && !/^https:\/\//.test(publicBase(this.env, this.origin))) return null
    const p = await this.pace(campaign.id, cfg)
    if (p.lines > 0) await this.launch(campaign, cfg, p.lines)
    return p
  }

  /** Ritmo de la campaña con la estadística de la última hora */
  async pace(campaignId: string, cfg: CampaignConfig): Promise<PacingResult> {
    const s = await this.windowStats(campaignId)
    const free = cfg.dialer.mode === 'auto' ? 0 : (await this.freeAgents(campaignId)).length
    const p = pacing({ mode: cfg.dialer.mode, freeAgents: free, inFlight: s.inFlight, attempts: s.attempts, humans: s.humans, abandoned: s.abandoned, abandonTarget: cfg.dialer.abandon_target, maxRatio: cfg.dialer.max_ratio, autoLines: cfg.dialer.auto_lines })
    // Con Twilio y sin número de salida cada intento fallaría y gastaría la lista: no se marca
    if (p.lines > 0 && this.tel.live && !outPool(cfg).length && !this.env.TWILIO_CALLER_ID) return { ...p, lines: 0, reason: 'No se marca: falta el número de salida de la campaña.' }
    return p
  }

  async windowStats(campaignId: string, since = Date.now() - WINDOW_MS) {
    const r = await this.q(
      `SELECT COUNT(*) AS attempts,
         SUM(CASE WHEN status IN ('waiting','bridged','completed','abandoned','delivered') OR amd = 'human' THEN 1 ELSE 0 END) AS humans,
         SUM(abandoned) AS abandoned,
         SUM(CASE WHEN status = 'machine' THEN 1 ELSE 0 END) AS machines,
         SUM(CASE WHEN status IN ('queued','ringing','answered','waiting') THEN 1 ELSE 0 END) AS in_flight,
         SUM(CASE WHEN status = 'bridged' THEN 1 ELSE 0 END) AS talking
       FROM cc_calls WHERE tenant_id = ? AND campaign_id = ? AND kind NOT IN ('manual','inbound') AND created_at >= ?`,
      this.tenantId, campaignId, since,
    ).first<Record<string, number | null>>()
    const n = (k: string) => Number(r?.[k] ?? 0)
    // Las que siguen vivas de antes de la ventana también ocupan líneas
    const older = await this.q(`SELECT COUNT(*) AS n FROM cc_calls WHERE tenant_id = ? AND campaign_id = ? AND kind NOT IN ('manual','inbound') AND created_at < ? AND status IN ('queued','ringing','answered','waiting')`, this.tenantId, campaignId, since).first<{ n: number }>()
    return { attempts: n('attempts'), humans: n('humans'), abandoned: n('abandoned'), machines: n('machines'), inFlight: n('in_flight') + (older?.n ?? 0), talking: n('talking') }
  }

  /** Entrantes de la campaña desde `since`: ofrecidas, atendidas, abandonadas, en espera y espera promedio (ms) */
  async inboundStats(campaignId: string, since: number) {
    const r = await this.q(
      `SELECT COUNT(*) AS offered,
         SUM(CASE WHEN bridged_at IS NOT NULL THEN 1 ELSE 0 END) AS answered,
         SUM(abandoned) AS abandoned,
         SUM(CASE WHEN status = 'waiting' THEN 1 ELSE 0 END) AS waiting,
         AVG(bridged_at - queued_at) AS asa
       FROM cc_calls WHERE tenant_id = ? AND campaign_id = ? AND kind = 'inbound' AND queued_at >= ?`,
      this.tenantId, campaignId, since,
    ).first<Record<string, number | null>>()
    const n = (k: string) => Number(r?.[k] ?? 0)
    return { offered: n('offered'), answered: n('answered'), abandoned: n('abandoned'), waiting: n('waiting'), asa_ms: r?.asa == null ? null : Math.round(r.asa) }
  }

  /** Toma contactos y lanza las llamadas */
  private async launch(campaign: CampaignRow, cfg: CampaignConfig, lines: number) {
    const excluded = await this.ops.exclusionSet(campaign.cc_id)
    const contacts = await this.claimForDial(campaign.id, Math.min(lines, 20), cfg, excluded)
    for (const ct of contacts) await this.place(campaign, cfg, ct, cfg.dialer.mode === 'auto' ? 'auto' : cfg.dialer.mode === 'predictive' ? 'predictive' : 'progressive', null)
  }


  /** Contactos listos para marcar (mismo candado que claimNext: dos ciclos nunca toman el mismo contacto) */
  async claimForDial(campaignId: string, n: number, cfg: CampaignConfig, excluded: Set<string>): Promise<ContactRow[]> {
    const out: ContactRow[] = []
    const t = Date.now()
    const cands = await this.q(
      `SELECT c.* FROM cc_contacts c WHERE c.tenant_id = ? AND c.campaign_id = ? AND c.status = 'pending' AND c.next_at <= ? AND c.attempts < ? AND c.phone IS NOT NULL
         AND ${CALLS_TODAY} < ?
       ORDER BY c.next_at, c.created_at LIMIT ?`,
      this.tenantId, campaignId, t, cfg.dialer.retries, dayStartIn(cfg.schedule.tz, t), cfg.dialer.daily_max, n * 2 + 5,
    ).all<ContactRow>()
    for (const c of cands.results) {
      if (out.length >= n) break
      // Lista de exclusión (REPEP / no llamar) se revisa también al marcar, no solo al importar
      if (excluded.has(phoneKey(c.phone))) {
        await this.ops.contactResult(c.id, { status: 'excluded', next_at: 0, code: 'excluido' })
        continue
      }
      if (!countryAllowed(this.env, c.phone!)) {
        await this.ops.contactResult(c.id, { status: 'excluded', next_at: 0, code: 'pais_no_permitido' })
        continue
      }
      const r = await this.q("UPDATE cc_contacts SET status = 'in_progress', assigned_user_id = NULL, attempts = attempts + 1, last_at = ? WHERE tenant_id = ? AND id = ? AND status = 'pending'", t, this.tenantId, c.id).run()
      if (r.meta.changes > 0) out.push({ ...c, status: 'in_progress', attempts: c.attempts + 1 })
    }
    return out
  }

  /** Lanza una llamada a un contacto (marcador o click-to-call del asesor) */
  async place(campaign: CampaignRow, cfg: CampaignConfig, ct: ContactRow, kind: CallRow['kind'], reservedUserId: string | null, o: { from?: string } = {}): Promise<CallRow> {
    if (!countryAllowed(this.env, ct.phone!)) throw new DialerError(400, 'country', 'Ese número es de un país al que no se permite llamar.')
    const id = crypto.randomUUID()
    const t = Date.now()
    const to = e164(ct.phone!)
    const from = o.from || (await this.pickOut(campaign, cfg)) || ''
    const sim = this.tel.name === 'simulated' ? simOutcome(ct.phone!) : null
    const ring = Number(this.env.TELEPHONY_SIM_RING_MS ?? 4000)
    await this.q(
      `INSERT INTO cc_calls (id, tenant_id, cc_id, campaign_id, contact_id, direction, kind, provider, from_num, to_num, status, reserved_user_id, sim_outcome, sim_at, created_at)
       VALUES (?, ?, ?, ?, ?, 'out', ?, ?, ?, ?, 'queued', ?, ?, ?, ?)`,
      id, this.tenantId, campaign.cc_id, campaign.id, ct.id, kind, this.tel.name, from || null, to, reservedUserId, sim, sim ? t + (Number.isFinite(ring) ? ring : 4000) : null, t,
    ).run()
    try {
      if (this.tel.live && !from) throw new DialerError(400, 'caller_id', NO_CALLER_ID)
      const r = await this.tel.placeCall({ callId: id, to, from, amd: kind !== 'manual' && cfg.dialer.amd, ringSec: cfg.dialer.ring_sec, urls: hookUrls(this.env, this.origin, id) })
      await this.q("UPDATE cc_calls SET provider_sid = ?, status = 'ringing' WHERE tenant_id = ? AND id = ?", r.sid, this.tenantId, id).run()
    } catch (e) {
      console.error(JSON.stringify({ level: 'error', msg: 'place_call', error: e instanceof Error ? e.message : String(e) }))
      await this.finish((await this.call(id))!, 'failed', kind === 'manual' ? null : 'failed')
      if (e instanceof DialerError) throw e
    }
    return (await this.call(id))!
  }

  /** Número con el que sale la siguiente llamada: rotación o el primero disponible. null = no hay */
  async pickOut(campaign: Pick<CampaignRow, 'id' | 'cc_id'>, cfg: CampaignConfig): Promise<string | null> {
    const pool = outPool(cfg)
    if (!pool.length) return this.env.TWILIO_CALLER_ID || null
    // Uno que ya no puede salir (el Super Admin lo quitó) se salta
    const ok = new Set((await new NumbersRepo(this.env.DB, this.tenantId, campaign.cc_id).list()).filter((n) => n.can_out).map((n) => n.number))
    const free = pool.filter((n) => ok.has(n))
    if (free.length < 2 || cfg.dialer.out_pick === 'priority') return free[0] ?? null
    return free[((await this.ops.next(`out:${campaign.id}`)) - 1) % free.length]!
  }

  /* ---------- llamadas que inicia una persona (vista previa, remarcado y agenda) ---------- */

  /** Reglas que ninguna llamada se salta, tampoco las manuales: horario permitido, lista de exclusión, país y máximo por día */
  async checkCallable(campaign: CampaignRow, cfg: CampaignConfig, ct: Pick<ContactRow, 'id' | 'phone' | 'status'>) {
    if (!withinLegalHours(cfg.dialer.legal_hours, cfg.schedule.tz)) throw new DialerError(400, 'hours', 'Está fuera del horario permitido para llamar de esta campaña.')
    if (ct.status === 'excluded' || (await this.ops.exclusionSet(campaign.cc_id)).has(phoneKey(ct.phone))) throw new DialerError(400, 'excluded', 'Ese número está en la lista de exclusión.')
    if (!ct.phone || !countryAllowed(this.env, ct.phone)) throw new DialerError(400, 'country', 'Ese número es de un país al que no se permite llamar.')
    const n = await this.q(`SELECT ${CALLS_TODAY} AS n FROM cc_contacts c WHERE c.tenant_id = ? AND c.id = ?`, dayStartIn(cfg.schedule.tz), this.tenantId, ct.id).first<{ n: number }>()
    if ((n?.n ?? 0) >= cfg.dialer.daily_max) throw new DialerError(400, 'daily_max', `Ya se le llamó ${n!.n} ${n!.n === 1 ? 'vez' : 'veces'} hoy: es el máximo por día de la campaña.`)
  }
  async userBusy(userId: string) {
    return Boolean(await this.q(`SELECT id FROM cc_calls WHERE tenant_id = ? AND (agent_user_id = ? OR reserved_user_id = ?) AND status IN (${LIVE_STATUSES.map(() => '?').join(',')}) LIMIT 1`, this.tenantId, userId, userId, ...LIVE_STATUSES).first())
  }
  /**
   * Un asesor le llama a una persona en una campaña. Busca o crea su contacto y se lo deja en curso para tipificar.
   * agenda = el cliente pidió esa llamada: no la detiene el máximo de intentos (sí el horario, la exclusión y el máximo por día).
   */
  async callPerson(campaign: CampaignRow, cfg: CampaignConfig, person: PersonRow, userId: string, o: { from?: string; agenda?: boolean } = {}): Promise<CallRow> {
    if (await this.userBusy(userId)) throw new DialerError(409, 'busy', 'Ya tienes una llamada en curso.')
    const open = await this.q("SELECT k.person_id, c.name FROM cc_contacts k JOIN cc_campaigns c ON c.tenant_id = k.tenant_id AND c.id = k.campaign_id WHERE k.tenant_id = ? AND k.assigned_user_id = ? AND k.status = 'in_progress' AND NOT (k.campaign_id = ? AND k.person_id IS ?) LIMIT 1", this.tenantId, userId, campaign.id, person.id).first<{ name: string }>()
    if (open) throw new DialerError(409, 'open_contact', `Primero guarda el resultado del contacto que tienes abierto en «${open.name}».`)
    // Antes de crear o tomar el contacto: sin número no hay llamada, y no debe quedarle abierto para tipificar
    const from = o.from || (await this.pickOut(campaign, cfg)) || undefined
    if (this.tel.live && !from) throw new DialerError(400, 'caller_id', NO_CALLER_ID)
    const ct = await new PeopleRepo(this.env.DB, this.tenantId, campaign.cc_id).contactFor(campaign.id, person, cfg.dedup, 'man')
    if (ct.status === 'in_progress' && ct.assigned_user_id !== userId) throw new DialerError(409, 'taken', 'Otra persona está atendiendo a este contacto.')
    await this.checkCallable(campaign, cfg, ct)
    if (!o.agenda && ct.attempts >= cfg.dialer.retries) throw new DialerError(400, 'exhausted', `Este contacto ya agotó sus ${cfg.dialer.retries} intentos en la campaña.`)
    // last_at = desde cuándo lo tiene en curso: marcarle otra vez no lo reinicia (lo que lleva escrito sigue siendo suyo)
    const r = await this.q("UPDATE cc_contacts SET last_at = CASE WHEN status = 'in_progress' THEN last_at ELSE ?2 END, status = 'in_progress', assigned_user_id = ?1, attempts = attempts + 1 WHERE tenant_id = ?3 AND id = ?4 AND (status <> 'in_progress' OR assigned_user_id = ?1)", userId, Date.now(), this.tenantId, ct.id).run()
    if (!r.meta.changes) throw new DialerError(409, 'taken', 'Otra persona está atendiendo a este contacto.')
    return this.place(campaign, cfg, { ...ct, attempts: ct.attempts + 1 }, 'manual', userId, { from })
  }

  /** Llama a una agenda. La aparta primero: dos asesores nunca le marcan a la vez */
  async callAgenda(a: AgendaItem, userId: string): Promise<CallRow> {
    const repo = new AgendaRepo(this.env.DB, this.tenantId, a.cc_id)
    const [campaign, person] = await Promise.all([this.ops.campaign(a.cc_id, a.campaign_id), new PeopleRepo(this.env.DB, this.tenantId, a.cc_id).person(a.person_id)])
    if (!campaign || !person || campaign.status !== 'active') throw new DialerError(400, 'inactive', 'La campaña de esta agenda no está activa.')
    if (!(await repo.take(a.id))) throw new DialerError(409, 'taken', 'Esta agenda ya la tomó otra persona.')
    let call: CallRow | null = null
    try {
      call = await this.callPerson(campaign, campaignConfig(campaign), person, userId, { agenda: true })
      return call
    } finally {
      await repo.settle(a.id, call?.id ?? null)
    }
  }

  /**
   * Agendas a las que ya les toca. «Avisar»: aviso inmediato al asesor asignado (las de la cola las ve todo el equipo
   * en su pantalla). «Marcar»: se llama en cuanto su asesor, o uno conectado a la campaña, esté libre.
   */
  async runAgenda(ccId: string) {
    const repo = new AgendaRepo(this.env.DB, this.tenantId, ccId)
    for (const a of await repo.pending({ before: Date.now(), limit: 20 })) {
      const cfg = campaignConfig(a)
      if (autoDials(a) && a.due_at > Date.now() - AGENDA_DIAL_MS) {
        const user = a.user_id ? ((await this.userFree(a.user_id)) ? a.user_id : null) : (await this.freeAgents(a.campaign_id))[0]
        if (user) {
          const call = await this.callAgenda(a, user).catch((e) => (e instanceof DialerError ? null : Promise.reject(e)))
          if (call) {
            await userEvent(this.env, this.tenantId, user, { type: 'agenda.call', campaign_id: a.campaign_id, name: a.person_name || a.phone }).catch(() => 0)
            continue
          }
        }
      }
      if (a.user_id && !a.notified_at && (await repo.markNotified(a.id))) await userEvent(this.env, this.tenantId, a.user_id, { type: 'agenda.due' }).catch(() => 0)
    }
  }
  /** Disponible, sin llamada y sin contacto por tipificar (no hace falta que esté conectado al marcador) */
  private async userFree(userId: string) {
    const p = await this.q('SELECT status, aux FROM agent_presence WHERE tenant_id = ? AND user_id = ?', this.tenantId, userId).first<{ status: string; aux: string | null }>()
    if (stateOf(p) !== 'available' || (await this.userBusy(userId))) return false
    return !(await this.q("SELECT 1 FROM cc_contacts WHERE tenant_id = ? AND assigned_user_id = ? AND status = 'in_progress' LIMIT 1", this.tenantId, userId).first())
  }

  /* ---------- eventos de la llamada (webhooks de Twilio o simulador) ---------- */

  /** Contestaron. answeredBy: veredicto de AMD si ya llegó; null = todavía no (o AMD apagado) */
  async onAnswered(call: CallRow, answeredBy: string | null, cfg: CampaignConfig | null) {
    if (call.ended_at) return
    if (!call.answered_at) await this.q("UPDATE cc_calls SET answered_at = ?, status = CASE WHEN status IN ('queued','ringing') THEN 'answered' ELSE status END WHERE tenant_id = ? AND id = ?", Date.now(), this.tenantId, call.id).run()
    const amdOn = call.kind !== 'manual' && call.kind !== 'inbound' && (cfg?.dialer.amd ?? false)
    if (answeredBy) return this.onAmd(call, answeredBy, cfg)
    if (!amdOn) return this.onHuman((await this.call(call.id))!, cfg)
  }

  /** Veredicto de la detección de buzón */
  async onAmd(call: CallRow, answeredBy: string, cfg: CampaignConfig | null) {
    const fresh = (await this.call(call.id))!
    if (fresh.ended_at || fresh.amd) return
    const machine = /^machine|^fax/.test(answeredBy)
    await this.q('UPDATE cc_calls SET amd = ? WHERE tenant_id = ? AND id = ?', machine ? 'machine' : 'human', this.tenantId, call.id).run()
    if (machine) {
      const msg = cfg?.dialer.machine_action === 'message' ? cfg.dialer.machine_message : ''
      if (fresh.provider_sid) await (msg ? this.tel.playAndHangup(fresh.provider_sid, msg) : this.tel.hangup(fresh.provider_sid)).catch(() => null)
      return this.finish(fresh, 'machine', 'machine')
    }
    return this.onHuman({ ...fresh, amd: 'human' }, cfg)
  }

  /** Contestó una persona: mensaje (automático), asesor reservado (click-to-call) o espera al asesor libre */
  async onHuman(call: CallRow, cfg: CampaignConfig | null) {
    if (call.ended_at || call.status === 'bridged' || call.status === 'waiting') return
    if (call.kind === 'auto') {
      if (call.provider_sid) await this.tel.playAndHangup(call.provider_sid, cfg?.dialer.auto_message || '').catch(() => null)
      return this.finish(call, 'delivered', 'delivered')
    }
    if (call.reserved_user_id) return this.bridge(call, call.reserved_user_id, cfg)
    const wait = (cfg?.dialer.abandon_wait_sec ?? 2) * 1000
    await this.q("UPDATE cc_calls SET status = 'waiting', amd = COALESCE(amd, 'human'), wait_until = ? WHERE tenant_id = ? AND id = ?", Date.now() + wait, this.tenantId, call.id).run()
    if (call.campaign_id) {
      const c = await this.ops.campaign(null, call.campaign_id)
      if (c) await this.matchWaiting(c, cfg ?? campaignConfig(c))
    }
  }

  /** Entrega las personas que esperan a los asesores libres; abandona las que ya no pueden esperar */
  async matchWaiting(campaign: CampaignRow, cfg: CampaignConfig) {
    const waiting = (await this.q("SELECT * FROM cc_calls WHERE tenant_id = ? AND campaign_id = ? AND status = 'waiting' ORDER BY COALESCE(queued_at, answered_at)", this.tenantId, campaign.id).all<CallRow>()).results
    if (!waiting.length) return
    const free = await this.freeAgents(campaign.id)
    for (const call of waiting) {
      let done = false
      while (!done && free.length) done = await this.bridge(call, free.shift()!, cfg)
      if (!done && (call.wait_until ?? 0) <= Date.now()) await this.expire(call, cfg)
    }
  }

  /** Asesores conectados a la campaña en este momento, libres o no. Con estado «Desconectado» no cuenta aunque siga en el Marcador */
  async connected(campaignId: string): Promise<number> {
    const r = await this.q(
      `SELECT COUNT(*) AS n FROM cc_dialer_agents a JOIN agent_presence p ON p.tenant_id = a.tenant_id AND p.user_id = a.user_id
       WHERE a.tenant_id = ? AND a.campaign_id = ? AND a.seen_at > ? AND p.status <> 'offline'`,
      this.tenantId, campaignId, Date.now() - AGENT_STALE_MS,
    ).first<{ n: number }>()
    return r?.n ?? 0
  }

  /** Se cumplió la espera. Una entrante pasa al buzón, si la campaña lo tiene encendido */
  private async expire(call: CallRow, cfg: CampaignConfig) {
    if (call.kind !== 'inbound' || !cfg.mailbox.busy) return this.abandon(call, cfg)
    // Primero el estado: al salir de la sala, el proveedor avisa que «se fue» y todavía no termina
    const r = await this.q("UPDATE cc_calls SET status = 'mailbox', ivr_menu = 'mb:busy', abandoned = 1 WHERE tenant_id = ? AND id = ? AND status = 'waiting'", this.tenantId, call.id).run()
    if (!r.meta.changes || !call.provider_sid) return
    try {
      await this.tel.redirect(call.provider_sid, `${publicBase(this.env, this.origin)}/v1/tel/twilio/mailbox/${call.id}`)
    } catch {
      await this.closeMailbox((await this.call(call.id))!, call.campaign_id ? await this.ops.campaign(null, call.campaign_id) : null)
    }
  }

  /** Terminó en el buzón, con mensaje o sin él */
  async closeMailbox(call: CallRow, campaign: CampaignRow | null) {
    await this.finish(call, call.abandoned ? 'abandoned' : 'completed', call.abandoned ? 'abandoned' : null)
    const now = await this.call(call.id)
    if (now && !now.voicemail && campaign) await this.missed(now, campaign)
  }

  /** A quien llamó y nadie le contestó: pendiente en la Agenda y WhatsApp, si la campaña los tiene. Nunca detiene la llamada */
  async missed(call: CallRow, campaign: CampaignRow) {
    await this.missedAgenda(call, campaign).catch((e) => console.error('missed_agenda', e))
    const p = missedCallWhatsApp(this.env, this.tenantId, call, campaign).catch((e) => console.error('missed_wa', e))
    if (this.defer) this.defer(p)
    else await p
  }

  /** Con el buzón encendido, quien colgó sin dejar nada también queda en la Agenda. Un pendiente por número; no se marca solo */
  private async missedAgenda(call: CallRow, campaign: CampaignRow) {
    const cfg = campaignConfig(campaign)
    const phone = normPhone(call.to_num)
    if (!(cfg.mailbox.busy || cfg.mailbox.closed) || campaign.status !== 'active' || call.kind !== 'inbound' || call.provider === 'simulated' || !phone) return
    if ((await this.ops.exclusionSet(call.cc_id)).has(phoneKey(phone))) return
    const person = await new PeopleRepo(this.env.DB, this.tenantId, call.cc_id).upsert(phone, { keep: true })
    await new AgendaRepo(this.env.DB, this.tenantId, call.cc_id).fromCall({ campaign_id: campaign.id, person_id: person.id, due_at: nextOpening(cfg.schedule), tz: cfg.schedule.tz, note: 'Llamó y no dejó mensaje', source: 'missed', call_id: call.id })
  }

  /** Abandono: nadie libre a tiempo. Mensaje, colgar y tipificar (vuelve antes a la lista) */
  async abandon(call: CallRow, cfg: CampaignConfig | null) {
    if (call.kind === 'inbound') {
      // Primero se cierra: al sacar al cliente de la sala, el proveedor avisa que «se fue» y no debe contarse dos veces
      await this.q('UPDATE cc_calls SET abandoned = 1 WHERE tenant_id = ? AND id = ? AND ended_at IS NULL', this.tenantId, call.id).run()
      await this.finish(call, 'abandoned', 'abandoned')
      const ivr = call.ivr_id ? await this.q('SELECT config_json FROM cc_ivrs WHERE tenant_id = ? AND id = ?', this.tenantId, call.ivr_id).first<{ config_json: string }>() : null
      const msg = parseJson<{ queue?: { timeout_message?: string } }>(ivr?.config_json, {}).queue?.timeout_message ?? (call.campaign_id ? 'No pudimos atenderle en este momento. Por favor intente más tarde.' : '')
      if (call.provider_sid) await this.tel.playAndHangup(call.provider_sid, msg).catch(() => null)
      const camp = call.campaign_id ? await this.ops.campaign(null, call.campaign_id) : null
      if (camp) await this.missed(call, camp)
      return
    }
    if (call.provider_sid) await this.tel.playAndHangup(call.provider_sid, cfg?.dialer.abandon_message ?? '').catch(() => null)
    await this.q('UPDATE cc_calls SET abandoned = 1 WHERE tenant_id = ? AND id = ?', this.tenantId, call.id).run()
    await this.finish({ ...call, abandoned: 1 }, 'abandoned', call.kind === 'manual' ? null : 'abandoned')
  }

  /** Conecta al asesor. false si el asesor ya no estaba libre (otro ciclo lo tomó). */
  async bridge(call: CallRow, userId: string, cfg: CampaignConfig | null): Promise<boolean> {
    const t = Date.now()
    if (call.kind !== 'manual') {
      // Entrantes no traen campaña: se aparta al asesor en la campaña donde está conectado
      const r = call.campaign_id
        ? await this.q('UPDATE cc_dialer_agents SET call_id = ? WHERE tenant_id = ? AND campaign_id = ? AND user_id = ? AND call_id IS NULL', call.id, this.tenantId, call.campaign_id, userId).run()
        : await this.q('UPDATE cc_dialer_agents SET call_id = ? WHERE tenant_id = ? AND user_id = ? AND call_id IS NULL', call.id, this.tenantId, userId).run()
      if (!r.meta.changes) return false
    }
    const claimed = await this.q("UPDATE cc_calls SET status = 'bridged', agent_user_id = ?, bridged_at = ? WHERE tenant_id = ? AND id = ? AND status IN ('answered','waiting','ringing','queued')", userId, t, this.tenantId, call.id).run()
    if (!claimed.meta.changes) {
      await this.q('UPDATE cc_dialer_agents SET call_id = NULL WHERE tenant_id = ? AND user_id = ? AND call_id = ?', this.tenantId, userId, call.id).run()
      return false
    }
    try {
      const leg = await this.tel.connectAgent(call, identityOf(this.tenantId, userId), { record: Boolean(cfg?.dialer.record), recordingCallback: hookUrls(this.env, this.origin, call.id).recording })
      await this.q('UPDATE cc_calls SET agent_leg_sid = ? WHERE tenant_id = ? AND id = ?', leg.legSid, this.tenantId, call.id).run()
    } catch (e) {
      console.error(JSON.stringify({ level: 'error', msg: 'connect_agent', error: e instanceof Error ? e.message : String(e) }))
      // Entrante con cola: el cliente no se pierde, vuelve a esperar a otro asesor
      if (call.kind === 'inbound' && call.campaign_id) {
        await this.requeue({ ...call, agent_user_id: userId })
        return false
      }
    }
    // Entrante: su contacto (nuevo o el que ya estaba en la campaña) para que el asesor llene el formulario y tipifique
    if (call.kind === 'inbound' && call.campaign_id && !call.contact_id) {
      const contactId = await this.inboundContact(call, cfg)
      await this.q('UPDATE cc_calls SET contact_id = ? WHERE tenant_id = ? AND id = ?', contactId, this.tenantId, call.id).run()
      call = { ...call, contact_id: contactId }
    }
    // El contacto queda en manos del asesor para que lo tipifique
    if (call.contact_id) await this.q("UPDATE cc_contacts SET status = 'in_progress', assigned_user_id = ? WHERE tenant_id = ? AND id = ?", userId, this.tenantId, call.contact_id).run()
    await userEvent(this.env, this.tenantId, userId, { type: 'dialer.call', call_id: call.id }).catch(() => 0)
    return true
  }

  /** El asesor no entró a la llamada: el cliente vuelve a la cola (conserva su lugar) y ese asesor sale del marcador */
  async requeue(call: CallRow) {
    const r = await this.q("UPDATE cc_calls SET status = 'waiting', agent_user_id = NULL, agent_leg_sid = NULL, bridged_at = NULL WHERE tenant_id = ? AND id = ? AND status = 'bridged' AND ended_at IS NULL", this.tenantId, call.id).run()
    if (!r.meta.changes) return
    await this.q('DELETE FROM cc_dialer_agents WHERE tenant_id = ? AND call_id = ?', this.tenantId, call.id).run()
    // Suelta el contacto que se le había asignado (sin agente: no se marca ni lo ve nadie hasta que entre el siguiente)
    if (call.contact_id) await this.q("UPDATE cc_contacts SET assigned_user_id = NULL WHERE tenant_id = ? AND id = ? AND status = 'in_progress' AND assigned_user_id = ?", this.tenantId, call.contact_id, call.agent_user_id).run()
  }

  /** Contacto de quien llama en la campaña: el que ya existe con ese teléfono (si nadie lo trabaja) o uno nuevo */
  private async inboundContact(call: CallRow, cfg: CampaignConfig | null): Promise<string> {
    const t = Date.now()
    const key = phoneKey(call.to_num)
    // La persona de ese teléfono (la crea si es la primera vez que llama)
    const phone = normPhone(call.to_num)
    const person = phone ? await new PeopleRepo(this.env.DB, this.tenantId, call.cc_id).upsert(phone, { keep: true }) : null
    if (key.length >= 8) {
      const found = await this.q("SELECT id FROM cc_contacts WHERE tenant_id = ? AND campaign_id = ? AND status <> 'in_progress' AND phone IS NOT NULL AND substr(phone, -10) = ? ORDER BY created_at DESC LIMIT 1", this.tenantId, call.campaign_id, key).first<{ id: string }>()
      if (found) {
        // Deja al menos un intento libre, para que «volver a llamar» sí se programe
        const r = await this.q("UPDATE cc_contacts SET status = 'in_progress', last_at = ?, attempts = MIN(attempts, ?) WHERE tenant_id = ? AND id = ? AND status <> 'in_progress'", t, Math.max(0, (cfg?.dialer.retries ?? 4) - 1), this.tenantId, found.id).run()
        if (r.meta.changes) return found.id
      }
    }
    const list = `in-${call.campaign_id}`
    const id = crypto.randomUUID()
    await this.env.DB.batch([
      this.q("INSERT INTO cc_lists (id, tenant_id, cc_id, campaign_id, name, total, created_at) VALUES (?, ?, ?, ?, 'Llamadas entrantes', 1, ?) ON CONFLICT(id) DO UPDATE SET total = total + 1", list, this.tenantId, call.cc_id, call.campaign_id, t),
      this.q("INSERT INTO cc_contacts (id, tenant_id, list_id, campaign_id, name, phone, email, person_id, data_json, status, attempts, next_at, last_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '{}', 'in_progress', 0, 0, ?, ?)", id, this.tenantId, list, call.campaign_id, person?.name ?? (key ? null : 'Número privado'), phone ? storedPhone(phone) : key ? call.to_num.replace(/\D/g, '') : null, person?.email ?? null, person?.id ?? null, t, t),
    ])
    return id
  }

  /** La llamada terminó del lado del proveedor (status callback) o del asesor (colgar). sip = respuesta SIP final */
  async onEnded(call: CallRow, providerStatus: string, cfg: CampaignConfig | null, sip: number | null = null) {
    if (sip) {
      // También si ya estaba cerrada (colgó el asesor): el código queda en el historial
      await this.q('UPDATE cc_calls SET sip_code = ? WHERE tenant_id = ? AND id = ?', sip, this.tenantId, call.id).run()
      call = { ...call, sip_code: sip }
    }
    if (call.ended_at) return
    // Colgó en el menú, sin elegir campaña
    if (call.status === 'ivr') return this.finish(call, 'completed', null)
    // Si colgó grabando, falta que el proveedor avise si alcanzó a dejar mensaje: ahí se decide el WhatsApp
    if (call.status === 'mailbox') return this.closeMailbox(call, call.campaign_id && call.ivr_menu !== 'mb:rec' ? await this.ops.campaign(null, call.campaign_id) : null)
    if (providerStatus === 'busy') return this.finish(call, 'busy', 'busy')
    if (providerStatus === 'no-answer' || providerStatus === 'canceled') return this.finish(call, 'no_answer', 'no_answer')
    if (providerStatus === 'failed') return this.finish(call, 'failed', 'failed')
    // completed
    if (call.status === 'bridged') return this.finish(call, 'completed', null)
    if (call.status === 'waiting') return this.abandon(call, cfg)
    if (call.status === 'answered') return this.finish(call, 'no_answer', 'no_answer')
    if (call.status === 'queued' || call.status === 'ringing') return this.finish(call, 'no_answer', 'no_answer')
  }

  /** Cierra la llamada (una sola vez), libera al asesor y, si nadie la atendió, tipifica y reprograma el contacto */
  async finish(call: CallRow, status: CallStatus, auto: AutoKey | null) {
    const t = Date.now()
    const r = await this.q('UPDATE cc_calls SET status = ?, ended_at = ?, auto_code = ?, ivr_secret = NULL WHERE tenant_id = ? AND id = ? AND ended_at IS NULL', status, t, auto, this.tenantId, call.id).run()
    if (!r.meta.changes) return
    await this.q('UPDATE cc_dialer_agents SET call_id = NULL, idle_since = ? WHERE tenant_id = ? AND call_id = ?', t, this.tenantId, call.id).run()
    if (!auto || !call.contact_id || !call.campaign_id) return
    const campaign = await this.ops.campaign(null, call.campaign_id)
    const contact = await this.ops.contact(call.contact_id)
    if (!campaign || !contact) return
    const cfg = campaignConfig(campaign)
    const mapped = cfg.dialer.auto_codes[auto] ? findDisposition(cfg, cfg.dialer.auto_codes[auto]) : null
    const d = mapped ?? SYSTEM_CODES[auto]
    const sip = sipCode(call.sip_code)
    await this.ops.addDisposition({ cc_id: campaign.cc_id, campaign_id: campaign.id, conversation_id: null, contact_id: contact.id, user_id: 'system', code: d.code, label: d.label, outcome: d.outcome, form_json: null, call_id: call.id, note: `Llamada ${call.id.slice(0, 8)} · ${CALL_LABEL[status]}${sip ? ` · SIP ${sip.code}: ${sip.label}` : ''}` })
    const rule = retryRuleOf(cfg, auto, call.sip_code)
    const gap = rule.gap * 60_000
    let st: ContactRow['status'] = 'pending'
    let next = t + gap
    if (auto === 'delivered' || d.outcome === 'effective') st = 'done'
    else if (!rule.retry) st = 'failed'
    else if (contact.attempts >= cfg.dialer.retries) st = 'exhausted'
    else if (auto === 'abandoned') next = t + Math.min(gap, 15 * 60_000) // a quien se le colgó, se le vuelve a llamar pronto
    await this.ops.contactResult(contact.id, { status: st, next_at: st === 'pending' ? next : 0, code: d.code })
  }

  /** El asesor (o supervisión) cuelga */
  async hangupByUser(call: CallRow) {
    if (call.provider_sid) await this.tel.hangup(call.provider_sid).catch(() => null)
    if (call.status === 'bridged' || call.status === 'ivr') return this.finish(call, 'completed', null)
    if (call.status === 'mailbox') return this.closeMailbox(call, null)
    if (call.kind === 'inbound') await this.q('UPDATE cc_calls SET abandoned = 1 WHERE tenant_id = ? AND id = ?', this.tenantId, call.id).run()
    return this.finish(call, call.status === 'waiting' ? 'abandoned' : 'no_answer', call.kind === 'manual' ? null : call.status === 'waiting' ? 'abandoned' : 'no_answer')
  }

  async monitor(call: CallRow, supervisorId: string, mode: MonitorMode) {
    return this.tel.monitor(call, identityOf(this.tenantId, supervisorId), mode)
  }

  /* ---------- simulador ---------- */

  /** Llamadas simuladas que ya terminaron de timbrar: aplica el resultado de su número */
  async advanceSimulated(campaignId: string | null) {
    const rows = (
      await this.q(
        `SELECT * FROM cc_calls WHERE tenant_id = ? AND provider = 'simulated' AND status IN ('queued','ringing') AND sim_at IS NOT NULL AND sim_at <= ?${campaignId ? ' AND campaign_id = ?' : ''} LIMIT 50`,
        this.tenantId, Date.now(), ...(campaignId ? [campaignId] : []),
      ).all<CallRow>()
    ).results
    for (const call of rows) {
      const o = (call.sim_outcome ?? 'human') as SimOutcome
      const campaign = call.campaign_id ? await this.ops.campaign(null, call.campaign_id) : null
      const cfg = campaign ? campaignConfig(campaign) : null
      if (o === 'hold') continue
      if (o === 'no_answer') await this.onEnded(call, 'no-answer', cfg, SIM_SIP.no_answer)
      else if (o === 'busy') await this.onEnded(call, 'busy', cfg, SIM_SIP.busy)
      else if (o === 'failed') await this.onEnded(call, 'failed', cfg, SIM_SIP.failed)
      else {
        const amdOn = call.kind !== 'manual' && (cfg?.dialer.amd ?? false)
        await this.onAnswered(call, amdOn ? (o === 'machine' ? 'machine_end_beep' : 'human') : null, cfg)
        // Sin AMD una máquina «contesta» como persona (igual que en la vida real)
      }
    }
  }
}

/** ¿Se marca sola a su hora? Una llamada perdida no: esa persona no pidió que le llamaran */
export const autoDials = (a: AgendaItem) => a.source !== 'missed' && campaignConfig(a).agenda.action === 'dial'

/** Números de salida elegidos en la campaña */
const outPool = (cfg: CampaignConfig) => (cfg.dialer.out_numbers.length ? cfg.dialer.out_numbers : cfg.dialer.caller_id ? [cfg.dialer.caller_id] : [])

/** Resultados en los que nadie contestó: ahí el código SIP dice por qué */
const BY_SIP = ['no_answer', 'busy', 'failed']

/** ¿Se reintenta ese resultado, y después de cuántos minutos? La regla del código SIP, si la campaña la tiene, manda */
export function retryRuleOf(cfg: CampaignConfig, key: string, sip: number | null = null): { retry: boolean; gap: number } {
  const own = sip && BY_SIP.includes(key) ? cfg.dialer.retry_codes[sip] : null
  if (own) return { retry: own.retry, gap: own.gap_min ?? cfg.dialer.retry_gap_min }
  const r = (cfg.dialer.retry_rules as Record<string, { retry: boolean; gap_min: number | null } | undefined>)[key]
  return { retry: r?.retry ?? true, gap: r?.gap_min ?? cfg.dialer.retry_gap_min }
}

/** Inicio del día en una zona horaria (máximo de intentos diarios y tablero de hoy) */
export function dayStartIn(tz: string, at = Date.now()) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(at)).map((x) => [x.type, x.value]))
  return at - ((Number(p.hour) * 60 + Number(p.minute)) * 60 + Number(p.second)) * 1000
}

/** Número en formato E.164: 10 dígitos = México (+52) */
export function e164(phone: string): string {
  const n = normPhone(phone)
  if (n) return n
  const d = phone.replace(/\D/g, '')
  if (phone.trim().startsWith('+')) return `+${d}`
  return d.length === 10 ? `+52${d}` : `+${d}`
}

/** ¿Se puede llamar a este número? Evita cargos por llamadas a otros países (TELEPHONY_COUNTRIES; por defecto solo México) */
export function countryAllowed(env: Pick<Env, 'TELEPHONY_COUNTRIES'>, phone: string): boolean {
  const list = (env.TELEPHONY_COUNTRIES ?? '').split(',').map((x) => x.replace(/\D/g, '')).filter(Boolean)
  const to = e164(phone).slice(1)
  return (list.length ? list : ['52']).some((p) => to.startsWith(p))
}

/** Cron: avisa o marca las agendas vencidas de todos los Contact Centers */
export async function runAgendas(env: Env, origin: string) {
  const due = await env.DB.prepare("SELECT DISTINCT a.tenant_id, a.cc_id FROM cc_agenda a JOIN tenants t ON t.id = a.tenant_id WHERE a.status = 'pending' AND a.due_at <= ? AND t.status = 'active' LIMIT 100").bind(Date.now()).all<{ tenant_id: string; cc_id: string }>()
  for (const r of due.results) await new Dialer(env, r.tenant_id, origin).runAgenda(r.cc_id).catch((e) => console.error('agenda', r.cc_id, e))
}

/** Ciclo de todas las campañas con el marcador corriendo (cron) */
export async function tickAllRunning(env: Env, origin: string) {
  // Entrantes que colgaron en el menú sin que el proveedor avisara
  await env.DB.prepare("UPDATE cc_calls SET status = CASE WHEN abandoned = 1 THEN 'abandoned' ELSE 'completed' END, ended_at = ?, ivr_secret = NULL WHERE (status = 'ivr' AND created_at < ?) OR (status = 'mailbox' AND created_at < ?)").bind(Date.now(), Date.now() - 15 * 60_000, Date.now() - 75 * 60_000).run()
  const rows = await env.DB.prepare("SELECT * FROM cc_campaigns WHERE status = 'active' AND (dialer_running = 1 OR id IN (SELECT DISTINCT campaign_id FROM cc_calls WHERE status IN ('queued','ringing','answered','waiting')))").all<CampaignRow & { tenant_id: string; dialer_running: number; dialer_tick_at: number }>()
  for (const c of rows.results) await new Dialer(env, c.tenant_id, origin).tick(c).catch((e) => console.error('dialer_tick', e))
}
