/*
  Lo que cada campaña activa usa de verdad, para el menú y la pantalla del asesor («Mis campañas»):
    in / out   recibe llamadas (número directo, IVR o modo «Solo entrantes») · hace llamadas (listas, marcación o remarcado)
    whatsapp   alguno de sus canales tiene un número de WhatsApp conectado
    web        alguno de sus canales atiende el chat de la página
*/
import type { CampaignRow } from '../db/cc-ops-repo'
import { NumbersRepo } from '../db/numbers-repo'
import { autoList } from '../db/people-repo'
import { ivrCampaigns, ivrConfig, type IvrRow } from '../telephony/ivr'
import { campaignConfig } from './cc-campaign'

export interface CampaignUse {
  in: boolean
  out: boolean
  numbers: string[]
  ivrs: Array<{ name: string; status: string }>
  whatsapp: boolean
  web: boolean
}

export async function campaignUses(db: D1Database, tenantId: string, ccId: string, campaigns: CampaignRow[]): Promise<Map<string, CampaignUse>> {
  const out = new Map<string, CampaignUse>()
  if (!campaigns.length) return out
  const all = <T,>(sql: string, ...v: unknown[]) => db.prepare(sql).bind(...v).all<T>().then((r) => r.results)
  const [numbers, ivrs, wa, web, lists] = await Promise.all([
    new NumbersRepo(db, tenantId, ccId).list(),
    all<IvrRow>('SELECT * FROM cc_ivrs WHERE tenant_id = ? AND cc_id = ? ORDER BY created_at', tenantId, ccId),
    all<{ id: string }>("SELECT DISTINCT agent_id AS id FROM channels WHERE tenant_id = ? AND type = 'whatsapp'", tenantId),
    all<{ id: string }>("SELECT a.id FROM agents a WHERE a.tenant_id = ? AND a.cc_id = ? AND EXISTS (SELECT 1 FROM conversations c WHERE c.tenant_id = a.tenant_id AND c.agent_id = a.id AND (c.channel IS NULL OR c.channel NOT IN ('whatsapp', 'voice')))", tenantId, ccId),
    // Listas propias, o contactos que esperan que les vuelvan a llamar. Quien solo llamó una vez no cuenta como lista
    all<{ id: string }>("SELECT c.id FROM cc_campaigns c WHERE c.tenant_id = ? AND c.cc_id = ? AND EXISTS (SELECT 1 FROM cc_contacts k WHERE k.tenant_id = c.tenant_id AND k.campaign_id = c.id AND (k.status = 'pending' OR k.list_id NOT IN (? || c.id, ? || c.id)))", tenantId, ccId, autoList('in', ''), autoList('man', '')),
  ])
  const routes = ivrs.map((r) => {
    const c = ivrConfig(r)
    return { name: r.name, status: r.status, to: new Set(c ? ivrCampaigns(c).map((k) => k.id) : []) }
  })
  const has = (list: Array<{ id: string }>, id: string) => list.some((x) => x.id === id)
  for (const row of campaigns) {
    const cfg = campaignConfig(row)
    const mode = cfg.dialer.mode
    const direct = numbers.filter((n) => n.can_in && n.dest_type === 'campaign' && n.dest_id === row.id).map((n) => n.number)
    const via = routes.filter((r) => r.to.has(row.id)).map(({ name, status }) => ({ name, status }))
    const receives = direct.length > 0 || via.length > 0 || mode === 'inbound'
    const dials = has(lists, row.id) || Boolean(row.dialer_running)
    const chats = cfg.channel_ids
    out.set(row.id, {
      in: receives,
      // «Progresivo» es el modo con el que nace una campaña: si recibe llamadas y no tiene listas, no se ofrece marcar
      out: mode !== 'inbound' && (dials || !receives || mode !== 'progressive') && (dials || cfg.voice || cfg.dialer.redial.enabled || !chats.length),
      numbers: direct,
      ivrs: via,
      whatsapp: chats.some((id) => has(wa, id)),
      // Un canal sin WhatsApp es de chat web; con WhatsApp, solo si ya le han escrito desde la página
      web: chats.some((id) => !has(wa, id) || has(web, id)),
    })
  }
  return out
}
