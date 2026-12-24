/*
  Contact Center · canales de entrada (v12: cada canal es de un Contact Center)
    GET  cc/channels          canales del Contact Center actual con su widget y su WhatsApp
    POST cc/channels          { name, welcome_message?, ai? } → crea un chat web nuevo
                              ai = true solo en Contact Centers «con IA»: la IA contesta primero y pasa a un
                              asesor cuando el cliente lo pide (o al llegar al máximo de respuestas)
    PUT  cc/chat              { enabled } → enciende o apaga el canal de chat (chat web y WhatsApp) y la Bandeja
    PUT  cc/channels/:id      { name?, welcome_message?, instructions? }
  Por dentro cada canal es un «asistente» (agents.cc_id = Contact Center): así reutiliza el widget, la instalación,
  la conexión de WhatsApp, los webhooks y la bandeja sin código aparte. Sin IA: config.mode = 'human'.
*/
import { z } from 'zod'
import type { Env } from '../env'
import { guard, loadSession } from '../auth/session'
import { ChannelRepo, publicChannel } from '../db/channel-repo'
import { PlatformRepo } from '../db/platform-repo'
import { TenantRepo } from '../db/tenant-repo'
import { parseJson, type AgentConfig, type TenantRow } from '../db/types'
import { chatOrigin } from '../lib/hosts'
import { clientIp, fail, json, readJson } from '../lib/http'
import { createCcChannel } from '../lib/provision'
import { productsOf } from '../lib/products'
import { match } from '../lib/router'
import { currentCc } from '../lib/cc'
import { ccChat, ccHasWhatsApp, setCcChat } from '../lib/cc-chat'
import { ContactCenterRepo, publicCc } from '../db/cc-repo'
import { ccOpsRoutes } from './cc-ops'

const MAX_CHANNELS = 20

