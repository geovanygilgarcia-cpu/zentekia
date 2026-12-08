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
    Efectividad      tipificaciones con resultado efectivo ÷ tipificaciones (por asesor, campaña y proyecto)
    Embudo           marcador: contactos intentados → contactados (no «no contacto») → efectivos;
                     interacciones: ofrecidas → atendidas → tipificadas → efectivas
    Periodo anterior mismo largo justo antes del periodo elegido (para las tendencias)

  Filtro por proyecto (v14): un proyecto = las campañas que tiene (campaignIds).
*/
import type { CampaignConfig } from './cc-campaign'
import { campaignConfig } from './cc-campaign'
import { CcOpsRepo, type StateLogRow } from '../db/cc-ops-repo'
import { convCcSql } from '../db/inbox-repo'
import { stateLabel, stateOf, statesFor } from '../inbox/cc-runtime'
import { stateLimitMin, type CcSettings } from './cc-perms'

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
  /** Campañas de un proyecto (si no hay campaignId). Lista vacía = el proyecto no tiene campañas */
  campaignIds?: string[] | null
  channel?: 'web' | 'whatsapp' | null
}

/** Filtro SQL por campaña o por las campañas de un proyecto; null = no hay nada que buscar */
function campaignWhere(f: Pick<ReportFilter, 'campaignId' | 'campaignIds'>, where: string[], vals: unknown[]): boolean {
  if (f.campaignId) where.push('c.campaign_id = ?'), vals.push(f.campaignId)
  else if (f.campaignIds) {
    if (!f.campaignIds.length) return false
    where.push(`c.campaign_id IN (${f.campaignIds.map(() => '?').join(',')})`), vals.push(...f.campaignIds)
  }
  return true
}

