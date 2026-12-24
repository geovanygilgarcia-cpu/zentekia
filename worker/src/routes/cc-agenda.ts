/*
  Agendas y remarcado (v23) · /v1/cc/...   (la llama routes/cc-ops.ts)

    GET    agenda?view=mine|all   pendientes (mine = las suyas y las de la cola de sus campañas). Corre las que ya tocan.
                                  También dice en qué campañas puede agendar o remarcar esta persona
    POST   agenda                 { person_id, campaign_id, at: 'AAAA-MM-DDTHH:MM', tz, user_id | null, note }
    PUT    agenda/:id             reprogramar o reasignar
    DELETE agenda/:id             cancelar
    POST   agenda/:id/call        llamar ahora
    POST   redial                 { campaign_id, person_id | phone }  llamar desde la ficha o a un número suelto
*/
import { z } from 'zod'
import { fail, json, readJson } from '../lib/http'
import { match } from '../lib/router'
import { localToUtc, validTz } from '../lib/tz'
import { normPhone } from '../lib/phone'
import { campaignConfig } from '../lib/cc-campaign'
import { AgendaRepo, OVERDUE_MS, type AgendaItem } from '../db/agenda-repo'
import { PeopleRepo } from '../db/people-repo'
import { Dialer, DialerError } from '../telephony/dialer'
import { publicCall, type TelCtx } from './cc-tel'

export const agendaWhen = { at: z.string().max(20), tz: z.string().max(60).optional(), user_id: z.string().max(64).nullable().default(null) }
/** Fecha y zona de una agenda → instante. Falla si ya pasó o es de más de un año */
export function agendaTime(b: { at: string; tz?: string }, defaultTz: string) {
  const tz = b.tz || defaultTz
  if (!validTz(tz)) fail(400, 'tz', 'La zona horaria no es válida.')
  const at = localToUtc(b.at, tz)
  if (at == null) fail(400, 'at', 'Elige la fecha y la hora de la llamada.')
  if (at! < Date.now() - 60_000) fail(400, 'past', 'Esa fecha y hora ya pasó.')
  if (at! > Date.now() + 366 * 86_400_000) fail(400, 'far', 'La agenda puede ser a lo más a un año.')
  return { due_at: at!, tz }
}
export const publicAgenda = (a: AgendaItem) => ({
  id: a.id, campaign_id: a.campaign_id, campaign: a.campaign, person: { id: a.person_id, name: a.person_name, phone: a.phone }, user_id: a.user_id, user: a.user_name,
  due_at: a.due_at, tz: a.tz, note: a.note, due: a.due_at <= Date.now(), overdue: a.due_at < Date.now() - OVERDUE_MS, auto: campaignConfig(a).agenda.action === 'dial',
  source: a.source, message: a.recording_id ? { id: a.recording_id, sec: a.recording_sec } : null,
})