export async function ccRoutes(env: Env, request: Request, url: URL, tenant: TenantRow, sub: string, ctx: ExecutionContext): Promise<Response> {
  const auth = await loadSession(env, request, 'portal', tenant)
  const m = request.method
  if (!auth) fail(401, 'unauthenticated', 'Tu sesión terminó. Vuelve a entrar.')
  if (!productsOf(tenant).cc) fail(403, 'no_product', 'Tu cuenta no tiene el Contact Center. Pídelo a Zentekia.')
  const repo = new TenantRepo(env.DB, tenant.id)
  const platform = new PlatformRepo(env.DB)
  const chosen = await currentCc(env.DB, tenant, auth!.session.impersonator_id ? { cc_id: null } : auth!.user, request, url)
  const cc = chosen
  const audit = (action: string, detail?: unknown) =>
    platform.audit({ actor_id: auth!.user.id, actor_email: auth!.session.impersonator_id ? `soporte:${auth!.user.email}` : auth!.user.email, tenant_id: tenant.id, action, detail, ip: clientIp(request) })
  // Canales del Contact Center actual (sin elegir: todos los de los Contact Centers del cliente)
  const ccChannels = async (only = cc) => (await repo.listAgents()).filter((a) => (only ? a.cc_id === only.id : Boolean(a.cc_id)))
  let p: Record<string, string> | null

  if (sub === 'channels' && m === 'GET') {
    guard(request, env, auth, { roles: ['owner', 'editor', 'supervisor'] })
    const [agents, widgets, wa] = await Promise.all([ccChannels(), repo.widgets(), new ChannelRepo(env.DB, tenant.id).list()])
    return json({
      chat_origin: chatOrigin(env, url),
      cc: cc ? publicCc(cc) : null,
      chat: cc ? await ccChat(env, cc) : null,
      items: agents.map((a) => {
        const w = widgets.find((x) => x.agent_id === a.id)
        const c = wa.find((x) => x.agent_id === a.id)
        const cfg = parseJson<AgentConfig>(a.config_json, {})
        return {
          id: a.id,
          name: a.name,
          cc_id: a.cc_id,
          ai: cfg.mode !== 'human',
          instructions: cfg.mode !== 'human' ? a.system_prompt : null,
          welcome_message: a.welcome_message,
          widget_key: w?.widget_key ?? null,
          whatsapp: c ? publicChannel(c) : null,
          created_at: a.created_at,
        }
      }),
    })
  }

  if (sub === 'channels' && m === 'POST') {
    guard(request, env, auth, { roles: ['owner', 'editor'] })
    // sin elegir: el Contact Center principal del cliente
    const cc = chosen ?? (await new ContactCenterRepo(env.DB).list(tenant.id)).find((x) => x.status === 'active') ?? null
    if (!cc) fail(400, 'no_cc', 'Este cliente no tiene Contact Center.')
    const b = await readJson(request, z.object({ name: z.string().trim().min(1).max(80), welcome_message: z.string().trim().max(600).optional(), ai: z.boolean().optional() }))
    if (b.ai && !cc!.ai) fail(400, 'no_ai', `${cc!.name} es un Contact Center sin IA. Pide a Zentekia que lo cambie a «con IA».`)
    if ((await ccChannels(cc)).length >= MAX_CHANNELS) fail(400, 'limit', `Máximo ${MAX_CHANNELS} canales por Contact Center.`)
    const ai = Boolean(b.ai)
    const id = await createCcChannel(env, tenant, cc!, b.name, ai)
    if (b.welcome_message) await repo.updateAgent(id, { welcome_message: b.welcome_message })
    // Crear un canal de chat es usarlo: lo enciende
    await setCcChat(env, cc!, true)
    await audit('cc.channel_created', { agent_id: id, name: b.name, cc: cc!.name, ai })
    return json({ id })
  }

  if (sub === 'chat' && m === 'PUT') {
    guard(request, env, auth, { roles: ['owner', 'editor'] })
    if (!cc) fail(400, 'no_cc', 'Elige un Contact Center.')
    const b = await readJson(request, z.object({ enabled: z.boolean() }))
    // Los mensajes de WhatsApp siguen llegando aunque se apague: primero hay que desconectar el número
    if (!b.enabled && (await ccHasWhatsApp(env, cc!))) fail(400, 'whatsapp', 'Este Contact Center tiene WhatsApp conectado. Desconéctalo antes de apagar el chat.')
    await setCcChat(env, cc!, b.enabled)
    await audit('cc.chat_toggled', { cc: cc!.name, enabled: b.enabled })
    return json({ chat: await ccChat(env, (await new ContactCenterRepo(env.DB).byId(tenant.id, cc!.id))!) })
  }

  if ((p = match('channels/:id', sub)) && m === 'PUT') {
    guard(request, env, auth, { roles: ['owner', 'editor'] })
    const a = (await ccChannels()).find((x) => x.id === p!.id)
    if (!a) fail(404, 'not_found', 'Canal no encontrado.')
    const b = await readJson(request, z.object({ name: z.string().trim().min(1).max(80).optional(), welcome_message: z.string().trim().max(600).optional(), instructions: z.string().trim().max(8000).optional() }))
    // Las instrucciones de IA también se editan en canales «sin IA» de un Contact Center con IA (campañas con IA)
    const owner = a!.cc_id ? await new ContactCenterRepo(env.DB).byId(tenant.id, a!.cc_id) : null
    const isAi = parseJson<AgentConfig>(a!.config_json, {}).mode !== 'human' || Boolean(owner?.ai)
    await repo.updateAgent(a!.id, { name: b.name, welcome_message: b.welcome_message, system_prompt: isAi ? b.instructions : undefined })
    await audit('cc.channel_updated', { agent_id: a!.id })
    return json({ ok: true })
  }

  // Operación del Contact Center (v13): campañas, supervisión, reportes, backoffice, calidad, marcador, flujos…
  const opCc = chosen ?? (await new ContactCenterRepo(env.DB).list(tenant.id)).find((x) => x.status === 'active') ?? null
  if (!opCc) fail(400, 'no_cc', 'Este cliente no tiene Contact Center.')
  const r = await ccOpsRoutes(env, request, url, ctx, tenant, auth!, opCc!, sub)
  if (r) return r
  return fail(404, 'not_found', 'Ruta no encontrada.')
}
