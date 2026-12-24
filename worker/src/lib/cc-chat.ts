/*
  Canal de chat de un Contact Center (chat web y WhatsApp). Decide si la Bandeja sale en el menú.
    - Encendido o apagado por el administrador en Canales: settings_json.chat_enabled.
    - Sin elegir: encendido si ya se usa (WhatsApp conectado, conversaciones o más de un canal). El «Chat web» con el
      que nace cada Contact Center no cuenta; al llegar su primer mensaje la Bandeja aparece sola.
  Apagado, el chat web no inicia conversaciones nuevas. Las abiertas siguen, y la Bandeja se ve hasta que se cierren.
*/
import type { Env } from '../env'
import { ChannelRepo } from '../db/channel-repo'
import { ContactCenterRepo } from '../db/cc-repo'
import { InboxRepo } from '../db/inbox-repo'
import { TenantRepo } from '../db/tenant-repo'
import { parseJson, type AgentRow, type ContactCenterRow } from '../db/types'
import { ccSettings } from './cc-perms'

export interface CcChat {
  enabled: boolean
  /** Lo eligió el administrador (false = se dedujo del uso) */
  chosen: boolean
  /** Conversaciones en espera o con una persona */
  open: number
}

export async function ccChat(env: Env, cc: ContactCenterRow): Promise<CcChat> {
  const inbox = new InboxRepo(env.DB, cc.tenant_id, cc.id)
  const chosen = ccSettings(cc).chat_enabled
  const open = await inbox.openCount()
  if (chosen != null) return { enabled: chosen, chosen: true, open }
  if (open) return { enabled: true, chosen: false, open }
  const mine = (await new TenantRepo(env.DB, cc.tenant_id).listAgents()).filter((a) => a.cc_id === cc.id)
  const used = mine.length > 1 || (await ccHasWhatsApp(env, cc)) || (await inbox.hasConversations())
  return { enabled: used, chosen: false, open }
}

export async function ccHasWhatsApp(env: Env, cc: ContactCenterRow): Promise<boolean> {
  const [agents, wa] = await Promise.all([new TenantRepo(env.DB, cc.tenant_id).listAgents(), new ChannelRepo(env.DB, cc.tenant_id).list()])
  return wa.some((w) => agents.some((a) => a.id === w.agent_id && a.cc_id === cc.id))
}

export async function setCcChat(env: Env, cc: ContactCenterRow, enabled: boolean) {
  await new ContactCenterRepo(env.DB).update(cc.tenant_id, cc.id, { settings_json: JSON.stringify({ ...parseJson<Record<string, unknown>>(cc.settings_json, {}), chat_enabled: enabled }) })
}

/** ¿El administrador apagó el chat del Contact Center de este canal? */
export async function ccChatOff(env: Env, agent: Pick<AgentRow, 'tenant_id' | 'cc_id'>): Promise<boolean> {
  if (!agent.cc_id) return false
  return ccSettings(await new ContactCenterRepo(env.DB).byId(agent.tenant_id, agent.cc_id)).chat_enabled === false
}
