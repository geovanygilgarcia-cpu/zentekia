/*
  API del panel de superadmin (Zentekia). Toda acción que cambia algo queda en auditoría.
*/
import { z } from 'zod'
import type { Env } from '../env'
import { guard, loadSession } from '../auth/session'
import { hashPassword, passwordPolicy } from '../auth/crypto'
import { ContactCenterRepo, publicCc } from '../db/cc-repo'
import { CcOpsRepo } from '../db/cc-ops-repo'
import { NumbersRepo, type NumberRow } from '../db/numbers-repo'
import { campaignConfig } from '../lib/cc-campaign'
import { normPhone } from '../lib/phone'
import { telephonyFor } from '../telephony/provider'
import { TwilioProvider } from '../telephony/twilio'
import { createCcChannel } from '../lib/provision'
import { PlatformRepo } from '../db/platform-repo'
import { TenantRepo } from '../db/tenant-repo'
import { InboxRepo } from '../db/inbox-repo'
import { PLANS, RESERVED_SLUGS } from '../db/seed'
import { parseJson, periodOf, periodRange } from '../db/types'
import { effectivePrice } from '../billing/pricing'
import { fallbackMinuteMicro, globalRates, providerCosts, realCost, setGlobalRates, setProviderCosts, tenantRates } from '../billing/rates'
import { clientIp, fail, json, randomToken, readJson, sha256Hex } from '../lib/http'
import { portalHostLabel, portalUrl } from '../lib/hosts'
import { createInvite, provisionTenant } from '../lib/provision'
import { match, toCsv } from '../lib/router'
import { CC_NAME_MAX, CC_NAME_RE, CC_USER_RE, ccLogin, DEFAULT_SEAT_PRICE_MICRO, isLicensedRole, productsOf, type Products } from '../lib/products'

const usd = z.number().min(0).max(1_000_000)
const toMicro = (n: number) => Math.round(n * 1_000_000)
const slugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[a-z][a-z0-9-]{1,30}[a-z0-9]$/, 'de 3 a 32 caracteres: minúsculas, números y guiones; empieza con letra')
  .refine((s) => !RESERVED_SLUGS.has(s), 'ese nombre está reservado')
  .refine((s) => !s.includes('--'), 'sin guiones dobles')

/** Productos del cliente: agentes virtuales y contact center (licencias por agente humano) */
const productsSchema = z.object({
  va: z.boolean(),
  cc: z.boolean(),
  cc_seats: z.number().int().min(0).max(10_000).default(0),
  // null = el precio general por licencia
  cc_seat_price_usd: usd.nullable().optional(),
  // nombre corto del Contact Center (dominio de los usuarios: erik@helados); vacío = sin nombre
  cc_name: z
    .string()
    .trim()
    .toLowerCase()
    .max(CC_NAME_MAX)
    .refine((s) => s === '' || CC_NAME_RE.test(s), 'minúsculas, números y guiones, sin espacios (p. ej. helados)')
    .nullable()
    .optional(),
  // personas «En línea» a la vez; null = sin límite aparte de las licencias
  cc_concurrent: z.number().int().min(1).max(10_000).nullable().optional(),
  // primer Contact Center con IA (la IA contesta primero y pasa a un asesor)
  cc_ai: z.boolean().optional(),
})
/** Alta o edición de un Contact Center (v12: un cliente puede tener varios; se cobra cada uno) */
const ccName = z.string().trim().toLowerCase().max(CC_NAME_MAX).refine((s) => CC_NAME_RE.test(s), 'minúsculas, números y guiones, sin espacios (p. ej. nieves)')
const ccSchema = z.object({
  name: ccName,
  label: z.string().trim().max(80).nullable().optional(),
  ai: z.boolean().default(false),
  seats: z.number().int().min(0).max(10_000),
  seat_price_usd: usd.nullable().optional(),
  concurrent: z.number().int().min(1).max(10_000).nullable().optional(),
  status: z.enum(['active', 'disabled']).optional(),
})
/** Edición: solo lo que venga. `ai` va sin valor por defecto: en zod 4 `.partial()` lo aplicaría y apagaría la IA al guardar otra cosa */
const ccPatch = ccSchema.extend({ ai: z.boolean() }).partial()
const toProducts = (p: z.infer<typeof productsSchema>): Products => ({
  va: p.va,
  cc: p.cc,
  cc_seats: p.cc ? p.cc_seats : 0,
  cc_seat_price_micro: p.cc_seat_price_usd == null ? null : toMicro(p.cc_seat_price_usd),
  cc_name: p.cc && p.cc_name ? p.cc_name : null,
  cc_concurrent: p.cc ? (p.cc_concurrent ?? null) : null,
})
/** Reglas de productos que no caben en el esquema */
function checkProducts(p: z.infer<typeof productsSchema>) {
  if (!p.va && !p.cc) fail(400, 'products', 'Activa al menos un producto: agentes virtuales o contact center.')
  if (p.cc && p.cc_concurrent != null && p.cc_concurrent > p.cc_seats)
    fail(400, 'concurrent', `Los usuarios simultáneos (${p.cc_concurrent}) no pueden ser más que las licencias (${p.cc_seats}).`)
}
/** El nombre del Contact Center es el dominio de los usuarios: no se puede repetir en toda la plataforma */
async function checkCcName(db: D1Database, name: string, exceptId = '') {
  const other = await new ContactCenterRepo(db).byName(name)
  if (other && other.id !== exceptId) fail(400, 'cc_name_taken', `El nombre «${name}» ya lo usa otro Contact Center. Elige otro.`)
}

