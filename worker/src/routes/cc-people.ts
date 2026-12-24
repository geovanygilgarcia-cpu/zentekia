/*
  Contactos del Contact Center (v21) · /v1/cc/...   (la llama routes/cc-ops.ts)

    GET  people?q=&offset=              directorio; un asesor solo ve a quienes atiende o ya atendió
    POST people                         { phone, name, email, props }  busca por teléfono o crea
    GET|PUT people/:id                  ficha: datos, propiedades y en qué campañas está
    GET  people/:id/history             ?channel=call|whatsapp|web|note &campaign= &before=
    POST people/:id/notes               { text }
    GET|POST props · PUT|DELETE props/:key        propiedades personalizadas
    POST campaigns/:id/lists            carga de contactos con la regla de duplicidad de la campaña
    POST campaigns/:id/contacts         un contacto a mano, con la misma regla
    GET|POST api-keys · DELETE api-keys/:id       llaves para mandar contactos desde otro sistema

  API de contactos (servidor a servidor, sin sesión): /v1/cc-api/...  con  Authorization: Bearer zkc_…
    GET  campaigns                      campañas del Contact Center de la llave
    POST campaigns/:id/contacts         { contacts: [{ telefono, nombre, correo, …propiedades }] }  hasta 500
*/
import { z } from 'zod'
import type { Env } from '../env'
import { CcOpsRepo } from '../db/cc-ops-repo'
import { PeopleRepo, PROP_TYPES, propValue, type ImportRow, type PersonRow, type PropDef } from '../db/people-repo'
import { PlatformRepo } from '../db/platform-repo'
import { parseJson, type ContactCenterRow } from '../db/types'
import { clientIp, fail, json, randomToken, readJson, sha256Hex } from '../lib/http'
import { hit } from '../lib/ratelimit'
import { match } from '../lib/router'
import { normPhone } from '../lib/phone'
import { productsOf } from '../lib/products'
import { campaignConfig } from '../lib/cc-campaign'
import { publicRecording, recordingsOf } from './cc-recordings'
import type { TelCtx } from './cc-tel'

/** Nombres con los que puede llegar cada dato fijo (el resto son propiedades) */
const FIXED: Record<string, 'phone' | 'name' | 'email'> = { phone: 'phone', telefono: 'phone', name: 'name', nombre: 'name', email: 'email', correo: 'email' }
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const slug = (s: string) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '').slice(0, 40)
const MAX_PROPS = 60

const cell = z.union([z.string(), z.number(), z.boolean(), z.null()])
const rowSchema = z.record(z.string(), cell)
export interface RowIssue {
  /** Renglón de la carga, desde 1 */
  row: number
  field: string
  value: string
  reason: string
}

/** Renglones crudos → contactos. Sin teléfono válido el renglón se rechaza; un dato opcional inválido solo se omite */
export function parseRows(raw: Array<Record<string, z.infer<typeof cell>>>, defs: PropDef[]): { rows: ImportRow[]; errors: RowIssue[]; warnings: RowIssue[] } {
  const rows: ImportRow[] = []
  const errors: RowIssue[] = []
  const warnings: RowIssue[] = []
  const byKey = new Map(defs.map((d) => [d.key, d]))
  raw.forEach((r, i) => {
    const fixed: Record<string, string> = {}
    const data: Record<string, string> = {}
    const props: Record<string, string> = {}
    for (const [k, v] of Object.entries(r)) {
      const s = v == null ? '' : String(v).trim()
      if (!s) continue
      const f = FIXED[k.toLowerCase()]
      if (f) {
        fixed[f] ??= s
        continue
      }
      const key = slug(k)
      if (!key) continue
      data[key] = s.slice(0, 500)
      const def = byKey.get(key)
      if (!def) continue
      const val = propValue(def, s)
      if (val === null) warnings.push({ row: i + 1, field: def.label, value: s.slice(0, 80), reason: def.type === 'list' ? 'No está en las opciones de la lista' : def.type === 'date' ? 'No es una fecha' : 'No es un número' })
      else props[key] = data[key] = val
    }
    const phone = normPhone(fixed.phone)
    if (!phone) {
      errors.push({ row: i + 1, field: 'Teléfono', value: (fixed.phone ?? '').slice(0, 40), reason: fixed.phone ? 'Teléfono inválido' : 'Falta el teléfono' })
      return
    }
    let email = fixed.email?.toLowerCase().slice(0, 200) ?? null
    if (email && !EMAIL_RE.test(email)) {
      warnings.push({ row: i + 1, field: 'Correo', value: email.slice(0, 80), reason: 'No es un correo válido' })
      email = null
    }
    rows.push({ phone, name: fixed.name?.slice(0, 120) ?? null, email, data, props })
  })
  return { rows, errors, warnings }
}

