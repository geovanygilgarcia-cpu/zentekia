/*
  API del panel de superadmin (Zentekia). Toda acción que cambia algo queda en auditoría.
*/
import { z } from 'zod'
import type { Env } from '../env'
import { guard, loadSession } from '../auth/session'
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
import { CC_NAME_MAX, CC_NAME_RE, DEFAULT_SEAT_PRICE_MICRO, isLicensedRole, productsOf, type Products } from '../lib/products'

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
})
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
/** El nombre del Contact Center es el dominio de los usuarios: no se puede repetir entre clientes */
async function checkCcName(platform: PlatformRepo, p: z.infer<typeof productsSchema>, tenantId = '') {
  const name = p.cc ? p.cc_name || '' : ''
  if (!name) return
  const other = await platform.tenantByCcName(name, tenantId)
  if (other) fail(400, 'cc_name_taken', `El nombre «${name}» ya lo usa otro Contact Center. Elige otro.`)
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
    const rows = (await platform.listTenants(from, to)) as Array<Record<string, unknown> & { slug: string }>
    return json({ tenants: rows.map((r) => ({ ...r, portal: portalHostLabel(env, url, r.slug), portal_url: portalUrl(env, url, r.slug) })) })
  }
  if (sub === 'tenants' && m === 'POST') {
    const b = await readJson(
      request,
      z.object({
        name: z.string().trim().min(2).max(100),
        slug: slugSchema,
        owner_email: z.string().trim().toLowerCase().email().max(200),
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
      await checkCcName(platform, b.products)
    }
    if (await platform.tenantBySlug(b.slug)) fail(400, 'slug_taken', 'Ese slug ya está en uso.')
    const { tenant, invite } = await provisionTenant(env, url, {
      name: b.name,
      slug: b.slug,
      ownerEmail: b.owner_email,
      planId: b.plan_id,
      monthlyLimitMicro: toMicro(b.monthly_limit_usd),
      limitBehavior: b.limit_behavior,
      enabledModels: b.enabled_models,
      importPrakticall: b.import_prakticall,
      products: b.products ? toProducts(b.products) : undefined,
    })
    await audit('tenant.created', tenant.id, { slug: b.slug, plan: b.plan_id, limit_usd: b.monthly_limit_usd, owner: b.owner_email })
    return json({ id: tenant.id, invite_link: invite.link, emailed: invite.emailed, portal_url: portalUrl(env, url, b.slug) })
  }
  if ((p = match('tenants/:id', sub))) {
    const t = await platform.tenantById(p.id!)
    if (!t) fail(404, 'not_found', 'Cliente no encontrado.')
    const tenant = t!
    if (m === 'GET') {
      const repo = new TenantRepo(env.DB, tenant.id)
      const [from, to] = periodRange(periodOf(Date.now()))
      const { data_key_enc: _dk, ...safe } = tenant
      return json({
        tenant: { ...safe, enabled_models: parseJson<string[]>(tenant.enabled_models, []), portal: portalHostLabel(env, url, tenant.slug), products: productsOf(tenant) },
        seats_used: (await repo.users()).filter((u) => isLicensedRole(u.role)).length,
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
      const oldCc = productsOf(tenant).cc_name
      const newCc = b.products ? (b.products.cc ? b.products.cc_name || null : null) : oldCc
      if (b.products) {
        checkProducts(b.products)
        await checkCcName(platform, b.products, tenant.id)
        // quitarle el nombre dejaría sin acceso a quienes entran como usuario@nombre
        if (oldCc && !newCc && (await platform.ccLoginCount(tenant.id, oldCc)) > 0)
          fail(400, 'cc_name_in_use', `Hay personas que entran como usuario@${oldCc}. Cambia el nombre en lugar de quitarlo, o quita esos accesos primero.`)
        const used = (await new TenantRepo(env.DB, tenant.id).users()).filter((u) => isLicensedRole(u.role)).length
        if (b.products.cc && b.products.cc_seats < used) fail(400, 'seats', `El cliente ya tiene ${used} agentes o supervisores; pon al menos ${used} licencias o quita accesos primero.`)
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
        products_json: b.products ? JSON.stringify(toProducts(b.products)) : undefined,
      })
      // renombrar el Contact Center también renombra los accesos: erik@viejo → erik@nuevo
      if (oldCc && newCc && oldCc !== newCc) await platform.renameCcLogins(tenant.id, oldCc, newCc)
      await audit('tenant.updated', tenant.id, b)
      return json({ ok: true })
    }
  }
  if ((p = match('tenants/:id/:action', sub)) && m === 'POST') {
    const t = await platform.tenantById(p.id!)
    if (!t) fail(404, 'not_found', 'Cliente no encontrado.')
    const tenant = t!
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
    const ccTenants = (await platform.contactCenterTenants()).filter((t) => productsOf(t).cc)
    const tenants = [...new Set([...rows.map((r) => r.tenant_id), ...ccTenants.map((t) => t.id)])]
    for (const tid of tenants) {
      const repo = new TenantRepo(env.DB, tid)
      const mine = rows.filter((r) => r.tenant_id === tid)
      const lines: Array<Record<string, unknown>> = []
      const cct = ccTenants.find((t) => t.id === tid)
      let seatsMicro = 0
      if (cct) {
        const pr = productsOf(cct)
        const price = pr.cc_seat_price_micro ?? DEFAULT_SEAT_PRICE_MICRO
        seatsMicro = pr.cc_seats * price
        lines.push({ model: 'Licencias de Contact Center', type: 'seats', seats: pr.cc_seats, unit_price_micro: price, tokens_in: 0, tokens_out: 0, in_per_1m_micro: 0, out_per_1m_micro: 0, cost_micro: seatsMicro })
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
