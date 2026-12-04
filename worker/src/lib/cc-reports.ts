/*
  Reportería y supervisión en vivo del Contact Center (v13).

  Definiciones (iguales en la pantalla, en el Excel y en el correo programado):
    Ofrecidas        conversaciones que entraron a la bandeja (escalated_at en el periodo)
    Atendidas        las que alguien tomó (assigned_at)
    Abandonadas      las que se cerraron sin que nadie las tomara
    Nivel de servicio % de ofrecidas atendidas dentro del umbral de la campaña (p. ej. 80/20 = 80 % en 20 s)
    ASA              tiempo promedio desde que entra hasta que alguien la toma
    TMO (AHT)        tiempo promedio de atención: desde que la toman hasta que se cierra
    Ocupación        tiempo atendiendo ÷ (tiempo atendiendo + disponible), por agente y total; con chat
                     simultáneo puede pasar de 100 % y se topa en 100 %
    Contactabilidad  contactos del marcador con resultado efectivo ÷ contactos intentados
*/
import type { CampaignConfig } from './cc-campaign'
import { campaignConfig } from './cc-campaign'
import { CcOpsRepo, type StateLogRow } from '../db/cc-ops-repo'
import { convCcSql } from '../db/inbox-repo'
import { STATE_LABEL, stateOf, type AgentState } from '../inbox/cc-runtime'

interface ConvLite {
  id: string
  status: string
  channel: string | null
  campaign_id: string | null
  queue_id: string | null
  escalated_at: number | null
  assigned_at: number | null
  ended_at: number | null
  assignee_user_id: string | null
  disposition_code: string | null
  disposition_label: string | null
}

export interface ReportFilter {
  ccId: string
  from: number
  to: number
  campaignId?: string | null
  channel?: 'web' | 'whatsapp' | null
}

/** Conversaciones del Contact Center que entraron a la bandeja en el periodo */
async function convsBetween(db: D1Database, tenantId: string, f: ReportFilter): Promise<ConvLite[]> {
  const where = ['c.tenant_id = ?', 'c.escalated_at >= ?', 'c.escalated_at < ?', `${convCcSql('c')} = ?`]
  const vals: unknown[] = [tenantId, f.from, f.to, f.ccId]
  if (f.campaignId) where.push('c.campaign_id = ?'), vals.push(f.campaignId)
  if (f.channel === 'whatsapp') where.push("c.channel = 'whatsapp'")
  if (f.channel === 'web') where.push("(c.channel IS NULL OR c.channel NOT IN ('whatsapp','voice'))")
  const r = await db
    .prepare(
      `SELECT c.id, c.status, c.channel, c.campaign_id, c.queue_id, c.escalated_at, c.assigned_at, c.ended_at, c.assignee_user_id, c.disposition_code, c.disposition_label
       FROM conversations c WHERE ${where.join(' AND ')} ORDER BY c.escalated_at LIMIT 50000`,
    )
    .bind(...vals)
    .all<ConvLite>()
  return r.results
}

const avg = (a: number[]) => (a.length ? Math.round(a.reduce((x, y) => x + y, 0) / a.length) : null)

export function kpis(list: ConvLite[], slSec: number) {
  const offered = list.length
  const answered = list.filter((c) => c.assigned_at)
  const abandoned = list.filter((c) => !c.assigned_at && c.ended_at).length
  const inSl = answered.filter((c) => c.assigned_at! - (c.escalated_at ?? c.assigned_at!) <= slSec * 1000).length
  const handled = answered.filter((c) => c.ended_at)
  return {
    offered,
    answered: answered.length,
    abandoned,
    waiting: list.filter((c) => c.status === 'waiting_human').length,
    service_level: offered ? Math.round((inSl / offered) * 1000) / 10 : null,
    abandon_rate: offered ? Math.round((abandoned / offered) * 1000) / 10 : null,
    asa_ms: avg(answered.map((c) => c.assigned_at! - (c.escalated_at ?? c.assigned_at!))),
    aht_ms: avg(handled.map((c) => c.ended_at! - c.assigned_at!)),
  }
}

/** Tiempo de cada agente en cada estado dentro del periodo (recorta los tramos a [from, to)) */
export function timeByState(states: StateLogRow[], from: number, to: number, now = Date.now()) {
  const out = new Map<string, Record<string, number>>()
  for (const s of states) {
    const a = Math.max(s.started_at, from)
    const b = Math.min(s.ended_at ?? Math.min(now, to), to)
    if (b <= a) continue
    const m = out.get(s.user_id) ?? {}
    m[s.state] = (m[s.state] ?? 0) + (b - a)
    out.set(s.user_id, m)
  }
  return out
}

/** Atención por agente: interacciones cerradas y tiempo atendiendo (para ocupación) */
function handleByAgent(list: ConvLite[], from: number, to: number) {
  const m = new Map<string, { interactions: number; handle_ms: number }>()
  for (const c of list) {
    if (!c.assignee_user_id || !c.assigned_at) continue
    const x = m.get(c.assignee_user_id) ?? { interactions: 0, handle_ms: 0 }
    if (c.ended_at) x.interactions++
    const a = Math.max(c.assigned_at, from)
    const b = Math.min(c.ended_at ?? Date.now(), to)
    if (b > a) x.handle_ms += b - a
    m.set(c.assignee_user_id, x)
  }
  return m
}

