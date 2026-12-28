/*
  Plantillas de WhatsApp de una campaña: el envío masivo (lib/cc-wa-sends.ts) y el aviso automático a quien
  llamó y no fue atendido (v25). Las dos abren la conversación con la campaña puesta: la respuesta llega a la Bandeja.
*/
import type { Env } from '../env'
import { ChannelRepo, type ChannelRow } from '../db/channel-repo'
import { CcOpsRepo, phoneKey, type CampaignRow } from '../db/cc-ops-repo'
import { InboxRepo } from '../db/inbox-repo'
import { PeopleRepo } from '../db/people-repo'
import { TenantRepo } from '../db/tenant-repo'
import { parseJson } from '../db/types'
import { sendTemplateToContact } from '../channels/outbound'
import { WaError } from '../channels/whatsapp'
import { LIVE_STATUSES, type CallRow } from '../telephony/dialer'
import { campaignConfig } from './cc-campaign'
import { normPhone, storedPhone } from './phone'

const COOLDOWN_MS = 24 * 3600_000

export interface TemplateSend {
  campaignId: string
  channel: ChannelRow
  agentId: string
  /** Como lo guardan los contactos: solo dígitos */
  phone: string
  name: string | null
  template: { name: string; language: string }
  params: string[]
  authorId: string | null
  /** Id del mensaje, justo antes de mandarlo al proveedor */
  onMessage?: (id: string) => Promise<void>
}
/** Manda la plantilla en la conversación abierta de ese número, o en una nueva. null = no se pudo abrir */
export async function sendCampaignTemplate(env: Env, tenantId: string, o: TemplateSend): Promise<string | null> {
  const chRepo = new ChannelRepo(env.DB, tenantId)
  const visitor = `wa:${o.phone}`
  let conv = await chRepo.openConversation(o.channel.id, visitor)
  if (!conv) {
    const id = crypto.randomUUID()
    await new TenantRepo(env.DB, tenantId).createConversation({ id, agent_id: o.agentId, visitor_id: visitor, origin: `whatsapp:+${o.channel.phone}`, country: null, channel: 'whatsapp' })
    await chRepo.attach(id, o.channel.id, { phone: o.phone, name: o.name })
    conv = await chRepo.openConversation(o.channel.id, visitor)
  }
  if (!conv) return null
  await env.DB.prepare('UPDATE conversations SET campaign_id = ? WHERE tenant_id = ? AND id = ?').bind(o.campaignId, tenantId, conv.id).run()
  const msg = await new InboxRepo(env.DB, tenantId).insert({ conversation_id: conv.id, role: 'assistant', sender: 'system', author_id: o.authorId, kind: 'text', content: `📋 Plantilla «${o.template.name}»${o.params.length ? ` · ${o.params.join(' · ')}` : ''}` })
  await o.onMessage?.(msg.id)
  await sendTemplateToContact(env, tenantId, { ...conv, channel: 'whatsapp', channel_id: o.channel.id }, msg.id, { ...o.template, params: o.params })
  return conv.id
}

/**
 * «Vimos que nos llamaste, ¿te ayudamos por aquí?». Uno por número al día y Contact Center; nunca a quien está en la
 * lista de exclusión, a números privados ni desde las pruebas del IVR. El resultado queda en la llamada.
 */
export async function missedCallWhatsApp(env: Env, tenantId: string, call: CallRow, campaign: CampaignRow): Promise<void> {
  const w = campaignConfig(campaign).missed_wa
  const phone = normPhone(call.to_num)
  if (!w.enabled || campaign.status !== 'active' || call.kind !== 'inbound' || call.provider === 'simulated' || !phone) return
  const db = env.DB
  if ((await new CcOpsRepo(db, tenantId).exclusionSet(call.cc_id)).has(phoneKey(phone))) return
  // Volvió a marcar y ya está en otra llamada
  if (await db.prepare(`SELECT 1 FROM cc_calls WHERE tenant_id = ? AND cc_id = ? AND to_num = ? AND id <> ? AND status IN (${LIVE_STATUSES.map(() => '?').join(',')}) LIMIT 1`).bind(tenantId, call.cc_id, call.to_num, call.id, ...LIVE_STATUSES).first()) return
  const t = Date.now()
  // El candado va antes de enviar: dos avisos de la misma llamada no mandan dos mensajes
  const lock = await db
    .prepare('INSERT INTO cc_missed_wa (tenant_id, cc_id, phone, call_id, sent_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(tenant_id, cc_id, phone) DO UPDATE SET call_id = excluded.call_id, sent_at = excluded.sent_at WHERE cc_missed_wa.sent_at < ?')
    .bind(tenantId, call.cc_id, phone, call.id, t, t - COOLDOWN_MS)
    .run()
  if (!lock.meta.changes) return
  const result = async (s: string) => void (await db.prepare('UPDATE cc_calls SET missed_wa = ? WHERE tenant_id = ? AND id = ?').bind(s.slice(0, 300), tenantId, call.id).run())
  try {
    const ch = await new ChannelRepo(db, tenantId).get(w.channel_id)
    const agent = ch ? await new TenantRepo(db, tenantId).agent(ch.agent_id) : null
    if (!ch || !agent || agent.cc_id !== call.cc_id) throw new WaError('El número de WhatsApp ya no está conectado a este Contact Center.')
    const person = await new PeopleRepo(db, tenantId, call.cc_id).upsert(phone, { keep: true })
    const vars: Record<string, string> = { nombre: person.name ?? '', telefono: storedPhone(phone), correo: person.email ?? '', campana: campaign.name, ...parseJson<Record<string, string>>(person.props_json, {}) }
    // Meta rechaza una variable vacía
    const params = w.params.map((k) => vars[k] || (k === 'nombre' ? 'cliente' : '-'))
    if (!(await sendCampaignTemplate(env, tenantId, { campaignId: campaign.id, channel: ch, agentId: agent.id, phone: storedPhone(phone), name: person.name, template: { name: w.name, language: w.language }, params, authorId: null }))) throw new WaError('No se pudo abrir la conversación.')
    await result('sent')
  } catch (e) {
    // Si no salió, la siguiente llamada perdida lo vuelve a intentar
    await db.prepare('DELETE FROM cc_missed_wa WHERE tenant_id = ? AND cc_id = ? AND phone = ? AND call_id = ?').bind(tenantId, call.cc_id, phone, call.id).run()
    await result(e instanceof WaError ? e.message : 'No se pudo enviar el WhatsApp.')
  }
}
