/*
  API de telefonía del Contact Center (v15) · /v1/cc/...   (la llama routes/cc-ops.ts)

  Asesor
    GET  tel/status                       proveedor (twilio o simulado), si hay softphone y su token
    POST dialer/join · POST dialer/leave  { campaign_id }  conectarse al marcador automático de una campaña
    GET  dialer/session?campaign=         llamada en curso, contacto por tipificar, ritmo (y corre un ciclo)
    POST calls/manual                     { contact_id }  click-to-call del contacto que tiene en vista previa
    POST calls/:id/hangup                 colgar
  Supervisión
    POST campaigns/:id/dialer             { running }  arrancar o pausar el marcador automático
    GET  calls?campaign=                  llamadas recientes
    POST calls/:id/monitor                { mode: listen | whisper | barge }  escuchar, susurrar o intervenir
*/
import { z } from 'zod'
import type { Env } from '../env'
import type { CampaignRow, ContactRow } from '../db/cc-ops-repo'
import type { ContactCenterRow, TenantRow, UserRow } from '../db/types'
import { parseJson } from '../db/types'
import { fail, json, readJson } from '../lib/http'
import { match } from '../lib/router'
import { campaignConfig } from '../lib/cc-campaign'
import type { Perm } from '../lib/cc-perms'
import { sipCode } from '../lib/sip-codes'
import { AGENT_STALE_MS, CALL_LABEL, dayStartIn, Dialer, DialerError, LIVE_STATUSES, publicBase, type CallRow } from '../telephony/dialer'
import { stateOf } from '../inbox/cc-runtime'
import { identityOf, telephonyStatus } from '../telephony/provider'
import { publicVars } from '../telephony/ivr-vars'
import { WARMUP } from '../telephony/pacing'

export interface TelCtx {
  env: Env
  request: Request
  url: URL
  tenant: TenantRow
  me: UserRow
  cc: ContactCenterRow
  perms: Set<Perm>
  need: (p: Perm) => void
  /** Propietario o administrador (o soporte): los roles personalizados no cuentan */
  isAdmin: boolean
  /** guard sin permiso específico (sesión válida) */
  check: () => void
  campaignOr404: (id: string) => Promise<CampaignRow>
  audit: (action: string, detail?: unknown) => Promise<unknown>
}

export const publicContact = (c: ContactRow) => ({ id: c.id, person_id: c.person_id ?? null, name: c.name, phone: c.phone, email: c.email, data: parseJson<Record<string, string>>(c.data_json, {}), attempts: c.attempts, last_code: c.last_code, since: c.last_at, list_id: c.list_id })

export const publicCall = (c: CallRow) => ({
  id: c.id,
  campaign_id: c.campaign_id,
  contact_id: c.contact_id,
  kind: c.kind,
  direction: c.direction,
  to: c.to_num,
  did: c.did,
  ivr_path: c.ivr_path,
  /** Lo que marcó o se consultó en el IVR (sin los datos privados) */
  ivr_data: publicVars(c),
  voicemail: c.voicemail,
  /** WhatsApp por llamada perdida: 'sent', el motivo por el que no salió o null */
  missed_wa: c.missed_wa,
  // Históricas: entraron en dev por el número de prueba de Twilio, que ya no se acepta
  trial: c.provider === 'trial',
  queued_at: c.queued_at,
  status: c.status,
  label: CALL_LABEL[c.status] ?? c.status,
  /** Por qué no entró, según la red telefónica (solo fallas) */
  sip: (c.sip_code ?? 0) >= 400 ? { code: c.sip_code, label: sipCode(c.sip_code)?.label ?? null } : null,
  amd: c.amd,
  agent_user_id: c.agent_user_id,
  abandoned: Boolean(c.abandoned),
  auto_code: c.auto_code,
  recording: Boolean(c.recording_url),
  created_at: c.created_at,
  answered_at: c.answered_at,
  bridged_at: c.bridged_at,
  ended_at: c.ended_at,
  live: LIVE_STATUSES.includes(c.status),
})