/** Hora local (para agrupar por intervalo) */
function localParts(tz: string) {
  const f = new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  return (t: number) => Object.fromEntries(f.formatToParts(new Date(t)).map((x) => [x.type, x.value])) as Record<string, string>
}

export async function buildReport(db: D1Database, tenantId: string, f: ReportFilter, opts: { intervalMin: number; cfg: CampaignConfig | null; team: Array<{ id: string; name: string | null; email: string }> }) {
  const ops = new CcOpsRepo(db, tenantId)
  const cfg = opts.cfg
  const slSec = cfg?.goals.sl_sec ?? 20
  const tz = cfg?.schedule.tz ?? 'America/Mexico_City'
  const [list, states, disps] = await Promise.all([convsBetween(db, tenantId, f), ops.statesBetween(f.ccId, f.from, f.to), ops.dispositionsBetween(f.ccId, f.from, f.to, f.campaignId)])
  const k = kpis(list, slSec)

  // Serie por intervalo (hora local de la campaña)
  const parts = localParts(tz)
  const series = new Map<string, { offered: number; answered: number; abandoned: number }>()
  for (const c of list) {
    const p = parts(c.escalated_at!)
    const mm = Math.floor(Number(p.minute) / opts.intervalMin) * opts.intervalMin
    const key = `${p.year}-${p.month}-${p.day} ${p.hour}:${String(mm).padStart(2, '0')}`
    const s = series.get(key) ?? { offered: 0, answered: 0, abandoned: 0 }
    s.offered++
    if (c.assigned_at) s.answered++
    else if (c.ended_at) s.abandoned++
    series.set(key, s)
  }

  // Tiempos por estado y agente + ocupación
  const byState = timeByState(states, f.from, f.to)
  const byHandle = handleByAgent(list, f.from, f.to)
  const ids = new Set([...byState.keys(), ...byHandle.keys()])
  let totHandle = 0
  let totAvail = 0
  const agents = [...ids].map((id) => {
    const st = byState.get(id) ?? {}
    const h = byHandle.get(id) ?? { interactions: 0, handle_ms: 0 }
    const avail = st.available ?? 0
    totHandle += h.handle_ms
    totAvail += avail
    const u = opts.team.find((x) => x.id === id)
    return {
      user_id: id,
      name: u?.name || u?.email || 'Persona eliminada',
      email: u?.email ?? null,
      states: Object.fromEntries(Object.entries(st).map(([k2, v]) => [k2, v])),
      handle_ms: h.handle_ms,
      interactions: h.interactions,
      occupancy: avail + h.handle_ms > 0 ? Math.min(100, Math.round((h.handle_ms / Math.max(avail, h.handle_ms)) * 1000) / 10) : null,
    }
  })
  agents.sort((a, b) => b.interactions - a.interactions || a.name.localeCompare(b.name))

  // Tipificaciones
  const dmap = new Map<string, { code: string; label: string; outcome: string; n: number }>()
  for (const d of disps) {
    const x = dmap.get(d.code) ?? { code: d.code, label: d.label, outcome: d.outcome, n: 0 }
    x.n++
    dmap.set(d.code, x)
  }
  const dispositions = [...dmap.values()].sort((a, b) => b.n - a.n)
  const attempted = disps.filter((d) => d.contact_id).length
  const effective = disps.filter((d) => d.contact_id && d.outcome === 'effective').length

  return {
    from: f.from,
    to: f.to,
    tz,
    goals: cfg?.goals ?? { sl_pct: 80, sl_sec: 20, contact_rate: 35, aht_sec: 0 },
    kpis: { ...k, occupancy: totAvail + totHandle > 0 ? Math.min(100, Math.round((totHandle / Math.max(totAvail, totHandle)) * 1000) / 10) : null, contact_rate: attempted ? Math.round((effective / attempted) * 1000) / 10 : null, dispositions: disps.length },
    series: [...series.entries()].map(([t, v]) => ({ t, ...v })),
    agents,
    dispositions,
    states: Object.entries(STATE_LABEL).filter(([s]) => s !== 'offline').map(([id, label]) => ({ id, label })),
  }
}

