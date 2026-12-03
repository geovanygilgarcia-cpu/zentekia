/*
  Alta de cliente: crea tenant, llave de cifrado, agente por defecto, widget key e invitación al owner.
*/
import type { Env } from '../env'
import { newWrappedDataKey } from '../auth/crypto'
import { PlatformRepo } from '../db/platform-repo'
import { TenantRepo } from '../db/tenant-repo'
import { HOSTED_DEFAULT_MODEL } from '../db/seed'
import type { TenantRow } from '../db/types'
import { DEFAULT_THEME } from '../widget-theme'
import { PRAKTICALL_AGENTS, PRAKTICALL_WIDGET } from '../templates/prakticall'
import { GUIDE_NAME, GUIDE_PROMPT, GUIDE_SUGGESTED, guideWelcome } from '../templates/guia'
import { portalUrl } from './hosts'
import { sha256Hex, randomToken } from './http'
import { sendEmail } from './email'
import { productsOf, type Products } from './products'
import { ContactCenterRepo } from '../db/cc-repo'
import type { AgentConfig, ContactCenterRow } from '../db/types'
import { parseJson } from '../db/types'

/** Instrucciones iniciales del asistente de un canal con IA */
export function ccAiPrompt(business: string): string {
  return `Eres el asistente virtual de atención a clientes de ${business}. Contesta en español, de forma breve, amable y clara.
Ayuda con dudas generales. Si no sabes algo, no lo inventes: ofrece pasar la conversación a un asesor.
Si el cliente pide hablar con una persona, quiere hacer una queja, un pago o algo que no puedes resolver, responde que lo comunicas con un asesor y agrega la marca [HUMANO] al final de tu respuesta.`
}


/** Canal de chat web de un Contact Center: sin IA (directo a la cola) o con IA que pasa a un asesor */
export async function createCcChannel(env: Env, tenant: TenantRow, cc: ContactCenterRow, name: string, ai: boolean): Promise<string> {
  const repo = new TenantRepo(env.DB, tenant.id)
  const business = cc.label || tenant.name
  const config: AgentConfig = ai
    ? { mode: 'ai', cc_ai: true, business_name: business, tone: 'amable y profesional', tools: { leads: { enabled: false }, handoff: { enabled: true, mode: 'inbox', no_agents: 'wait', max_wait_min: 10 } } }
    : { mode: 'human', business_name: business, tools: { leads: { enabled: false } } }
  const id = await repo.createAgent({
    name,
    system_prompt: ai ? ccAiPrompt(business) : '',
    welcome_message: ai ? `Hola, soy el asistente virtual de ${business}. ¿En qué te puedo ayudar?` : `Hola, gracias por escribir a ${business}. ¿En qué te podemos ayudar?`,
    language: 'es',
    temperature: 0.4,
    model_id: HOSTED_DEFAULT_MODEL,
    provider_key_id: null,
    config_json: JSON.stringify(config),
  })
  await repo.setAgentCc(id, cc.id)
  const origins = parseJson<string[]>((await repo.widgets())[0]?.allowed_origins, [])
  await repo.createWidget(id, newWidgetKey(), JSON.stringify({ assistant_name: business, header_title: business, primary: DEFAULT_THEME.primary }), origins)
  return id
}

const B62 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
export function newWidgetKey(): string {
  const b = crypto.getRandomValues(new Uint8Array(24))
  return 'pk_live_' + [...b].map((x) => B62[x % 62]).join('')
}

/** app 'cc' = la liga abre el Contact Center (agentes humanos) en lugar del portal de agentes virtuales */
export async function createInvite(env: Env, url: URL, tenant: TenantRow, userId: string, email: string, app: 'portal' | 'cc' = 'portal'): Promise<{ link: string; emailed: boolean }> {
  const token = randomToken(32)
  await new PlatformRepo(env.DB).insertOneTime({
    token_hash: await sha256Hex(token),
    kind: 'invite',
    user_id: userId,
    tenant_id: tenant.id,
    data: null,
    expires_at: Date.now() + 7 * 86_400_000,
  })
  // El token va en el fragmento (#): no viaja en logs de servidores ni en el Referer
  const link = `${portalUrl(env, url, tenant.slug)}${app === 'cc' ? 'cc/' : ''}#/invitacion/${token}`
  const what = app === 'cc' ? `al Contact Center de ${tenant.name} para atender a sus clientes por chat y WhatsApp` : `al portal de ${tenant.name} para configurar tu agente de chat`
  const emailed = await sendEmail(
    env,
    [email],
    `Tu acceso a Zentekia · ${tenant.name}`,
    `Hola,\n\nZentekia te dio acceso ${what}.\n\nEntra aquí para crear tu contraseña (la liga vence en 7 días):\n${link}\n\nSi no esperabas este correo, ignóralo.`,
  )
  return { link, emailed }
}