export async function ccTelRoutes(x: TelCtx, sub: string): Promise<Response | null> {
  const { env, request, url, tenant, me, cc } = x
  const m = request.method
  const dialer = () => new Dialer(env, tenant.id, url.origin)
  const wrap = async <T,>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn()
    } catch (e) {
      if (e instanceof DialerError) fail(e.status, e.code, e.message)
      throw e
    }
  }
  const inTeam = (c: CampaignRow) => {
    const cfg = campaignConfig(c)
    if (cfg.user_ids.length && !cfg.user_ids.includes(me.id) && !x.perms.has('supervision.view')) fail(403, 'forbidden', 'No estás en el equipo de esta campaña.')
    return cfg
  }
  const callOr404 = async (id: string) => {
    const c = await dialer().call(id)
    if (!c || c.cc_id !== cc.id) fail(404, 'not_found', 'Llamada no encontrada.')
    return c!
  }
  let p: Record<string, string> | null

  if (sub === 'tel/status' && m === 'GET') {
    x.check()
    const d = dialer()
    const identity = identityOf(tenant.id, me.id)
    const hooks = x.isAdmin ? { inbound_url: `${publicBase(env, url.origin)}/v1/tel/twilio/inbound/${tenant.id}/${cc.id}`, inbound_status_url: `${publicBase(env, url.origin)}/v1/tel/twilio/inbound-status`, client_url: `${publicBase(env, url.origin)}/v1/tel/twilio/client` } : {}
    return json({ ...telephonyStatus(env), ...hooks, identity, token: x.perms.has('workspace') || x.perms.has('supervision.act') ? await d.tel.agentToken(identity) : null })
  }

  if ((sub === 'dialer/join' || sub === 'dialer/leave') && m === 'POST') {
    x.need('workspace')
    const b = await readJson(request, z.object({ campaign_id: z.string().max(64) }))
    const c = await x.campaignOr404(b.campaign_id)
    inTeam(c)
    if (sub === 'dialer/join') {
      if (c.status !== 'active') fail(400, 'inactive', 'La campaña no está activa.')
      await dialer().join(c.id, me.id)
    } else await dialer().leave(c.id, me.id)
    return json({ ok: true })
  }

  if (sub === 'dialer/session' && m === 'GET') {
    x.need('workspace')
    const c = await x.campaignOr404(url.searchParams.get('campaign') || '')
    const cfg = inTeam(c)
    const d = dialer()
    const joined = await d.seen(c.id, me.id)
    const pace = await d.tick(c).catch((e) => (console.error('dialer_tick', e), null))
    // Llamada del asesor: la del marcador, su click-to-call vivo o la última (si todavía tiene el contacto por tipificar)
    const contact = await env.DB.prepare("SELECT * FROM cc_contacts WHERE tenant_id = ? AND campaign_id = ? AND status = 'in_progress' AND assigned_user_id = ? LIMIT 1").bind(tenant.id, c.id, me.id).first<ContactRow>()
    const call = await env.DB.prepare(
      `SELECT * FROM cc_calls WHERE tenant_id = ? AND campaign_id = ? AND (agent_user_id = ? OR reserved_user_id = ?)
         AND (status IN (${LIVE_STATUSES.map(() => '?').join(',')})${contact ? ' OR contact_id = ?' : ''}) ORDER BY created_at DESC LIMIT 1`,
    )
      .bind(tenant.id, c.id, me.id, me.id, ...LIVE_STATUSES, ...(contact ? [contact.id] : []))
      .first<CallRow>()
    const fresh = await x.campaignOr404(c.id)
    // El formulario llega con el contacto (dialer/contacts/:id/form): esto se pide cada pocos segundos y puede traer catálogos
    // largos. Sin `slim` se manda para las pestañas que siguen abiertas con la versión anterior
    const form = url.searchParams.has('slim') ? undefined : cfg.form
    const stats = await d.windowStats(c.id)
    // ¿Algún IVR activo o número manda llamadas a esta campaña? (el asesor puede conectarse aunque el marcador sea manual)
    const ivr = await env.DB.prepare("SELECT 1 FROM cc_ivrs WHERE tenant_id = ?1 AND cc_id = ?2 AND status = 'active' AND instr(config_json, ?3) > 0 UNION SELECT 1 FROM cc_numbers WHERE tenant_id = ?1 AND cc_id = ?2 AND dest_type = 'campaign' AND dest_id = ?3 LIMIT 1").bind(tenant.id, cc.id, c.id).first()
    // El estado real de la persona: sin «Disponible» no recibe llamadas aunque esté conectada al marcador
    const pres = await env.DB.prepare('SELECT status, aux FROM agent_presence WHERE tenant_id = ? AND user_id = ?').bind(tenant.id, me.id).first<{ status: string; aux: string | null }>()
    return json({
      joined,
      state: stateOf(pres),
      running: Boolean(fresh.dialer_running),
      telephony: { provider: d.tel.name, live: d.tel.live },
      call: call ? publicCall(call) : null,
      contact: contact ? publicContact(contact) : null,
      campaign: { id: c.id, name: c.name, status: c.status, tz: cfg.schedule.tz, dispositions: cfg.dispositions, form, dialer: cfg.dialer, wrap_sec: cfg.wrap_sec },
      pacing: pace ?? (await d.pace(c.id, cfg)),
      window: { ...stats, warmup: WARMUP },
      inbound: ivr || cfg.dialer.mode === 'inbound' ? { ivr: Boolean(ivr), ...(await d.inboundStats(c.id, dayStartIn(cfg.schedule.tz))) } : null,
      contacts: await d.ops.contactStats(c.id),
    })
  }

  if ((p = match('campaigns/:id/dialer', sub)) && m === 'POST') {
    x.need('dialer.manage')
    const c = await x.campaignOr404(p.id!)
    const b = await readJson(request, z.object({ running: z.boolean() }))
    const cfg = campaignConfig(c)
    if (b.running) {
      if (c.status !== 'active') fail(400, 'inactive', 'Activa la campaña antes de arrancar el marcador.')
      if (cfg.dialer.mode === 'inbound') fail(400, 'mode', 'Esta campaña es solo de entrantes: no marca.')
      if (cfg.dialer.mode === 'preview') fail(400, 'mode', 'En vista previa no hay marcador automático: los asesores llaman desde la campaña en su menú.')
      if (cfg.dialer.mode === 'auto' && !cfg.dialer.auto_message) fail(400, 'auto_message', 'El modo automático necesita el mensaje que escucha quien contesta.')
    }
    await env.DB.prepare('UPDATE cc_campaigns SET dialer_running = ? WHERE tenant_id = ? AND id = ?').bind(b.running ? 1 : 0, tenant.id, c.id).run()
    await x.audit(b.running ? 'cc.dialer_started' : 'cc.dialer_stopped', { campaign_id: c.id, mode: cfg.dialer.mode })
    return json({ ok: true, running: b.running })
  }

  if (sub === 'calls/manual' && m === 'POST') {
    x.need('workspace')
    const b = await readJson(request, z.object({ contact_id: z.string().max(64) }))
    const d = dialer()
    const ct = await d.ops.contact(b.contact_id)
    if (!ct || ct.assigned_user_id !== me.id || ct.status !== 'in_progress') fail(404, 'not_found', 'Ese contacto no lo tienes en curso.')
    if (!ct!.phone) fail(400, 'phone', 'El contacto no tiene teléfono.')
    const c = await x.campaignOr404(ct!.campaign_id)
    const cfg = inTeam(c)
    if (await d.userBusy(me.id)) fail(409, 'busy', 'Ya tienes una llamada en curso.')
    await wrap(() => d.checkCallable(c, cfg, ct!))
    // Al pedir el contacto ya se contó un intento; llamarle otra vez sin soltarlo cuenta otro
    const again = await env.DB.prepare("SELECT 1 FROM cc_calls WHERE tenant_id = ? AND contact_id = ? AND direction = 'out' AND created_at >= ? LIMIT 1").bind(tenant.id, ct!.id, ct!.last_at ?? 0).first()
    if (again && ct!.attempts >= cfg.dialer.retries) fail(400, 'exhausted', `Este contacto ya agotó sus ${cfg.dialer.retries} intentos en la campaña.`)
    if (again) await env.DB.prepare('UPDATE cc_contacts SET attempts = attempts + 1 WHERE tenant_id = ? AND id = ?').bind(tenant.id, ct!.id).run()
    const call = await wrap(() => d.place(c, cfg, ct!, 'manual', me.id))
    return json({ call: publicCall(call) })
  }

  if ((p = match('calls/:id/hangup', sub)) && m === 'POST') {
    x.need('workspace')
    const call = await callOr404(p.id!)
    if (call.agent_user_id !== me.id && call.reserved_user_id !== me.id && !x.perms.has('supervision.act')) fail(403, 'forbidden', 'No es tu llamada.')
    if (!call.ended_at) await dialer().hangupByUser(call)
    return json({ ok: true })
  }

  if ((p = match('calls/:id/monitor', sub)) && m === 'POST') {
    x.need('supervision.act')
    const call = await callOr404(p.id!)
    const b = await readJson(request, z.object({ mode: z.enum(['listen', 'whisper', 'barge']) }))
    if (call.status !== 'bridged') fail(400, 'not_live', 'La llamada ya no está en curso con un asesor.')
    const d = dialer()
    const r = await wrap(() => d.monitor(call, me.id, b.mode))
    await x.audit('cc.call_monitor', { call_id: call.id, mode: b.mode })
    return json({ ok: true, simulated: !d.tel.live, leg: Boolean(r.legSid) })
  }

  if (sub === 'calls' && m === 'GET') {
    x.need('supervision.view')
    const rows = await dialer().recentCalls(cc.id, { campaignId: url.searchParams.get('campaign') || null, limit: Math.min(300, Number(url.searchParams.get('limit') || 100)) })
    return json({ items: rows.map(publicCall) })
  }

  return null
}