export async function ccAgendaRoutes(x: TelCtx & { team: () => Promise<Array<{ id: string; name: string | null; email: string }>> }, sub: string): Promise<Response | null> {
  if (!/^(agenda|redial)(\/|$)/.test(sub)) return null
  const { env, request, url, tenant, me, cc } = x
  const m = request.method
  const repo = new AgendaRepo(env.DB, tenant.id, cc.id)
  const people = new PeopleRepo(env.DB, tenant.id, cc.id)
  const d = new Dialer(env, tenant.id, url.origin)
  const lead = x.perms.has('supervision.view')
  const inTeam = (cfg: { user_ids: string[] }) => lead || !cfg.user_ids.length || cfg.user_ids.includes(me.id)
  const wrap = async <T,>(fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn()
    } catch (e) {
      if (e instanceof DialerError) fail(e.status, e.code, e.message)
      throw e
    }
  }
  const campaign = async (id: string) => {
    const c = await x.campaignOr404(id)
    const cfg = campaignConfig(c)
    if (!inTeam(cfg)) fail(403, 'forbidden', 'No estás en el equipo de esta campaña.')
    return { c, cfg }
  }
  /** A quién se asigna: a sí mismo o a la cola; supervisión, a cualquiera del Contact Center */
  const assignee = async (id: string | null) => {
    if (!id || id === me.id) return id
    if (!lead) fail(403, 'forbidden', 'Solo supervisión puede agendarle a otra persona.')
    if (!(await x.team()).some((u) => u.id === id)) fail(400, 'user', 'Esa persona no es de este Contact Center.')
    return id
  }

  if (sub === 'agenda' && m === 'GET') {
    x.check()
    const all = url.searchParams.get('view') === 'all'
    if (all && !lead) fail(403, 'forbidden', 'Tu rol solo ve su agenda.')
    if (!all) x.need('workspace')
    // Los asesores consultan esto cada pocos segundos: es lo que dispara las agendas a su hora (el cron cubre el resto)
    await d.runAgenda(cc.id).catch((e) => console.error('agenda', e))
    const items = (await repo.pending(all ? {} : { userId: me.id })).filter((a) => all || a.user_id || inTeam(campaignConfig(a)))
    const camps = (await d.ops.campaigns(cc.id)).filter((c) => c.status === 'active').map((c) => ({ id: c.id, name: c.name, cfg: campaignConfig(c) })).filter((c) => inTeam(c.cfg))
    return json({
      items: items.map(publicAgenda),
      // Dónde puede agendar o remarcar, y a quién le puede agendar
      campaigns: camps.map((c) => ({ id: c.id, name: c.name, tz: c.cfg.schedule.tz, redial: c.cfg.dialer.redial.enabled })),
      team: lead ? (await x.team()).map((u) => ({ id: u.id, name: u.name || u.email })) : [],
    })
  }
  if (sub === 'agenda' && m === 'POST') {
    x.need('workspace')
    const b = await readJson(request, z.object({ person_id: z.string().max(64), campaign_id: z.string().max(64), note: z.string().trim().max(500).optional(), ...agendaWhen }))
    const { c, cfg } = await campaign(b.campaign_id)
    if (c.status !== 'active') fail(400, 'inactive', 'La campaña no está activa.')
    const person = await people.person(b.person_id)
    if (!person || !(await people.canSee(b.person_id, lead ? null : me.id))) fail(404, 'not_found', 'Contacto no encontrado.')
    const id = await repo.create({ campaign_id: c.id, person_id: person!.id, user_id: await assignee(b.user_id), ...agendaTime(b, cfg.schedule.tz), note: b.note || null, created_by: me.id })
    await env.DB.prepare("UPDATE cc_contacts SET status = 'scheduled' WHERE tenant_id = ? AND campaign_id = ? AND person_id = ? AND status = 'pending'").bind(tenant.id, c.id, person!.id).run()
    await x.audit('cc.agenda_created', { agenda_id: id, campaign_id: c.id })
    return json({ id })
  }
  let p = match('agenda/:id', sub)
  if (p && (m === 'PUT' || m === 'DELETE')) {
    x.need('workspace')
    const a = await mine(p.id!)
    if (m === 'DELETE') {
      await repo.cancel(a.id)
      await env.DB.prepare("UPDATE cc_contacts SET status = 'done', last_code = 'agenda_cancelada' WHERE tenant_id = ? AND campaign_id = ? AND person_id = ? AND status = 'scheduled'").bind(tenant.id, a.campaign_id, a.person_id).run()
      await x.audit('cc.agenda_canceled', { agenda_id: a.id })
      return json({ ok: true })
    }
    const b = await readJson(request, z.object({ note: z.string().trim().max(500).optional(), ...agendaWhen }))
    // Dejarla con quien ya estaba no necesita permiso; cambiarla a otra persona sí
    const user = b.user_id === a.user_id ? a.user_id : await assignee(b.user_id)
    await repo.update(a.id, { ...agendaTime(b, a.tz), user_id: user, note: b.note === undefined ? a.note : b.note || null })
    await x.audit('cc.agenda_updated', { agenda_id: a.id })
    return json({ ok: true })
  }
  p = match('agenda/:id/call', sub)
  if (p && m === 'POST') {
    x.need('workspace')
    const a = await mine(p.id!)
    const call = await wrap(() => d.callAgenda(a, me.id))
    return json({ call: publicCall(call), campaign_id: a.campaign_id })
  }
  /** Agenda pendiente que esta persona puede tocar */
  async function mine(id: string): Promise<AgendaItem> {
    const a = await repo.get(id)
    if (!a || a.status !== 'pending' || !(lead || a.user_id === me.id || (!a.user_id && inTeam(campaignConfig(a))))) fail(404, 'not_found', 'Esa agenda ya no está pendiente.')
    return a!
  }

  if (sub === 'redial' && m === 'POST') {
    x.need('workspace')
    const b = await readJson(request, z.object({ campaign_id: z.string().max(64), person_id: z.string().max(64).optional(), phone: z.string().max(40).optional() }))
    const { c, cfg } = await campaign(b.campaign_id)
    if (c.status !== 'active') fail(400, 'inactive', 'La campaña no está activa.')
    if (!cfg.dialer.redial.enabled) fail(400, 'redial_off', `«${c.name}» no tiene activado el remarcado.`)
    // Se vuelve a revisar al llamar: el Super Admin pudo quitarle la salida a ese número
    const nums = await env.DB.prepare('SELECT 1 FROM cc_numbers WHERE tenant_id = ? AND cc_id = ? AND number = ? AND can_out = 1').bind(tenant.id, cc.id, cfg.dialer.redial.number).first()
    if (!nums) fail(400, 'redial_number', 'El número de remarcado de la campaña ya no puede hacer llamadas. Pide a tu administrador que elija otro.')
    let person = b.person_id ? await people.person(b.person_id) : null
    if (b.person_id && (!person || !(await people.canSee(b.person_id, lead ? null : me.id)))) fail(404, 'not_found', 'Contacto no encontrado.')
    if (!person) {
      const phone = normPhone(b.phone)
      if (!phone) fail(400, 'phone', 'El teléfono no es válido. Usa 10 dígitos o +código de país.')
      person = await people.upsert(phone!, { keep: true })
    }
    const call = await wrap(() => d.callPerson(c, cfg, person!, me.id, { from: cfg.dialer.redial.number }))
    return json({ call: publicCall(call), person_id: person!.id })
  }
  return null
}