export async function adminRoutes(env: Env, request: Request, url: URL, sub: string): Promise<Response> {
  const ctx = await loadSession(env, request, 'admin', null)
  const c = guard(request, env, ctx, { roles: ['superadmin'] })
  const m = request.method
  const platform = new PlatformRepo(env.DB)
  const ip = clientIp(request)
  const audit = (action: string, tenant_id: string | null, detail?: unknown) => platform.audit({ actor_id: c.user.id, actor_email: c.user.email, tenant_id, action, detail, ip })
  let p: Record<string, string> | null

  if (sub === 'health' && m === 'GET') {
    return json({
      master_key: Boolean(env.MASTER_KEY),
      vectorize: Boolean(env.VECTORIZE),
      r2: Boolean(env.FILES),
      email: Boolean(env.RESEND_API_KEY),
      ai: Boolean(env.AI),
      base_domain: env.BASE_DOMAIN || null,
      totp_required: env.TOTP_OBLIGATORIO !== 'false',
      plans: Object.entries(PLANS).map(([id, v]) => ({ id, ...v })),
      default_seat_price_micro: DEFAULT_SEAT_PRICE_MICRO,
    })
  }

  /* ---------- clientes ---------- */
  if (sub === 'tenants' && m === 'GET') {
    const [from, to] = periodRange(periodOf(Date.now()))
    const rows = (await platform.listTenants(from, to)) as Array<Record<string, unknown> & { slug: string; products_json: string | null }>
    return json({ tenants: rows.map(({ products_json, ...r }) => ({ ...r, products: productsOf({ products_json }), portal: portalHostLabel(env, url, r.slug), portal_url: portalUrl(env, url, r.slug) })) })
  }
  if (sub === 'tenants' && m === 'POST') {
    const b = await readJson(
      request,
      z.object({
        name: z.string().trim().min(2).max(100),
        slug: slugSchema,
        // el owner entra con su correo (invitación) o, con Contact Center con nombre, como admin@helados con contraseña
        owner_email: z.string().trim().toLowerCase().email().max(200).optional(),
        owner_username: z.string().trim().toLowerCase().max(32).optional(),
        owner_password: z.string().max(200).optional(),
        plan_id: z.enum(['basico', 'pro', 'enterprise']).default('basico'),
        monthly_limit_usd: usd,
        limit_behavior: z.enum(['block', 'allow']).default('block'),
        enabled_models: z.array(z.string().max(60)).max(30),
        import_prakticall: z.boolean().default(false),
        products: productsSchema.optional(),
      }),
    )
    if (b.products) {
      checkProducts(b.products)
      if (b.products.cc && !b.products.cc_name) fail(400, 'no_cc_name', 'Ponle nombre al Contact Center (p. ej. nieves): es el dominio de sus usuarios.')
      if (b.products.cc) await checkCcName(env.DB, b.products.cc_name!)
    }
    if (await platform.tenantBySlug(b.slug)) fail(400, 'slug_taken', 'Ese slug ya está en uso.')
    let ownerEmail = b.owner_email || ''
    let ownerPasswordHash: string | undefined
    if (b.owner_username) {
      const cc = b.products?.cc ? b.products.cc_name || '' : ''
      if (!cc) fail(400, 'no_cc_name', 'Para que el administrador entre como usuario@nombre, activa el Contact Center y ponle nombre.')
      if (!CC_USER_RE.test(b.owner_username)) fail(400, 'owner_username', 'Usuario: minúsculas, números, punto, guion o guion bajo (p. ej. admin).')
      const pol = passwordPolicy(b.owner_password || '')
      if (pol) fail(400, 'weak_password', pol)
      ownerEmail = ccLogin(b.owner_username, cc)
      ownerPasswordHash = await hashPassword(b.owner_password!)
    } else if (!ownerEmail) fail(400, 'owner', 'Escribe el correo del owner o su usuario del Contact Center.')
    const { tenant, invite } = await provisionTenant(env, url, {
      name: b.name,
      slug: b.slug,
      ownerEmail,
      ownerPasswordHash,
      planId: b.plan_id,
      monthlyLimitMicro: toMicro(b.monthly_limit_usd),
      limitBehavior: b.limit_behavior,
      enabledModels: b.enabled_models,
      importPrakticall: b.import_prakticall,
      products: b.products ? toProducts(b.products) : undefined,
      firstCc: b.products?.cc
        ? { name: b.products.cc_name!, label: null, ai: b.products.cc_ai ? 1 : 0, seats: b.products.cc_seats, seat_price_micro: b.products.cc_seat_price_usd == null ? null : toMicro(b.products.cc_seat_price_usd), concurrent: b.products.cc_concurrent ?? null }
        : undefined,
    })
    await audit('tenant.created', tenant.id, { slug: b.slug, plan: b.plan_id, limit_usd: b.monthly_limit_usd, owner: ownerEmail })
    const portal = portalUrl(env, url, b.slug)
    return json({
      id: tenant.id,
      invite_link: invite?.link ?? null,
      emailed: invite?.emailed ?? false,
      owner_login: invite ? null : ownerEmail,
      portal_url: portal,
      cc_url: b.products?.cc ? `${portal.replace(/\/$/, '')}/cc/` : null,
    })
  }
  if ((p = match('tenants/:id', sub))) {
    const t = await platform.tenantById(p.id!)
    if (!t) fail(404, 'not_found', 'Cliente no encontrado.')
    const tenant = t!
    const ccRepo = new ContactCenterRepo(env.DB)
    if (m === 'GET') {
      const repo = new TenantRepo(env.DB, tenant.id)
      const [from, to] = periodRange(periodOf(Date.now()))
      const { data_key_enc: _dk, ...safe } = tenant
      return json({
        tenant: { ...safe, enabled_models: parseJson<string[]>(tenant.enabled_models, []), portal: portalHostLabel(env, url, tenant.slug), products: productsOf(tenant) },
        seats_used: (await repo.users()).filter((u) => isLicensedRole(u.role)).length,
        contact_centers: await Promise.all(
          (await ccRepo.list(tenant.id)).map(async (x) => publicCc(x, { seats_used: await ccRepo.seatsUsed(tenant.id, x.id), online: await ccRepo.onlineCount(tenant.id, x.id) })),
        ),
        cc_online: await new InboxRepo(env.DB, tenant.id).onlineCount(),
        default_seat_price_micro: DEFAULT_SEAT_PRICE_MICRO,
        users: await repo.users(),
        agents: (await repo.listAgents()).map((a) => ({ id: a.id, name: a.name, model_id: a.model_id })),
        spend: await repo.spendBetween(from, to),
        rates: await tenantRates(env, tenant),
        general_rates: { ...(await globalRates(env.DB)), fallback_minute_micro: fallbackMinuteMicro(env) },
        reply_tokens: await repo.replyTokenStats(Date.now() - 30 * 86_400_000),
        alerts: await repo.alerts(10),
        audit: await platform.tenantAudit(tenant.id, 30),
      })
    }
    if (m === 'PUT') {
      const b = await readJson(
        request,
        z.object({
          name: z.string().trim().min(2).max(100).optional(),
          plan_id: z.enum(['basico', 'pro', 'enterprise']).optional(),
          monthly_limit_usd: usd.optional(),
          limit_behavior: z.enum(['block', 'allow']).optional(),
          enabled_models: z.array(z.string().max(60)).max(30).optional(),
          suspended_message: z.string().max(300).optional(),
          turnstile: z.boolean().optional(),
          // null = usar el precio general
          price_message_usd: usd.nullable().optional(),
          price_minute_usd: usd.nullable().optional(),
          // tokens incluidos por mensaje; null = el general
          msg_included_in: z.number().int().min(0).max(10_000_000).nullable().optional(),
          msg_included_out: z.number().int().min(0).max(10_000_000).nullable().optional(),
          products: productsSchema.optional(),
        }),
      )
      // Productos: aquí solo se prende o apaga «Agentes virtuales». Los Contact Centers se administran aparte
      // (POST/PUT tenants/:id/contact-centers) y «cc» queda prendido mientras el cliente tenga alguno.
      let productsJson: string | undefined
      if (b.products) {
        const hasCc = (await ccRepo.list(tenant.id)).some((x) => x.status === 'active')
        if (!b.products.va && !hasCc) fail(400, 'products', 'Activa al menos un producto: agentes virtuales o da de alta un Contact Center.')
        productsJson = JSON.stringify({ ...toProducts({ ...b.products, cc: hasCc, cc_seats: 0, cc_name: null, cc_concurrent: null, cc_seat_price_usd: null }) })
      }
      const priceOf = (v: number | null | undefined) => (v === undefined ? undefined : v === null ? null : toMicro(v))
      await platform.updateTenant(tenant.id, {
        name: b.name,
        plan_id: b.plan_id,
        monthly_limit_micro: b.monthly_limit_usd === undefined ? undefined : toMicro(b.monthly_limit_usd),
        limit_behavior: b.limit_behavior,
        enabled_models: b.enabled_models ? JSON.stringify(b.enabled_models) : undefined,
        suspended_message: b.suspended_message,
        turnstile: b.turnstile === undefined ? undefined : b.turnstile ? 1 : 0,
        price_message_micro: priceOf(b.price_message_usd),
        price_minute_micro: priceOf(b.price_minute_usd),
        msg_included_in: b.msg_included_in,
        msg_included_out: b.msg_included_out,
        products_json: productsJson,
      })
      await audit('tenant.updated', tenant.id, b)
      return json({ ok: true })
    }
  }
  if ((p = match('tenants/:id/contact-centers/:cc', sub)) && m === 'PUT') {
    const t = await platform.tenantById(p.id!)
    if (!t) fail(404, 'not_found', 'Cliente no encontrado.')
    const ccRepo = new ContactCenterRepo(env.DB)
    const cc = await ccRepo.byId(t!.id, p.cc!)
    if (!cc) fail(404, 'not_found', 'Contact Center no encontrado.')
    const b = await readJson(request, ccPatch)
    if (b.name && b.name !== cc!.name) await checkCcName(env.DB, b.name, cc!.id)
    const seats = b.seats ?? cc!.seats
    const used = await ccRepo.seatsUsed(t!.id, cc!.id)
    if (seats < used) fail(400, 'seats', `${cc!.name} ya tiene ${used} asesores o supervisores; pon al menos ${used} licencias o quita accesos primero.`)
    const concurrent = b.concurrent === undefined ? cc!.concurrent : b.concurrent
    if (concurrent != null && concurrent > seats) fail(400, 'concurrent', `Los usuarios simultáneos (${concurrent}) no pueden ser más que las licencias (${seats}).`)
    await ccRepo.update(t!.id, cc!.id, {
      name: b.name,
      label: b.label === undefined ? undefined : b.label || null,
      ai: b.ai === undefined ? undefined : b.ai ? 1 : 0,
      seats: b.seats,
      seat_price_micro: b.seat_price_usd === undefined ? undefined : b.seat_price_usd == null ? null : toMicro(b.seat_price_usd),
      concurrent: b.concurrent === undefined ? undefined : (b.concurrent ?? null),
      status: b.status,
    })
    // renombrar el Contact Center renombra los accesos: asesor1@viejo → asesor1@nuevo
    if (b.name && b.name !== cc!.name) await ccRepo.renameLogins(t!.id, cc!.name, b.name)
    // el producto Contact Center queda prendido mientras el cliente tenga alguno activo
    const hasCc = (await ccRepo.list(t!.id)).some((x) => x.status === 'active')
    const pr = productsOf(t!)
    if (pr.cc !== hasCc) await platform.updateTenant(t!.id, { products_json: JSON.stringify({ va: pr.va, cc: hasCc }) })
    await audit('tenant.cc_updated', t!.id, { cc: cc!.name, ...b })
    return json({ ok: true })
  }
  // Todos los números de todos los clientes: de quién es cada uno, dónde se usa y cuáles están libres. Solo consulta
  if (sub === 'numbers' && m === 'GET') {
    const [nums, camps] = await Promise.all([
      env.DB.prepare(
        `SELECT n.*, t.name AS tenant, t.status AS tenant_status, COALESCE(c.label, c.name) AS cc, c.status AS cc_status, COALESCE(k.name, i.name) AS dest, COALESCE(k.status, i.status) AS dest_status
           FROM cc_numbers n JOIN tenants t ON t.id = n.tenant_id JOIN contact_centers c ON c.id = n.cc_id
           LEFT JOIN cc_campaigns k ON n.dest_type = 'campaign' AND k.tenant_id = n.tenant_id AND k.id = n.dest_id
           LEFT JOIN cc_ivrs i ON n.dest_type = 'ivr' AND i.tenant_id = n.tenant_id AND i.id = n.dest_id
         ORDER BY t.name, c.name, n.number`,
      ).all<NumberRow & { tenant: string; tenant_status: string; cc: string; cc_status: string; dest: string | null; dest_status: string | null }>(),
      env.DB.prepare("SELECT cc_id, name, config_json FROM cc_campaigns WHERE status <> 'archived' AND cc_id IN (SELECT cc_id FROM cc_numbers WHERE can_out = 1)").all<{ cc_id: string; name: string; config_json: string }>(),
    ])
    const out = camps.results.map((c) => ({ cc_id: c.cc_id, name: c.name, d: campaignConfig(c).dialer }))
    const items = nums.results.map((n) => {
      const uses = out.filter((c) => c.cc_id === n.cc_id && (c.d.out_numbers.includes(n.number) || (c.d.redial.enabled && c.d.redial.number === n.number))).map((c) => c.name)
      return {
        id: n.id, number: n.number, label: n.label, source: n.source, can_in: Boolean(n.can_in), can_out: Boolean(n.can_out), created_at: n.created_at,
        tenant: { id: n.tenant_id, name: n.tenant, active: n.tenant_status === 'active' }, cc: { id: n.cc_id, name: n.cc, active: n.cc_status === 'active' },
        dest: n.dest_type && n.dest ? { type: n.dest_type, name: n.dest, active: n.dest_status === 'active' } : null, out: uses, free: !(n.dest_type && n.dest) && !uses.length,
      }
    })
    // Comprados en Twilio que todavía no se le dan a nadie
    const tel = telephonyFor(env)
    let unassigned: Array<{ number: string; name: string | null }> = []
    let twilio_error: string | null = null
    if (tel instanceof TwilioProvider) {
      try {
        const mine = new Set(items.map((n) => n.number))
        unassigned = (await tel.ownedNumbers()).filter((n) => !mine.has(n.number))
      } catch (e) {
        twilio_error = e instanceof Error ? e.message : 'No se pudo consultar Twilio.'
      }
    }
    return json({ live: tel.live, items, unassigned, twilio_error })
  }
  // Números telefónicos de un Contact Center: solo Zentekia los da de alta. No compra ni cambia nada en Twilio
  if ((p = match('tenants/:id/contact-centers/:cc/numbers', sub) ?? match('tenants/:id/contact-centers/:cc/numbers/:num', sub))) {
    const t = await platform.tenantById(p.id!)
    const cc = t && (await new ContactCenterRepo(env.DB).byId(t.id, p.cc!))
    if (!t || !cc) fail(404, 'not_found', 'Contact Center no encontrado.')
    const nums = new NumbersRepo(env.DB, t!.id, cc!.id)
    const camps = (await new CcOpsRepo(env.DB, t!.id).campaigns(cc!.id)).map((x) => ({ name: x.name, d: campaignConfig(x).dialer }))
    const usedOut = (n: string) => camps.filter((x) => x.d.out_numbers.includes(n) || (x.d.redial.enabled && x.d.redial.number === n)).map((x) => x.name)
    if (!p.num && m === 'GET') return json({ live: telephonyFor(env).live, items: await Promise.all((await nums.list()).map(async (n) => ({ id: n.id, number: n.number, label: n.label, can_in: Boolean(n.can_in), can_out: Boolean(n.can_out), source: n.source, dest: await nums.destName(n), out: usedOut(n.number) }))) })
    const row = p.num ? await nums.get(p.num) : null
    if (p.num && !row) fail(404, 'not_found', 'Número no encontrado.')
    const out = row ? usedOut(row.number) : []
    if (row && m === 'DELETE') {
      if (row.dest_id) fail(400, 'in_use', `Todavía entra a ${(await nums.destName(row)) ?? 'un destino'}. Libéralo primero en «Números» del Contact Center.`)
      if (out.length) fail(400, 'in_use', `Todavía es número de salida de ${out.map((n) => `«${n}»`).join(', ')}. Quítalo primero de la campaña.`)
      await env.DB.prepare('DELETE FROM cc_numbers WHERE tenant_id = ? AND id = ?').bind(t!.id, row.id).run()
      await audit('tenant.number_deleted', t!.id, { cc: cc!.name, number: row.number })
      return json({ ok: true })
    }
    if ((!row && m === 'POST') || (row && m === 'PUT')) {
      const b = await readJson(request, z.object({ number: z.string().max(40).optional(), label: z.string().trim().max(80).nullable().default(null), can_in: z.boolean(), can_out: z.boolean() }))
      const number = row?.number ?? normPhone(b.number)
      if (!number) fail(400, 'number', 'Escribe el número con lada: +52…')
      if (!b.can_in && !b.can_out) fail(400, 'use', 'Elige si el número recibe llamadas, hace llamadas o las dos.')
      if (row?.dest_id && !b.can_in) fail(400, 'in_use', `Sus llamadas todavía entran a ${(await nums.destName(row)) ?? 'un destino'}. Libéralo primero.`)
      if (out.length && !b.can_out) fail(400, 'in_use', `Todavía es número de salida de ${out.map((n) => `«${n}»`).join(', ')}.`)
      if (!row && (await nums.list()).some((n) => n.number === number)) fail(409, 'dup', `El número ${number} ya está en este Contact Center.`)
      if (b.can_in) {
        const other = await env.DB.prepare('SELECT c.name FROM cc_numbers n JOIN contact_centers c ON c.id = n.cc_id WHERE n.number = ? AND n.can_in = 1 AND n.cc_id <> ? LIMIT 1').bind(number, cc!.id).first<{ name: string }>()
        if (other) fail(409, 'other_cc', `El número ${number} ya recibe llamadas en el Contact Center «${other.name}».`)
      }
      const tel = telephonyFor(env)
      let source: NumberRow['source'] = 'unchecked'
      if (tel instanceof TwilioProvider) {
        const found = await tel.lookupNumber(number!).catch((e) => fail(502, 'twilio', `No se pudo consultar el número en Twilio: ${e instanceof Error ? e.message : e}`))
        if (b.can_out && !found) fail(400, 'not_in_twilio', `${number} no está en la cuenta de Twilio (ni como identificador verificado): no puede hacer llamadas.`)
        source = found ?? 'external'
      }
      const id = row?.id ?? crypto.randomUUID()
      if (row) await env.DB.prepare('UPDATE cc_numbers SET label = ?, can_in = ?, can_out = ?, source = ? WHERE tenant_id = ? AND id = ?').bind(b.label || null, b.can_in ? 1 : 0, b.can_out ? 1 : 0, source, t!.id, id).run()
      else
        await env.DB.prepare('INSERT INTO cc_numbers (id, tenant_id, cc_id, number, label, can_in, can_out, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)').bind(id, t!.id, cc!.id, number, b.label || null, b.can_in ? 1 : 0, b.can_out ? 1 : 0, source, Date.now()).run()
      await audit(row ? 'tenant.number_updated' : 'tenant.number_added', t!.id, { cc: cc!.name, number, can_in: b.can_in, can_out: b.can_out })
      return json({ id, number, source })
    }
  }
  if ((p = match('tenants/:id/:action', sub)) && m === 'POST') {
    const t = await platform.tenantById(p.id!)
    if (!t) fail(404, 'not_found', 'Cliente no encontrado.')
    const tenant = t!
    const ccRepo = new ContactCenterRepo(env.DB)
    if (p.action === 'suspend') {
      const b = await readJson(request, z.object({ message: z.string().max(300).optional() }))
      await platform.updateTenant(tenant.id, { status: 'suspended', suspended_message: b.message || tenant.suspended_message || 'El chat no está disponible por el momento.' })
      await audit('tenant.suspended', tenant.id, { message: b.message })
      return json({ ok: true })
    }
    if (p.action === 'reactivate') {
      await platform.updateTenant(tenant.id, { status: 'active' })
      await audit('tenant.reactivated', tenant.id)
      return json({ ok: true })
    }
    if (p.action === 'invite') {
      const repo = new TenantRepo(env.DB, tenant.id)
      const b = await readJson(request, z.object({ email: z.string().trim().toLowerCase().email().max(200).optional() }))
      const users = await repo.users()
      let target = b.email ? users.find((u) => u.email === b.email) : users.find((u) => u.role === 'owner' && u.status !== 'active') || users.find((u) => u.role === 'owner')
      if (!target && b.email) {
        const id = crypto.randomUUID()
        await repo.createUser({ id, email: b.email, name: null, role: 'owner' })
        target = (await repo.users()).find((u) => u.id === id)
      }
      if (!target) fail(400, 'no_owner', 'El cliente no tiene owner. Escribe un correo.')
      const inv = await createInvite(env, url, tenant, target!.id, target!.email, productsOf(tenant).va ? 'portal' : 'cc')
      await audit('tenant.invite_sent', tenant.id, { email: target!.email })
      return json({ invite_link: inv.link, emailed: inv.emailed })
    }
    // Acceso de administrador con usuario@contactcenter: lo crea (dueño del cliente, que ve todos sus Contact Centers,
    // o administrador de un solo Contact Center) o, si ya existe, le pone contraseña nueva
    if (p.action === 'cc-admin') {
      const b = await readJson(request, z.object({ cc_id: z.string().max(64).optional(), username: z.string().trim().toLowerCase().max(32), password: z.string().max(200), scope: z.enum(['cc', 'tenant']).default('cc') }))
      const ccs = await ccRepo.list(tenant.id)
      const cc = b.cc_id ? ccs.find((x) => x.id === b.cc_id) : ccs[0]
      if (!cc) fail(400, 'no_cc_name', 'Primero da de alta un Contact Center para este cliente.')
      if (!CC_USER_RE.test(b.username)) fail(400, 'owner_username', 'Usuario: minúsculas, números, punto, guion o guion bajo (p. ej. admin).')
      const pol = passwordPolicy(b.password)
      if (pol) fail(400, 'weak_password', pol)
      const repo = new TenantRepo(env.DB, tenant.id)
      const login = ccLogin(b.username, cc!.name)
      let u = await repo.userByEmail(login)
      if (u && u.role !== 'owner' && u.role !== 'editor') fail(400, 'not_admin', `${login} es ${u.role === 'agent' ? 'asesor' : 'supervisor'}; su contraseña la cambia el administrador del Contact Center.`)
      const created = !u
      if (!u) {
        const id = crypto.randomUUID()
        await repo.createUser({ id, email: login, name: null, role: 'owner', cc_id: b.scope === 'tenant' ? null : cc!.id })
        u = await repo.user(id)
      }
      await platform.setPassword(u!.id, await hashPassword(b.password))
      await platform.deleteUserSessions(u!.id)
      await audit(created ? 'tenant.cc_admin_created' : 'tenant.cc_admin_password', tenant.id, { login })
      return json({ login, created, cc_url: `${portalUrl(env, url, tenant.slug).replace(/\/$/, '')}/cc/` })
    }
    // Nuevo Contact Center para el cliente (solo el superadmin). Nace con un chat web y, opcional, su administrador.
    if (p.action === 'contact-centers') {
      const b = await readJson(request, ccSchema.extend({ admin_username: z.string().trim().toLowerCase().max(32).optional(), admin_password: z.string().max(200).optional() }))
      await checkCcName(env.DB, b.name)
      if (b.concurrent != null && b.concurrent > b.seats) fail(400, 'concurrent', `Los usuarios simultáneos (${b.concurrent}) no pueden ser más que las licencias (${b.seats}).`)
      if (b.admin_username) {
        if (!CC_USER_RE.test(b.admin_username)) fail(400, 'owner_username', 'Usuario: minúsculas, números, punto, guion o guion bajo (p. ej. admin).')
        const pol = passwordPolicy(b.admin_password || '')
        if (pol) fail(400, 'weak_password', pol)
      }
      const ccId = await ccRepo.create({ tenant_id: tenant.id, name: b.name, label: b.label || null, ai: b.ai ? 1 : 0, seats: b.seats, seat_price_micro: b.seat_price_usd == null ? null : toMicro(b.seat_price_usd), concurrent: b.concurrent ?? null })
      const cc = (await ccRepo.byId(tenant.id, ccId))!
      await createCcChannel(env, tenant, cc, 'Chat web', Boolean(b.ai))
      // el cliente queda con el producto Contact Center prendido
      const pr = productsOf(tenant)
      if (!pr.cc) await platform.updateTenant(tenant.id, { products_json: JSON.stringify({ ...pr, cc: true }) })
      let login: string | null = null
      if (b.admin_username) {
        const repo = new TenantRepo(env.DB, tenant.id)
        login = ccLogin(b.admin_username, cc.name)
        const id = crypto.randomUUID()
        await repo.createUser({ id, email: login, name: null, role: 'owner', cc_id: cc.id })
        await platform.setPassword(id, await hashPassword(b.admin_password!))
      }
      await audit('tenant.cc_created', tenant.id, { name: cc.name, ai: b.ai, seats: b.seats, admin: login })
      return json({ id: ccId, login, cc_url: `${portalUrl(env, url, tenant.slug).replace(/\/$/, '')}/cc/` })
    }
    if (p.action === 'reset-totp') {
      const b = await readJson(request, z.object({ user_id: z.string().max(64) }))
      const u = await new TenantRepo(env.DB, tenant.id).user(b.user_id)
      if (!u) fail(404, 'not_found', 'Usuario no encontrado.')
      await platform.setTotp(u!.id, null, false)
      await platform.deleteUserSessions(u!.id)
      await audit('tenant.user_totp_reset', tenant.id, { email: u!.email })
      return json({ ok: true })
    }
    if (p.action === 'impersonate') {
      // Token de un solo uso (60 s) que el portal del cliente cambia por una sesión de SOLO LECTURA
      const token = randomToken(32)
      await platform.insertOneTime({ token_hash: await sha256Hex(token), kind: 'impersonate', user_id: c.user.id, tenant_id: tenant.id, data: null, expires_at: Date.now() + 60_000 })
      await audit('tenant.impersonation_started', tenant.id, { read_only: true })
      return json({ url: `${portalUrl(env, url, tenant.slug)}entrar?t=${token}` })
    }
  }

  /* ---------- modelos y tarifas ---------- */
  if (sub === 'models' && m === 'GET') {
    const models = await platform.models(false)
    const out = []
    for (const mo of models) out.push({ ...mo, price: await platform.currentPrice(mo.id), history: await platform.priceHistory(mo.id) })
    return json({ models: out, overrides: await platform.overrides() })
  }
  if ((p = match('models/:id', sub)) && m === 'PUT') {
    const id = z.string().regex(/^[a-z0-9-]{2,40}$/).parse(p.id)
    const b = await readJson(
      request,
      z.object({
        provider: z.enum(['workers-ai', 'anthropic', 'openai', 'openai-compatible']),
        model_name: z.string().trim().max(120),
        display_name: z.string().trim().min(2).max(80),
        type: z.enum(['hosted', 'byok']),
        active: z.boolean(),
        context_window: z.number().int().min(1000).max(2_000_000).default(32000),
      }),
    )
    if (b.type === 'hosted' && b.provider !== 'workers-ai') fail(400, 'type', 'Solo Workers AI puede ser hosted.')
    await platform.upsertModel({ id, ...b, active: b.active ? 1 : 0 })
    if (!(await platform.currentPrice(id))) await platform.addPrice({ model_id: id, input_per_1m_micro: 0, output_per_1m_micro: 0, fee_input_per_1m_micro: 0, fee_output_per_1m_micro: 0, effective_from: Date.now() })
    await audit('model.saved', null, { id, ...b })
    return json({ ok: true })
  }
  if ((p = match('models/:id/price', sub)) && m === 'POST') {
    const mo = await platform.model(p.id!)
    if (!mo) fail(404, 'not_found', 'Modelo no encontrado.')
    const b = await readJson(request, z.object({ input_usd: usd, output_usd: usd, fee_input_usd: usd, fee_output_usd: usd, effective_from: z.number().int().optional() }))
    const eff = b.effective_from && b.effective_from > Date.now() ? b.effective_from : Date.now()
    await platform.addPrice({ model_id: mo!.id, input_per_1m_micro: toMicro(b.input_usd), output_per_1m_micro: toMicro(b.output_usd), fee_input_per_1m_micro: toMicro(b.fee_input_usd), fee_output_per_1m_micro: toMicro(b.fee_output_usd), effective_from: eff })
    await audit('price.added', null, { model_id: mo!.id, ...b, effective_from: eff })
    return json({ ok: true })
  }
  if (sub === 'overrides' && m === 'POST') {
    const b = await readJson(
      request,
      z.object({
        tenant_id: z.string().max(64),
        model_id: z.string().max(60),
        input_usd: usd.nullable().optional(),
        output_usd: usd.nullable().optional(),
        fee_input_usd: usd.nullable().optional(),
        fee_output_usd: usd.nullable().optional(),
        discount_pct: z.number().int().min(0).max(100).nullable().optional(),
      }),
    )
    if (!(await platform.tenantById(b.tenant_id)) || !(await platform.model(b.model_id))) fail(404, 'not_found', 'Cliente o modelo no encontrado.')
    const mm = (v: number | null | undefined) => (v == null ? null : toMicro(v))
    await platform.addOverride({
      tenant_id: b.tenant_id,
      model_id: b.model_id,
      input_per_1m_micro: mm(b.input_usd),
      output_per_1m_micro: mm(b.output_usd),
      fee_input_per_1m_micro: mm(b.fee_input_usd),
      fee_output_per_1m_micro: mm(b.fee_output_usd),
      discount_pct: b.discount_pct ?? null,
      effective_from: Date.now(),
    })
    await audit('price.override_added', b.tenant_id, b)
    return json({ ok: true })
  }

  /* ---------- tarifa general de cobro (por mensaje y por minuto) ---------- */
  if (sub === 'billing' && m === 'GET') {
    const g = await globalRates(env.DB)
    return json({ ...g, fallback_minute_micro: fallbackMinuteMicro(env), reply_tokens: await platform.replyTokenStats(Date.now() - 30 * 86_400_000) })
  }
  if (sub === 'billing' && m === 'PUT') {
    const tok = z.number().int().min(0).max(10_000_000).nullable()
    const b = await readJson(request, z.object({ message_usd: usd.nullable(), minute_usd: usd.nullable(), included_in: tok.optional(), included_out: tok.optional() }))
    await setGlobalRates(env.DB, {
      message_micro: b.message_usd === null ? null : toMicro(b.message_usd),
      minute_micro: b.minute_usd === null ? null : toMicro(b.minute_usd),
      included_in: b.included_in,
      included_out: b.included_out,
    })
    await audit('billing.rates_updated', null, b)
    return json({ ok: true })
  }

  /* ---------- costo real de proveedores (para ver la ganancia) ---------- */
  if (sub === 'provider-costs' && m === 'GET') {
    const c = await providerCosts(env.DB)
    const models = (await platform.models(false)).map((x) => ({ id: x.id, name: x.display_name, type: x.type, active: Boolean(x.active) }))
    return json({ models, costs: c.models, voice_minute_micro: c.voice_minute_micro })
  }
  if (sub === 'provider-costs' && m === 'PUT') {
    const per1m = z.object({ in_usd: usd, out_usd: usd })
    const b = await readJson(request, z.object({ models: z.record(z.string().max(60), per1m.nullable()), voice_minute_usd: usd.nullable() }))
    const models: Record<string, { in_per_1m_micro: number; out_per_1m_micro: number }> = {}
    for (const [k, v] of Object.entries(b.models)) if (v) models[k] = { in_per_1m_micro: toMicro(v.in_usd), out_per_1m_micro: toMicro(v.out_usd) }
    await setProviderCosts(env.DB, { models, voice_minute_micro: b.voice_minute_usd === null ? null : toMicro(b.voice_minute_usd) })
    await audit('billing.provider_costs_updated', null, b)
    return json({ ok: true })
  }

  /* ---------- consumo ---------- */
  if ((sub === 'usage' || sub === 'usage.csv') && m === 'GET') {
    const period = /^\d{4}-\d{2}$/.test(url.searchParams.get('period') || '') ? url.searchParams.get('period')! : periodOf(Date.now())
    const tenantId = url.searchParams.get('tenant') || undefined
    const [from, to] = periodRange(period)
    const costs = await providerCosts(env.DB)
    const rows = (await platform.usageReport(from, to, tenantId)).map((r) => ({ ...r, real_cost_micro: realCost(costs, r) }))
    if (sub === 'usage.csv') {
      await audit('usage.exported', tenantId ?? null, { period })
      const csv = toCsv([
        ['periodo', 'cliente', 'slug', 'modelo', 'tipo', 'registros', 'mensajes_cobrados', 'minutos_voz', 'tokens_entrada', 'tokens_salida', 'cobrado_usd', 'costo_real_usd', 'ganancia_usd', 'costo_lista_tokens_usd', 'registros_estimados'],
        ...rows.map((r) => [period, r.tenant_name, r.slug, r.model_id, r.model_type, r.messages, r.billed_messages, (r.voice_secs / 60).toFixed(2), r.tokens_in, r.tokens_out, (r.cost_micro / 1e6).toFixed(4), r.real_cost_micro == null ? '' : (r.real_cost_micro / 1e6).toFixed(4), r.real_cost_micro == null ? '' : ((r.cost_micro - r.real_cost_micro) / 1e6).toFixed(4), r.token_cost_known ? (r.token_cost_micro / 1e6).toFixed(4) : '', r.estimated]),
      ])
      return new Response(csv, { headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="consumo-${period}.csv"` } })
    }
    return json({ period, rows, daily: await platform.dailyTotals(from, to), statements: await platform.statements(period), rates: { ...(await globalRates(env.DB)), fallback_minute_micro: fallbackMinuteMicro(env) } })
  }
  if (sub === 'statements/close' && m === 'POST') {
    const b = await readJson(request, z.object({ period: z.string().regex(/^\d{4}-\d{2}$/) }))
    const [from, to] = periodRange(b.period)
    const rows = await platform.usageReport(from, to)
    // Clientes con contact center: se cobran sus licencias aunque no tengan consumo de IA
    const allCcs = await new ContactCenterRepo(env.DB).all()
    const tenants = [...new Set([...rows.map((r) => r.tenant_id), ...allCcs.map((x) => x.tenant_id)])]
    for (const tid of tenants) {
      const repo = new TenantRepo(env.DB, tid)
      const mine = rows.filter((r) => r.tenant_id === tid)
      const lines: Array<Record<string, unknown>> = []
      let seatsMicro = 0
      // Cada Contact Center se cobra por separado: licencias × precio (el especial o el general)
      for (const x of allCcs.filter((y) => y.tenant_id === tid)) {
        const price = x.seat_price_micro ?? DEFAULT_SEAT_PRICE_MICRO
        const cost = x.seats * price
        seatsMicro += cost
        lines.push({ model: `Contact Center ${x.label || x.name} · licencias`, type: 'seats', cc: x.name, seats: x.seats, unit_price_micro: price, tokens_in: 0, tokens_out: 0, in_per_1m_micro: 0, out_per_1m_micro: 0, cost_micro: cost })
      }
      for (const r of mine) {
        const mo = await platform.model(r.model_id)
        const pr = mo ? await effectivePrice(platform, repo, mo, to - 1) : { in_per_1m: 0, out_per_1m: 0 }
        lines.push({
          model: r.model_type === 'voice' ? 'Llamadas de voz' : (mo?.display_name ?? r.model_id),
          type: r.model_type,
          tokens_in: r.tokens_in,
          tokens_out: r.tokens_out,
          in_per_1m_micro: pr.in_per_1m,
          out_per_1m_micro: pr.out_per_1m,
          cost_micro: r.cost_micro,
          // Cobro por unidad (si aplica): mensajes del chat y segundos de voz
          billed_messages: r.billed_messages,
          overage_micro: r.overage_micro,
          voice_secs: r.voice_secs,
          token_billed_micro: r.token_billed_micro,
        })
      }
      await platform.upsertStatement({
        tenant_id: tid,
        period: b.period,
        tokens_in: mine.reduce((a, r) => a + r.tokens_in, 0),
        tokens_out: mine.reduce((a, r) => a + r.tokens_out, 0),
        total_micro: mine.reduce((a, r) => a + r.cost_micro, 0) + seatsMicro,
        lines_json: JSON.stringify(lines),
      })
    }
    await audit('statements.generated', null, { period: b.period, tenants: tenants.length })
    return json({ ok: true, count: tenants.length })
  }
  if ((p = match('statements/:id/:action', sub)) && m === 'POST') {
    const s = await platform.statementById(p.id!)
    if (!s) fail(404, 'not_found', 'Estado de cuenta no encontrado.')
    const action = z.enum(['issue', 'paid']).parse(p.action)
    await platform.setStatementStatus(s!.id, action === 'issue' ? 'issued' : 'paid')
    await audit(action === 'issue' ? 'statement.issued' : 'statement.marked_paid', s!.tenant_id, { period: s!.period, total_micro: s!.total_micro })
    return json({ ok: true })
  }

  /* ---------- auditoría ---------- */
  if (sub === 'audit' && m === 'GET') {
    const before = Number(url.searchParams.get('before') || 0) || undefined
    return json({ items: await platform.auditList({ tenantId: url.searchParams.get('tenant') || undefined, action: url.searchParams.get('action') || undefined, before, limit: 100 }) })
  }

  return fail(404, 'not_found', 'Ruta no encontrada.')
}
