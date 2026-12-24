/*
  Conexiones a las API del cliente y plantillas por giro (v25) · /v1/cc/...   (la llama routes/cc-ops.ts)

    GET    api-conns              las del Contact Center. Nunca devuelve la llave: solo si tiene
    POST   api-conns              alta                                              (propietario y administradores)
    PUT    api-conns/:id          cambios; sin `secret` se queda la que tiene       (propietario y administradores)
    DELETE api-conns/:id          solo si ningún IVR la usa                         (propietario y administradores)
    POST   api-conns/:id/test     { method, path, body_type, body, vars }  «Probar»: la respuesta, sin hacer una llamada
    GET    blueprints             plantillas por giro
    POST   blueprints/:id         { name? }  crea sus formularios, sus campañas (activas) y su IVR (en pausa)

  Quién llama a dónde y con qué reglas: lib/cc-api.ts.
*/
import { z } from 'zod'
import { encryptForTenant } from '../auth/crypto'
import { BLUEPRINTS } from '../lib/cc-blueprints'
import { AUTH_TYPES, callApi, checkApiUrl, connConfig, flatten, headerProblem, METHODS, type ApiConnRow } from '../lib/cc-api'
import { CcOpsRepo } from '../db/cc-ops-repo'
import { fail, json, readJson } from '../lib/http'
import { hit } from '../lib/ratelimit'
import { match } from '../lib/router'
import { CallVars, VAR_NAME } from '../telephony/ivr-vars'
import { checkIvr, ivrConfig, type IvrRow } from '../telephony/ivr'
import type { TelCtx } from './cc-tel'

const MAX_CONNS = 20
const SECRET_LABEL = { none: '', bearer: 'el token', header: 'la llave', basic: 'la contraseña', query: 'la llave', oauth2: 'el client_secret' }
const NAME_LABEL = { none: '', bearer: '', header: 'el nombre del encabezado', basic: 'el usuario', query: 'el nombre del parámetro', oauth2: 'el client_id' }

const connBody = z.object({
  name: z.string().trim().min(1).max(60),
  base_url: z.string().trim().min(1).max(500),
  auth_type: z.enum(AUTH_TYPES),
  auth_name: z.string().trim().max(200).default(''),
  /** Vacío al editar = se queda la guardada */
  secret: z.string().max(4000).default(''),
  headers: z.array(z.object({ name: z.string().trim().min(1).max(60), value: z.string().trim().max(500) })).max(10).default([]),
  token_url: z.string().trim().max(500).default(''),
  scope: z.string().trim().max(500).default(''),
})