/** Supervisión en vivo: KPIs de hoy, agentes, colas y alertas */
export async function buildLive(db: D1Database, tenantId: string, o: { ccId: string; campaignId: string | null; breakAlertMin: number; team: Array<{ id: string; name: string | null; email: string; role: string }>; queues: Array<{ id: string; name: string }> }) {
  const ops = new CcOpsRepo(db, tenantId)
  const now = Date.now()
  const camp = o.campaignId ? await ops.campaign(o.ccId, o.campaignId) : null
  const cfg = camp ? campaignConfig(camp) : null
  const tz = cfg?.schedule.tz ?? 'America/Mexico_City'
  // Inicio del día en la zona de la campaña
  const p = localParts(tz)(now)
  const sinceMidnight = (Number(p.hour) * 60 + Number(p.minute)) * 60_000
  const from = now - sinceMidnight
  const today = await convsBetween(db, tenantId, { ccId: o.ccId, from, to: now + 1, campaignId: o.campaignId })
  const slSec = cfg?.goals.sl_sec ?? 20
  const k = kpis(today, slSec)

  // En cola ahora (aunque hayan entrado ayer)
  const where = ['c.tenant_id = ?', "c.status = 'waiting_human'", 'c.ended_at IS NULL', `${convCcSql('c')} = ?`]
  const vals: unknown[] = [tenantId, o.ccId]
  if (o.campaignId) where.push('c.campaign_id = ?'), vals.push(o.campaignId)
  const waiting = (await db.prepare(`SELECT c.id, c.queue_id, c.escalated_at, c.channel FROM conversations c WHERE ${where.join(' AND ')}`).bind(...vals).all<{ id: string; queue_id: string | null; escalated_at: number | null; channel: string | null }>()).results
  const active = (
    await db
      .prepare(`SELECT c.assignee_user_id AS u, c.channel FROM conversations c WHERE c.tenant_id = ? AND c.status = 'human_active' AND ${convCcSql('c')} = ?`)
      .bind(tenantId, o.ccId)
      .all<{ u: string; channel: string | null }>()
  ).results
  const presence = (await db.prepare('SELECT p.* FROM agent_presence p JOIN users u ON u.tenant_id = p.tenant_id AND u.id = p.user_id WHERE p.tenant_id = ? AND u.cc_id = ?').bind(tenantId, o.ccId).all<{ user_id: string; status: string; aux: string | null; aux_since: number | null; aux_until: number | null; max_chats: number; updated_at: number }>()).results
  const open = await ops.openStates(o.ccId)

  const agents = o.team
    .filter((u) => u.role !== 'owner')
    .map((u) => {
      const pr = presence.find((x) => x.user_id === u.id)
      const st = stateOf(pr)
      const since = open.find((x) => x.user_id === u.id)?.started_at ?? pr?.aux_since ?? pr?.updated_at ?? null
      const mine = active.filter((x) => x.u === u.id)
      return {
        id: u.id,
        name: u.name || u.email,
        email: u.email,
        role: u.role,
        state: st,
        state_label: STATE_LABEL[st],
        since,
        load: mine.length,
        max_chats: pr?.max_chats ?? 4,
        channels: [...new Set(mine.map((x) => (x.channel === 'whatsapp' ? 'WhatsApp' : 'Chat')))],
        wrap_until: pr?.aux === 'wrap' ? pr.aux_until : null,
      }
    })
    .sort((a, b) => (a.state === 'offline' ? 1 : 0) - (b.state === 'offline' ? 1 : 0) || a.name.localeCompare(b.name))

  const queues = [{ id: '', name: 'Cola general' }, ...o.queues].map((q) => {
    const w = waiting.filter((x) => (x.queue_id ?? '') === q.id)
    const oldest = w.reduce((m, x) => Math.min(m, x.escalated_at ?? now), now)
    return { id: q.id || null, name: q.name, waiting: w.length, max_wait_ms: w.length ? now - oldest : 0 }
  }).filter((q) => q.id !== null || q.waiting > 0)

  const alerts: Array<{ level: 'warn' | 'danger'; text: string }> = []
  for (const q of queues) {
    if (q.waiting && q.max_wait_ms > slSec * 1000) alerts.push({ level: 'danger', text: `Cola ${q.name}: hay quien espera más de ${slSec} s (umbral de nivel de servicio).` })
    else if (q.waiting && q.max_wait_ms > slSec * 500) alerts.push({ level: 'warn', text: `Cola ${q.name} cerca del umbral de nivel de servicio.` })
  }
  for (const a of agents) {
    if ((a.state === 'break' || a.state === 'lunch' || a.state === 'away') && a.since && now - a.since > o.breakAlertMin * 60_000) alerts.push({ level: 'warn', text: `${STATE_LABEL[a.state as AgentState]} de ${a.name} supera ${o.breakAlertMin} min.` })
  }
  if (k.service_level != null && cfg && k.service_level < cfg.goals.sl_pct) alerts.push({ level: 'warn', text: `Nivel de servicio de hoy (${k.service_level} %) debajo de la meta (${cfg.goals.sl_pct} %).` })
  if (waiting.length && !agents.some((a) => a.state === 'available')) alerts.push({ level: 'danger', text: 'Hay conversaciones en cola y nadie disponible.' })

  return {
    at: now,
    campaign: camp ? { id: camp.id, name: camp.name } : null,
    goals: cfg?.goals ?? { sl_pct: 80, sl_sec: 20, contact_rate: 35, aht_sec: 0 },
    kpis: { ...k, waiting: waiting.length, online: agents.filter((a) => a.state !== 'offline').length, available: agents.filter((a) => a.state === 'available').length },
    agents,
    queues,
    alerts,
  }
}