const publicPerson = (p: PersonRow) => ({ id: p.id, phone: p.phone, name: p.name, email: p.email, props: parseJson<Record<string, string>>(p.props_json, {}), created_at: p.created_at, updated_at: p.updated_at })

export async function ccPeopleRoutes(x: TelCtx & { impersonating: boolean }, sub: string): Promise<Response | null> {
  const { env, request, url, tenant, me, cc } = x
  const m = request.method
  const people = new PeopleRepo(env.DB, tenant.id, cc.id)
  const ops = new CcOpsRepo(env.DB, tenant.id)
  const canManage = x.perms.has('dialer.manage') || x.perms.has('campaigns.manage')
  /** Ve a todos: supervisión y quien maneja listas. Un asesor, solo a los suyos */
  const scope = x.perms.has('supervision.view') || canManage ? null : me.id
  const needAny = () => {
    x.check()
    if (!x.perms.has('workspace') && scope) fail(403, 'forbidden', 'Tu rol no tiene permiso para ver contactos.')
  }
  const personOr404 = async (id: string) => {
    needAny()
    const p = await people.person(id)
    if (!p || !(await people.canSee(id, scope))) fail(404, 'not_found', 'Contacto no encontrado.')
    return p!
  }
  const checkProps = async (raw: Record<string, z.infer<typeof cell>>) => {
    const defs = await people.props()
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(raw)) {
      const def = defs.find((d) => d.key === k)
      if (!def) fail(400, 'prop', 'Esa propiedad ya no existe. Recarga la página.')
      const val = propValue(def!, v == null ? '' : String(v))
      if (val === null) fail(400, 'prop', `«${def!.label}»: ${def!.type === 'list' ? 'elige una opción de la lista' : def!.type === 'date' ? 'debe ser una fecha' : 'debe ser un número'}.`)
      out[k] = val!
    }
    return out
  }
  const personFields = { name: z.string().trim().max(120).nullable().optional(), email: z.string().trim().toLowerCase().max(200).nullable().optional(), props: z.record(z.string(), cell).default({}) }
  const goodEmail = (e: string | null | undefined) => {
    if (e && !EMAIL_RE.test(e)) fail(400, 'email', 'El correo no es válido.')
    return e === undefined ? undefined : e || null
  }
  let p: Record<string, string> | null

  /* ---------- propiedades ---------- */
  const propBody = z.object({ label: z.string().trim().min(1).max(60), type: z.enum(PROP_TYPES).default('text'), options: z.array(z.string().trim().min(1).max(80)).max(100).default([]) })
  if (sub === 'props' && m === 'GET') {
    needAny()
    return json({ items: await people.props(), manage: canManage })
  }
  if (sub === 'props' && m === 'POST') {
    x.check()
    if (!canManage) fail(403, 'forbidden', 'Tu rol no puede crear propiedades.')
    const b = await readJson(request, propBody)
    const defs = await people.props()
    if (defs.length >= MAX_PROPS) fail(400, 'limit', `Máximo ${MAX_PROPS} propiedades por Contact Center.`)
    if (b.type === 'list' && !b.options.length) fail(400, 'options', 'Agrega las opciones de la lista.')
    const key = slug(b.label)
    if (!key || FIXED[key]) fail(400, 'label', 'Usa otro nombre: teléfono, nombre y correo ya existen en todos los contactos.')
    if (defs.some((d) => d.key === key)) fail(409, 'duplicate', `Ya existe la propiedad «${defs.find((d) => d.key === key)!.label}».`)
    const def: PropDef = { key, label: b.label, type: b.type, options: b.type === 'list' ? [...new Set(b.options)] : [] }
    await people.saveProp(def)
    await x.audit('cc.prop_created', { key, type: b.type })
    return json(def)
  }
  if ((p = match('props/:key', sub)) && (m === 'PUT' || m === 'DELETE')) {
    x.check()
    if (!canManage) fail(403, 'forbidden', 'Tu rol no puede cambiar propiedades.')
    const def = (await people.props()).find((d) => d.key === p!.key)
    if (!def) fail(404, 'not_found', 'Propiedad no encontrada.')
    if (m === 'DELETE') {
      await people.deleteProp(def!.key)
      await x.audit('cc.prop_deleted', { key: def!.key })
      return json({ ok: true })
    }
    const b = await readJson(request, propBody)
    if (b.type === 'list' && !b.options.length) fail(400, 'options', 'Agrega las opciones de la lista.')
    // El tipo no cambia: los valores ya guardados dejarían de ser válidos
    if (b.type !== def!.type) fail(400, 'type', 'El tipo de dato no se puede cambiar. Crea otra propiedad.')
    await people.saveProp({ key: def!.key, label: b.label, type: def!.type, options: b.type === 'list' ? [...new Set(b.options)] : [] })
    await x.audit('cc.prop_updated', { key: def!.key })
    return json({ ok: true })
  }

  /* ---------- directorio y ficha ---------- */
  if (sub === 'people' && m === 'GET') {
    needAny()
    const r = await people.search({ q: (url.searchParams.get('q') ?? '').trim().slice(0, 80), userId: scope, offset: Math.max(0, Number(url.searchParams.get('offset')) || 0), limit: 50 })
    return json({ total: r.total, items: r.items.map(publicPerson), props: await people.props(), manage: canManage })
  }
  if (sub === 'people' && m === 'POST') {
    x.need('dialer.manage')
    const b = await readJson(request, z.object({ phone: z.string().max(40), ...personFields }))
    const phone = normPhone(b.phone)
    if (!phone) fail(400, 'phone', 'El teléfono no es válido. Usa 10 dígitos o +código de país.')
    const existed = Boolean(await people.byPhone(phone!))
    const person = await people.upsert(phone!, { name: b.name, email: goodEmail(b.email), props: await checkProps(b.props) })
    await x.audit('cc.person_saved', { person_id: person.id, existed })
    return json({ ...publicPerson(person), existed })
  }
  if ((p = match('people/:id', sub)) && m === 'GET') {
    const person = await personOr404(p.id!)
    return json({ ...publicPerson(person), defs: await people.props(), campaigns: await people.campaignsOf(person.id), manage: canManage })
  }
  if ((p = match('people/:id', sub)) && m === 'PUT') {
    const person = await personOr404(p.id!)
    const b = await readJson(request, z.object(personFields))
    await people.update(person.id, { name: b.name === undefined ? undefined : b.name || null, email: goodEmail(b.email), props: await checkProps(b.props) })
    await x.audit('cc.person_updated', { person_id: person.id })
    return json(publicPerson((await people.person(person.id))!))
  }
  if ((p = match('people/:id/history', sub)) && m === 'GET') {
    const person = await personOr404(p.id!)
    const ch = url.searchParams.get('channel')
    const h = await people.history(person, {
      channel: ch && ['call', 'whatsapp', 'web', 'note'].includes(ch) ? ch : null,
      campaignId: url.searchParams.get('campaign') || null,
      before: Number(url.searchParams.get('before')) || null,
      limit: 25,
    })
    // Un asesor ve que hubo grabación, pero solo escucha las suyas (misma regla que cc-recordings.ts)
    const recs = await recordingsOf(env, tenant.id, h.items.filter((e) => e.type === 'call').map((e) => e.id))
    const all = x.perms.has('recordings.listen')
    return json({
      more: h.more,
      can_manage: x.isAdmin && !x.impersonating,
      items: h.items.map(({ agent_id, ...e }) => (e.type === 'call' ? { ...e, recordings: recs.filter((r) => r.call_id === e.id).map((r) => publicRecording(r, all || agent_id === me.id)) } : e)),
    })
  }
  if ((p = match('people/:id/notes', sub)) && m === 'POST') {
    const person = await personOr404(p.id!)
    const b = await readJson(request, z.object({ text: z.string().trim().min(1).max(2000) }))
    await people.addNote(person.id, me.id, b.text)
    return json({ ok: true })
  }

  /* ---------- carga a campañas ---------- */
  if ((p = match('campaigns/:id/lists', sub)) && m === 'POST') {
    x.need('dialer.manage')
    const c = await x.campaignOr404(p.id!)
    const b = await readJson(request, z.object({ name: z.string().trim().min(1).max(120), rows: z.array(rowSchema).min(1).max(20_000) }), 20_000_000)
    const { rows, errors, warnings } = parseRows(b.rows, await people.props())
    const r = rows.length ? await people.importRows(c.id, { name: b.name }, rows, await ops.exclusionSet(cc.id), campaignConfig(c).dedup) : { id: null, total: 0, excluded: 0, duplicates: 0, duplicate_action: campaignConfig(c).dedup.action }
    await x.audit('cc.list_imported', { campaign_id: c.id, total: r.total, excluded: r.excluded, duplicates: r.duplicates, invalid: errors.length })
    return json({ ...r, skipped: errors.length, errors, warnings })
  }
  if ((p = match('campaigns/:id/contacts', sub)) && m === 'POST') {
    x.need('dialer.manage')
    const c = await x.campaignOr404(p.id!)
    const b = await readJson(request, z.object({ phone: z.string().max(40), ...personFields }))
    const phone = normPhone(b.phone)
    if (!phone) fail(400, 'phone', 'El teléfono no es válido. Usa 10 dígitos o +código de país.')
    const props = await checkProps(b.props)
    const row: ImportRow = { phone: phone!, name: b.name || null, email: goodEmail(b.email) ?? null, data: props, props }
    const r = await people.importRows(c.id, { kind: 'man' }, [row], await ops.exclusionSet(cc.id), campaignConfig(c).dedup)
    const person = (await people.byPhone(phone!))!
    await x.audit('cc.contact_added', { campaign_id: c.id, person_id: person.id, duplicate: r.duplicates > 0 })
    return json({ added: r.total > 0, duplicate: r.duplicates > 0, duplicate_action: r.duplicate_action, excluded: r.excluded > 0, person: publicPerson(person) })
  }

  /* ---------- llaves de la API de contactos ---------- */
  if (sub === 'api-keys' && m === 'GET') {
    x.need('access.manage')
    const r = await env.DB.prepare('SELECT k.id, k.name, k.last4, k.created_at, k.last_used_at, COALESCE(u.name, u.email) AS created_by FROM cc_api_keys k LEFT JOIN users u ON u.id = k.created_by WHERE k.tenant_id = ? AND k.cc_id = ? ORDER BY k.created_at').bind(tenant.id, cc.id).all()
    return json({ items: r.results })
  }
  if (sub === 'api-keys' && m === 'POST') {
    x.need('access.manage')
    const b = await readJson(request, z.object({ name: z.string().trim().min(1).max(60) }))
    const n = await env.DB.prepare('SELECT COUNT(*) AS n FROM cc_api_keys WHERE tenant_id = ? AND cc_id = ?').bind(tenant.id, cc.id).first<{ n: number }>()
    if ((n?.n ?? 0) >= 10) fail(400, 'limit', 'Máximo 10 llaves por Contact Center.')
    const key = `zkc_${randomToken(32)}`
    await env.DB.prepare('INSERT INTO cc_api_keys (id, tenant_id, cc_id, name, hash, last4, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)').bind(crypto.randomUUID(), tenant.id, cc.id, b.name, await sha256Hex(key), key.slice(-4), me.id, Date.now()).run()
    await x.audit('cc.api_key_created', { name: b.name })
    // La llave completa solo se muestra esta vez
    return json({ key })
  }
  if ((p = match('api-keys/:id', sub)) && m === 'DELETE') {
    x.need('access.manage')
    await env.DB.prepare('DELETE FROM cc_api_keys WHERE tenant_id = ? AND cc_id = ? AND id = ?').bind(tenant.id, cc.id, p.id!).run()
    await x.audit('cc.api_key_deleted', { id: p.id })
    return json({ ok: true })
  }

  return null
}