/**
 * Marcador en el tablero de Supervisión: por campaña con marcador, cómo va hoy (intentos, contestación, abandono
 * contra la meta, buzones), el ritmo que está usando, asesores conectados y las llamadas en curso (para escuchar).
 */
export async function dialerLive(env: Env, tenantId: string, ccId: string, origin: string, campaigns: CampaignRow[], team: Array<{ id: string; name: string | null; email: string }>, from: number) {
  const d = new Dialer(env, tenantId, origin)
  const out = []
  for (const c of campaigns) {
    const cfg = campaignConfig(c)
    const [today, agents, live, inbound] = await Promise.all([d.windowStats(c.id, from), d.agents(c.id), d.liveCalls(ccId, c.id), d.inboundStats(c.id, from)])
    if (!c.dialer_running && !today.attempts && !agents.length && !live.length && !inbound.offered) continue
    const free = await d.freeAgents(c.id)
    const pace = await d.pace(c.id, cfg)
    const name = (id: string | null) => (id ? (team.find((u) => u.id === id)?.name || team.find((u) => u.id === id)?.email || 'Asesor') : null)
    out.push({
      campaign_id: c.id,
      campaign: c.name,
      mode: cfg.dialer.mode,
      running: Boolean(c.dialer_running),
      abandon_target: cfg.dialer.abandon_target,
      today: {
        attempts: today.attempts,
        humans: today.humans,
        machines: today.machines,
        abandoned: today.abandoned,
        answer_rate: today.attempts ? Math.round((today.humans / today.attempts) * 1000) / 10 : null,
        abandon_rate: today.humans ? Math.round((today.abandoned / today.humans) * 1000) / 10 : null,
      },
      inbound,
      pacing: pace,
      agents: { joined: agents.filter((a) => a.seen_at > Date.now() - AGENT_STALE_MS).length, free: free.length, on_call: agents.filter((a) => a.call_id).length },
      calls: live.map((x) => ({ ...publicCall(x), agent: name(x.agent_user_id) })),
    })
  }
  return { provider: d.tel.name, live: d.tel.live, campaigns: out }
}