/** Conversaciones del Contact Center que entraron a la bandeja en el periodo */
async function convsBetween(db: D1Database, tenantId: string, f: ReportFilter): Promise<ConvLite[]> {
  const where = ['c.tenant_id = ?', 'c.escalated_at >= ?', 'c.escalated_at < ?', `${convCcSql('c')} = ?`]
  const vals: unknown[] = [tenantId, f.from, f.to, f.ccId]
  if (!campaignWhere(f, where, vals)) return []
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

export interface ReportOpts {
  intervalMin: number
  cfg: CampaignConfig | null
  team: Array<{ id: string; name: string | null; email: string }>
  /** Motivos de pausa propios del Contact Center (para nombrar sus columnas) */
  pauses?: Array<{ id: string; label: string }>
  /** Campañas y proyectos del Contact Center (para el comparativo); sin ellos no se arma */
  campaigns?: Array<{ id: string; name: string; project_id?: string | null }>
  projects?: Array<{ id: string; name: string }>
  /** Calcula también el periodo anterior (tendencias) */
  compare?: boolean
}

const rate = (n: number, d: number) => (d ? Math.round((n / d) * 1000) / 10 : null)

/** Embudo del marcador y efectividad a partir de las tipificaciones */
function dispositionStats(disps: DispositionLite[]) {
  const attempted = new Set<string>()
  const contacted = new Set<string>()
  const effectiveC = new Set<string>()
  const convDisp = new Set<string>()
  const convEff = new Set<string>()
  for (const d of disps) {
    if (d.contact_id) {
      attempted.add(d.contact_id)
      if (d.outcome !== 'no_contact') contacted.add(d.contact_id)
      if (d.outcome === 'effective') effectiveC.add(d.contact_id)
    }
    if (d.conversation_id) {
      convDisp.add(d.conversation_id)
      if (d.outcome === 'effective') convEff.add(d.conversation_id)
    }
  }
  const effective = disps.filter((d) => d.outcome === 'effective').length
  return { attempted: attempted.size, contacted: contacted.size, effective_contacts: effectiveC.size, conv_disposed: convDisp.size, conv_effective: convEff.size, total: disps.length, effective, effectiveness: rate(effective, disps.length) }
}

interface DispositionLite {
  campaign_id: string | null
  conversation_id: string | null
  contact_id: string | null
  user_id: string
  code: string
  label: string
  outcome: string
}

export async function buildReport(db: D1Database, tenantId: string, f: ReportFilter, opts: ReportOpts) {
  const ops = new CcOpsRepo(db, tenantId)
  const cfg = opts.cfg
  const slSec = cfg?.goals.sl_sec ?? 20
  const tz = cfg?.schedule.tz ?? 'America/Mexico_City'
  const [list, states, disps] = await Promise.all([convsBetween(db, tenantId, f), ops.statesBetween(f.ccId, f.from, f.to), ops.dispositionsBetween(f.ccId, f.from, f.to, f.campaignId, f.campaignIds)])
  const k = kpis(list, slSec)
  const ds = dispositionStats(disps)

  // Serie por intervalo (hora local de la campaña); en periodos de más de 2 días, por día
  const parts = localParts(tz)
  const byDay = f.to - f.from > 2 * 86_400_000
  const series = new Map<string, { offered: number; answered: number; abandoned: number }>()
  for (const c of list) {
    const p = parts(c.escalated_at!)
    const mm = Math.floor(Number(p.minute) / opts.intervalMin) * opts.intervalMin
    const key = byDay ? `${p.year}-${p.month}-${p.day}` : `${p.year}-${p.month}-${p.day} ${p.hour}:${String(mm).padStart(2, '0')}`
    const s = series.get(key) ?? { offered: 0, answered: 0, abandoned: 0 }
    s.offered++
    if (c.assigned_at) s.answered++
    else if (c.ended_at) s.abandoned++
    series.set(key, s)
  }

  // Tiempos por estado y agente + ocupación + efectividad
  const byState = timeByState(states, f.from, f.to)
  const byHandle = handleByAgent(list, f.from, f.to)
  const byDisp = new Map<string, { n: number; eff: number }>()
  for (const d of disps) {
    const x = byDisp.get(d.user_id) ?? { n: 0, eff: 0 }
    x.n++
    if (d.outcome === 'effective') x.eff++
    byDisp.set(d.user_id, x)
  }
  const ids = new Set([...byState.keys(), ...byHandle.keys(), ...byDisp.keys()])
  let totHandle = 0
  let totAvail = 0
  const agents = [...ids].map((id) => {
    const st = byState.get(id) ?? {}
    const h = byHandle.get(id) ?? { interactions: 0, handle_ms: 0 }
    const dd = byDisp.get(id) ?? { n: 0, eff: 0 }
    const avail = st.available ?? 0
    totHandle += h.handle_ms
    totAvail += avail
    const u = opts.team.find((x) => x.id === id)
    return {
      user_id: id,
      name: id === 'system' ? 'Marcador (automático)' : u?.name || u?.email || 'Persona eliminada',
      email: u?.email ?? null,
      states: Object.fromEntries(Object.entries(st).map(([k2, v]) => [k2, v])),
      handle_ms: h.handle_ms,
      interactions: h.interactions,
      aht_ms: h.interactions ? Math.round(h.handle_ms / h.interactions) : null,
      occupancy: avail + h.handle_ms > 0 ? Math.min(100, Math.round((h.handle_ms / Math.max(avail, h.handle_ms)) * 1000) / 10) : null,
      dispositions: dd.n,
      effective: dd.eff,
      effectiveness: rate(dd.eff, dd.n),
    }
  })
  agents.sort((a, b) => b.interactions - a.interactions || b.dispositions - a.dispositions || a.name.localeCompare(b.name))

  // Tipificaciones
  const dmap = new Map<string, { code: string; label: string; outcome: string; n: number }>()
  for (const d of disps) {
    const x = dmap.get(d.code) ?? { code: d.code, label: d.label, outcome: d.outcome, n: 0 }
    x.n++
    dmap.set(d.code, x)
  }
  const dispositions = [...dmap.values()].sort((a, b) => b.n - a.n)

  // Comparativo por campaña y por proyecto
  let by_campaign: Array<Record<string, unknown>> = []
  let by_project: Array<Record<string, unknown>> = []
  if (opts.campaigns) {
    const row = (name: string, convs: ConvLite[], dd: DispositionLite[]) => {
      const kk = kpis(convs, slSec)
      const st = dispositionStats(dd)
      return { name, offered: kk.offered, answered: kk.answered, abandoned: kk.abandoned, service_level: kk.service_level, abandon_rate: kk.abandon_rate, aht_ms: kk.aht_ms, dispositions: st.total, effective: st.effective, effectiveness: st.effectiveness, attempted: st.attempted, contact_rate: rate(st.effective_contacts, st.attempted) }
    }
    const campIds = new Set([...list.map((c) => c.campaign_id), ...disps.map((d) => d.campaign_id)])
    by_campaign = [...campIds].map((cid) => {
      const c = opts.campaigns!.find((x) => x.id === cid)
      return { id: cid, project_id: c?.project_id ?? null, ...row(c?.name ?? (cid ? 'Campaña eliminada' : 'Sin campaña'), list.filter((x) => x.campaign_id === cid), disps.filter((x) => x.campaign_id === cid)) }
    }).sort((a, b) => (b.offered as number) + (b.dispositions as number) - ((a.offered as number) + (a.dispositions as number)))
    if (opts.projects) {
      const projOf = (cid: string | null) => opts.campaigns!.find((x) => x.id === cid)?.project_id ?? null
      const pids = new Set([...campIds].map(projOf))
      by_project = [...pids].map((pid) => ({
        id: pid,
        campaigns: [...campIds].filter((cid) => projOf(cid) === pid).length,
        ...row(opts.projects!.find((x) => x.id === pid)?.name ?? 'Sin proyecto', list.filter((x) => projOf(x.campaign_id) === pid), disps.filter((x) => projOf(x.campaign_id) === pid)),
      })).sort((a, b) => (b.offered as number) + (b.dispositions as number) - ((a.offered as number) + (a.dispositions as number)))
    }
  }

  // Periodo anterior (mismo largo) para las tendencias
  let prev: Record<string, number | null> | null = null
  if (opts.compare) {
    const len = f.to - f.from
    const pf = { ...f, from: f.from - len, to: f.from }
    const [pl, pd] = await Promise.all([convsBetween(db, tenantId, pf), ops.dispositionsBetween(f.ccId, pf.from, pf.to, f.campaignId, f.campaignIds)])
    const pk = kpis(pl, slSec)
    const ps = dispositionStats(pd)
    prev = { offered: pk.offered, answered: pk.answered, abandoned: pk.abandoned, service_level: pk.service_level, abandon_rate: pk.abandon_rate, asa_ms: pk.asa_ms, aht_ms: pk.aht_ms, contact_rate: rate(ps.effective_contacts, ps.attempted), effectiveness: ps.effectiveness, dispositions: ps.total }
  }

  return {
    from: f.from,
    to: f.to,
    tz,
    by_day: byDay,
    goals: cfg?.goals ?? { sl_pct: 80, sl_sec: 20, contact_rate: 35, aht_sec: 0 },
    kpis: {
      ...k,
      occupancy: totAvail + totHandle > 0 ? Math.min(100, Math.round((totHandle / Math.max(totAvail, totHandle)) * 1000) / 10) : null,
      contact_rate: rate(ds.effective_contacts, ds.attempted),
      dispositions: ds.total,
      effectiveness: ds.effectiveness,
    },
    prev,
    funnel: {
      dialer: { attempted: ds.attempted, contacted: ds.contacted, effective: ds.effective_contacts },
      interactions: { offered: k.offered, answered: k.answered, disposed: ds.conv_disposed, effective: ds.conv_effective },
    },
    series: [...series.entries()].map(([t, v]) => ({ t, ...v })),
    agents,
    dispositions,
    by_campaign,
    by_project,
    states: statesFor(opts.pauses ?? []).filter((x) => x.id !== 'offline').map(({ id, label }) => ({ id, label })),
  }
}

/** Supervisión en vivo: KPIs de hoy, agentes (con lo que atiende cada quien), colas y alertas */
export async function buildLive(
  db: D1Database,
  tenantId: string,
  o: {
    ccId: string
    campaignId: string | null
    /** Campañas del proyecto elegido (si no hay campaignId) */
    campaignIds?: string[] | null
    settings: CcSettings
    team: Array<{ id: string; name: string | null; email: string; role: string }>
    queues: Array<{ id: string; name: string }>
    campaigns?: Array<{ id: string; name: string }>
  },
) {
  const ops = new CcOpsRepo(db, tenantId)
  const now = Date.now()
  const st8 = o.settings
  const camp = o.campaignId ? await ops.campaign(o.ccId, o.campaignId) : null
  const cfg = camp ? campaignConfig(camp) : null
  const tz = cfg?.schedule.tz ?? 'America/Mexico_City'
  // Inicio del día en la zona de la campaña
  const p = localParts(tz)(now)
  const sinceMidnight = (Number(p.hour) * 60 + Number(p.minute)) * 60_000
  const from = now - sinceMidnight
  const today = await convsBetween(db, tenantId, { ccId: o.ccId, from, to: now + 1, campaignId: o.campaignId, campaignIds: o.campaignIds })
  const slSec = cfg?.goals.sl_sec ?? 20
  const k = kpis(today, slSec)
  const queueWaitSec = st8.alerts.queue_wait_sec ?? slSec

  // En cola ahora (aunque hayan entrado ayer)
  const where = ['c.tenant_id = ?', "c.status = 'waiting_human'", 'c.ended_at IS NULL', `${convCcSql('c')} = ?`]
  const vals: unknown[] = [tenantId, o.ccId]
  const any = campaignWhere({ campaignId: o.campaignId, campaignIds: o.campaignIds }, where, vals)
  const waiting = any ? (await db.prepare(`SELECT c.id, c.queue_id, c.escalated_at, c.channel FROM conversations c WHERE ${where.join(' AND ')}`).bind(...vals).all<{ id: string; queue_id: string | null; escalated_at: number | null; channel: string | null }>()).results : []
  // Lo que atiende cada quien ahora (de todas las campañas: la carga de una persona es una sola)
  const active = (
    await db
      .prepare(`SELECT c.id, c.assignee_user_id AS u, c.channel, c.contact_name, c.visitor_id, c.assigned_at, c.campaign_id FROM conversations c WHERE c.tenant_id = ? AND c.status = 'human_active' AND ${convCcSql('c')} = ?`)
      .bind(tenantId, o.ccId)
      .all<{ id: string; u: string; channel: string | null; contact_name: string | null; visitor_id: string | null; assigned_at: number | null; campaign_id: string | null }>()
  ).results
  const presence = (await db.prepare('SELECT p.* FROM agent_presence p JOIN users u ON u.tenant_id = p.tenant_id AND u.id = p.user_id WHERE p.tenant_id = ? AND u.cc_id = ?').bind(tenantId, o.ccId).all<{ user_id: string; status: string; aux: string | null; aux_since: number | null; aux_until: number | null; max_chats: number; updated_at: number }>()).results
  const open = await ops.openStates(o.ccId)
  const chName = (ch: string | null) => (ch === 'whatsapp' ? 'WhatsApp' : ch === 'voice' ? 'Voz' : 'Chat')
  const campName = (id: string | null) => (id ? o.campaigns?.find((x) => x.id === id)?.name ?? null : null)

  const agents = o.team
    .filter((u) => u.role !== 'owner')
    .map((u) => {
      const pr = presence.find((x) => x.user_id === u.id)
      const st = stateOf(pr)
      const since = open.find((x) => x.user_id === u.id)?.started_at ?? pr?.aux_since ?? pr?.updated_at ?? null
      const mine = active.filter((x) => x.u === u.id)
      const busy = st === 'available' && mine.length > 0
      const max = pr?.max_chats ?? 4
      return {
        id: u.id,
        name: u.name || u.email,
        email: u.email,
        role: u.role,
        state: st,
        state_label: stateLabel(st, st8.pauses),
        /** Disponible con conversaciones abiertas = «Atendiendo» */
        busy,
        activity: busy ? `Atendiendo ${mine.length} ${mine.length === 1 ? 'conversación' : 'conversaciones'}` : stateLabel(st, st8.pauses),
        since,
        limit_min: stateLimitMin(st8, st),
        load: mine.length,
        max_chats: max,
        channels: [...new Set(mine.map((x) => chName(x.channel)))],
        conversations: mine
          .sort((a, b) => (a.assigned_at ?? 0) - (b.assigned_at ?? 0))
          .map((x) => ({ id: x.id, channel: chName(x.channel), customer: x.contact_name || (x.visitor_id ? `Visitante ${x.visitor_id.slice(-4)}` : 'Cliente'), since: x.assigned_at, campaign: campName(x.campaign_id) })),
        wrap_until: pr?.aux === 'wrap' ? pr.aux_until : null,
      }
    })
    .sort((a, b) => (a.state === 'offline' ? 1 : 0) - (b.state === 'offline' ? 1 : 0) || a.name.localeCompare(b.name))

  const queues = [{ id: '', name: 'Cola general' }, ...o.queues].map((q) => {
    const w = waiting.filter((x) => (x.queue_id ?? '') === q.id)
    const oldest = w.reduce((m, x) => Math.min(m, x.escalated_at ?? now), now)
    return { id: q.id || null, name: q.name, waiting: w.length, max_wait_ms: w.length ? now - oldest : 0 }
  }).filter((q) => q.id !== null || q.waiting > 0)

  // Ocupación en vivo: conversaciones abiertas ÷ capacidad de quienes están disponibles
  const avail = agents.filter((a) => a.state === 'available')
  const capacity = avail.reduce((n, a) => n + a.max_chats, 0)
  const inService = avail.reduce((n, a) => n + a.load, 0)
  const occupancy = capacity ? Math.min(100, Math.round((inService / capacity) * 1000) / 10) : null

  const alerts: Array<{ level: 'warn' | 'danger'; text: string }> = []
  for (const q of queues) {
    if (q.waiting && q.max_wait_ms > queueWaitSec * 1000) alerts.push({ level: 'danger', text: `Cola ${q.name}: hay quien espera más de ${queueWaitSec} s.` })
    else if (q.waiting && q.max_wait_ms > queueWaitSec * 500) alerts.push({ level: 'warn', text: `Cola ${q.name} cerca del umbral de espera (${queueWaitSec} s).` })
  }
  for (const a of agents) {
    if (a.state === 'offline' || a.state === 'available' || !a.since) continue
    if (a.state === 'wrap') {
      if (st8.alerts.wrap_max_min && now - a.since > st8.alerts.wrap_max_min * 60_000) alerts.push({ level: 'warn', text: `Postllamada de ${a.name} supera ${st8.alerts.wrap_max_min} min.` })
      continue
    }
    if (a.limit_min && now - a.since > a.limit_min * 60_000) alerts.push({ level: 'warn', text: `${a.state_label} de ${a.name} supera ${a.limit_min} min.` })
  }
  if (st8.alerts.handle_max_min) {
    for (const a of agents) for (const c of a.conversations) if (c.since && now - c.since > st8.alerts.handle_max_min * 60_000) alerts.push({ level: 'warn', text: `${a.name} lleva más de ${st8.alerts.handle_max_min} min con ${c.customer} (${c.channel}).` })
  }
  if (st8.alerts.occupancy_max && occupancy != null && occupancy > st8.alerts.occupancy_max) alerts.push({ level: 'warn', text: `Ocupación en vivo (${occupancy} %) arriba de ${st8.alerts.occupancy_max} %.` })
  if (k.service_level != null && cfg && k.service_level < cfg.goals.sl_pct) alerts.push({ level: 'warn', text: `Nivel de servicio de hoy (${k.service_level} %) debajo de la meta (${cfg.goals.sl_pct} %).` })
  if (waiting.length && !agents.some((a) => a.state === 'available')) alerts.push({ level: 'danger', text: 'Hay conversaciones en cola y nadie disponible.' })

  // Resumen de estados (para el tablero: cuántos hay en cada uno)
  const summary = { available: avail.filter((a) => !a.busy).length, busy: avail.filter((a) => a.busy).length, wrap: agents.filter((a) => a.state === 'wrap').length, paused: agents.filter((a) => a.state !== 'available' && a.state !== 'wrap' && a.state !== 'offline').length, offline: agents.filter((a) => a.state === 'offline').length }

  return {
    at: now,
    campaign: camp ? { id: camp.id, name: camp.name } : null,
    goals: cfg?.goals ?? { sl_pct: 80, sl_sec: 20, contact_rate: 35, aht_sec: 0 },
    kpis: { ...k, waiting: waiting.length, online: agents.filter((a) => a.state !== 'offline').length, available: avail.length, occupancy, in_service: inService, capacity },
    summary,
    agents,
    queues,
    alerts,
  }
}