/** API de contactos para otros sistemas. La llave decide el cliente y el Contact Center */
export async function contactsApi(env: Env, request: Request, path: string): Promise<Response> {
  const key = request.headers.get('Authorization')?.match(/^Bearer (zkc_[A-Za-z0-9_-]{20,80})$/)?.[1]
  const k = key ? await env.DB.prepare('SELECT * FROM cc_api_keys WHERE hash = ?').bind(await sha256Hex(key)).first<{ id: string; tenant_id: string; cc_id: string; last_used_at: number | null }>() : null
  if (!k) return json({ error: { code: 'unauthorized', message: 'Llave inválida.' } }, 401)
  if (!hit(`cc-api:${k.id}`, 60)) fail(429, 'rate_limited', 'Demasiadas solicitudes. Máximo 60 por minuto.')
  const platform = new PlatformRepo(env.DB)
  const tenant = await platform.tenantById(k.tenant_id)
  const cc = await env.DB.prepare("SELECT * FROM contact_centers WHERE tenant_id = ? AND id = ? AND status = 'active'").bind(k.tenant_id, k.cc_id).first<ContactCenterRow>()
  if (!tenant || !cc || tenant.status === 'suspended' || !productsOf(tenant).cc) return json({ error: { code: 'forbidden', message: 'Este Contact Center no está activo.' } }, 403)
  if (!k.last_used_at || Date.now() - k.last_used_at > 60_000) await env.DB.prepare('UPDATE cc_api_keys SET last_used_at = ? WHERE id = ?').bind(Date.now(), k.id).run()
  const ops = new CcOpsRepo(env.DB, tenant.id)
  const sub = path.slice('/v1/cc-api/'.length)
  if (sub === 'campaigns' && request.method === 'GET') return json({ items: (await ops.campaigns(cc.id)).map((c) => ({ id: c.id, name: c.name, status: c.status })) })
  const p = match('campaigns/:id/contacts', sub)
  if (p && request.method === 'POST') {
    const c = await ops.campaign(cc.id, p.id!)
    if (!c || c.status === 'archived') fail(404, 'not_found', 'Campaña no encontrada.')
    const b = await readJson(request, z.object({ contacts: z.array(rowSchema).min(1).max(500) }), 1_000_000)
    const people = new PeopleRepo(env.DB, tenant.id, cc.id)
    const { rows, errors, warnings } = parseRows(b.contacts, await people.props())
    const rule = campaignConfig(c).dedup
    const r = rows.length ? await people.importRows(c!.id, { kind: 'api' }, rows, await ops.exclusionSet(cc.id), rule) : { total: 0, excluded: 0, duplicates: 0, duplicate_action: rule.action }
    await platform.audit({ actor_id: `api:${k.id}`, actor_email: null, tenant_id: tenant.id, action: 'cc.contacts_api', detail: { cc: cc.name, campaign_id: c!.id, added: r.total, duplicates: r.duplicates, invalid: errors.length }, ip: clientIp(request) })
    return json({ added: r.total, duplicates: r.duplicates, duplicate_action: r.duplicate_action, excluded: r.excluded, invalid: errors.length, errors, warnings })
  }
  return json({ error: { code: 'not_found', message: 'No encontrado.' } }, 404)
}