export interface NewTenant {
  name: string
  slug: string
  /** Correo del owner, o su acceso usuario@nombre-del-contact-center si viene ownerPasswordHash */
  ownerEmail: string
  /** Con contraseña: el owner entra directo como admin@helados (sin invitación por correo) */
  ownerPasswordHash?: string
  planId: string
  monthlyLimitMicro: number
  limitBehavior: 'block' | 'allow'
  enabledModels: string[]
  importPrakticall: boolean
  products?: Products
  /** Primer Contact Center del cliente (nombre único, con o sin IA, licencias) */
  firstCc?: Omit<ContactCenterRow, 'id' | 'tenant_id' | 'created_at' | 'status'>
}

export async function provisionTenant(env: Env, url: URL, n: NewTenant) {
  const platform = new PlatformRepo(env.DB)
  const tenantId = crypto.randomUUID()
  await platform.insertTenant({
    id: tenantId,
    slug: n.slug,
    name: n.name,
    plan_id: n.planId,
    monthly_limit_micro: n.monthlyLimitMicro,
    limit_behavior: n.limitBehavior,
    enabled_models: JSON.stringify(n.enabledModels),
    data_key_enc: await newWrappedDataKey(env, tenantId),
    currency: 'USD',
    // los datos del Contact Center viven en contact_centers; aquí solo qué productos tiene
    products_json: n.products ? JSON.stringify({ va: n.products.va, cc: n.products.cc }) : null,
  })
  const tenant = (await platform.tenantById(tenantId))!
  const repo = new TenantRepo(env.DB, tenantId)
  const pr = productsOf(tenant)

  const agents: { name: string; prompt: string; welcome: string; suggested: string[]; extra?: Record<string, unknown> }[] = []
  // Contact Center: su registro y un chat web (sin IA directo a la cola, o con IA que pasa a un asesor)
  if (pr.cc && n.firstCc) {
    const ccId = await new ContactCenterRepo(env.DB).create({ ...n.firstCc, tenant_id: tenantId })
    await createCcChannel(env, tenant, (await new ContactCenterRepo(env.DB).byId(tenantId, ccId))!, 'Chat web', Boolean(n.firstCc.ai))
  }
  if (pr.va && n.importPrakticall) {
    const legacy = await platform.legacyPrompts()
    for (const p of PRAKTICALL_AGENTS) {
      const w = PRAKTICALL_WIDGET[p.agent]
      agents.push({ name: w?.name ?? p.name, prompt: legacy.get(p.agent) ?? p.content, welcome: w?.welcome ?? '', suggested: w?.suggested ?? [] })
    }
  }
  // Agentes virtuales: la cuenta nace con la Guía, que explica el portal y ayuda a crear los demás asistentes
  if (pr.va && !agents.some((a) => !a.extra || a.extra.mode !== 'human'))
    agents.push({
      name: GUIDE_NAME,
      prompt: GUIDE_PROMPT,
      welcome: guideWelcome(n.name),
      suggested: GUIDE_SUGGESTED,
      extra: { kind: 'guide', tone: 'claro, paciente y práctico', business_description: 'Zentekia es la plataforma donde este negocio crea y administra sus asistentes virtuales.', tools: { leads: { enabled: false } } },
    })

  for (const a of agents) {
    const agentId = await repo.createAgent({
      name: a.name,
      system_prompt: a.prompt,
      welcome_message: a.welcome,
      language: 'es',
      temperature: 0.4,
      model_id: HOSTED_DEFAULT_MODEL,
      provider_key_id: null,
      config_json: JSON.stringify({ suggested_questions: a.suggested, business_name: n.name, tone: 'amable y profesional', ...a.extra }),
    })
    // los canales del Contact Center (sin IA) se presentan con el nombre del negocio, no con «Chat web»
    const human = a.extra?.mode === 'human'
    const theme = human ? { assistant_name: n.name, header_title: n.name, primary: DEFAULT_THEME.primary } : { assistant_name: a.name.split(' · ').pop() || a.name, primary: DEFAULT_THEME.primary }
    await repo.createWidget(agentId, newWidgetKey(), JSON.stringify(theme), [])
  }

  const ownerId = crypto.randomUUID()
  await repo.createUser({ id: ownerId, email: n.ownerEmail, name: null, role: 'owner' })
  if (n.ownerPasswordHash) {
    await platform.setPassword(ownerId, n.ownerPasswordHash)
    return { tenant, invite: null }
  }
  const invite = await createInvite(env, url, tenant, ownerId, n.ownerEmail, pr.va ? 'portal' : 'cc')
  return { tenant, invite }
}