export async function ccApiRoutes(x: TelCtx, sub: string): Promise<Response | null> {
  if (!/^(api-conns|blueprints)(\/|$)/.test(sub)) return null
  const { env, request, tenant, cc } = x
  const m = request.method
  const q = (sql: string, ...v: unknown[]) => env.DB.prepare(sql).bind(...v)
  const admin = () => {
    x.need('flows.manage')
    if (!x.isAdmin) fail(403, 'forbidden', 'Solo un administrador puede cambiar las conexiones.')
  }
  const list = () => q('SELECT * FROM cc_api_conns WHERE tenant_id = ? AND cc_id = ? ORDER BY name', tenant.id, cc.id).all<ApiConnRow>().then((r) => r.results)
  const connOr404 = async (id: string) => (await q('SELECT * FROM cc_api_conns WHERE tenant_id = ? AND cc_id = ? AND id = ?', tenant.id, cc.id, id).first<ApiConnRow>()) ?? fail(404, 'not_found', 'Conexión no encontrada.')
  const ivrs = () => q('SELECT * FROM cc_ivrs WHERE tenant_id = ? AND cc_id = ?', tenant.id, cc.id).all<IvrRow>().then((r) => r.results)
  const usedBy = (rows: IvrRow[], id: string) => rows.filter((r) => ivrConfig(r)?.steps.some((s) => s.kind === 'api' && s.connection_id === id)).map((r) => ({ id: r.id, name: r.name }))
  let p: Record<string, string> | null

  if (sub === 'api-conns' && m === 'GET') {
    x.need('flows.manage')
    const [rows, all] = await Promise.all([list(), ivrs()])
    return json({ items: rows.map((r) => ({ id: r.id, name: r.name, base_url: r.base_url, auth_type: r.auth_type, auth_name: r.auth_name ?? '', has_secret: Boolean(r.secret_enc), ...connConfig(r), updated_at: r.updated_at, ivrs: usedBy(all, r.id) })), can_manage: x.isAdmin })
  }

  if ((sub === 'api-conns' && m === 'POST') || ((p = match('api-conns/:id', sub)) && m === 'PUT')) {
    admin()
    const old = m === 'PUT' ? await connOr404(match('api-conns/:id', sub)!.id!) : null
    const b = await readJson(request, connBody)
    const url = checkApiUrl(env, b.base_url)
    if ('error' in url) fail(400, 'url', url.error)
    const base = (url as { url: string }).url
    if (new URL(base).hash) fail(400, 'url', 'Quita lo que va después de # en la dirección.')
    let tokenUrl = ''
    if (b.auth_type === 'oauth2') {
      const t = checkApiUrl(env, b.token_url)
      if ('error' in t) fail(400, 'token_url', `Dirección para pedir el token: ${t.error}`)
      tokenUrl = (t as { url: string }).url
    }
    if (NAME_LABEL[b.auth_type] && !b.auth_name) fail(400, 'auth_name', `Escribe ${NAME_LABEL[b.auth_type]}.`)
    for (const h of [...b.headers.map((y) => y.name), ...(b.auth_type === 'header' ? [b.auth_name] : [])]) {
      const bad = headerProblem(h)
      if (bad) fail(400, 'header', bad)
    }
    if ([b.secret, ...b.headers.map((h) => h.value)].some((v) => /[\r\n\0]/.test(v))) fail(400, 'header', 'La llave y los encabezados van en una sola línea.')
    // La llave guardada solo viaja a donde ya viajaba: si cambia el servidor (o la forma de enviarla) hay que escribirla otra vez
    const same = old && old.auth_type === b.auth_type && new URL(old.base_url).origin === new URL(base).origin && connConfig(old).token_url === tokenUrl
    if (b.auth_type !== 'none' && !b.secret && !(same && old!.secret_enc)) fail(400, 'secret', old?.secret_enc ? `Cambiaste el servidor o la forma de entrar: escribe otra vez ${SECRET_LABEL[b.auth_type]}.` : `Escribe ${SECRET_LABEL[b.auth_type]}.`)
    if (!old && (await list()).length >= MAX_CONNS) fail(400, 'limit', `Máximo ${MAX_CONNS} conexiones por Contact Center.`)
    if (!tenant.data_key_enc) fail(500, 'no_data_key', 'Falta la llave de cifrado del cliente.')
    const id = old?.id ?? crypto.randomUUID()
    const secret = b.auth_type === 'none' ? null : b.secret ? await encryptForTenant(env, tenant.id, tenant.data_key_enc!, `api:${id}`, b.secret) : old!.secret_enc
    const cfg = JSON.stringify({ headers: b.headers, token_url: tokenUrl, scope: b.auth_type === 'oauth2' ? b.scope : '' })
    const t = Math.max(Date.now(), (old?.updated_at ?? 0) + 1)
    if (old) await q('UPDATE cc_api_conns SET name = ?, base_url = ?, auth_type = ?, auth_name = ?, secret_enc = ?, config_json = ?, updated_at = ? WHERE tenant_id = ? AND id = ?', b.name, base, b.auth_type, b.auth_name || null, secret, cfg, t, tenant.id, id).run()
    else await q('INSERT INTO cc_api_conns (id, tenant_id, cc_id, name, base_url, auth_type, auth_name, secret_enc, config_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', id, tenant.id, cc.id, b.name, base, b.auth_type, b.auth_name || null, secret, cfg, t, t).run()
    await x.audit(old ? 'cc.api_conn_updated' : 'cc.api_conn_created', { conn_id: id, name: b.name, host: new URL(base).host, new_secret: Boolean(b.secret) })
    return json({ id })
  }
  if ((p = match('api-conns/:id', sub)) && m === 'DELETE') {
    admin()
    const r = await connOr404(p.id!)
    const used = usedBy(await ivrs(), r.id)
    if (used.length) fail(400, 'in_use', `La usa ${used.map((i) => `«${i.name}»`).join(', ')}. Quita primero ese paso del IVR.`)
    await q('DELETE FROM cc_api_conns WHERE tenant_id = ? AND id = ?', tenant.id, r.id).run()
    await x.audit('cc.api_conn_deleted', { conn_id: r.id, name: r.name })
    return json({ ok: true })
  }
  if ((p = match('api-conns/:id/test', sub)) && m === 'POST') {
    x.need('flows.manage')
    if (!hit(`cc-api-test:${cc.id}`, 30)) fail(429, 'rate_limited', 'Demasiadas pruebas seguidas. Espera un minuto.')
    const r = await connOr404(p.id!)
    const b = await readJson(request, z.object({ method: z.enum(METHODS).default('GET'), path: z.string().trim().max(500).default(''), body_type: z.enum(['json', 'form']).default('json'), body: z.string().max(4000).default(''), vars: z.record(z.string().regex(VAR_NAME), z.string().max(300)).default({}) }))
    const vars = new CallVars({ to_num: b.vars.telefono ? `+52${b.vars.telefono.replace(/\D/g, '').slice(-10)}` : '+525512345678', did: b.vars.numero_marcado ?? null, ivr_data: null, ivr_secret: null })
    for (const [k, v] of Object.entries(b.vars)) vars.set(k, v, { label: k })
    const o = await callApi(env, r, b, vars)
    await x.audit('cc.api_conn_test', { conn_id: r.id, method: b.method, status: o.status })
    return json({ ok: o.ok, status: o.status, ms: o.ms, error: o.error, text: o.data == null ? o.text : JSON.stringify(o.data, null, 2).slice(0, 20_000), fields: o.data == null ? [] : flatten(o.data) })
  }

  /* ---------- plantillas por giro ---------- */
  if (sub === 'blueprints' && m === 'GET') {
    x.need('campaigns.manage')
    return json({ items: BLUEPRINTS.map(({ id, name, description, includes, todo }) => ({ id, name, description, includes, todo })) })
  }
  if ((p = match('blueprints/:id', sub)) && m === 'POST') {
    x.need('campaigns.manage')
    x.need('flows.manage')
    const bp = BLUEPRINTS.find((y) => y.id === p!.id) ?? fail(404, 'not_found', 'Plantilla no encontrada.')
    const b = await readJson(request, z.object({ company: z.string().trim().max(80).default('') }))
    const ops = new CcOpsRepo(env.DB, tenant.id)
    const [camps, rows] = [await ops.campaigns(cc.id), await ivrs()]
    if (camps.length + bp.campaigns.length > 50) fail(400, 'limit', 'Máximo 50 campañas por Contact Center.')
    if (rows.length >= 20) fail(400, 'limit', 'Máximo 20 IVR por Contact Center.')
    const free = (name: string, taken: string[]) => {
      let n = name
      for (let i = 2; taken.includes(n); i++) n = `${name} ${i}`
      return n
    }
    const ids: Record<string, string> = {}
    const forms = (await ops.formNames(cc.id)).map((f) => f.name)
    for (const c of bp.campaigns) {
      const { form, ...config } = c.config()
      const formId = await ops.createForm(cc.id, free(c.name, forms), form)
      const id = (ids[c.key] = await ops.createCampaign(cc.id, free(c.name, camps.map((y) => y.name)), JSON.stringify(config), null))
      await ops.updateCampaign(cc.id, id, { status: 'active', form_id: formId })
      await ops.applyForm(id, x.me.id)
    }
    const ivrId = crypto.randomUUID()
    const t = Date.now()
    const cfg = bp.ivr(b.company || tenant.name, ids)
    await q("INSERT INTO cc_ivrs (id, tenant_id, cc_id, name, status, config_json, created_at, updated_at) VALUES (?, ?, ?, ?, 'paused', ?, ?, ?)", ivrId, tenant.id, cc.id, free(bp.name, rows.map((r) => r.name)), JSON.stringify(cfg), t, t).run()
    await x.audit('cc.blueprint_applied', { blueprint: bp.id, campaigns: Object.values(ids), ivr_id: ivrId })
    return json({ campaigns: Object.values(ids), ivr_id: ivrId, problem: checkIvr(cfg, new Set(Object.values(ids))) })
  }
  return null
}
