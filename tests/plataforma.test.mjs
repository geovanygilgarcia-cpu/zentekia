/*
  Pruebas de punta a punta + aislamiento entre clientes (tenants).
  Requiere el Worker corriendo en local con modelos simulados:
    npx wrangler dev --config tests/wrangler.test.toml --port 8787
  y luego:  BASE=http://127.0.0.1:8787 node --test tests/
*/
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { createServer } from 'node:http'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const BASE = process.env.BASE || 'http://127.0.0.1:8787'
const ADMIN = { email: 'erik@zentekia.com', password: 'clave-de-prueba-123' }
const SECRET_KEY = 'sk-test-SUPERSECRETA-123456789-abcd'
const run = Date.now().toString(36)

/* ---------- utilidades ---------- */
function b32decode(s) {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
  let bits = ''
  for (const c of s) bits += A.indexOf(c).toString(2).padStart(5, '0')
  const out = []
  for (let i = 0; i + 8 <= bits.length; i += 8) out.push(parseInt(bits.slice(i, i + 8), 2))
  return Buffer.from(out)
}
function totp(secret, t = Date.now()) {
  const buf = Buffer.alloc(8)
  buf.writeBigUInt64BE(BigInt(Math.floor(t / 30000)))
  const h = createHmac('sha1', b32decode(secret)).update(buf).digest()
  const o = h[h.length - 1] & 15
  return String(((h.readUInt32BE(o) & 0x7fffffff) % 1e6)).padStart(6, '0')
}

class Browser {
  constructor() {
    this.cookies = {}
    this.csrf = null
  }
  async req(method, path, body, headers = {}) {
    const h = { ...headers }
    const c = Object.entries(this.cookies).map(([k, v]) => `${k}=${v}`).join('; ')
    if (c) h.Cookie = c
    if (this.csrf && method !== 'GET' && !('X-CSRF' in headers)) h['X-CSRF'] = this.csrf
    if (body !== undefined && !(body instanceof FormData)) h['Content-Type'] = 'application/json'
    const r = await fetch(BASE + path, { method, headers: h, body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body), redirect: 'manual' })
    for (const sc of r.headers.getSetCookie?.() || []) {
      const [kv] = sc.split(';')
      const [k, ...v] = kv.split('=')
      this.cookies[k] = v.join('=')
    }
    const text = await r.text()
    let json = null
    try {
      json = JSON.parse(text)
    } catch {}
    return { status: r.status, json, text, headers: r.headers }
  }
  get(p, h) { return this.req('GET', p, undefined, h) }
  post(p, b = {}, h) { return this.req('POST', p, b, h) }
  put(p, b = {}, h) { return this.req('PUT', p, b, h) }
  del(p, h) { return this.req('DELETE', p, undefined, h) }
}

async function loginWithTotp(br, base, email, password, secretHolder) {
  const r = await br.post(`${base}/v1/auth/login`, { email, password })
  assert.equal(r.status, 200, `login ${email}: ${r.text}`)
  br.csrf = r.json.csrf
  if (r.json.state === 'enroll_totp') {
    const s = await br.post(`${base}/v1/auth/totp/setup`)
    assert.equal(s.status, 200, s.text)
    secretHolder.secret = s.json.secret
    const e = await br.post(`${base}/v1/auth/totp/enable`, { code: totp(s.json.secret) })
    assert.equal(e.status, 200, e.text)
  } else if (r.json.state === 'totp') {
    const v = await br.post(`${base}/v1/auth/totp/verify`, { code: totp(secretHolder.secret) })
    assert.equal(v.status, 200, v.text)
  }
}

async function acceptInvite(br, base, link, password) {
  const token = link.split('#/invitacion/')[1]
  const info = await br.get(`${base}/v1/auth/invite?t=${token}`)
  assert.equal(info.status, 200, info.text)
  const r = await br.post(`${base}/v1/auth/accept`, { token, name: 'Owner', password })
  assert.equal(r.status, 200, r.text)
  br.csrf = r.json.csrf
  if (r.json.state === 'enroll_totp') {
    const s = await br.post(`${base}/v1/auth/totp/setup`)
    const e = await br.post(`${base}/v1/auth/totp/enable`, { code: totp(s.json.secret) })
    assert.equal(e.status, 200, e.text)
  }
  return token
}

async function widgetChat(key, origin, message, conversation_id) {
  const ip = vIp() // cada visitante trae su IP: el límite por minuto es por persona
  const s = await fetch(`${BASE}/v1/session`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: BASE, 'CF-Connecting-IP': ip }, body: JSON.stringify({ key, origin }) })
  const sj = await s.json()
  if (!s.ok) return { status: s.status, error: sj }
  const r = await fetch(`${BASE}/v1/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: BASE, 'CF-Connecting-IP': ip, Authorization: `Bearer ${sj.token}` }, body: JSON.stringify({ message, conversation_id }) })
  const text = await r.text()
  const events = text.split('\n\n').filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5)))
  return { status: r.status, token: sj.token, events, text: events.filter((e) => e.type === 'delta').map((e) => e.text).join(''), conv: events.find((e) => e.type === 'meta')?.conversation_id }
}

/* ---------- escenario ---------- */
const admin = new Browser()
/** Zentekia le da de alta un Contact Center al cliente (v12) */
async function addCc(tenantId, body) {
  const r = await admin.post(`/admin/v1/tenants/${tenantId}/contact-centers`, body)
  assert.equal(r.status, 200, r.text)
  return r.json
}
const ccsOf = async (tenantId) => (await admin.get(`/admin/v1/tenants/${tenantId}`)).json.contact_centers
const adminTotp = {}
const A = { br: new Browser(), slug: `cliente-a-${run}` }
const B = { br: new Browser(), slug: `cliente-b-${run}` }
const pa = () => `/p/${A.slug}`
const pb = () => `/p/${B.slug}`

test('superadmin: arranque, TOTP obligatorio y alta de dos clientes', async () => {
  await loginWithTotp(admin, '/admin', ADMIN.email, ADMIN.password, adminTotp)
  const me = await admin.get('/admin/v1/auth/me')
  assert.equal(me.json.state, 'ok')
  // sin CSRF no se puede cambiar nada
  const noCsrf = await admin.post('/admin/v1/tenants', {}, { 'X-CSRF': 'x' })
  assert.equal(noCsrf.status, 403)
  // slug reservado
  const bad = await admin.post('/admin/v1/tenants', { name: 'X', slug: 'admin', owner_email: 'x@x.com', monthly_limit_usd: 1, enabled_models: [] })
  assert.equal(bad.status, 400)
  for (const T of [A, B]) {
    const r = await admin.post('/admin/v1/tenants', { name: T.slug, slug: T.slug, owner_email: `owner@${T.slug}.com`, monthly_limit_usd: 50, enabled_models: [], import_prakticall: T === A })
    assert.equal(r.status, 200, r.text)
    T.id = r.json.id
    T.invite = r.json.invite_link
  }
  const dup = await admin.post('/admin/v1/tenants', { name: 'dup', slug: A.slug, owner_email: 'x@x.com', monthly_limit_usd: 1, enabled_models: [] })
  assert.equal(dup.status, 400)
})

test('owners aceptan invitación, configuran TOTP y ven su portal', async () => {
  for (const T of [A, B]) {
    const base = T === A ? pa() : pb()
    const tok = await acceptInvite(T.br, base, T.invite, 'ClaveSegura123')
    // la invitación es de un solo uso
    const again = await new Browser().post(`${base}/v1/auth/accept`, { token: tok, password: 'OtraClave123' })
    assert.equal(again.status, 404)
    const ov = await T.br.get(`${base}/v1/overview`)
    assert.equal(ov.status, 200, ov.text)
    T.agents = ov.json.agents
    T.key = ov.json.agents[0].widget_key
  }
  assert.equal(A.agents.length, 4, 'A importó los 4 agentes de Prakticall')
  assert.equal(B.agents.length, 1)
  for (const T of [A, B]) {
    const r = await T.br.put(`${T === A ? pa() : pb()}/v1/security`, { allowed_origins: [`https://${T.slug}.example`] })
    assert.equal(r.status, 200, r.text)
  }
})

test('widget: solo funciona en los dominios permitidos del cliente', async () => {
  const ok = await widgetChat(A.key, `https://${A.slug}.example`, 'Hola, ¿qué venden?')
  assert.equal(ok.status, 200)
  assert.match(ok.text, /Respuesta simulada/)
  A.conv = ok.conv
  A.token = ok.token
  const wrong = await widgetChat(A.key, `https://${B.slug}.example`, 'hola')
  assert.equal(wrong.status, 403)
  // el iframe declara frame-ancestors con la lista del cliente
  const frame = await fetch(`${BASE}/w/frame?key=${A.key}`)
  assert.match(frame.headers.get('content-security-policy'), new RegExp(`frame-ancestors https://${A.slug}\\.example`))
  assert.doesNotMatch(frame.headers.get('content-security-policy'), new RegExp(B.slug))
  // la API de sesión no acepta llamadas de otros orígenes (solo el iframe propio)
  const cross = await fetch(`${BASE}/v1/session`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: `https://${A.slug}.example` }, body: JSON.stringify({ key: A.key, origin: `https://${A.slug}.example` }) })
  assert.equal(cross.status, 403)
  const b = await widgetChat(B.key, `https://${B.slug}.example`, 'Hola B')
  assert.equal(b.status, 200)
  B.conv = b.conv
  B.token = b.token
})

test('finalizar conversación: se cierra, se califica y la siguiente es nueva', async () => {
  const c = await widgetChat(A.key, `https://${A.slug}.example`, 'quiero terminar')
  const end = await fetch(`${BASE}/v1/end`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: BASE, Authorization: `Bearer ${c.token}` }, body: JSON.stringify({ conversation_id: c.conv }) })
  assert.equal(end.status, 200)
  const rate = await fetch(`${BASE}/v1/end`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: BASE, Authorization: `Bearer ${c.token}` }, body: JSON.stringify({ conversation_id: c.conv, rating: 5 }) })
  assert.equal(rate.status, 200)
  const h = await (await fetch(`${BASE}/v1/conversation?id=${c.conv}`, { headers: { Authorization: `Bearer ${c.token}` } })).json()
  assert.equal(h.ended, true)
  assert.equal(h.rating, 5)
  // escribir en una conversación finalizada abre otra
  const r = await fetch(`${BASE}/v1/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: BASE, Authorization: `Bearer ${c.token}` }, body: JSON.stringify({ message: 'otra cosa', conversation_id: c.conv }) })
  const meta = (await r.text()).split('\n\n').map((l) => l.startsWith('data:') && JSON.parse(l.slice(5))).find((e) => e && e.type === 'meta')
  assert.notEqual(meta.conversation_id, c.conv)
  // el portal la muestra como finalizada y con calificación
  const list = await A.br.get(`${pa()}/v1/conversations?status=ended`)
  const row = list.json.items.find((x) => x.id === c.conv)
  assert.ok(row && row.ended_at && row.rating === 5)
  assert.ok((await A.br.get(`${pa()}/v1/conversations?status=open`)).json.items.every((x) => x.id !== c.conv))
  // B no puede cerrar conversaciones de A
  const other = await fetch(`${BASE}/v1/end`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: BASE, Authorization: `Bearer ${B.token}` }, body: JSON.stringify({ conversation_id: A.conv }) })
  assert.equal(other.status, 404)
})

test('herramienta finalizar: el agente cierra el chat y la marca no llega al visitante', async () => {
  const agent = A.agents[0].id
  // apagada: aunque el visitante se despida, no se cierra
  let c = await widgetChat(A.key, `https://${A.slug}.example`, 'adiós')
  let h = await (await fetch(`${BASE}/v1/conversation?id=${c.conv}`, { headers: { Authorization: `Bearer ${c.token}` } })).json()
  assert.equal(h.ended, false)
  // encendida
  assert.equal((await A.br.put(`${pa()}/v1/agents/${agent}`, { auto_end: true, end_when: 'cuando tengas nombre y teléfono' })).status, 200)
  const cfg = (await A.br.get(`${pa()}/v1/agents/${agent}`)).json
  assert.equal(cfg.auto_end, true)
  assert.equal(cfg.end_when, 'cuando tengas nombre y teléfono')
  const r = await fetch(`${BASE}/v1/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: BASE, Authorization: `Bearer ${c.token}` }, body: JSON.stringify({ message: 'gracias, adiós' }) })
  const evs = (await r.text()).split('\n\n').filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5)))
  const conv = evs.find((e) => e.type === 'meta').conversation_id
  const shown = evs.filter((e) => e.type === 'delta').map((e) => e.text).join('')
  assert.ok(!/finaliz|\[/i.test(shown), `se filtró la marca: ${shown}`)
  assert.equal(evs.find((e) => e.type === 'done').ended, true)
  h = await (await fetch(`${BASE}/v1/conversation?id=${conv}`, { headers: { Authorization: `Bearer ${c.token}` } })).json()
  assert.equal(h.ended, true)
  assert.ok(h.messages.every((m) => !m.content.includes('[')))
  const d = await A.br.get(`${pa()}/v1/conversations/${conv}`)
  assert.equal(d.json.conversation.ended_by, 'agent')
  // un mensaje normal no cierra
  c = await widgetChat(A.key, `https://${A.slug}.example`, 'hola')
  h = await (await fetch(`${BASE}/v1/conversation?id=${c.conv}`, { headers: { Authorization: `Bearer ${c.token}` } })).json()
  assert.equal(h.ended, false)
  await A.br.put(`${pa()}/v1/agents/${agent}`, { auto_end: false })
})

test('aislamiento: un cliente no puede ver ni tocar datos de otro', async () => {
  // portal: recursos de B pedidos con la sesión de A
  const bAgent = B.agents[0].id
  assert.equal((await A.br.get(`${pa()}/v1/agents/${bAgent}`)).status, 404)
  assert.equal((await A.br.put(`${pa()}/v1/agents/${bAgent}`, { name: 'hack' })).status, 404)
  assert.equal((await A.br.get(`${pa()}/v1/conversations/${B.conv}`)).status, 404)
  assert.equal((await A.br.del(`${pa()}/v1/conversations/${B.conv}`)).status, 404)
  assert.equal((await A.br.get(`${pa()}/v1/kb?agent=${bAgent}`)).status, 404)
  assert.equal((await A.br.get(`${pa()}/v1/widget?agent=${bAgent}`)).status, 404)
  const bw = await B.br.get(`${pb()}/v1/widget?agent=${bAgent}`)
  assert.equal((await A.br.put(`${pa()}/v1/widget/${bw.json.id}`, { primary: '#000000' })).status, 404)
  // la lista de conversaciones de A no incluye las de B
  const list = await A.br.get(`${pa()}/v1/conversations`)
  assert.ok(list.json.items.every((c) => c.id !== B.conv))
  assert.ok(list.json.items.some((c) => c.id === A.conv))
  // la sesión de A no sirve en el portal de B (ni copiando la cookie con el nombre de B)
  assert.equal((await A.br.get(`${pb()}/v1/overview`)).status, 401)
  const forged = new Browser()
  forged.cookies[`__Host-zt_p_${B.slug}`] = A.br.cookies[`__Host-zt_p_${A.slug}`]
  assert.equal((await forged.get(`${pb()}/v1/overview`)).status, 401)
  // el token del widget de A no lee la conversación de B
  const r = await fetch(`${BASE}/v1/conversation?id=${B.conv}`, { headers: { Authorization: `Bearer ${A.token}` } })
  assert.deepEqual((await r.json()).messages, [])
  // ni puede escribir en ella: el chat abre una conversación nueva de A
  const s = await fetch(`${BASE}/v1/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: BASE, Authorization: `Bearer ${A.token}` }, body: JSON.stringify({ message: 'intruso', conversation_id: B.conv }) })
  const t = await s.text()
  assert.doesNotMatch(t, new RegExp(B.conv))
  const bMsgs = await B.br.get(`${pb()}/v1/conversations/${B.conv}`)
  assert.ok(bMsgs.json.messages.every((m) => m.content !== 'intruso'))
  // un token alterado no sirve
  const forgedTok = A.token.slice(0, -3) + 'abc'
  const f = await fetch(`${BASE}/v1/conversation?id=${A.conv}`, { headers: { Authorization: `Bearer ${forgedTok}` } })
  assert.equal(f.status, 401)
})

test('base de conocimiento: el RAG de un cliente nunca responde a otro', async () => {
  const aAgent = A.agents.find((a) => a.widget_key === A.key).id
  const add = await A.br.post(`${pa()}/v1/kb/text`, { agent_id: aAgent, name: 'Horarios secretos', text: 'El horario de la sucursal Zafiro es de 9 a 18 horas. Contraseña wifi zafiro-777.' })
  assert.equal(add.status, 200, add.text)
  assert.equal(add.json.source.status, 'ready')
  const a = await widgetChat(A.key, `https://${A.slug}.example`, '¿Cuál es el horario de la sucursal Zafiro?')
  assert.match(a.text, /usé la base de conocimiento: Horarios secretos/)
  const b = await widgetChat(B.key, `https://${B.slug}.example`, '¿Cuál es el horario de la sucursal Zafiro?')
  assert.doesNotMatch(b.text, /usé la base de conocimiento|Horarios secretos/)
  // B no puede borrar la fuente de A
  assert.equal((await B.br.del(`${pb()}/v1/kb/${add.json.id}`)).status, 404)
})

let mock
test('BYOK: la API key se guarda cifrada, nunca se devuelve y se cobra solo el fee', async () => {
  // proveedor compatible con OpenAI simulado
  mock = createServer((req, res) => {
    if (req.url.endsWith('/models')) {
      res.writeHead(req.headers.authorization === `Bearer ${SECRET_KEY}` ? 200 : 401, { 'Content-Type': 'application/json' })
      return res.end('{"data":[]}')
    }
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Hola desde el proveedor ' } }] })}\n\n`)
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'compatible.' } }] })}\n\n`)
    res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 1000, completion_tokens: 50 } })}\n\n`)
    res.end('data: [DONE]\n\n')
  })
  await new Promise((ok) => mock.listen(9911, '127.0.0.1', ok))
  const save = await B.br.put(`${pb()}/v1/keys/openai-compatible`, { api_key: SECRET_KEY, base_url: 'http://127.0.0.1:9911/v1', model_name: 'llama-prueba' })
  assert.equal(save.status, 200, save.text)
  const t = await B.br.post(`${pb()}/v1/keys/${save.json.id}/test`)
  assert.equal(t.json.ok, true, t.text)
  const models = await B.br.get(`${pb()}/v1/models`)
  assert.ok(!models.text.includes(SECRET_KEY) && !models.text.includes('SUPERSECRETA'), 'la llave nunca aparece en respuestas')
  assert.equal(models.json.keys[0].last4, 'abcd')
  assert.equal((await A.br.post(`${pa()}/v1/keys/${save.json.id}/test`)).status, 404, 'A no puede usar la llave de B')
  // La Guía Zentekia (el asistente con el que nace la cuenta) está bloqueada: se usa uno propio del cliente
  assert.equal((await B.br.put(`${pb()}/v1/agents/${B.agents[0].id}/model`, { model_id: 'openai-compatible' })).json.error.code, 'guide_locked')
  const made = await B.br.post(`${pb()}/v1/agents`, { name: 'Asistente con llave propia' })
  assert.equal(made.status, 200, made.text)
  const mine = (await B.br.get(`${pb()}/v1/overview`)).json.agents.find((a) => a.name === 'Asistente con llave propia')
  const use = await B.br.put(`${pb()}/v1/agents/${mine.id}/model`, { model_id: 'openai-compatible' })
  assert.equal(use.status, 200, use.text)
  const c = await widgetChat(mine.widget_key, `https://${B.slug}.example`, 'hola')
  assert.equal(c.text, 'Hola desde el proveedor compatible.')
  const usage = await B.br.get(`${pb()}/v1/usage`)
  const row = usage.json.by_model.find((x) => x.model_id === 'openai-compatible')
  assert.equal(row.model_type, 'byok')
  assert.equal(row.tin, 1000)
  // fee de ejemplo: $0.20 / $0.40 por 1M → 1000×0.2 + 50×0.4 = 220 micro-USD
  assert.equal(row.cost, 220)
  // una llave mala: el visitante ve un mensaje genérico y el owner recibe alerta
  await B.br.put(`${pb()}/v1/keys/openai-compatible`, { api_key: 'sk-mala-0000000000', base_url: 'http://127.0.0.1:9911/v1', model_name: 'x' })
  const keys = await B.br.get(`${pb()}/v1/models`)
  await B.br.put(`${pb()}/v1/agents/${mine.id}/model`, { model_id: 'openai-compatible' })
  mock.removeAllListeners('request')
  mock.on('request', (req, res) => {
    res.writeHead(401, { 'Content-Type': 'application/json' })
    res.end('{"error":{"message":"Incorrect API key provided: sk-mala"}}')
  })
  const bad = await widgetChat(mine.widget_key, `https://${B.slug}.example`, 'hola')
  assert.ok(bad.events.some((e) => e.type === 'error'))
  assert.doesNotMatch(JSON.stringify(bad.events), /Incorrect API key|sk-mala/)
  const ov = await B.br.get(`${pb()}/v1/overview`)
  assert.ok(ov.json.alerts.some((a) => a.kind === 'provider_auth'), 'alerta para el owner')
  assert.ok(keys.json.keys.length === 1)
  mock.close()
})

test('roles: un editor no ve API keys, consumo ni equipo', async () => {
  const inv = await A.br.post(`${pa()}/v1/team/invite`, { email: `editor@${A.slug}.com`, role: 'editor' })
  assert.equal(inv.status, 200, inv.text)
  const ed = new Browser()
  await acceptInvite(ed, pa(), inv.json.link, 'ClaveEditor123')
  const me = await ed.get(`${pa()}/v1/auth/me`)
  assert.equal(me.json.state, 'ok', 'el editor no está obligado a TOTP')
  for (const p of ['models', 'usage', 'team', 'security']) assert.equal((await ed.get(`${pa()}/v1/${p}`)).status, 403, p)
  assert.equal((await ed.put(`${pa()}/v1/keys/openai`, { api_key: 'sk-12345678' })).status, 403)
  assert.equal((await ed.get(`${pa()}/v1/kb?agent=${A.agents[0].id}`)).status, 200)
})

test('límite mensual: al 100 % se bloquea y se avisa', async () => {
  await admin.put(`/admin/v1/tenants/${A.id}`, { monthly_limit_usd: 0.000001 })
  await widgetChat(A.key, `https://${A.slug}.example`, 'uno')
  const blocked = await widgetChat(A.key, `https://${A.slug}.example`, 'dos')
  assert.match(blocked.text, /no puedo responder/)
  const ov = await A.br.get(`${pa()}/v1/overview`)
  assert.ok(ov.json.alerts.some((a) => a.kind === 'limit_100'))
  await admin.put(`/admin/v1/tenants/${A.id}`, { monthly_limit_usd: 50 })
})

test('suspensión e impersonación de solo lectura', async () => {
  await admin.post(`/admin/v1/tenants/${B.id}/suspend`, { message: 'Volvemos pronto' })
  const cfg = await (await fetch(`${BASE}/v1/widget/config?key=${B.key}`)).json()
  assert.equal(cfg.suspended, true)
  await admin.post(`/admin/v1/tenants/${B.id}/reactivate`)
  const imp = await admin.post(`/admin/v1/tenants/${A.id}/impersonate`)
  const support = new Browser()
  const go = await support.get(new URL(imp.json.url).pathname + new URL(imp.json.url).search)
  assert.equal(go.status, 302)
  const me = await support.get(`${pa()}/v1/auth/me`)
  assert.equal(me.json.read_only, true)
  support.csrf = me.json.csrf
  assert.equal((await support.get(`${pa()}/v1/usage`)).status, 200)
  assert.equal((await support.put(`${pa()}/v1/agents/${A.agents[0].id}`, { name: 'cambio' })).status, 403)
  // el token de impersonación es de un solo uso
  assert.equal((await new Browser().get(new URL(imp.json.url).pathname + new URL(imp.json.url).search)).status, 403)
  // y no sirve para otro cliente
  const imp2 = await admin.post(`/admin/v1/tenants/${A.id}/impersonate`)
  const u = new URL(imp2.json.url)
  assert.equal((await new Browser().get(`${pb()}/entrar${u.search}`)).status, 403)
})

test('cierre de periodo, estado de cuenta y auditoría', async () => {
  const period = new Date().toISOString().slice(0, 7)
  const close = await admin.post('/admin/v1/statements/close', { period })
  assert.equal(close.status, 200, close.text)
  const rep = await admin.get(`/admin/v1/usage?period=${period}`)
  const stB = rep.json.statements.find((s) => s.tenant_id === B.id)
  assert.ok(stB.total_micro >= 220)
  assert.equal((await B.br.get(`${pb()}/v1/statements/${period}`)).status, 404, 'borrador: el cliente aún no lo ve')
  await admin.post(`/admin/v1/statements/${stB.id}/issue`)
  const st = await B.br.get(`${pb()}/v1/statements/${period}`)
  assert.equal(st.status, 200)
  assert.equal(st.json.statement.total_micro, stB.total_micro)
  assert.equal((await A.br.get(`${pa()}/v1/statements/${period}`)).json?.statement?.tenant_id ?? A.id, A.id)
  await admin.post(`/admin/v1/statements/${stB.id}/paid`)
  const csv = await admin.get(`/admin/v1/usage.csv?period=${period}`)
  // Lo cobrado, el costo y la ganancia van en columnas separadas; el cliente B trae su consumo de llave propia
  const [head, ...lines] = csv.text.replace(/^\uFEFF/, '').trim().split(/\r?\n/).map((l) => l.split(','))
  for (const k of ['cobrado_usd', 'costo_real_usd', 'ganancia_usd']) assert.ok(head.includes(k), k)
  const byok = lines.find((l) => l[head.indexOf('slug')] === B.slug && l[head.indexOf('tipo')] === 'byok')
  assert.equal(byok[head.indexOf('cobrado_usd')], (220 / 1e6).toFixed(4))
  // El estado de cuenta que descarga el cliente sí lleva el importe, y su total es el del cierre
  const mineCsv = (await B.br.get(`${pb()}/v1/statements/${period}?format=csv`)).text
  assert.match(mineCsv, /importe_usd/)
  assert.ok(mineCsv.trim().split(/\r?\n/).at(-1).endsWith((stB.total_micro / 1e6).toFixed(2)), mineCsv)
  const audit = await admin.get('/admin/v1/audit?action=statement')
  assert.ok(audit.json.items.some((a) => a.action === 'statement.marked_paid'))
  const all = await admin.get('/admin/v1/audit')
  assert.ok(!all.text.includes(SECRET_KEY), 'la auditoría no guarda llaves')
})

test('prospectos: al cerrar se resume, se detecta el prospecto y sus datos; filtros y seguimiento', async () => {
  const agent = A.agents[0].id
  // reglas por asistente
  assert.equal((await A.br.put(`${pa()}/v1/agents/${agent}`, { lead_criteria: 'Quien pide cotización', lead_fields: ['name', 'phone'], lead_alerts: 'off' })).status, 200)
  const cfg = (await A.br.get(`${pa()}/v1/agents/${agent}`)).json
  assert.deepEqual(cfg.lead_fields, ['name', 'phone'])
  assert.equal(cfg.lead_alerts, 'off')
  // un visitante con interés que deja sus datos
  const c = await widgetChat(A.key, `https://${A.slug}.example`, 'Hola, me llamo Laura Pérez y quiero una cotización para contratar hoy. Mi cel es 55 1234 5678 y mi correo laura@acme.mx')
  const end = await fetch(`${BASE}/v1/end`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: BASE, Authorization: `Bearer ${c.token}` }, body: JSON.stringify({ conversation_id: c.conv }) })
  assert.equal(end.status, 200)
  let conv
  for (let i = 0; i < 20; i++) {
    conv = (await A.br.get(`${pa()}/v1/conversations/${c.conv}`)).json.conversation
    if (conv.analyzed_at) break
    await new Promise((r) => setTimeout(r, 250))
  }
  assert.ok(conv.analyzed_at, 'se analizó al cerrar')
  assert.ok(conv.summary)
  assert.ok(['hot', 'warm'].includes(conv.lead_status), conv.lead_status)
  assert.equal(conv.contact_phone, '5512345678')
  assert.equal(conv.contact_email, 'laura@acme.mx')
  assert.equal(conv.contact_name, 'Laura Pérez')
  assert.equal(conv.lead_stage, 'new')
  // filtros
  const pros = await A.br.get(`${pa()}/v1/conversations?lead=prospect&contact=phone`)
  assert.ok(pros.json.items.some((x) => x.id === c.conv))
  assert.ok(pros.json.items.every((x) => ['hot', 'warm', 'cold'].includes(x.lead_status) && x.contact_phone))
  assert.ok((await A.br.get(`${pa()}/v1/conversations?q=laura@acme`)).json.items.some((x) => x.id === c.conv))
  const st = (await A.br.get(`${pa()}/v1/conversations/stats`)).json
  assert.ok(st.prospects >= 1 && st.with_contact >= 1 && st.to_contact >= 1)
  // seguimiento y corrección de datos
  const up = await A.br.put(`${pa()}/v1/conversations/${c.conv}/lead`, { lead_stage: 'contacted', contact_company: 'Acme' })
  assert.equal(up.status, 200, up.text)
  assert.equal(up.json.conversation.lead_stage, 'contacted')
  assert.equal(up.json.conversation.contact_company, 'Acme')
  assert.equal((await A.br.put(`${pa()}/v1/conversations/${c.conv}/lead`, { contact_phone: '12' })).status, 400)
  assert.ok((await A.br.get(`${pa()}/v1/conversations?stage=contacted`)).json.items.some((x) => x.id === c.conv))
  assert.ok((await A.br.get(`${pa()}/v1/conversations?stage=new`)).json.items.every((x) => x.id !== c.conv))
  // volver a analizar a mano conserva el seguimiento
  const re = await A.br.post(`${pa()}/v1/conversations/${c.conv}/analyze`)
  assert.equal(re.status, 200, re.text)
  assert.equal(re.json.conversation.lead_stage, 'contacted')
  // CSV de prospectos
  const csv = await A.br.get(`${pa()}/v1/leads/export.csv`)
  assert.equal(csv.status, 200)
  assert.match(csv.text, /laura@acme\.mx/)
  // un saludo sin interés no es prospecto
  const h = await widgetChat(A.key, `https://${A.slug}.example`, 'hola buenas')
  const pend = await A.br.post(`${pa()}/v1/conversations/analyze-pending`)
  assert.equal(pend.status, 200, pend.text)
  const hc = (await A.br.get(`${pa()}/v1/conversations/${h.conv}`)).json.conversation
  assert.equal(hc.lead_status, 'none')
  // aislamiento: B no ve ni toca el prospecto de A
  assert.equal((await B.br.put(`${pb()}/v1/conversations/${c.conv}/lead`, { lead_stage: 'won' })).status, 404)
  assert.equal((await B.br.post(`${pb()}/v1/conversations/${c.conv}/analyze`)).status, 404)
  assert.ok(!(await B.br.get(`${pb()}/v1/leads/export.csv`)).text.includes('laura@acme.mx'))
  // el asistente pide los datos marcados (va en las instrucciones)
  await A.br.put(`${pa()}/v1/agents/${agent}`, { lead_fields: [], lead_alerts: 'hot', lead_criteria: '' })
})

/* ---------- bandeja omnicanal (fase 1): IA ⇄ persona en el web chat ---------- */

// Cada visitante simulado con su propia IP (el widget limita 40 solicitudes por minuto por IP)
let ipN = 0
const vIp = () => `10.77.${Math.floor(++ipN / 250)}.${ipN % 250}`
const ipOf = new Map()

/** Primer mensaje de un visitante nuevo (igual que widgetChat, con IP propia) */
async function visitorChat(key, origin, message) {
  const ip = vIp()
  const s = await fetch(`${BASE}/v1/session`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: BASE, 'CF-Connecting-IP': ip }, body: JSON.stringify({ key, origin }) })
  const sj = await s.json()
  if (!s.ok) return { status: s.status, error: sj, events: [], text: '' }
  ipOf.set(sj.token, ip)
  const r = await chatOn(sj.token, null, message)
  return { ...r, token: sj.token }
}
const history = async (token, conv) => (await fetch(`${BASE}/v1/conversation?id=${conv}`, { headers: { Authorization: `Bearer ${token}`, 'CF-Connecting-IP': ipOf.get(token) || vIp() } })).json()

/** Un mensaje más del visitante en la misma conversación (mismo token) */
async function chatOn(token, conversation_id, message) {
  const r = await fetch(`${BASE}/v1/chat`, { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: BASE, Authorization: `Bearer ${token}`, 'CF-Connecting-IP': ipOf.get(token) || vIp() }, body: JSON.stringify({ message, conversation_id }) })
  const events = (await r.text()).split('\n\n').filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5)))
  return { status: r.status, events, text: events.filter((e) => e.type === 'delta').map((e) => e.text).join(''), done: events.find((e) => e.type === 'done'), conv: events.find((e) => e.type === 'meta')?.conversation_id }
}

/** WebSocket del visitante: junta los eventos que llegan */
function visitorSocket(token, conv) {
  const ws = new WebSocket(`${BASE.replace(/^http/, 'ws')}/v1/live?c=${conv}&t=${encodeURIComponent(token)}`, { headers: { Origin: BASE, 'CF-Connecting-IP': vIp() } })
  const events = []
  const opened = new Promise((ok, bad) => {
    ws.onopen = ok
    ws.onerror = bad
  })
  ws.onmessage = (e) => e.data !== 'pong' && events.push(JSON.parse(e.data))
  const waitFor = async (pred, ms = 5000) => {
    const t0 = Date.now()
    while (Date.now() - t0 < ms) {
      const hit = events.find(pred)
      if (hit) return hit
      await new Promise((r) => setTimeout(r, 50))
    }
    return null
  }
  return { ws, events, opened, waitFor }
}

const IB = { ag1: new Browser(), ag2: new Browser(), sup: new Browser() }

test('bandeja: escala, la IA deja de responder, una sola persona toma y el visitante recibe en vivo', async () => {
  const agent = A.agents[1]
  const key = agent.widget_key
  // con la bandeja apagada, «hablar con una persona» no cambia nada (comportamiento anterior)
  const before = await visitorChat(key, `https://${A.slug}.example`, 'Hola, ¿me ayudas?')
  const off = await chatOn(before.token, before.conv, 'quiero hablar con una persona')
  assert.match(off.text, /Respuesta simulada/)

  // sin el producto Contact Center no hay bandeja ni agentes humanos
  assert.equal((await A.br.put(`${pa()}/v1/agents/${agent.id}`, { tools: { handoff: { enabled: true, mode: 'inbox' } } })).status, 400)
  assert.equal((await A.br.post(`${pa()}/v1/team/invite`, { email: `x@${A.slug}.com`, role: 'agent' })).json.error.code, 'no_product')
  assert.equal((await A.br.get(`${pa()}/v1/inbox/bootstrap`)).status, 403)
  // Zentekia le activa el Contact Center con 3 licencias (y a B con 1)
  A.cc = await addCc(A.id, { name: `cca-${run}`, seats: 3 })
  B.cc = await addCc(B.id, { name: `ccb-${run}`, seats: 1 })

  // el owner activa la bandeja en «Pasar a una persona» (sin agentes: se queda en la cola)
  const on = await A.br.put(`${pa()}/v1/agents/${agent.id}`, { tools: { handoff: { enabled: true, mode: 'inbox', no_agents: 'wait', max_wait_min: 0 } } })
  assert.equal(on.status, 200, on.text)
  // una cola que no es del cliente no se acepta
  assert.equal((await A.br.put(`${pa()}/v1/agents/${agent.id}`, { tools: { handoff: { enabled: true, mode: 'inbox', queue_id: 'no-existe' } } })).status, 400)

  // dos agentes y un supervisor (roles nuevos)
  for (const [k, role] of [['ag1', 'agent'], ['ag2', 'agent'], ['sup', 'supervisor']]) {
    const inv = await A.br.post(`${pa()}/v1/team/invite`, { email: `${k}@${A.slug}.com`, role })
    assert.equal(inv.status, 200, inv.text)
    // la invitación de agentes y supervisores abre el Contact Center
    assert.match(inv.json.link, /\/cc\/#\/invitacion\//)
    await acceptInvite(IB[k], pa(), inv.json.link, `Clave${k}12345`)
  }
  // las 3 licencias están ocupadas: no se puede invitar a otro agente ni convertir a alguien en supervisor
  const full = await A.br.post(`${pa()}/v1/team/invite`, { email: `ag4@${A.slug}.com`, role: 'agent' })
  assert.equal(full.status, 400)
  assert.equal(full.json.error.code, 'no_seats')
  const team = await A.br.get(`${pa()}/v1/team`)
  assert.deepEqual(team.json.seats, { enabled: true, total: 3, used: 3 })
  // Zentekia no puede bajar las licencias por debajo de las que ya se usan
  assert.equal((await admin.put(`/admin/v1/tenants/${A.id}/contact-centers/${A.cc.id}`, { seats: 2 })).status, 400)
  // un agente no entra a la configuración de asistentes ni al equipo
  assert.ok([403, 404].includes((await IB.ag1.get(`${pa()}/v1/agents/${agent.id}`)).status))
  assert.equal((await IB.ag1.get(`${pa()}/v1/team`)).status, 403)
  // los asesores son del Contact Center: el portal de agentes virtuales no es suyo
  assert.equal((await IB.ag1.get(`${pa()}/v1/overview`)).json.error.code, 'cc_only')
  const boot = await IB.ag1.get(`${pa()}/v1/inbox/bootstrap`)
  assert.equal(boot.status, 200, boot.text)
  assert.equal(boot.json.ready, true)
  assert.equal(boot.json.me.role, 'agent')

  // el visitante pide una persona: escala sin pasar por la IA
  const c = await visitorChat(key, `https://${A.slug}.example`, 'Hola, tengo un problema con mi pedido')
  assert.match(c.text, /Respuesta simulada/, JSON.stringify(c.events))
  const esc = await chatOn(c.token, c.conv, 'Quiero hablar con una persona, por favor')
  assert.equal(esc.text, '', 'la IA no debe responder al escalar')
  assert.equal(esc.done.status, 'waiting_human')
  // mientras espera, la IA no contesta
  const waiting = await chatOn(c.token, c.conv, '¿hay alguien?')
  assert.equal(waiting.text, '')
  assert.equal(waiting.done.handled, true)

  // aparece sin asignar en la bandeja de los agentes
  const un = await IB.ag1.get(`${pa()}/v1/inbox/conversations?view=unassigned`)
  assert.ok(un.json.items.some((x) => x.id === c.conv), un.text)
  assert.ok(un.json.counts.unassigned >= 1)

  // el visitante abre su canal en tiempo real
  const vs = visitorSocket(c.token, c.conv)
  await vs.opened

  // dos agentes toman a la vez: solo uno gana
  const [t1, t2] = await Promise.all([IB.ag1.post(`${pa()}/v1/inbox/conversations/${c.conv}/take`), IB.ag2.post(`${pa()}/v1/inbox/conversations/${c.conv}/take`)])
  assert.deepEqual([t1.status, t2.status].sort(), [200, 409], `${t1.text} ${t2.text}`)
  const [win, lose] = t1.status === 200 ? [IB.ag1, IB.ag2] : [IB.ag2, IB.ag1]
  assert.ok(await vs.waitFor((e) => e.type === 'status' && e.status === 'human_active'), 'el visitante se entera de que lo atiende una persona')

  // solo quien la tiene responde; cualquiera del equipo deja notas internas
  assert.equal((await lose.post(`${pa()}/v1/inbox/conversations/${c.conv}/messages`, { type: 'text', text: 'yo también' })).status, 409)
  const reply = await win.post(`${pa()}/v1/inbox/conversations/${c.conv}/messages`, { type: 'text', text: 'Hola, soy de soporte. ¿Cuál es tu número de pedido?' })
  assert.equal(reply.status, 200, reply.text)
  assert.equal((await lose.post(`${pa()}/v1/inbox/conversations/${c.conv}/messages`, { type: 'note', text: 'NOTA-SECRETA cliente frecuente' })).status, 200)
  const live = await vs.waitFor((e) => e.type === 'message' && e.message.sender === 'human')
  assert.ok(live, `no llegó en vivo: ${JSON.stringify(vs.events)}`)
  assert.match(live.message.content, /soy de soporte/)
  assert.ok(!vs.events.some((e) => JSON.stringify(e).includes('NOTA-SECRETA')), 'una nota interna llegó al visitante')
  vs.ws.close()

  // el visitante escribe: le llega a la persona, la IA sigue callada
  const v2 = await chatOn(c.token, c.conv, 'Es el pedido 12345')
  assert.equal(v2.text, '')
  assert.equal(v2.done.status, 'human_active')

  // historial del visitante: respuesta de la persona y avisos, nunca notas ni eventos internos
  const h = await history(c.token, c.conv)
  assert.equal(h.status, 'human_active')
  assert.ok(h.messages.some((m) => m.sender === 'human' && m.author && /soporte/.test(m.content)))
  assert.ok(h.messages.some((m) => m.role === 'system' && m.kind === 'notice'))
  assert.ok(h.messages.every((m) => !m.content.includes('NOTA-SECRETA') && m.kind !== 'event'))

  // la bandeja guarda tiempos, notas, eventos y el motivo
  const d = await win.get(`${pa()}/v1/inbox/conversations/${c.conv}`)
  assert.equal(d.status, 200, d.text)
  assert.equal(d.json.can_reply, true)
  const cv = d.json.conversation
  assert.equal(cv.escalation_reason, 'keyword')
  assert.ok(cv.escalated_at && cv.assigned_at && cv.first_human_response_at, 'faltan tiempos de escalamiento, asignación o primera respuesta')
  assert.ok(d.json.messages.some((m) => m.kind === 'note' && m.content.includes('NOTA-SECRETA')))
  assert.ok(d.json.messages.some((m) => m.kind === 'event'))
  assert.ok(d.json.messages.some((m) => m.role === 'user' && m.content === 'Es el pedido 12345'))

  // devolver a la IA: vuelve a responder el modelo
  assert.equal((await lose.post(`${pa()}/v1/inbox/conversations/${c.conv}/handback`)).status, 403, 'solo quien atiende (o un supervisor) devuelve')
  assert.equal((await win.post(`${pa()}/v1/inbox/conversations/${c.conv}/handback`)).status, 200)
  const back = await chatOn(c.token, c.conv, 'gracias, ya quedó')
  assert.match(back.text, /Respuesta simulada/)
  // el historial que ve la IA incluye lo que dijo la persona, no las notas
  assert.equal(back.done.status, 'ai_active')

  // herramienta del agente IA ([HUMANO]): con un agente en línea se asigna sola y la marca no llega al visitante
  assert.equal((await IB.ag1.put(`${pa()}/v1/inbox/presence`, { status: 'online' })).status, 200)
  const tool = await chatOn(c.token, c.conv, 'mejor que me atienda una persona')
  assert.ok(!/\[|humano\]/i.test(tool.text), `se filtró la marca: ${tool.text}`)
  assert.equal(tool.done.status, 'human_active')
  const d2 = (await IB.ag1.get(`${pa()}/v1/inbox/conversations/${c.conv}`)).json.conversation
  assert.equal(d2.assignee_user_id, boot.json.me.id)
  assert.equal(d2.escalation_reason, 'ai_tool')

  // el supervisor ve todas y reasigna; luego se cierra y el visitante lo ve cerrado
  const all = await IB.sup.get(`${pa()}/v1/inbox/conversations?view=all`)
  assert.ok(all.json.items.some((x) => x.id === c.conv))
  const ag2id = (await IB.ag2.get(`${pa()}/v1/inbox/bootstrap`)).json.me.id
  assert.equal((await IB.ag1.post(`${pa()}/v1/inbox/conversations/${c.conv}/assign`, { user_id: ag2id })).status, 403, 'un agente no reasigna')
  assert.equal((await IB.sup.post(`${pa()}/v1/inbox/conversations/${c.conv}/assign`, { user_id: ag2id })).status, 200)
  assert.equal((await IB.ag2.post(`${pa()}/v1/inbox/conversations/${c.conv}/close`)).status, 200)
  assert.equal((await history(c.token, c.conv)).ended, true)
  assert.equal((await IB.ag2.post(`${pa()}/v1/inbox/conversations/${c.conv}/close`)).status, 409)
  const m = await IB.sup.get(`${pa()}/v1/inbox/metrics?days=1`)
  assert.equal(m.status, 200, m.text)
  assert.ok(m.json.escalated >= 1 && m.json.avg_first_response_ms != null)
  await IB.ag1.put(`${pa()}/v1/inbox/presence`, { status: 'offline' })
  A.inboxConv = c.conv
})

test('bandeja: aislamiento entre clientes y colas', async () => {
  // B no ve ni toca la bandeja de A
  assert.equal((await B.br.get(`${pb()}/v1/inbox/conversations/${A.inboxConv}`)).status, 404)
  assert.equal((await B.br.post(`${pb()}/v1/inbox/conversations/${A.inboxConv}/take`)).status, 404)
  assert.equal((await B.br.post(`${pb()}/v1/inbox/conversations/${A.inboxConv}/messages`, { type: 'note', text: 'intruso' })).status, 404)
  for (const v of ['mine', 'unassigned', 'waiting', 'ai', 'all', 'closed']) {
    const l = await B.br.get(`${pb()}/v1/inbox/conversations?view=${v}`)
    assert.equal(l.status, 200, l.text)
    assert.ok(l.json.items.every((x) => x.id !== A.inboxConv), `B ve una conversación de A en ${v}`)
  }
  // la sesión de un agente de A no sirve en el portal de B
  assert.equal((await IB.ag1.get(`${pb()}/v1/inbox/bootstrap`)).status, 401)
  // el WebSocket de la bandeja exige el mismo origen y sesión
  const noOrigin = await IB.ag1.get(`${pa()}/v1/inbox/ws`, { Origin: 'https://evil.example' })
  assert.equal(noOrigin.status, 403)
  // el token del widget de B no abre el canal en vivo de una conversación de A
  const ws = new WebSocket(`${BASE.replace(/^http/, 'ws')}/v1/live?c=${A.inboxConv}&t=${encodeURIComponent(B.token)}`, { headers: { Origin: BASE, 'CF-Connecting-IP': vIp() } })
  const res = await new Promise((ok) => {
    ws.onopen = () => ok('open')
    ws.onerror = () => ok('error')
  })
  assert.equal(res, 'error')
  // colas: solo administradores las crean; un agente solo ve las de sus colas (y las sin cola)
  assert.equal((await IB.sup.post(`${pa()}/v1/inbox/queues`, { name: 'Ventas' })).status, 403)
  const q = await A.br.post(`${pa()}/v1/inbox/queues`, { name: 'Ventas' })
  assert.equal(q.status, 200, q.text)
  const qs = await B.br.get(`${pb()}/v1/inbox/queues`)
  assert.ok(qs.json.queues.every((x) => x.id !== q.json.id), 'B ve las colas de A')
  assert.equal((await B.br.put(`${pb()}/v1/inbox/queues/${q.json.id}`, { name: 'hack' })).status, 404)
  const agent = A.agents[1]
  assert.equal((await A.br.put(`${pa()}/v1/agents/${agent.id}`, { tools: { handoff: { enabled: true, mode: 'inbox', queue_id: q.json.id } } })).status, 200)
  const c = await visitorChat(agent.widget_key, `https://${A.slug}.example`, 'hola')
  assert.equal((await chatOn(c.token, c.conv, 'quiero hablar con una persona')).done.status, 'waiting_human')
  // ag1 no es de la cola Ventas: no la ve; el supervisor sí
  assert.equal((await IB.ag1.get(`${pa()}/v1/inbox/conversations/${c.conv}`)).status, 404)
  assert.ok((await IB.sup.get(`${pa()}/v1/inbox/conversations?view=waiting`)).json.items.some((x) => x.id === c.conv))
  const ag1id = (await IB.ag1.get(`${pa()}/v1/inbox/bootstrap`)).json.me.id
  assert.equal((await A.br.put(`${pa()}/v1/inbox/queues/${q.json.id}`, { name: 'Ventas', members: [ag1id] })).status, 200)
  assert.equal((await IB.ag1.get(`${pa()}/v1/inbox/conversations/${c.conv}`)).status, 200)
  // respuestas rápidas por cliente
  assert.equal((await IB.sup.post(`${pa()}/v1/inbox/quick-replies`, { shortcut: 'horario', text: 'Lunes a viernes de 9 a 18 h.' })).status, 200)
  assert.ok((await B.br.get(`${pb()}/v1/inbox/quick-replies`)).json.items.every((x) => x.shortcut !== 'horario'))
  await A.br.put(`${pa()}/v1/agents/${agent.id}`, { tools: { handoff: { enabled: false, mode: 'notify', queue_id: null } } })
})

/* ---------- WhatsApp (fase 2): 360dialog y YCloud simulados en el puerto 8799 ---------- */

// fail: últimos 10 dígitos → qué responde el proveedor a ese número ({ status, body } o 'corte' para tirar la conexión). delay: ms por mensaje
const BSP = { sent: [], hooks: [], deleted: [], fail: new Map(), delay: 0 }
const BSP_KEYS = { d360: 'd360_key_ok_123', yc: 'yc_key_ok_123' }
const YC_SECRET = 'whsec_prueba_123'
let bspServer = null
function startBsp() {
  let n = 0
  bspServer = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      const send = (status, j) => {
        res.writeHead(status, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify(j))
      }
      const b = body ? JSON.parse(body) : null
      const accept = (m) => {
        const id = `wamid.Y${++n}`
        BSP.sent.push({ provider: 'ycloud', id, ...m })
        send(200, { id: `yc_${n}`, wamid: id, status: 'accepted', from: m.from, to: m.to })
      }
      const u = new URL(req.url, 'http://x')
      if (u.pathname.startsWith('/d360/')) {
        if (req.headers['d360-api-key'] !== BSP_KEYS.d360) return send(401, { error: { message: 'invalid key' } })
        const p = u.pathname.slice(5)
        if (p === '/health_status') return send(200, { health_status: { can_send_message: 'AVAILABLE' }, display_phone_number: '+52 55 1000 0001', quality_rating: 'GREEN', verified_name: 'Muebles A', status: 'CONNECTED' })
        if (p === '/v1/configs/webhook' && req.method === 'POST') {
          BSP.hooks.push({ provider: '360dialog', ...b })
          return send(201, { message: 'ok', ...b })
        }
        if (p === '/messages' && req.method === 'POST') {
          const id = `wamid.D${++n}`
          BSP.sent.push({ provider: '360dialog', id, ...b })
          return send(200, { messaging_product: 'whatsapp', messages: [{ id }] })
        }
        if (p === '/message_templates') return send(200, { data: [] })
      }
      if (u.pathname.startsWith('/yc/')) {
        if (req.headers['x-api-key'] !== BSP_KEYS.yc) return send(401, { error: { message: 'invalid key' } })
        const p = u.pathname.slice(3)
        if (p === '/whatsapp/phoneNumbers')
          return send(200, {
            items: [
              { id: 'pn1', phoneNumber: '+5215520000002', displayPhoneNumber: '+52 1 55 2000 0002', wabaId: 'waba1', verifiedName: 'Muebles A YC', qualityRating: 'GREEN', status: 'CONNECTED' },
              { id: 'pn2', phoneNumber: '+5215520000003', displayPhoneNumber: '+52 1 55 2000 0003', wabaId: 'waba1', verifiedName: 'Muebles A 2', qualityRating: 'YELLOW', status: 'CONNECTED' },
            ],
          })
        if (p === '/webhookEndpoints' && req.method === 'POST') {
          BSP.hooks.push({ provider: 'ycloud', ...b })
          return send(200, { id: 'we1', ...b, status: 'active', secret: YC_SECRET })
        }
        if (p.startsWith('/webhookEndpoints/') && req.method === 'DELETE') {
          BSP.deleted.push(p)
          return send(200, {})
        }
        if (p === '/whatsapp/messages/sendDirectly' && req.method === 'POST') {
          const f = BSP.fail.get(String(b.to).slice(-10))
          if (f === 'corte') return void req.socket.destroy()
          if (f) return send(f.status, f.body)
          if (BSP.delay) return void setTimeout(() => accept(b), BSP.delay)
          return accept(b)
        }
        if (p === '/whatsapp/templates')
          return send(200, {
            items: [
              { name: 'seguimiento', language: 'es_MX', category: 'UTILITY', status: 'APPROVED', components: [{ type: 'BODY', text: 'Hola {{1}}, ¿seguimos con tu pedido {{2}}?' }] },
              { name: 'promo_img', language: 'es_MX', category: 'MARKETING', status: 'APPROVED', components: [{ type: 'HEADER', format: 'IMAGE' }, { type: 'BODY', text: 'Promo' }] },
              { name: 'pendiente', language: 'es_MX', category: 'UTILITY', status: 'PENDING', components: [{ type: 'BODY', text: 'x' }] },
            ],
          })
      }
      send(404, { error: { message: 'not found' } })
    })
  })
  return new Promise((ok) => bspServer.listen(8799, '127.0.0.1', ok))
}

/** Espera a que el BSP simulado reciba un envío que cumpla la condición */
async function bspWait(pred, ms = 8000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    const hit = BSP.sent.find(pred)
    if (hit) return hit
    await new Promise((r) => setTimeout(r, 100))
  }
  return null
}

/** Webhook de YCloud firmado como lo firma YCloud: HMAC-SHA256(secreto, `${t}.${cuerpo}`) */
function ycHook(channelId, payload, secret = YC_SECRET) {
  const raw = JSON.stringify(payload)
  const t = Math.floor(Date.now() / 1000)
  const s = createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex')
  return fetch(`${BASE}/v1/wa/ycloud/${channelId}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'YCloud-Signature': `t=${t},s=${s}` }, body: raw })
}
let evtN = 0
const ycInbound = (from, text, sendTime = new Date().toISOString()) => ({
  id: `evt_${++evtN}`,
  type: 'whatsapp.inbound_message.received',
  apiVersion: 'v2',
  createTime: sendTime,
  whatsappInboundMessage: { id: `in_${evtN}`, wamid: `wamid.IN${evtN}.${run}`, wabaId: 'waba1', from: `+${from}`, to: '+5215520000002', sendTime, type: 'text', text: { body: text }, customerProfile: { name: 'Laura WhatsApp' } },
})

const WA = {}

test('whatsapp: el cliente conecta su número de YCloud desde el portal y el asistente contesta', async () => {
  await startBsp()
  const agent = A.agents[2]
  WA.agent = agent
  // llave mala → mensaje claro; llave buena → sus números
  const bad = await A.br.post(`${pa()}/v1/whatsapp/${agent.id}/numbers`, { provider: 'ycloud', api_key: 'yc_key_mala_000' })
  assert.equal(bad.status, 400, bad.text)
  const nums = await A.br.post(`${pa()}/v1/whatsapp/${agent.id}/numbers`, { provider: 'ycloud', api_key: BSP_KEYS.yc })
  assert.equal(nums.status, 200, nums.text)
  assert.equal(nums.json.numbers.length, 2)
  // con dos números hay que elegir uno
  assert.equal((await A.br.post(`${pa()}/v1/whatsapp/${agent.id}`, { provider: 'ycloud', api_key: BSP_KEYS.yc })).status, 400)
  // un editor no conecta números; solo el owner
  const con = await A.br.post(`${pa()}/v1/whatsapp/${agent.id}`, { provider: 'ycloud', api_key: BSP_KEYS.yc, phone: '+52 1 55 2000 0002' })
  assert.equal(con.status, 200, con.text)
  WA.ch = con.json.channel
  assert.equal(WA.ch.phone, '5215520000002')
  assert.equal(WA.ch.quality_rating, 'GREEN')
  // se registró el webhook con nuestra URL y los eventos correctos
  const hook = BSP.hooks.find((h) => h.provider === 'ycloud')
  assert.ok(hook.url.endsWith(`/v1/wa/ycloud/${WA.ch.id}`), hook.url)
  assert.deepEqual(hook.enabledEvents.sort(), ['whatsapp.inbound_message.received', 'whatsapp.message.updated'])
  // la llave nunca regresa al portal
  const g = await A.br.get(`${pa()}/v1/whatsapp/${agent.id}`)
  assert.ok(!g.text.includes(BSP_KEYS.yc) && !g.text.includes(YC_SECRET))
  assert.equal(g.json.channel.last4, BSP_KEYS.yc.slice(-4))
  const ov = await A.br.get(`${pa()}/v1/overview`)
  assert.equal(ov.json.agents.find((a) => a.id === agent.id).channels.whatsapp, 'active')
  // el mismo número no se puede conectar dos veces
  const dup = await A.br.post(`${pa()}/v1/whatsapp/${A.agents[3].id}`, { provider: 'ycloud', api_key: BSP_KEYS.yc, phone: '5215520000002' })
  assert.equal(dup.status, 400, dup.text)

  // firma mala o proveedor equivocado: no entra
  assert.equal((await ycHook(WA.ch.id, ycInbound('5215511112222', 'hola'), 'whsec_otro')).status, 401)
  assert.equal((await fetch(`${BASE}/v1/wa/360dialog/${WA.ch.id}`, { method: 'POST', body: '{}', headers: { 'Content-Type': 'application/json' } })).status, 404)

  // mensaje entrante → la IA contesta por WhatsApp al número del cliente
  const ev = ycInbound('5215511112222', 'Hola, ¿tienen sofás?')
  assert.equal((await ycHook(WA.ch.id, ev)).status, 200)
  const out = await bspWait((s) => s.provider === 'ycloud' && s.to === '+5215511112222' && /Respuesta simulada/.test(s.text?.body || ''))
  assert.ok(out, `no se envió la respuesta: ${JSON.stringify(BSP.sent)}`)
  assert.equal(out.from, '+5215520000002')
  WA.aiWamid = out.id

  // el BSP reintenta el mismo evento: no se duplica ni se contesta otra vez
  const before = BSP.sent.length
  assert.equal((await ycHook(WA.ch.id, ev)).status, 200)
  await new Promise((r) => setTimeout(r, 1500))
  assert.equal(BSP.sent.length, before, 'el reintento generó otra respuesta')
  const list = await A.br.get(`${pa()}/v1/inbox/conversations?view=ai`)
  const conv = list.json.items.find((x) => x.channel === 'whatsapp' && x.contact_phone === '5215511112222')
  assert.ok(conv, list.text)
  WA.conv = conv.id
  const d = await A.br.get(`${pa()}/v1/inbox/conversations/${conv.id}`)
  assert.equal(d.json.messages.filter((m) => m.role === 'user').length, 1)
  assert.equal(d.json.conversation.contact_name, 'Laura WhatsApp')
  assert.equal(d.json.channel.window_open, true)

  // estados de entrega: entregado → leído (y un «entregado» tardío no lo regresa)
  const st = (status) => ({ id: `evt_${++evtN}`, type: 'whatsapp.message.updated', apiVersion: 'v2', createTime: new Date().toISOString(), whatsappMessage: { id: 'x', wamid: WA.aiWamid, from: '+5215520000002', status } })
  await ycHook(WA.ch.id, st('read'))
  await ycHook(WA.ch.id, st('delivered'))
  await new Promise((r) => setTimeout(r, 500))
  const d2 = await A.br.get(`${pa()}/v1/inbox/conversations/${conv.id}`)
  assert.equal(d2.json.messages.find((m) => m.role === 'assistant').delivery, 'read')

  // B no ve el canal ni la conversación de A
  assert.equal((await B.br.get(`${pb()}/v1/whatsapp/${agent.id}`)).status, 404)
  assert.equal((await B.br.get(`${pb()}/v1/inbox/conversations/${conv.id}`)).status, 404)
})

test('whatsapp: bandeja con traspaso, ventana de 24 h y plantillas', async () => {
  const agent = WA.agent
  assert.equal((await A.br.put(`${pa()}/v1/agents/${agent.id}`, { tools: { handoff: { enabled: true, mode: 'inbox', no_agents: 'wait', max_wait_min: 0 } } })).status, 200)
  // el cliente pide una persona por WhatsApp: la IA no contesta, le llega el aviso de espera
  const sentBefore = BSP.sent.length
  assert.equal((await ycHook(WA.ch.id, ycInbound('5215511112222', 'quiero hablar con una persona'))).status, 200)
  assert.ok(await bspWait((s) => BSP.sent.indexOf(s) >= sentBefore && /comunicando con una persona/.test(s.text?.body || '')), 'no llegó el aviso de espera')
  await new Promise((r) => setTimeout(r, 500))
  assert.ok(!BSP.sent.slice(sentBefore).some((s) => /Respuesta simulada/.test(s.text?.body || '')), 'la IA respondió estando en espera')
  // el owner la toma y contesta: sale por WhatsApp con su texto
  assert.equal((await A.br.post(`${pa()}/v1/inbox/conversations/${WA.conv}/take`)).status, 200)
  const r = await A.br.post(`${pa()}/v1/inbox/conversations/${WA.conv}/messages`, { type: 'text', text: 'Hola Laura, soy del equipo. ¿Qué modelo te interesa?' })
  assert.equal(r.status, 200, r.text)
  assert.ok(await bspWait((s) => s.to === '+5215511112222' && /soy del equipo/.test(s.text?.body || '')))
  // nota interna: nunca sale por WhatsApp
  await A.br.post(`${pa()}/v1/inbox/conversations/${WA.conv}/messages`, { type: 'note', text: 'NOTA-WA-SECRETA' })
  await new Promise((r2) => setTimeout(r2, 300))
  assert.ok(!BSP.sent.some((s) => JSON.stringify(s).includes('NOTA-WA-SECRETA')))
  await A.br.post(`${pa()}/v1/inbox/conversations/${WA.conv}/close`)

  // contacto cuyo último mensaje fue hace 25 h: fuera de la ventana solo plantillas
  const old = new Date(Date.now() - 25 * 3600_000).toISOString()
  await ycHook(WA.ch.id, ycInbound('5215533334444', 'necesito hablar con una persona', old))
  let c2 = null
  for (let i = 0; i < 40 && !c2; i++) {
    await new Promise((r2) => setTimeout(r2, 150))
    c2 = (await A.br.get(`${pa()}/v1/inbox/conversations?view=waiting`)).json.items.find((x) => x.contact_phone === '5215533334444')
  }
  if (!c2) {
    const dbg = {}
    for (const v of ['ai', 'all', 'closed', 'waiting']) dbg[v] = (await A.br.get(`${pa()}/v1/inbox/conversations?view=${v}`)).json.items.filter((x) => x.channel === 'whatsapp').map((x) => [x.contact_phone, x.status, x.last_text])
    assert.fail(`no llegó la conversación vieja: ${JSON.stringify(dbg)}`)
  }
  assert.equal((await A.br.post(`${pa()}/v1/inbox/conversations/${c2.id}/take`)).status, 200)
  const d = await A.br.get(`${pa()}/v1/inbox/conversations/${c2.id}`)
  assert.equal(d.json.channel.window_open, false)
  assert.equal(d.json.can_reply, false)
  assert.equal(d.json.can_template, true)
  const txt = await A.br.post(`${pa()}/v1/inbox/conversations/${c2.id}/messages`, { type: 'text', text: 'hola' })
  assert.equal(txt.status, 409)
  assert.equal(txt.json.error.code, 'window_closed')
  // plantillas aprobadas (la pendiente no aparece; la de imagen no es compatible todavía)
  const tpls = await A.br.get(`${pa()}/v1/inbox/conversations/${c2.id}/templates`)
  assert.equal(tpls.status, 200, tpls.text)
  assert.deepEqual(tpls.json.items.map((t) => t.name).sort(), ['promo_img', 'seguimiento'])
  assert.equal(tpls.json.items.find((t) => t.name === 'promo_img').supported, false)
  assert.equal((await A.br.post(`${pa()}/v1/inbox/conversations/${c2.id}/template`, { name: 'seguimiento', language: 'es_MX', params: ['Laura'] })).status, 400, 'faltan variables')
  const sendT = await A.br.post(`${pa()}/v1/inbox/conversations/${c2.id}/template`, { name: 'seguimiento', language: 'es_MX', params: ['Laura', 'A-77'] })
  assert.equal(sendT.status, 200, sendT.text)
  const tsent = await bspWait((s) => s.type === 'template' && s.to === '+5215533334444')
  assert.equal(tsent.template.name, 'seguimiento')
  assert.deepEqual(tsent.template.components[0].parameters.map((x) => x.text), ['Laura', 'A-77'])
  const d3 = await A.br.get(`${pa()}/v1/inbox/conversations/${c2.id}`)
  assert.ok(d3.json.messages.some((m) => m.content.includes('pedido A-77')))
  await A.br.post(`${pa()}/v1/inbox/conversations/${c2.id}/close`)
  await A.br.put(`${pa()}/v1/agents/${agent.id}`, { tools: { handoff: { enabled: false, mode: 'notify' } } })
})

test('whatsapp: 360dialog con webhook por número y desconexión', async () => {
  const agent = A.agents[3]
  const con = await A.br.post(`${pa()}/v1/whatsapp/${agent.id}`, { provider: '360dialog', api_key: BSP_KEYS.d360 })
  assert.equal(con.status, 200, con.text)
  const ch = con.json.channel
  assert.equal(ch.phone, '525510000001')
  const hook = BSP.hooks.find((h) => h.provider === '360dialog')
  assert.ok(hook.url.endsWith(`/v1/wa/360dialog/${ch.id}`))
  const token = hook.headers['X-Zentekia-Token']
  assert.ok(token && token.length > 20)
  // evento en formato de la Cloud API de Meta
  const payload = {
    object: 'whatsapp_business_account',
    entry: [{ id: 'WABA', changes: [{ field: 'messages', value: { messaging_product: 'whatsapp', metadata: { display_phone_number: '525510000001', phone_number_id: 'PNID' }, contacts: [{ profile: { name: 'Pedro' }, wa_id: '5215599998888' }], messages: [{ from: '5215599998888', id: `wamid.D360IN.${run}`, timestamp: String(Math.floor(Date.now() / 1000)), type: 'text', text: { body: '¿Hacen envíos?' } }] } }] }],
  }
  const noTok = await fetch(`${BASE}/v1/wa/360dialog/${ch.id}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) })
  assert.equal(noTok.status, 401)
  const ok = await fetch(`${BASE}/v1/wa/360dialog/${ch.id}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Zentekia-Token': token }, body: JSON.stringify(payload) })
  assert.equal(ok.status, 200)
  const out = await bspWait((s) => s.provider === '360dialog' && s.to === '5215599998888')
  assert.ok(out, `no contestó por 360dialog: ${JSON.stringify(BSP.sent.slice(-3))}`)
  assert.equal(out.messaging_product, 'whatsapp')
  assert.match(out.text.body, /Respuesta simulada/)
  // desconectar: el canal desaparece y en YCloud se borra el webhook
  assert.equal((await A.br.del(`${pa()}/v1/whatsapp/${agent.id}`)).status, 200)
  assert.equal((await A.br.get(`${pa()}/v1/whatsapp/${agent.id}`)).json.channel, null)
  assert.equal((await A.br.del(`${pa()}/v1/whatsapp/${WA.agent.id}`)).status, 200)
  assert.ok(BSP.deleted.some((p) => p.endsWith('/we1')))
  // un webhook a un canal desconectado ya no entra
  assert.equal((await ycHook(WA.ch.id, ycInbound('5215511112222', 'hola'))).status, 404)
  bspServer.close()
})

/* ---------- Contact Center como producto aparte (sin agentes virtuales) ---------- */

test('contact center: cliente solo con agentes humanos, canal sin IA, licencias y cobro', async () => {
  const C = { br: new Browser(), slug: `solo-cc-${run}` }
  const pc = `/p/${C.slug}`
  // Zentekia da de alta un cliente solo con Contact Center y 1 licencia a $30
  assert.equal((await admin.post('/admin/v1/tenants', { name: 'Solo CC', slug: C.slug, owner_email: `owner@${C.slug}.com`, monthly_limit_usd: 10, enabled_models: [], products: { va: false, cc: false } })).status, 400, 'sin productos no se crea')
  const t = await admin.post('/admin/v1/tenants', { name: 'Solo CC', slug: C.slug, owner_email: `owner@${C.slug}.com`, monthly_limit_usd: 10, enabled_models: [], products: { va: false, cc: true, cc_seats: 1, cc_seat_price_usd: 30, cc_name: `solo-${run}` } })
  assert.equal(t.status, 200, t.text)
  assert.match(t.json.invite_link, /\/cc\/#\/invitacion\//, 'el owner entra directo al Contact Center')
  await acceptInvite(C.br, pc, t.json.invite_link, 'ClaveSoloCC123')
  // el portal de agentes virtuales lleva al Contact Center; el Contact Center abre
  const root = await C.br.get(`${pc}/`)
  assert.equal(root.status, 302)
  assert.match(root.headers.get('location'), /\/cc\/$/)
  const app = await C.br.get(`${pc}/cc/`)
  assert.equal(app.status, 200)
  assert.match(app.text, /assets\/cc\.js/)
  // no puede crear asistentes de IA
  assert.equal((await C.br.post(`${pc}/v1/agents`, { name: 'IA' })).status, 403)
  // nace con un canal de chat web sin IA
  const chs = await C.br.get(`${pc}/v1/cc/channels`)
  assert.equal(chs.status, 200, chs.text)
  assert.equal(chs.json.items.length, 1)
  const ch = chs.json.items[0]
  assert.ok(ch.widget_key)
  const ov = await C.br.get(`${pc}/v1/overview`)
  assert.equal(ov.json.agents.find((a) => a.id === ch.id).mode, 'human')
  assert.deepEqual([ov.json.products.va, ov.json.products.cc], [false, true])
  // el menú no ofrece Agentes virtuales (data-va vacío); el dueño los solicita en «Mi cuenta», una vez al día
  assert.match(app.text, /data-va=""/)
  assert.equal((await C.br.get(`${pc}/v1/products/request`)).json.requested_at, null)
  const ask = await C.br.post(`${pc}/v1/products/request`, { product: 'va', notes: 'Para ventas' })
  assert.equal(ask.status, 200, ask.text)
  assert.ok(ask.json.requested_at > 0)
  assert.equal((await C.br.post(`${pc}/v1/products/request`, { product: 'va' })).json.requested_at, (await C.br.get(`${pc}/v1/products/request`)).json.requested_at)
  const row = (await admin.get('/admin/v1/tenants')).json.tenants.find((x) => x.slug === C.slug)
  assert.deepEqual([row.products.va, row.products.cc, row.products_json], [false, true, undefined])
  const asked = (await admin.get(`/admin/v1/tenants/${t.json.id}`)).json.audit.filter((a) => a.action === 'product.requested')
  assert.equal(asked.length, 1, 'repetir la solicitud no la duplica')
  // al activarlos en el panel vuelven al menú, y ya no hay nada que solicitar; al quitarlos desaparecen
  const setVa = (va) => admin.put(`/admin/v1/tenants/${t.json.id}`, { products: { va, cc: true } })
  assert.equal((await setVa(true)).status, 200)
  assert.match((await C.br.get(`${pc}/cc/`)).text, /data-va="1"/)
  assert.equal((await C.br.post(`${pc}/v1/products/request`, { product: 'va' })).json.error.code, 'has_product')
  assert.equal((await setVa(false)).status, 200)
  assert.match((await C.br.get(`${pc}/cc/`)).text, /data-va=""/)
  await C.br.put(`${pc}/v1/security`, { allowed_origins: [`https://${C.slug}.example`] })
  // puede crear más canales
  const nuevo = await C.br.post(`${pc}/v1/cc/channels`, { name: 'Ventas' })
  assert.equal(nuevo.status, 200, nuevo.text)

  // el visitante escribe: la IA nunca contesta, entra directo a la cola
  const v = await visitorChat(ch.widget_key, `https://${C.slug}.example`, 'Hola, ¿tienen envíos?')
  assert.equal(v.text, '', `la IA contestó en un canal sin IA: ${v.text}`)
  assert.equal(v.done.status, 'waiting_human')
  const usage = await admin.get(`/admin/v1/usage`)
  assert.ok(!usage.json.rows.some((r) => r.slug === C.slug), `se cobró IA a un cliente sin agentes virtuales: ${JSON.stringify(usage.json.rows.filter((r) => r.slug === C.slug))}`)

  // 1 licencia: un agente sí, el segundo no
  const ag = new Browser()
  const inv = await C.br.post(`${pc}/v1/team/invite`, { email: `ana@${C.slug}.com`, role: 'agent' })
  assert.equal(inv.status, 200, inv.text)
  assert.equal((await C.br.post(`${pc}/v1/team/invite`, { email: `beto@${C.slug}.com`, role: 'agent' })).json.error.code, 'no_seats')
  await acceptInvite(ag, pc, inv.json.link, 'ClaveAnaCC123')
  // al ponerse en línea se le asigna la conversación que esperaba
  assert.equal((await ag.put(`${pc}/v1/inbox/presence`, { status: 'online' })).status, 200)
  let mine = []
  for (let i = 0; i < 30 && !mine.length; i++) {
    await new Promise((r) => setTimeout(r, 150))
    mine = (await ag.get(`${pc}/v1/inbox/conversations?view=mine`)).json.items
  }
  assert.equal(mine.length, 1, 'no se asignó la conversación al conectarse')
  assert.equal(mine[0].escalation_reason, 'direct')
  assert.equal((await ag.post(`${pc}/v1/inbox/conversations/${v.conv}/messages`, { type: 'text', text: 'Sí, enviamos a todo México.' })).status, 200)
  const h = await history(v.token, v.conv)
  assert.ok(h.messages.some((m) => m.sender === 'human' && /todo México/.test(m.content)))
  // aunque la persona devuelva la conversación, en un canal sin IA nadie automático contesta
  await ag.post(`${pc}/v1/inbox/conversations/${v.conv}/handback`)
  const again = await chatOn(v.token, v.conv, 'gracias')
  assert.equal(again.text, '')
  assert.notEqual(again.done.status, 'ai_active')
  await ag.put(`${pc}/v1/inbox/presence`, { status: 'offline' })

  // un cliente sin Contact Center no tiene bandeja
  assert.equal((await admin.put(`/admin/v1/tenants/${B.id}/contact-centers/${B.cc.id}`, { status: 'disabled' })).status, 200)
  assert.equal((await B.br.get(`${pb()}/v1/inbox/bootstrap`)).status, 403)
  assert.equal((await B.br.get(`${pb()}/cc/`)).status, 403)

  // el estado de cuenta del mes cobra las licencias: 1 × $30
  const period = new Date().toISOString().slice(0, 7)
  assert.equal((await admin.post('/admin/v1/statements/close', { period })).status, 200)
  const st = (await admin.get(`/admin/v1/usage?period=${period}`)).json.statements.find((s) => s.slug === C.slug)
  assert.ok(st, 'no se generó estado de cuenta para el cliente solo con Contact Center')
  const seats = JSON.parse(st.lines_json).find((l) => l.type === 'seats')
  assert.equal(seats.seats, 1)
  assert.equal(st.total_micro, 30_000_000)
})

test('contact center: la Bandeja depende del canal de chat (sin usar, encendido, apagado y chats abiertos)', async () => {
  const D = { br: new Browser(), slug: `chat-sw-${run}` }
  const pd = `/p/${D.slug}`
  const t = await admin.post('/admin/v1/tenants', { name: 'Solo llamadas', slug: D.slug, owner_email: `owner@${D.slug}.com`, monthly_limit_usd: 10, enabled_models: [], products: { va: false, cc: true, cc_seats: 2, cc_name: `chatsw-${run}` } })
  assert.equal(t.status, 200, t.text)
  await acceptInvite(D.br, pd, t.json.invite_link, 'ClaveChatSw123')
  const X = { 'X-CC': (await ccsOf(t.json.id))[0].id }
  const boot = async () => (await D.br.get(`${pd}/v1/inbox/bootstrap`, X)).json.chat
  const set = (enabled) => D.br.put(`${pd}/v1/cc/chat`, { enabled }, X)
  const site = `https://${D.slug}.example`
  await D.br.put(`${pd}/v1/security`, { allowed_origins: [site] })
  const ch = (await D.br.get(`${pd}/v1/cc/channels`, X)).json.items[0]
  const widgetOn = async () => (await (await fetch(`${BASE}/v1/widget/config?key=${ch.widget_key}`)).json()).chat

  // el canal con el que nace no cuenta como chat en uso, pero sigue recibiendo: el primer mensaje enciende la Bandeja
  assert.deepEqual(await boot(), { enabled: false, chosen: false, open: 0 })
  assert.equal(await widgetOn(), true)
  const v = await visitorChat(ch.widget_key, site, 'Hola')
  assert.equal(v.done.status, 'waiting_human')
  assert.deepEqual(await boot(), { enabled: true, chosen: false, open: 1 })

  // apagado: no entran chats nuevos; el que estaba abierto sigue y se cuenta hasta cerrarlo
  assert.equal((await set(false)).status, 200)
  assert.deepEqual(await boot(), { enabled: false, chosen: true, open: 1 })
  assert.equal(await widgetOn(), false)
  assert.equal((await widgetChat(ch.widget_key, site, 'Otro')).status, 403)
  assert.equal((await chatOn(v.token, v.conv, 'sigo aquí')).done.status, 'waiting_human')
  assert.equal((await D.br.post(`${pd}/v1/inbox/conversations/${v.conv}/close`, {}, X)).status, 200)
  assert.deepEqual(await boot(), { enabled: false, chosen: true, open: 0 })

  // encendido otra vez; crear un canal de chat también lo enciende
  assert.equal((await set(true)).json.chat.enabled, true)
  assert.equal(await widgetOn(), true)
  await set(false)
  assert.equal((await D.br.post(`${pd}/v1/cc/channels`, { name: 'Ventas' }, X)).status, 200)
  assert.equal((await boot()).enabled, true)

  // un asesor no lo puede cambiar
  const ag = new Browser()
  const inv = await D.br.post(`${pd}/v1/team/invite`, { email: `ana@${D.slug}.com`, role: 'agent' }, X)
  await acceptInvite(ag, pd, inv.json.link, 'ClaveAnaSw123')
  assert.equal((await ag.put(`${pd}/v1/cc/chat`, { enabled: false })).status, 403)
})

test('contact center: alta desde el admin, usuarios usuario@contactcenter, simultáneos y renombrar', async () => {
  const slug = `cc-sim-${run}`
  const pd = `/p/${slug}`
  const cc = `helados-${run}`
  const base = { name: 'Helados La Michoacana', slug, monthly_limit_usd: 10, enabled_models: [], owner_username: 'admin', owner_password: 'ClaveAdminSim1' }
  // el nombre es el dominio de los usuarios: sin espacios; los simultáneos no pasan las licencias
  assert.equal((await admin.post('/admin/v1/tenants', { ...base, products: { va: false, cc: true, cc_seats: 3, cc_name: 'Soporte Dinco' } })).status, 400)
  assert.equal((await admin.post('/admin/v1/tenants', { ...base, products: { va: false, cc: true, cc_seats: 2, cc_name: cc, cc_concurrent: 3 } })).json.error.code, 'concurrent')
  assert.equal((await admin.post('/admin/v1/tenants', { ...base, products: { va: false, cc: true, cc_seats: 2 } })).json.error.code, 'no_cc_name')
  const t = await admin.post('/admin/v1/tenants', { ...base, products: { va: false, cc: true, cc_seats: 3, cc_name: cc.toUpperCase(), cc_concurrent: 1 } })
  assert.equal(t.status, 200, t.text)
  assert.equal(t.json.owner_login, `admin@${cc}`)
  // otro cliente no puede usar el mismo nombre
  const dup = await admin.post('/admin/v1/tenants', { ...base, slug: `cc-dup-${run}`, products: { va: false, cc: true, cc_seats: 1, cc_name: cc } })
  assert.equal(dup.json.error.code, 'cc_name_taken')
  const [ccRow] = await ccsOf(t.json.id)
  assert.deepEqual([ccRow.name, ccRow.seats, ccRow.concurrent, ccRow.ai], [cc, 3, 1, false])

  // el dueño entra con admin@helados y crea a sus asesores (sin correo)
  const own = new Browser()
  const li = await own.post(`${pd}/v1/auth/login`, { email: `admin@${cc}`, password: 'ClaveAdminSim1' })
  assert.equal(li.status, 200, li.text)
  own.csrf = li.json.csrf
  assert.equal((await own.get(`${pd}/cc/`)).status, 200)
  assert.equal((await own.get(`${pd}/v1/team`)).json.seats.total, 3)
  assert.equal((await own.post(`${pd}/v1/team/agents`, { username: 'Ana Lopez', password: 'ClaveAnaSim123', role: 'agent' })).status, 400, 'usuario con espacio')
  assert.equal((await own.post(`${pd}/v1/team/agents`, { username: 'ana', password: 'corta', role: 'agent' })).json.error.code, 'weak_password')
  const mk = await own.post(`${pd}/v1/team/agents`, { username: 'Ana', name: 'Ana López', password: 'ClaveAnaSim123', role: 'agent' })
  assert.equal(mk.status, 200, mk.text)
  assert.equal(mk.json.login, `ana@${cc}`)
  assert.equal((await own.post(`${pd}/v1/team/agents`, { username: 'ana', password: 'ClaveAnaSim123', role: 'agent' })).json.error.code, 'exists')
  assert.equal((await own.post(`${pd}/v1/team/agents`, { username: 'beto', password: 'ClaveBetoSim123', role: 'agent' })).status, 200)
  const login = async (u, pw) => {
    const br = new Browser()
    const r = await br.post(`${pd}/v1/auth/login`, { email: u, password: pw })
    assert.equal(r.status, 200, `${u}: ${r.text}`)
    br.csrf = r.json.csrf
    return br
  }
  assert.equal((await new Browser().post(`${pd}/v1/auth/login`, { email: `ana@otro-${run}`, password: 'ClaveAnaSim123' })).status, 401)
  const ana = await login(`ANA@${cc}`, 'ClaveAnaSim123')
  const beto = await login(`beto@${cc}`, 'ClaveBetoSim123')
  assert.equal((await ana.get(`${pd}/v1/auth/me`)).json.user.email, `ana@${cc}`)

  // 1 usuario simultáneo: Ana ocupa el lugar, Beto no entra; el dueño (de todo el cliente) no cuenta
  assert.equal((await ana.put(`${pd}/v1/inbox/presence`, { status: 'online' })).status, 200)
  assert.equal((await ana.put(`${pd}/v1/inbox/presence`, { status: 'online' })).status, 200, 'volver a ponerse en línea no cuenta doble')
  const full = await beto.put(`${pd}/v1/inbox/presence`, { status: 'online' })
  assert.equal(full.status, 409, full.text)
  assert.equal(full.json.error.code, 'concurrent_limit')
  let boot = (await beto.get(`${pd}/v1/inbox/bootstrap`)).json
  assert.equal(boot.presence.status, 'offline')
  assert.deepEqual(boot.cc.concurrent, { limit: 1, online: 1 })
  assert.equal(boot.cc.domain, cc)
  assert.equal(boot.can_switch_cc, false)
  assert.equal((await beto.put(`${pd}/v1/inbox/presence`, { status: 'away' })).status, 200, 'ausente no ocupa lugar')
  assert.equal((await own.put(`${pd}/v1/inbox/presence`, { status: 'online' })).status, 200)
  await own.put(`${pd}/v1/inbox/presence`, { status: 'offline' })
  assert.equal((await ana.put(`${pd}/v1/inbox/presence`, { status: 'offline' })).status, 200)
  assert.equal((await beto.put(`${pd}/v1/inbox/presence`, { status: 'online', max_chats: 6 })).status, 200)
  boot = (await beto.get(`${pd}/v1/inbox/bootstrap`)).json
  assert.equal(boot.presence.max_chats, 6)
  assert.equal((await ccsOf(t.json.id))[0].online, 1)

  // el dueño le cambia la contraseña a Ana: se cierran sus sesiones
  assert.equal((await own.post(`${pd}/v1/team/${mk.json.id}/password`, { password: 'NuevaAnaSim456' })).status, 200)
  assert.equal((await ana.get(`${pd}/v1/auth/me`)).status, 401)
  assert.equal((await new Browser().post(`${pd}/v1/auth/login`, { email: `ana@${cc}`, password: 'NuevaAnaSim456' })).status, 200)

  // renombrar el Contact Center renombra los accesos; sin límite de simultáneos los dos entran
  const cc2 = `nieves-${run}`
  assert.equal((await admin.put(`/admin/v1/tenants/${t.json.id}/contact-centers/${ccRow.id}`, { name: cc2, concurrent: null })).status, 200)
  assert.equal((await new Browser().post(`${pd}/v1/auth/login`, { email: `ana@${cc}`, password: 'NuevaAnaSim456' })).status, 401)
  const ana2 = await login(`ana@${cc2}`, 'NuevaAnaSim456')
  await login(`admin@${cc2}`, 'ClaveAdminSim1')
  assert.equal((await ana2.put(`${pd}/v1/inbox/presence`, { status: 'online' })).status, 200)
  boot = (await ana2.get(`${pd}/v1/inbox/bootstrap`)).json
  assert.deepEqual(boot.cc.concurrent, { limit: null, online: 2 })
  await ana2.put(`${pd}/v1/inbox/presence`, { status: 'offline' })
  await beto.put(`${pd}/v1/inbox/presence`, { status: 'offline' })
})

test('contact center: varios por cliente, aislados, entrada única y canal con IA que pasa a un asesor', async () => {
  const slug = `multi-cc-${run}`
  const pd = `/p/${slug}`
  const c1 = `nv-ventas-${run}`
  const c2 = `nv-soporte-${run}`
  // alta: el cliente nace con un Contact Center sin IA y su dueño entra como dueno@nv-ventas (ve todos)
  const t = await admin.post('/admin/v1/tenants', { name: 'Nieves', slug, monthly_limit_usd: 5, enabled_models: [], owner_username: 'dueno', owner_password: 'ClaveDueno1234', products: { va: false, cc: true, cc_seats: 2, cc_name: c1 } })
  assert.equal(t.status, 200, t.text)
  // Zentekia le agrega otro Contact Center, con IA y con su propio administrador
  assert.equal((await admin.post(`/admin/v1/tenants/${t.json.id}/contact-centers`, { name: c1, seats: 1 })).json.error.code, 'cc_name_taken')
  const second = await addCc(t.json.id, { name: c2, label: 'Nieves · Soporte', ai: true, seats: 1, seat_price_usd: 40, admin_username: 'admin', admin_password: 'ClaveAdminSop1' })
  assert.equal(second.login, `admin@${c2}`)
  const ccs = await ccsOf(t.json.id)
  const cc1 = ccs.find((x) => x.name === c1)
  const cc2 = ccs.find((x) => x.name === c2)
  assert.equal(cc2.ai, true)

  // entrada única: usuario@contactcenter + contraseña, sin saber la liga del cliente
  const gl = async (loginName, pw) => {
    const br = new Browser()
    const r = await br.post('/cc/v1/login', { login: loginName, password: pw })
    if (r.status !== 200) return { br, r }
    const path = r.json.redirect.replace(/^https?:\/\/[^/]+/, '')
    const ex = await br.get(path)
    assert.equal(ex.status, 302)
    assert.equal(ex.headers.get('location'), `${pd}/cc/`)
    br.csrf = (await br.get(`${pd}/v1/auth/me`)).json.csrf
    return { br, r, path }
  }
  assert.equal((await new Browser().get('/cc/')).status, 200)
  assert.equal((await gl(`dueno@${c1}`, 'mala-clave-1')).r.status, 401)
  assert.equal((await gl(`dueno@no-existe-${run}`, 'ClaveDueno1234')).r.status, 401)
  const own = await gl(`dueno@${c1}`, 'ClaveDueno1234')
  assert.equal(own.r.status, 200, own.r.text)
  assert.match(own.r.json.redirect, new RegExp(`${pd}/cc/entrar\\?t=`))
  // el token es de un solo uso
  const reuse = await new Browser().get(own.path)
  assert.equal(reuse.headers.get('set-cookie'), null)
  const meOwn = await own.br.get(`${pd}/v1/auth/me`)
  assert.equal(meOwn.json.user.email, `dueno@${c1}`)
  own.br.csrf = meOwn.json.csrf || own.br.csrf
  const adm2 = (await gl(`admin@${c2}`, 'ClaveAdminSop1')).br

  // el dueño ve y cambia entre sus dos Contact Centers; el admin de Soporte solo el suyo
  const bootOwn = (await own.br.get(`${pd}/v1/inbox/bootstrap`)).json
  assert.equal(bootOwn.can_switch_cc, true)
  assert.deepEqual(bootOwn.ccs.map((x) => x.name).sort(), [c1, c2].sort())
  const boot2 = (await adm2.get(`${pd}/v1/inbox/bootstrap`, { 'X-CC': cc1.id })).json
  assert.equal(boot2.can_switch_cc, false)
  assert.equal(boot2.cc.domain, c2, 'el admin de un Contact Center no puede pedir otro')
  assert.equal(boot2.cc.ai, true)
  // el admin de Soporte no entra al resto del portal (agentes virtuales, consumo…)
  assert.equal((await adm2.get(`${pd}/v1/overview`)).json.error.code, 'cc_only')
  assert.equal((await adm2.get(`${pd}/v1/usage`)).status, 403)

  // cada uno crea a sus asesores: asesor1@nv-ventas y asesor1@nv-soporte
  const X1 = { 'X-CC': cc1.id }
  const a1 = await own.br.post(`${pd}/v1/team/agents`, { username: 'asesor1', password: 'ClaveAsesorV11', role: 'agent' }, X1)
  assert.equal(a1.json.login, `asesor1@${c1}`)
  const a2 = await adm2.post(`${pd}/v1/team/agents`, { username: 'asesor1', password: 'ClaveAsesorS11', role: 'agent' })
  assert.equal(a2.json.login, `asesor1@${c2}`)
  assert.equal((await adm2.post(`${pd}/v1/team/agents`, { username: 'asesor2', password: 'ClaveAsesorS22', role: 'agent' })).json.error.code, 'no_seats', 'Soporte tiene 1 licencia')
  const team2 = (await adm2.get(`${pd}/v1/team`)).json
  assert.ok(team2.users.every((u) => u.cc_id === cc2.id), 'el admin de Soporte ve gente de otro Contact Center')
  assert.equal((await adm2.post(`${pd}/v1/team/${a1.json.id}/password`, { password: 'Intruso123456' })).status, 404)
  const as1 = (await gl(`asesor1@${c1}`, 'ClaveAsesorV11')).br
  const as2 = (await gl(`asesor1@${c2}`, 'ClaveAsesorS11')).br

  // canales: cada Contact Center ve los suyos
  const ch1 = (await own.br.get(`${pd}/v1/cc/channels`, X1)).json.items
  const ch2 = (await adm2.get(`${pd}/v1/cc/channels`)).json.items
  assert.equal(ch1.length, 1)
  assert.equal(ch1[0].ai, false)
  assert.equal(ch2.length, 1)
  assert.equal(ch2[0].ai, true)
  assert.equal((await own.br.post(`${pd}/v1/cc/channels`, { name: 'IA', ai: true }, X1)).json.error.code, 'no_ai', 'Ventas es sin IA')
  // el admin de Soporte no toca el widget de Ventas
  assert.equal((await adm2.get(`${pd}/v1/widget?agent=${ch1[0].id}`)).status, 404)

  // los dos asesores en línea
  assert.equal((await as1.put(`${pd}/v1/inbox/presence`, { status: 'online' })).status, 200)
  assert.equal((await as2.put(`${pd}/v1/inbox/presence`, { status: 'online' })).status, 200)
  const origin = new URL(BASE).origin
  const mineOf = async (br) => {
    let items = []
    for (let i = 0; i < 30; i++) {
      items = (await br.get(`${pd}/v1/inbox/conversations?view=mine`)).json.items
      if (items.length) break
      await new Promise((r) => setTimeout(r, 150))
    }
    return items
  }
  // Ventas (sin IA): el chat le llega al asesor de Ventas, nunca al de Soporte
  const v1 = await visitorChat(ch1[0].widget_key, origin, 'Hola, ¿tienen nieve de mango?')
  assert.equal(v1.text, '')
  const m1 = await mineOf(as1)
  assert.equal(m1.length, 1, 'no le llegó al asesor de Ventas')
  assert.equal(m1[0].id, v1.conv)
  for (const view of ['mine', 'unassigned', 'waiting', 'all']) assert.ok((await as2.get(`${pd}/v1/inbox/conversations?view=${view}`)).json.items.every((x) => x.id !== v1.conv), `Soporte ve el chat de Ventas en ${view}`)
  assert.equal((await as2.get(`${pd}/v1/inbox/conversations/${v1.conv}`)).status, 404)
  assert.equal((await as2.post(`${pd}/v1/inbox/conversations/${v1.conv}/take`)).status, 404)

  // Soporte (con IA): la IA contesta primero y pasa a un asesor cuando el cliente lo pide
  const v2 = await visitorChat(ch2[0].widget_key, origin, 'Hola, ¿a qué hora abren?')
  assert.match(v2.text, /Respuesta simulada/, 'la IA del Contact Center con IA no contestó')
  const esc = await chatOn(v2.token, v2.conv, 'quiero hablar con una persona')
  assert.equal(esc.text, '')
  const m2 = await mineOf(as2)
  assert.equal(m2.length, 1, 'el traspaso no le llegó al asesor de Soporte')
  assert.equal(m2[0].id, v2.conv)
  assert.ok((await as1.get(`${pd}/v1/inbox/conversations?view=all`)).json.items.every((x) => x.id !== v2.conv))
  // el dueño ve los dos chats eligiendo cada Contact Center
  assert.ok((await own.br.get(`${pd}/v1/inbox/conversations?view=all`, X1)).json.items.some((x) => x.id === v1.conv))
  assert.ok((await own.br.get(`${pd}/v1/inbox/conversations?view=all`, { 'X-CC': cc2.id })).json.items.some((x) => x.id === v2.conv))
  // no se puede asignar un chat de Ventas a alguien de Soporte
  assert.equal((await own.br.post(`${pd}/v1/inbox/conversations/${v1.conv}/assign`, { user_id: a2.json.id }, X1)).json.error.code, 'user')
  await as1.put(`${pd}/v1/inbox/presence`, { status: 'offline' })
  await as2.put(`${pd}/v1/inbox/presence`, { status: 'offline' })

  // página de prueba del canal de Soporte
  const page = await new Browser().get(`${pd}/prueba/${ch2[0].widget_key}`)
  assert.equal(page.status, 200)
  assert.equal((await new Browser().get(`${pd}/prueba/pk_live_noexiste123`)).status, 404)

  // cobro: cada Contact Center por separado (2 × general + 1 × $40)
  const period = new Date().toISOString().slice(0, 7)
  assert.equal((await admin.post('/admin/v1/statements/close', { period })).status, 200)
  const st = (await admin.get(`/admin/v1/usage?period=${period}`)).json.statements.find((s) => s.slug === slug)
  const seatLines = JSON.parse(st.lines_json).filter((l) => l.type === 'seats')
  assert.equal(seatLines.length, 2)
  assert.equal(seatLines.find((l) => l.cc === c2).cost_micro, 40_000_000)
  assert.equal(seatLines.find((l) => l.cc === c1).seats, 2)
})

/* ================= Contact Center v13: operación (mockup de módulos) ================= */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
async function until(fn, ms = 6000) {
  const t0 = Date.now()
  let v
  while (Date.now() - t0 < ms) {
    v = await fn()
    if (v) return v
    await sleep(150)
  }
  return v
}

test('contact center v13: campañas, tipificación, postllamada, supervisión, reportes, backoffice, calidad, marcador, flujos, roles y acceso', async () => {
  const slug = `ops-${run}`
  const pd = `/p/${slug}`
  const ccName = `ops-${run}`
  const origin = new URL(BASE).origin
  const t = await admin.post('/admin/v1/tenants', { name: 'Operación', slug, monthly_limit_usd: 20, enabled_models: [], owner_username: 'dueno', owner_password: 'ClaveDuenoOps1', products: { va: false, cc: true, cc_seats: 6, cc_name: ccName } })
  assert.equal(t.status, 200, t.text)
  const [cc] = await ccsOf(t.json.id)
  // Zentekia le activa el módulo de IA a este Contact Center (copiloto e IA primero)
  assert.equal((await admin.put(`/admin/v1/tenants/${t.json.id}/contact-centers/${cc.id}`, { ai: true })).status, 200)
  const login = async (u, pw) => {
    const br = new Browser()
    const r = await br.post(`${pd}/v1/auth/login`, { email: u, password: pw })
    assert.equal(r.status, 200, `${u}: ${r.text}`)
    br.csrf = r.json.csrf
    return { br, state: r.json.state }
  }
  const own = (await login(`dueno@${ccName}`, 'ClaveDuenoOps1')).br
  const me0 = await own.get(`${pd}/v1/cc/me`)
  assert.equal(me0.status, 200, me0.text)
  assert.ok(me0.json.perms.includes('campaigns.manage'))

  // ---------- alta masiva ----------
  const bulk = await own.post(`${pd}/v1/cc/users/bulk`, { rows: [{ username: 'ag1', name: 'Ana', role: 'agent' }, { username: 'ag2', name: 'Luis', role: 'agent' }, { username: 'sup', name: 'Sofía', role: 'supervisor' }, { username: 'bo', name: 'Beto', role: 'backoffice' }, { username: 'Mal Usuario', role: 'agent' }] })
  assert.equal(bulk.status, 200, bulk.text)
  assert.equal(bulk.json.created.length, 4)
  assert.equal(bulk.json.errors.length, 1)
  const pw = Object.fromEntries(bulk.json.created.map((c) => [c.login.split('@')[0], c.password]))
  const ag1 = (await login(`ag1@${ccName}`, pw.ag1)).br
  const ag2 = (await login(`ag2@${ccName}`, pw.ag2)).br
  const sup = (await login(`sup@${ccName}`, pw.sup)).br
  const bo = (await login(`bo@${ccName}`, pw.bo)).br
  const team = (await own.get(`${pd}/v1/cc/access`)).json
  const uid = (u) => team.users.find((x) => x.email === `${u}@${ccName}`).id

  // ---------- campaña ----------
  const chs = (await own.get(`${pd}/v1/cc/campaigns`)).json
  assert.equal(chs.channels.length, 1)
  const ch = chs.channels[0]
  const wk = (await own.get(`${pd}/v1/cc/channels`)).json.items[0].widget_key
  const camp = await own.post(`${pd}/v1/cc/campaigns`, { name: 'Cobranza Q1' })
  assert.equal(camp.status, 200, camp.text)
  const base = (await own.get(`${pd}/v1/cc/campaigns/${camp.json.id}`)).json
  assert.equal(base.status, 'draft')
  assert.ok(base.config.dispositions.length >= 3, 'la campaña nace con tipificaciones de ejemplo')
  const cfg = { ...base.config, channel_ids: [ch.id], schedule: { ...base.config.schedule, days: [] }, wrap_sec: 2, dialer: { ...base.config.dialer, legal_hours: { ...base.config.dialer.legal_hours, enabled: false } }, form: [{ key: 'monto', label: 'Monto prometido', type: 'number', required: true, options: [] }, { key: 'medio', label: 'Medio de pago', type: 'list', required: false, options: ['Tarjeta', 'Transferencia'] }] }
  assert.equal((await ag1.put(`${pd}/v1/cc/campaigns/${camp.json.id}`, { config: cfg })).status, 403, 'un agente no configura campañas')
  const bad = await own.post(`${pd}/v1/cc/forms`, { name: 'Malo', form: [{ key: 'medio', label: 'Medio', type: 'list', required: false, options: [] }] })
  assert.equal(bad.json.error.code, 'form')
  const lib = await own.post(`${pd}/v1/cc/forms`, { name: 'Cobranza', form: cfg.form })
  assert.equal(lib.status, 200, lib.text)
  assert.equal((await own.put(`${pd}/v1/cc/campaigns/${camp.json.id}`, { config: cfg, form_id: lib.json.id })).status, 200)
  assert.equal((await own.post(`${pd}/v1/cc/campaigns/${camp.json.id}/status`, { status: 'active' })).status, 200)
  // un canal no puede estar en dos campañas activas
  const c2 = (await own.post(`${pd}/v1/cc/campaigns`, { name: 'Otra' })).json.id
  assert.equal((await own.put(`${pd}/v1/cc/campaigns/${c2}`, { config: cfg, form_id: lib.json.id })).status, 200)
  assert.equal((await own.post(`${pd}/v1/cc/campaigns/${c2}/status`, { status: 'active' })).json.error.code, 'config')

  // ---------- agente: estado, atención, tipificación obligatoria y postllamada ----------
  assert.equal((await ag1.put(`${pd}/v1/cc/state`, { state: 'available' })).status, 200)
  const v1 = await visitorChat(wk, origin, 'Hola, quiero reprogramar mi pago')
  assert.equal(v1.done.status, 'human_active', JSON.stringify(v1.done))
  const work = (await ag1.get(`${pd}/v1/cc/conversations/${v1.conv}/work`)).json
  assert.equal(work.campaign.name, 'Cobranza Q1')
  assert.equal(work.campaign.require_disposition, true)
  assert.equal((await ag1.get(`${pd}/v1/inbox/conversations/${v1.conv}`)).json.campaign.name, 'Cobranza Q1')
  assert.equal((await ag1.post(`${pd}/v1/inbox/conversations/${v1.conv}/messages`, { type: 'text', text: 'Claro, lo registro.' })).status, 200)
  const noDisp = await ag1.post(`${pd}/v1/inbox/conversations/${v1.conv}/close`)
  assert.equal(noDisp.json.error.code, 'disposition_required')
  assert.equal((await ag1.post(`${pd}/v1/cc/conversations/${v1.conv}/disposition`, { code: 'contacto_efectivo', form: {} })).json.error.code, 'disposition', 'falta el detalle')
  assert.equal((await ag1.post(`${pd}/v1/cc/conversations/${v1.conv}/disposition`, { code: 'contacto_efectivo/resuelto', form: {} })).json.error.code, 'form', 'falta el monto obligatorio')
  assert.equal((await ag2.post(`${pd}/v1/cc/conversations/${v1.conv}/disposition`, { code: 'contacto_efectivo/resuelto', form: { monto: '1250' } })).status, 403, 'otro agente no tipifica lo que no atiende')
  const disp = await ag1.post(`${pd}/v1/cc/conversations/${v1.conv}/disposition`, { code: 'contacto_efectivo/resuelto', form: { monto: '1,250', medio: 'Tarjeta' }, note: 'Promesa al 20', close: true })
  assert.equal(disp.status, 200, disp.text)
  assert.equal(disp.json.wrap_sec, 2)
  assert.equal((await ag1.get(`${pd}/v1/cc/me`)).json.state, 'wrap', 'después de cerrar queda en postllamada')
  await sleep(2300)
  // al vencer la postllamada vuelve sola a disponible y recibe la siguiente
  const v2 = await visitorChat(wk, origin, 'Necesito una aclaración de mi factura')
  assert.equal(v2.done.status, 'human_active', 'la postllamada no regresó a disponible')
  assert.equal((await ag1.get(`${pd}/v1/cc/me`)).json.state, 'available')

  // ---------- supervisión en vivo ----------
  assert.equal((await ag1.get(`${pd}/v1/cc/live`)).status, 403)
  const live = await sup.get(`${pd}/v1/cc/live?campaign=${camp.json.id}`)
  assert.equal(live.status, 200, live.text)
  assert.equal(live.json.kpis.offered, 2)
  assert.equal(live.json.kpis.answered, 2)
  const a1 = live.json.agents.find((a) => a.id === uid('ag1'))
  assert.equal(a1.state, 'available')
  assert.equal(a1.load, 1)
  // v14: qué atiende cada quien y ocupación en vivo
  assert.equal(a1.busy, true)
  assert.equal(a1.conversations.length, 1)
  assert.equal(a1.conversations[0].campaign, 'Cobranza Q1')
  assert.equal(live.json.summary.busy, 1)
  assert.ok(live.json.kpis.occupancy > 0, `ocupación en vivo: ${live.json.kpis.occupancy}`)
  assert.equal((await sup.post(`${pd}/v1/cc/conversations/${v2.conv}/whisper`, { text: 'Ofrécele el plan de pagos' })).status, 200)
  assert.ok((await ag1.get(`${pd}/v1/inbox/conversations/${v2.conv}`)).json.messages.some((m) => m.kind === 'note' && /plan de pagos/.test(m.content)))
  assert.equal((await sup.post(`${pd}/v1/cc/agents/${uid('ag2')}/state`, { state: 'break' })).status, 200)
  assert.equal((await ag2.get(`${pd}/v1/cc/me`)).json.state, 'break')
  assert.equal((await sup.post(`${pd}/v1/cc/agents/${uid('ag2')}/message`, { text: 'Regresa en 5' })).status, 200)

  // ---------- backoffice ----------
  const kase = await ag1.post(`${pd}/v1/cc/conversations/${v2.conv}/case`, { subject: 'Aclaración de factura', sla_hours: 6 })
  assert.equal(kase.status, 200, kase.text)
  assert.equal(kase.json.number, 1)
  assert.equal((await ag1.get(`${pd}/v1/cc/cases`)).status, 403, 'un agente no trabaja casos')
  assert.equal((await bo.get(`${pd}/v1/inbox/conversations?view=all`)).status, 403, 'backoffice no ve la bandeja')
  assert.equal((await bo.get(`${pd}/v1/inbox/bootstrap`)).status, 200)
  assert.equal((await bo.put(`${pd}/v1/cc/state`, { state: 'available' })).status, 400)
  const cases = (await bo.get(`${pd}/v1/cc/cases?status=open`)).json.items
  assert.equal(cases.length, 1)
  const kd = (await bo.get(`${pd}/v1/cc/cases/${cases[0].id}`)).json
  assert.ok(kd.messages.some((m) => /aclaración/i.test(m.content)), 'el caso trae la conversación de origen')
  assert.equal((await bo.post(`${pd}/v1/cc/cases/${cases[0].id}/comment`, { text: 'Revisando con facturación' })).status, 200)
  assert.equal((await bo.post(`${pd}/v1/cc/cases/${cases[0].id}/contact`, { via: 'phone', result: 'Sin respuesta' })).status, 200)
  assert.equal((await bo.put(`${pd}/v1/cc/cases/${cases[0].id}`, { status: 'resolved' })).status, 200)
  assert.equal((await bo.get(`${pd}/v1/cc/cases?status=open`)).json.items.length, 0)

  // ---------- copiloto (módulo de IA del Contact Center) ----------
  const sug = await ag1.post(`${pd}/v1/cc/conversations/${v2.conv}/assist`)
  assert.equal(sug.status, 200, sug.text)
  assert.ok(sug.json.reply.length > 0)
  await ag1.post(`${pd}/v1/cc/conversations/${v2.conv}/disposition`, { code: 'volver_a_llamar', form: { monto: '10' }, close: true })

  // ---------- reportes ----------
  const rep = await sup.get(`${pd}/v1/cc/reports?from=${Date.now() - 3600_000}&campaign=${camp.json.id}&interval=30`)
  assert.equal(rep.status, 200, rep.text)
  assert.equal(rep.json.kpis.offered, 2)
  assert.equal(rep.json.kpis.answered, 2)
  assert.ok(rep.json.series.length >= 1)
  const repAg = rep.json.agents.find((a) => a.user_id === uid('ag1'))
  assert.ok(repAg.states.available > 0 && repAg.states.wrap > 0, `tiempos por estado: ${JSON.stringify(repAg.states)}`)
  assert.ok(rep.json.dispositions.some((d) => d.code === 'contacto_efectivo/resuelto'))
  const xl = await sup.get(`${pd}/v1/cc/reports/export?from=${Date.now() - 3600_000}&format=xlsx`)
  assert.equal(xl.status, 200)
  assert.match(xl.headers.get('content-type'), /spreadsheetml/)
  assert.equal((await sup.post(`${pd}/v1/cc/reports/schedules`, { emails: ['jefe@example.com'], frequency: 'daily', campaign_id: camp.json.id })).status, 200)

  // ---------- v14: proyectos (Contact Center → Proyectos → Campañas) ----------
  // Ventana «Nueva campaña»: descripción, zona horaria y horario desde el alta
  const alta = (schedule) => own.post(`${pd}/v1/cc/campaigns`, { name: 'Con horario', description: ' Pedidos por teléfono ', schedule })
  assert.equal((await alta({ tz: 'America/Mexico_City', days: [{ d: 1, from: '19:00', to: '09:00' }] })).status, 400)
  assert.equal((await alta({ tz: 'No/Existe', days: [] })).status, 400)
  const conH = (await alta({ tz: 'America/Cancun', days: [{ d: 1, from: '08:00', to: '15:00' }] })).json.id
  const conCfg = (await own.get(`${pd}/v1/cc/campaigns/${conH}`)).json.config
  assert.deepEqual([conCfg.description, conCfg.schedule.tz, conCfg.schedule.days, conCfg.schedule.off_hours], ['Pedidos por teléfono', 'America/Cancun', [{ d: 1, from: '08:00', to: '15:00' }], 'message'])
  assert.equal((await own.get(`${pd}/v1/cc/campaigns`)).json.items.find((c) => c.id === conH).description, 'Pedidos por teléfono')
  assert.equal((await own.post(`${pd}/v1/cc/campaigns/${conH}/status`, { status: 'archived' })).status, 200)
  assert.equal((await ag1.post(`${pd}/v1/cc/projects`, { name: 'No puedo' })).status, 403, 'un agente no crea proyectos')
  const pj = await own.post(`${pd}/v1/cc/projects`, { name: 'Banco Norte', description: 'Cobranza y retención' })
  assert.equal(pj.status, 200, pj.text)
  assert.equal((await own.post(`${pd}/v1/cc/projects`, { name: 'banco norte' })).status, 409, 'nombre repetido')
  assert.equal((await own.put(`${pd}/v1/cc/campaigns/${camp.json.id}`, { project_id: pj.json.id })).status, 200)
  assert.equal((await own.post(`${pd}/v1/cc/campaigns`, { name: 'Retención', project_id: pj.json.id })).status, 200)
  assert.equal((await own.post(`${pd}/v1/cc/campaigns`, { name: 'Huérfana', project_id: 'no-existe' })).status, 404)
  const pl = (await own.get(`${pd}/v1/cc/projects`)).json
  const pjRow = pl.items.find((x) => x.id === pj.json.id)
  assert.equal(pjRow.campaigns, 2)
  assert.equal(pjRow.active, 1)
  assert.equal((await own.get(`${pd}/v1/cc/campaigns`)).json.items.find((c) => c.id === camp.json.id).project_id, pj.json.id)
  assert.equal((await own.get(`${pd}/v1/cc/campaigns/${camp.json.id}`)).json.project_id, pj.json.id)
  assert.equal((await own.put(`${pd}/v1/cc/projects/${pj.json.id}`, { status: 'archived' })).json.error.code, 'live_campaigns', 'no se archiva con campañas activas')
  assert.equal((await own.put(`${pd}/v1/cc/projects/${pj.json.id}`, { name: 'Banco Norte MX' })).status, 200)
  assert.equal((await sup.get(`${pd}/v1/cc/me`)).json.projects.find((x) => x.id === pj.json.id).name, 'Banco Norte MX')
  // reportes por proyecto: tendencias, embudos, comparativo y efectividad por asesor
  const rp = await sup.get(`${pd}/v1/cc/reports?from=${Date.now() - 3600_000}&project=${pj.json.id}`)
  assert.equal(rp.status, 200, rp.text)
  assert.equal(rp.json.scope.project.name, 'Banco Norte MX')
  assert.equal(rp.json.kpis.offered, 2)
  assert.equal(rp.json.prev.offered, 0, 'periodo anterior')
  assert.equal(rp.json.funnel.interactions.offered, 2)
  assert.ok(rp.json.funnel.interactions.disposed >= 1)
  assert.ok(rp.json.by_campaign.some((x) => x.id === camp.json.id && x.offered === 2))
  assert.ok(rp.json.agents.find((a) => a.user_id === uid('ag1')).dispositions >= 1)
  const pj2 = await own.post(`${pd}/v1/cc/projects`, { name: 'Vacío' })
  assert.equal((await sup.get(`${pd}/v1/cc/reports?project=${pj2.json.id}`)).json.kpis.offered, 0, 'un proyecto sin campañas no trae nada')
  assert.ok((await sup.get(`${pd}/v1/cc/reports?from=${Date.now() - 3600_000}`)).json.by_project.some((x) => x.id === pj.json.id && x.offered === 2))
  const csvP = await sup.get(`${pd}/v1/cc/reports/export?from=${Date.now() - 3600_000}&project=${pj.json.id}&format=csv`)
  assert.equal(csvP.status, 200)
  assert.match(csvP.text, /Banco Norte MX/)
  assert.equal((await sup.post(`${pd}/v1/cc/reports/schedules`, { emails: ['direccion@example.com'], frequency: 'monthly', project_id: pj.json.id })).status, 200)
  assert.ok((await sup.get(`${pd}/v1/cc/reports/schedules`)).json.items.some((x) => x.project_id === pj.json.id && x.frequency === 'monthly'))
  assert.equal((await sup.get(`${pd}/v1/cc/live?project=${pj.json.id}`)).json.kpis.offered, 2)
  assert.equal((await sup.get(`${pd}/v1/cc/live?project=${pj2.json.id}`)).json.kpis.offered, 0)

  // ---------- v14: motivos de pausa propios, límites y umbrales ----------
  const pauseBody = { pauses: [{ label: 'Baño' }, { label: 'Coaching' }], limits: { break: 1, lunch: 0 }, alerts: { queue_wait_sec: 30, wrap_max_min: null, handle_max_min: 60, occupancy_max: null } }
  assert.equal((await ag1.put(`${pd}/v1/cc/supervision/settings`, pauseBody)).status, 403)
  const ps = await sup.put(`${pd}/v1/cc/supervision/settings`, pauseBody)
  assert.equal(ps.status, 200, ps.text)
  assert.deepEqual(ps.json.pauses.map((x) => x.id), ['p_bano', 'p_coaching'])
  assert.equal((await sup.put(`${pd}/v1/cc/supervision/settings`, { ...pauseBody, pauses: [{ label: 'Descanso' }] })).status, 400, 'no se repite un estado de siempre')
  assert.ok((await ag2.get(`${pd}/v1/cc/me`)).json.states.some((x) => x.id === 'p_bano' && x.label === 'Baño'))
  assert.equal((await ag2.put(`${pd}/v1/cc/state`, { state: 'p_bano' })).status, 200)
  assert.equal((await ag2.get(`${pd}/v1/cc/me`)).json.state, 'p_bano')
  assert.equal((await ag2.put(`${pd}/v1/cc/state`, { state: 'p_no_existe' })).status, 400)
  const lv2 = (await sup.get(`${pd}/v1/cc/live`)).json
  const a2 = lv2.agents.find((a) => a.id === uid('ag2'))
  assert.equal(a2.state_label, 'Baño')
  assert.equal(lv2.summary.paused >= 1, true)
  // Los ajustes de acceso no borran las pausas
  assert.equal((await own.put(`${pd}/v1/cc/access/settings`, { mfa_required: false, single_session: false, break_alert_min: 10 })).status, 200)
  const gs = (await sup.get(`${pd}/v1/cc/supervision/settings`)).json
  assert.equal(gs.pauses.length, 2)
  assert.equal(gs.limits.break, 1)
  assert.equal(gs.alerts.queue_wait_sec, 30)
  // el reporte trae la columna del motivo propio
  assert.ok((await sup.get(`${pd}/v1/cc/reports?from=${Date.now() - 3600_000}`)).json.states.some((x) => x.id === 'p_bano'))

  // ---------- calidad ----------
  const form = await sup.post(`${pd}/v1/cc/qa/forms`, { name: 'Cobranza', criteria: [{ key: 'saludo', label: 'Saludo', weight: 20 }, { key: 'solucion', label: 'Resolvió', weight: 80, critical: true }] })
  assert.equal(lib.status, 200, lib.text)
  const sample = (await sup.get(`${pd}/v1/cc/qa/sample?days=1&n=5`)).json.items
  assert.ok(sample.some((s) => s.id === v1.conv), 'el muestreo no trae la conversación cerrada')
  const ev = await sup.post(`${pd}/v1/cc/qa/evals`, { form_id: form.json.id, conversation_id: v1.conv, scores: { saludo: 1, solucion: 0.5 }, comment: 'Bien' })
  assert.equal(ev.json.score, 60)
  assert.equal((await sup.post(`${pd}/v1/cc/qa/evals`, { form_id: form.json.id, conversation_id: v2.conv, scores: { saludo: 1, solucion: 0 } })).json.score, 0, 'un criterio crítico en 0 deja la evaluación en 0')

  // ---------- marcador: lista, exclusión, siguiente contacto y reintentos ----------
  assert.equal((await own.post(`${pd}/v1/cc/exclusions`, { phones: ['+52 55 9999 0000'] })).status, 200)
  const imp = await own.post(`${pd}/v1/cc/campaigns/${camp.json.id}/lists`, { name: 'cartera_enero.csv', rows: [{ name: 'M. Torres', phone: '+52 55 1234 5678', contrato: '8841' }, { name: 'L. Pérez', phone: '5511112222' }, { name: 'Excluido', phone: '5599990000' }, { name: 'Sin datos' }] })
  assert.equal(imp.status, 200, imp.text)
  assert.deepEqual([imp.json.total, imp.json.excluded, imp.json.skipped], [3, 1, 1])
  const n1 = (await ag1.post(`${pd}/v1/cc/dialer/next`, { campaign_id: camp.json.id })).json
  assert.equal(n1.contact.name, 'M. Torres')
  assert.equal(n1.contact.data.contrato, '8841')
  const n1b = (await ag2.post(`${pd}/v1/cc/dialer/next`, { campaign_id: camp.json.id })).json
  assert.notEqual(n1b.contact.id, n1.contact.id, 'dos agentes no reciben el mismo contacto')
  const res = await ag1.post(`${pd}/v1/cc/dialer/contacts/${n1.contact.id}/result`, { code: 'no_contacto/no_contesta' })
  assert.equal(res.json.status, 'pending')
  assert.ok(res.json.next_at > Date.now() + 60_000, 'el reintento respeta el tiempo mínimo')
  assert.equal((await ag1.post(`${pd}/v1/cc/dialer/next`, { campaign_id: camp.json.id })).json.contact, null, 'sin contactos disponibles por ahora')
  assert.equal((await ag2.post(`${pd}/v1/cc/dialer/contacts/${n1b.contact.id}/result`, { code: 'contacto_efectivo/venta', form: {} })).json.error.code, 'form')
  assert.equal((await ag2.post(`${pd}/v1/cc/dialer/contacts/${n1b.contact.id}/result`, { code: 'contacto_efectivo/venta', form: { monto: 500 } })).json.status, 'done')
  const stats = (await own.get(`${pd}/v1/cc/campaigns/${camp.json.id}/lists`)).json.stats
  assert.deepEqual([stats.total, stats.done, stats.excluded, stats.pending], [3, 1, 1, 1])

  // ---------- modo de atención: IA primero ----------
  assert.equal((await own.put(`${pd}/v1/cc/campaigns/${camp.json.id}`, { config: { ...cfg, modes: { ...cfg.modes, web: 'ai_first' } } })).status, 200)
  await ag1.put(`${pd}/v1/cc/state`, { state: 'available' })
  const vAi = await visitorChat(wk, origin, '¿Cuál es mi saldo?')
  assert.match(vAi.text, /Respuesta simulada/, 'con IA primero contesta la IA')
  const esc = await chatOn(vAi.token, vAi.conv, 'quiero hablar con una persona')
  assert.notEqual(esc.done.status, 'ai_active', 'IA primero no pasó a una persona')
  // regla de seguridad: si la IA falla, la conversación sigue por la cola humana
  const vFail = await visitorChat(wk, origin, 'SIMULA-FALLA del modelo')
  assert.ok(['waiting_human', 'human_active'].includes(vFail.done?.status), `la falla de la IA no pasó a la cola: ${JSON.stringify(vFail.events)}`)

  // ---------- flujos ----------
  const fl = await own.post(`${pd}/v1/cc/flows`, { name: 'Bienvenida ventas' })
  assert.equal(fl.status, 200, fl.text)
  const sim = await own.post(`${pd}/v1/cc/flows/${fl.json.id}/test`, { inputs: ['hola', '1', 'no-es-correo', 'ana@example.com'], ai_mode: false })
  assert.equal(sim.status, 200, sim.text)
  assert.match(sim.json.steps[0].bot[0], /1\. Ventas/)
  assert.match(sim.json.steps[2].bot[0], /no parece válido/)
  assert.equal(sim.json.steps[3].action, 'human', 'sin IA la condición manda a la cola humana')
  assert.equal(sim.json.steps[3].vars.correo, 'ana@example.com')
  assert.equal((await own.put(`${pd}/v1/cc/channels/${ch.id}/flow`, { flow_id: fl.json.id })).json.error.code, 'unpublished')
  assert.equal((await own.post(`${pd}/v1/cc/flows/${fl.json.id}/publish`)).status, 200)
  assert.equal((await own.put(`${pd}/v1/cc/channels/${ch.id}/flow`, { flow_id: fl.json.id })).status, 200)
  await own.put(`${pd}/v1/cc/campaigns/${camp.json.id}`, { config: cfg })
  const vf = await visitorChat(wk, origin, 'hola')
  assert.match(vf.text, /1\. Ventas/, `el flujo no mandó el menú: ${vf.text}`)
  assert.equal(vf.done.status, 'ai_active')
  const vf2 = await chatOn(vf.token, vf.conv, '2')
  assert.match(vf2.text, /soporte/i)
  assert.ok(['waiting_human', 'human_active'].includes(vf2.done.status), 'el flujo no pasó a la cola humana')
  await own.put(`${pd}/v1/cc/channels/${ch.id}/flow`, { flow_id: null })

  // ---------- regresión: cola de la campaña sin integrantes no deja conversaciones atoradas ----------
  const emptyQ = (await own.post(`${pd}/v1/inbox/queues`, { name: 'Vacía' })).json.id
  assert.equal((await own.put(`${pd}/v1/cc/campaigns/${camp.json.id}`, { config: { ...cfg, queue_id: emptyQ } })).status, 200)
  assert.equal((await ag2.put(`${pd}/v1/cc/state`, { state: 'available' })).status, 200)
  const vq = await visitorChat(wk, origin, 'Hola, ¿me atienden?')
  assert.equal(vq.done.status, 'human_active', 'una cola sin integrantes dejó la conversación en espera')
  await ag2.put(`${pd}/v1/cc/state`, { state: 'offline' })

  // ---------- roles personalizados ----------
  const role = await own.post(`${pd}/v1/cc/roles`, { name: 'Analista de calidad', base_role: 'agent', perms: ['workspace', 'quality.evaluate'] })
  assert.equal(role.status, 200, role.text)
  assert.equal((await ag2.get(`${pd}/v1/cc/qa/forms`)).status, 403)
  assert.equal((await own.put(`${pd}/v1/cc/users/${uid('ag2')}/role`, { cc_role_id: role.json.id })).status, 200)
  assert.equal((await ag2.get(`${pd}/v1/cc/qa/forms`)).status, 200)
  assert.equal((await ag2.get(`${pd}/v1/cc/live`)).status, 403)

  // ---------- acceso: sesión única y MFA obligatorio ----------
  assert.equal((await own.put(`${pd}/v1/cc/access/settings`, { mfa_required: false, single_session: true, break_alert_min: 10 })).status, 200)
  assert.equal((await ag1.get(`${pd}/v1/auth/me`)).status, 401, 'al activar sesión única se cierran las sesiones de más')
  const s1 = (await login(`ag1@${ccName}`, pw.ag1)).br
  const s2 = (await login(`ag1@${ccName}`, pw.ag1)).br
  assert.equal((await s1.get(`${pd}/v1/auth/me`)).status, 401, 'la sesión anterior debió cerrarse')
  assert.equal((await s2.get(`${pd}/v1/auth/me`)).status, 200)
  assert.equal((await own.put(`${pd}/v1/cc/access/settings`, { mfa_required: true, single_session: false, break_alert_min: 10 })).status, 200)
  const mfa = await login(`ag2@${ccName}`, pw.ag2)
  assert.equal(mfa.state, 'enroll_totp')
  assert.equal((await mfa.br.get(`${pd}/v1/cc/me`)).json?.error?.code, 'mfa_required')
  const gl = await new Browser().post('/cc/v1/login', { login: `sup@${ccName}`, password: pw.sup })
  assert.equal(gl.json.totp, true, 'la entrada única también exige el código')
  await own.put(`${pd}/v1/cc/access/settings`, { mfa_required: false, single_session: false, break_alert_min: 10 })
  await s2.put(`${pd}/v1/cc/state`, { state: 'offline' })
})

test('telefonía v15: ritmo predictivo, firma de Twilio y token del softphone (unidad)', async () => {
  const { build } = await import('esbuild')
  const root = fileURLToPath(new URL('..', import.meta.url))
  const r = await build({
    stdin: { contents: "export * from './worker/src/telephony/pacing.ts'; export { twilioSignature, validTwilioSignature, accessToken } from './worker/src/telephony/twilio.ts'; export * from './worker/src/telephony/twiml.ts'; export { simOutcome } from './worker/src/telephony/simulated.ts'", resolveDir: root, loader: 'ts' },
    bundle: true, format: 'esm', platform: 'neutral', write: false, logLevel: 'silent',
  })
  const m = await import(`data:text/javascript;base64,${Buffer.from(r.outputFiles[0].text).toString('base64')}`)
  const base = { freeAgents: 2, inFlight: 0, attempts: 100, humans: 50, abandoned: 0, abandonTarget: 3, maxRatio: 3 }
  assert.equal(m.pacing({ ...base, mode: 'preview' }).lines, 0)
  assert.equal(m.pacing({ ...base, mode: 'progressive', freeAgents: 3, inFlight: 1 }).lines, 2)
  assert.equal(m.pacing({ ...base, mode: 'predictive', freeAgents: 0 }).lines, 0, 'sin asesores libres no se marca')
  const warm = m.pacing({ ...base, mode: 'predictive', attempts: 5, humans: 1 })
  assert.equal(warm.ratio, 1, 'calentamiento: 1 a 1')
  assert.equal(warm.lines, 2)
  const p50 = m.pacing({ ...base, mode: 'predictive', inFlight: 1 })
  assert.equal(p50.ratio, 2, 'contestación 50 % → 2 por asesor')
  assert.equal(p50.lines, 3)
  assert.equal(m.pacing({ ...base, mode: 'predictive', humans: 20 }).ratio, 3, 'tope max_ratio')
  assert.equal(m.pacing({ ...base, mode: 'predictive', abandoned: 2 }).ratio, 1.5, 'abandono 4 % con meta 3 % frena a 2 × 3/4')
  assert.equal(m.pacing({ ...base, mode: 'predictive', abandoned: 4 }).ratio, 1, 'abandono al doble de la meta → 1 a 1')
  assert.equal(m.pacing({ ...base, mode: 'auto', autoLines: 5, inFlight: 2 }).lines, 3)
  assert.equal(m.withinLegalHours({ enabled: false, weekdays: { from: '09:00', to: '21:00' }, weekend: { from: '09:00', to: '18:00' } }, 'America/Mexico_City'), true)
  // 12:00 UTC = 06:00 en CDMX: fuera del horario permitido; 20:00 UTC = 14:00: dentro
  const lh = { enabled: true, weekdays: { from: '09:00', to: '21:00' }, weekend: { from: '09:00', to: '18:00' } }
  assert.equal(m.withinLegalHours(lh, 'America/Mexico_City', Date.UTC(2026, 11, 8, 12, 0)), false)
  assert.equal(m.withinLegalHours(lh, 'America/Mexico_City', Date.UTC(2026, 11, 8, 20, 0)), true)
  // Ejemplo de la documentación de Twilio (X-Twilio-Signature)
  const params = { CallSid: 'CA1234567890ABCDE', Caller: '+14158675310', Digits: '1234', From: '+14158675310', To: '+18005551212' }
  assert.equal(await m.twilioSignature('12345', 'https://example.com/myapp.php?foo=1&bar=2', params), 'L/OH5YylLD5NRKLltdqwSvS0BnU=')
  assert.equal(await m.validTwilioSignature('12345', 'https://example.com/myapp.php?foo=1&bar=2', params, 'L/OH5YylLD5NRKLltdqwSvS0BnU='), true)
  assert.equal(await m.validTwilioSignature('12345', 'https://example.com/myapp.php?foo=1&bar=2', { ...params, Digits: '9' }, 'L/OH5YylLD5NRKLltdqwSvS0BnU='), false)
  const jwt = await m.accessToken({ accountSid: 'ACx', keySid: 'SKx', keySecret: 'secreto', appSid: 'APx', identity: 'zk_ag1', ttlSec: 60 })
  const [h, pl, sig] = jwt.split('.')
  assert.equal(JSON.parse(Buffer.from(h, 'base64url')).cty, 'twilio-fpa;v=1')
  const body = JSON.parse(Buffer.from(pl, 'base64url'))
  assert.equal(body.grants.identity, 'zk_ag1')
  assert.equal(body.grants.voice.outgoing.application_sid, 'APx')
  assert.equal(createHmac('sha256', 'secreto').update(`${h}.${pl}`).digest('base64url'), sig)
  assert.match(m.waitInConference({ room: 'cc-1', record: false }), /<Conference[^>]*startConferenceOnEnter="false"[^>]*>cc-1<\/Conference>/)
  assert.match(m.messageAndHangup('Hola & adiós'), /Hola &amp; adiós<\/Say><Hangup\/>/)
  assert.deepEqual(['5512340001', '5512340002', '5512340003', '5512340004', '5512340005', '5512340009'].map(m.simOutcome), ['no_answer', 'busy', 'machine', 'failed', 'human', 'hold'])
})

test('contact center v15: marcador predictivo simulado, entrega al asesor, abandono, tipificación automática, click-to-call, monitoreo y webhooks de Twilio', async () => {
  const slug = `tel-${run}`
  const pd = `/p/${slug}`
  const ccName = `tel-${run}`
  const t = await admin.post('/admin/v1/tenants', { name: 'Telefonía', slug, monthly_limit_usd: 20, enabled_models: [], owner_username: 'dueno', owner_password: 'ClaveDuenoTel1', products: { va: false, cc: true, cc_seats: 4, cc_name: ccName } })
  assert.equal(t.status, 200, t.text)
  const login = async (u, pw) => {
    const br = new Browser()
    const r = await br.post(`${pd}/v1/auth/login`, { email: u, password: pw })
    assert.equal(r.status, 200, `${u}: ${r.text}`)
    br.csrf = r.json.csrf
    return br
  }
  const own = await login(`dueno@${ccName}`, 'ClaveDuenoTel1')
  const bulk = await own.post(`${pd}/v1/cc/users/bulk`, { rows: [{ username: 'ag1', name: 'Ana', role: 'agent' }, { username: 'ag2', name: 'Luis', role: 'agent' }, { username: 'sup', name: 'Sofía', role: 'supervisor' }] })
  assert.equal(bulk.status, 200, bulk.text)
  const pw = Object.fromEntries(bulk.json.created.map((c) => [c.login.split('@')[0], c.password]))
  const ag1 = await login(`ag1@${ccName}`, pw.ag1)
  const ag2 = await login(`ag2@${ccName}`, pw.ag2)
  const sup = await login(`sup@${ccName}`, pw.sup)

  // Telefonía simulada (sin credenciales de Twilio): el softphone no recibe token
  const st = await ag1.get(`${pd}/v1/cc/tel/status`)
  assert.equal(st.status, 200, st.text)
  assert.equal(st.json.provider, 'simulated')
  assert.equal(st.json.token, null)
  assert.ok(st.json.missing.includes('TWILIO_API_KEY_SID'))

  // Campaña predictiva: siempre abierta, sin horario permitido (la prueba corre a cualquier hora), abandono inmediato
  const camp = (await own.post(`${pd}/v1/cc/campaigns`, { name: 'Ventas predictivo' })).json.id
  const base = (await own.get(`${pd}/v1/cc/campaigns/${camp}`)).json.config
  const dialer = { ...base.dialer, mode: 'predictive', abandon_wait_sec: 0, retries: 3, retry_gap_min: 60, daily_max: 3, amd: true, legal_hours: { ...base.dialer.legal_hours, enabled: false } }
  const cfg = { ...base, voice: true, schedule: { ...base.schedule, days: [] }, wrap_sec: 0, dialer }
  const badCode = await own.put(`${pd}/v1/cc/campaigns/${camp}`, { config: { ...cfg, dialer: { ...dialer, auto_codes: { ...dialer.auto_codes, busy: 'no_existe' } } } })
  assert.equal(badCode.json?.error?.code, 'config', 'la tipificación automática debe existir en el árbol')
  assert.equal((await own.put(`${pd}/v1/cc/campaigns/${camp}`, { config: { ...cfg, dialer: { ...dialer, auto_codes: { ...dialer.auto_codes, busy: 'no_contacto/no_contesta' } } } })).status, 200)
  assert.equal((await own.post(`${pd}/v1/cc/campaigns/${camp}/status`, { status: 'active' })).status, 200)
  // El resultado simulado sale del último dígito: 1 no contesta, 2 ocupado, 3 buzón, 4 inválido, 5–8 persona, 9 espera webhook
  const rows = [['No contesta', '5512340001'], ['Ocupado', '5512340002'], ['Buzón', '5512340003'], ['Inválido', '5512340004'], ['Persona A', '5512340005'], ['Persona B', '5512340006'], ['Excluido', '5512340007'], ['Persona C', '5512340008']].map(([name, phone]) => ({ name, phone }))
  assert.equal((await own.post(`${pd}/v1/cc/campaigns/${camp}/lists`, { name: 'Prueba', rows })).status, 200)
  assert.equal((await own.post(`${pd}/v1/cc/exclusions`, { phones: ['5512340007'] })).status, 200)

  // Solo quien maneja el marcador lo arranca
  assert.equal((await ag1.post(`${pd}/v1/cc/campaigns/${camp}/dialer`, { running: true })).status, 403)
  assert.equal((await sup.post(`${pd}/v1/cc/campaigns/${camp}/dialer`, { running: true })).status, 200)
  // Sin asesores conectados no se marca nada
  const s0 = await ag1.get(`${pd}/v1/cc/dialer/session?campaign=${camp}`)
  assert.equal(s0.status, 200, s0.text)
  assert.equal(s0.json.joined, false)
  assert.equal(s0.json.running, true)
  assert.equal((await sup.get(`${pd}/v1/cc/calls?campaign=${camp}`)).json.items.length, 0)

  // Ana se conecta: el marcador descarta no contesta, ocupado, buzón e inválido, y le pasa a Persona A
  assert.equal((await ag1.put(`${pd}/v1/cc/state`, { state: 'available' })).status, 200)
  assert.equal((await ag1.post(`${pd}/v1/cc/dialer/join`, { campaign_id: camp })).status, 200)
  const onCall = await until(async () => {
    const s = (await ag1.get(`${pd}/v1/cc/dialer/session?campaign=${camp}`)).json
    return s.call?.status === 'bridged' ? s : null
  }, 40_000)
  assert.ok(onCall, 'Ana nunca recibió una llamada')
  assert.equal(onCall.contact.name, 'Persona A')
  assert.equal(onCall.call.to, '+525512340005')
  assert.equal(onCall.joined, true)

  // Supervisión: la llamada en curso y escuchar (simulado); un asesor no puede escuchar
  const live = (await sup.get(`${pd}/v1/cc/live?campaign=${camp}`)).json
  const dc = live.dialer.campaigns.find((c) => c.campaign_id === camp)
  assert.ok(dc, JSON.stringify(live.dialer))
  assert.equal(live.dialer.provider, 'simulated')
  assert.equal(dc.running, true)
  assert.equal(dc.agents.on_call, 1)
  const talking = dc.calls.find((c) => c.status === 'bridged')
  assert.equal(talking.agent, 'Ana')
  assert.ok(dc.today.attempts >= 5 && dc.today.machines === 1, JSON.stringify(dc.today))
  assert.equal((await ag2.post(`${pd}/v1/cc/calls/${talking.id}/monitor`, { mode: 'listen' })).status, 403)
  const mon = await sup.post(`${pd}/v1/cc/calls/${talking.id}/monitor`, { mode: 'whisper' })
  assert.equal(mon.status, 200, mon.text)
  assert.equal(mon.json.simulated, true)

  // Ana cuelga y tipifica (el contacto queda en sus manos hasta tipificar)
  assert.equal((await ag1.post(`${pd}/v1/cc/calls/${onCall.call.id}/hangup`)).status, 200)
  const after = (await ag1.get(`${pd}/v1/cc/dialer/session?campaign=${camp}`)).json
  assert.equal(after.call.status, 'completed')
  assert.equal(after.contact.name, 'Persona A')
  assert.equal((await ag1.post(`${pd}/v1/cc/dialer/contacts/${after.contact.id}/result`, { code: 'contacto_efectivo/venta', form: {} })).status, 200)

  // Abandono: Persona B contesta cuando Ana ya no está libre → mensaje, se cuelga y se tipifica sola
  let ringing = null
  for (let i = 0; i < 40 && !ringing; i++) {
    await ag1.get(`${pd}/v1/cc/dialer/session?campaign=${camp}`)
    ringing = (await sup.get(`${pd}/v1/cc/calls?campaign=${camp}`)).json.items.find((c) => c.live && c.status === 'ringing')
    if (!ringing) await sleep(300)
  }
  assert.ok(ringing, 'el marcador no lanzó la siguiente llamada')
  assert.equal(ringing.to, '+525512340006')
  assert.equal((await ag1.put(`${pd}/v1/cc/state`, { state: 'break' })).status, 200)
  const abandoned = await until(async () => {
    await ag1.get(`${pd}/v1/cc/dialer/session?campaign=${camp}`)
    return (await sup.get(`${pd}/v1/cc/calls?campaign=${camp}`)).json.items.find((c) => c.id === ringing.id && c.status === 'abandoned')
  }, 15_000)
  assert.ok(abandoned, 'la llamada sin asesor libre debió quedar como abandonada')
  assert.equal(abandoned.abandoned, true)
  assert.equal(abandoned.auto_code, 'abandoned')
  const live2 = (await sup.get(`${pd}/v1/cc/live?campaign=${camp}`)).json.dialer.campaigns.find((c) => c.campaign_id === camp)
  assert.equal(live2.today.abandoned, 1)
  assert.ok(live2.today.abandon_rate > 0)
  assert.equal(live2.agents.free, 0)

  // Tipificaciones automáticas y reintentos
  const contacts = (await own.get(`${pd}/v1/cc/campaigns/${camp}/contacts`)).json.items
  const by = (n) => contacts.find((c) => c.name === n)
  assert.equal(by('No contesta').last_code, 'auto_no_contesta')
  assert.equal(by('No contesta').status, 'pending', 'no contesta vuelve a la lista')
  assert.ok(by('No contesta').next_at > Date.now() + 50 * 60_000, 'respeta el tiempo mínimo entre intentos')
  assert.equal(by('Ocupado').last_code, 'no_contacto/no_contesta', 'usa la tipificación elegida en la campaña')
  assert.equal(by('Buzón').last_code, 'auto_buzon')
  assert.equal(by('Inválido').status, 'failed')
  assert.equal(by('Persona B').last_code, 'auto_abandonada')
  assert.equal(by('Persona B').status, 'pending')
  assert.equal(by('Excluido').status, 'excluded')
  assert.equal(by('Excluido').attempts, 0, 'un número excluido nunca se marca')
  const rep = (await sup.get(`${pd}/v1/cc/reports?from=${Date.now() - 3600_000}&campaign=${camp}`)).json
  assert.ok(rep.dispositions.some((d) => d.code === 'auto_buzon'), 'las tipificaciones automáticas salen en reportes')
  assert.equal((await sup.post(`${pd}/v1/cc/campaigns/${camp}/dialer`, { running: false })).status, 200)
  await ag1.post(`${pd}/v1/cc/dialer/leave`, { campaign_id: camp })

  // Click-to-call (vista previa / manual): Luis pide el siguiente y llama con un clic
  assert.equal((await ag2.put(`${pd}/v1/cc/state`, { state: 'available' })).status, 200)
  const nx = await ag2.post(`${pd}/v1/cc/dialer/next`, { campaign_id: camp })
  assert.equal(nx.json.contact.name, 'Persona C')
  assert.equal((await ag1.post(`${pd}/v1/cc/calls/manual`, { contact_id: nx.json.contact.id })).status, 404, 'no se llama un contacto ajeno')
  const mc = await ag2.post(`${pd}/v1/cc/calls/manual`, { contact_id: nx.json.contact.id })
  assert.equal(mc.status, 200, mc.text)
  assert.equal((await ag2.post(`${pd}/v1/cc/calls/manual`, { contact_id: nx.json.contact.id })).status, 409, 'una llamada a la vez')
  const bridged = await until(async () => {
    const s = (await ag2.get(`${pd}/v1/cc/dialer/session?campaign=${camp}`)).json
    return s.call?.id === mc.json.call.id && s.call.status === 'bridged' ? s : null
  }, 15_000)
  assert.ok(bridged, 'la llamada manual no se conectó con Luis')
  assert.equal((await ag2.post(`${pd}/v1/cc/calls/${mc.json.call.id}/hangup`)).status, 200)
  assert.equal((await ag2.post(`${pd}/v1/cc/dialer/contacts/${nx.json.contact.id}/result`, { code: 'contacto_efectivo/resuelto', form: {} })).status, 200)

  // Webhooks de Twilio: sin firma se rechazan; con firma (TWILIO_AUTH_TOKEN de prueba) se aplican
  assert.equal((await own.post(`${pd}/v1/cc/campaigns/${camp}/lists`, { name: 'Webhook', rows: [{ name: 'Espera webhook', phone: '5512340009' }] })).status, 200)
  const nw = await ag2.post(`${pd}/v1/cc/dialer/next`, { campaign_id: camp })
  assert.equal(nw.json.contact.name, 'Espera webhook')
  const hc = (await ag2.post(`${pd}/v1/cc/calls/manual`, { contact_id: nw.json.contact.id })).json.call
  const sid = `SIM${hc.id.replace(/-/g, '').slice(0, 31)}`
  const hook = async (kind, params, sign = true) => {
    const path = `/v1/tel/twilio/${kind}/${hc.id}`
    const data = Object.keys(params).sort().map((k) => k + params[k]).join('')
    const sigv = createHmac('sha1', 'tw_test_token').update(BASE + path + data).digest('base64')
    const r = await fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(sign ? { 'X-Twilio-Signature': sigv } : {}) }, body: new URLSearchParams(params) })
    return { status: r.status, text: await r.text() }
  }
  assert.equal((await hook('status', { CallSid: sid, CallStatus: 'busy' }, false)).status, 403, 'sin firma')
  assert.equal((await hook('status', { CallSid: 'CAotro', CallStatus: 'busy' })).status, 403, 'otra llamada')
  const voice = await hook('voice', { CallSid: sid, CallStatus: 'in-progress' })
  assert.equal(voice.status, 200, voice.text)
  assert.match(voice.text, new RegExp(`<Conference[^>]*>cc-${hc.id}</Conference>`))
  const up = await until(async () => ((await ag2.get(`${pd}/v1/cc/dialer/session?campaign=${camp}`)).json.call?.status === 'bridged' ? true : null), 8000)
  assert.ok(up, 'al contestar (webhook) la llamada manual se conecta con quien llamó')
  assert.equal((await hook('status', { CallSid: sid, CallStatus: 'completed' })).status, 200)
  const done = (await sup.get(`${pd}/v1/cc/calls?campaign=${camp}`)).json.items.find((c) => c.id === hc.id)
  assert.equal(done.status, 'completed')
  assert.match((await hook('voice', { CallSid: sid })).text, /<Hangup\/>/, 'una llamada terminada solo cuelga')
  await ag2.post(`${pd}/v1/cc/dialer/contacts/${nw.json.contact.id}/result`, { code: 'volver_a_llamar', form: {} })
  await ag1.put(`${pd}/v1/cc/state`, { state: 'offline' })
  await ag2.put(`${pd}/v1/cc/state`, { state: 'offline' })
})

test('ivr v16: números de la troncal, elección de IVR, revisión de la configuración y TwiML (unidad)', async () => {
  const { build } = await import('esbuild')
  const root = fileURLToPath(new URL('..', import.meta.url))
  const r = await build({
    stdin: { contents: "export { addCampaign, checkIvr, ivrCampaigns, ivrConfigSchema, nextKey, partyNumber, pickIvr, sampleIvr } from './worker/src/telephony/ivr.ts'; export { renderSteps, holdLoop } from './worker/src/telephony/twiml.ts'", resolveDir: root, loader: 'ts' },
    bundle: true, format: 'esm', platform: 'neutral', mainFields: ['module', 'main'], external: ['cloudflare:workers'], write: false, logLevel: 'silent',
  })
  const m = await import(`data:text/javascript;base64,${Buffer.from(r.outputFiles[0].text.replace(/import .* from "cloudflare:workers";?/g, 'class DurableObject {}')).toString('base64')}`)
  // Número normal, URI SIP de otro proveedor o de un Asterisk, extensión y privados
  assert.equal(m.partyNumber('+525512345678'), '+525512345678')
  assert.equal(m.partyNumber('sip:5512345678@mi-troncal.sip.twilio.com'), '+525512345678')
  assert.equal(m.partyNumber('sip:%2B525512345678@10.0.0.1:5060;transport=udp'), '+525512345678')
  assert.equal(m.partyNumber('sip:101@pbx.local'), '101')
  for (const x of ['anonymous', '+266696687', 'sip:anonymous@anonymous.invalid', '', undefined]) assert.equal(m.partyNumber(x), null)

  const cfg = m.sampleIvr('Acme', [{ id: 'c1', name: 'Ventas' }, { id: 'c2', name: 'Soporte' }])
  assert.equal(m.checkIvr(cfg, new Set(['c1', 'c2'])), null)
  assert.match(m.checkIvr(cfg, new Set(['c1'])), /tecla 2 \(Soporte\): elige una campaña/)
  const withMenu = (opts) => ({ ...cfg, menus: [{ ...cfg.menus[0], options: opts }] })
  const ok = cfg.menus[0].options[0]
  assert.match(m.checkIvr(withMenu([ok, ok]), new Set(['c1', 'c2'])), /tecla 1 está repetida/)
  assert.match(m.checkIvr(withMenu([]), new Set(['c1'])), /no tiene opciones/)
  assert.match(m.checkIvr({ ...cfg, on_fail: { type: 'menu', menu_id: 'principal' } }, new Set(['c1', 'c2'])), /dando vueltas/)

  // Asociar una campaña: primera tecla libre y su frase; el de ejemplo sin campañas se reemplaza
  const plus = m.addCampaign(cfg, { id: 'c3', name: 'Cobranza' })
  assert.equal(plus.digit, '3')
  assert.match(plus.config.menus[0].prompt.text, /Para Ventas, marque 1\. .*Para Cobranza, marque 3\.$/)
  assert.deepEqual(m.ivrCampaigns(plus.config), [{ id: 'c1', via: ['tecla 1', 'si no marca nada'] }, { id: 'c2', via: ['tecla 2'] }, { id: 'c3', via: ['tecla 3'] }])
  const first = m.addCampaign(m.sampleIvr('Acme', []), { id: 'c1', name: 'V'.repeat(80) })
  assert.equal(first.config.menus[0].options.length, 1)
  assert.equal(m.checkIvr(m.ivrConfigSchema.parse(first.config), new Set(['c1'])), null)
  assert.deepEqual(m.ivrCampaigns(first.config), [{ id: 'c1', via: ['tecla 1', 'si no marca nada'] }])
  assert.equal(m.addCampaign(withMenu([...'1234567890'].map((digit) => ({ ...ok, digit }))), { id: 'c3', name: 'X' }), null, 'sin teclas libres')

  // Mapa: cajas, líneas y lo que se marca en rojo
  const { ivrGraph, trailOf } = await import('../apps/cc/ivr-graph.js')
  const camps = [{ id: 'c1', name: 'Ventas', status: 'active' }, { id: 'c2', name: 'Soporte', status: 'active' }]
  const mapa = ivrGraph(cfg, camps)
  assert.deepEqual(mapa.issues, [])
  assert.deepEqual(mapa.edges.map((e) => [e.id, e.to]), [['in|0', 'm:principal'], ['m:principal|0', 'c:c1'], ['m:principal|1', 'c:c2'], ['in|1', 'c:c1']])
  const suelto = { id: 'menu_2', name: 'Suelto', prompt: { text: 'Volver, 9.', audio_url: '' }, options: [{ digit: '9', label: 'Volver', action: { type: 'menu', menu_id: 'principal' } }] }
  const mal = ivrGraph({ ...cfg, menus: [{ ...cfg.menus[0], options: [ok, { ...ok, digit: '2', action: { type: 'campaign', campaign_id: 'archivada' } }] }, suelto] }, [{ ...camps[0], status: 'paused' }])
  for (const re of [/Ventas» no está activa/, /tecla 2: falta elegir/, /«Suelto» no llega ninguna tecla/]) assert.ok(mal.issues.some((i) => re.test(i.text)), String(re))
  const step = (status, ivr_path = '', trace = []) => ({ call: { status, ivr_path }, trace })
  assert.deepEqual(trailOf(cfg, 'principal', '2', step('waiting')), ['m:principal|1'])
  assert.deepEqual(trailOf(cfg, 'principal', '2', step('ivr')), [], 'campaña no disponible: se repite el menú')
  assert.deepEqual(trailOf(cfg, 'principal', null, step('completed', 'Sin opción válida')), ['in|1'])
  // Con pasos: cada salida es una línea; lo que falta y lo suelto, en rojo
  const paso = (id, o) => ({ id, name: id, ...o })
  const ir = (step_id) => ({ type: 'step', step_id })
  const alAsesor = { type: 'campaign', campaign_id: 'c1' }
  const conPasos = { ...cfg, menus: [{ ...cfg.menus[0], options: [{ ...ok, action: ir('pide') }] }], steps: [paso('pide', { kind: 'ask', prompt: { text: 'Marque' }, min: 1, max: 4, next: ir('consulta'), fail: { type: 'mailbox', campaign_id: 'c2' } }), paso('consulta', { kind: 'api', connection_id: 'k1', next: ir('pide'), not_found: { type: 'message', text: 'No' }, error: alAsesor }), paso('suelto', { kind: 'say', prompt: { text: '' }, next: ir('borrado') })] }
  const pasos = ivrGraph(conPasos, camps, [{ id: 'k1' }])
  assert.deepEqual(pasos.edges.filter((e) => e.from.startsWith('s:')).map((e) => [e.id, e.to]), [['s:pide|0', 's:consulta'], ['s:pide|1', 'v:c2'], ['s:consulta|0', 's:pide'], ['s:consulta|1', 't:s:consulta:1'], ['s:consulta|2', 'c:c1']])
  assert.deepEqual(pasos.issues.map((i) => i.node), ['s:suelto', 's:suelto', 's:suelto'])
  assert.match(ivrGraph(conPasos, camps).issues.map((i) => i.text).join(), /elige la conexión a tu API/)

  const row = (id, numbers) => ({ id, config_json: JSON.stringify({ ...cfg, numbers }) })
  const rows = [row('todos', []), row('propio', ['+525500000001'])]
  assert.equal(m.pickIvr(rows, '+525500000001').id, 'propio')
  assert.equal(m.pickIvr(rows, '+525500000009').id, 'todos')
  assert.equal(m.pickIvr([rows[1]], '+525500000009'), null)

  const u = { room: 'cc-1', key: 'https://x/ivr/1', hold: 'https://x/hold/1', conf: 'https://x/conf/1' }
  const g = m.renderSteps([{ do: 'say', text: 'Hola & bienvenido' }, { do: 'gather', prompt: [{ do: 'play', url: 'https://x/a.mp3?a=1&b=2' }], timeout_sec: 6, hash: false }], u)
  assert.match(g, /Hola &amp; bienvenido<\/Say><Gather input="dtmf" numDigits="1" timeout="6" action="https:\/\/x\/ivr\/1" method="POST" actionOnEmptyResult="true"><Play>https:\/\/x\/a\.mp3\?a=1&amp;b=2<\/Play><\/Gather>/)
  assert.match(m.renderSteps([{ do: 'gather', prompt: [], timeout_sec: 6, hash: true }], u), /finishOnKey=""/, 'con «#» como opción no debe terminar la captura')
  assert.match(m.holdLoop([{ do: 'play', url: 'https://x/m.mp3' }], u.hold), /<Play>https:\/\/x\/m\.mp3<\/Play><Redirect method="POST">https:\/\/x\/hold\/1<\/Redirect>/)
})

test('contact center v16: IVR de entrada sin IA (menú, submenú, campaña, cola, asesor, horario, abandono y webhooks firmados)', async () => {
  const slug = `ivr-${run}`
  const pd = `/p/${slug}`
  const ccName = `ivr-${run}`
  const t = await admin.post('/admin/v1/tenants', { name: 'Línea', slug, monthly_limit_usd: 20, enabled_models: [], owner_username: 'dueno', owner_password: 'ClaveDuenoIvr1', products: { va: false, cc: true, cc_seats: 4, cc_name: ccName } })
  assert.equal(t.status, 200, t.text)
  const login = async (u, pw) => {
    const br = new Browser()
    const r = await br.post(`${pd}/v1/auth/login`, { email: u, password: pw })
    assert.equal(r.status, 200, `${u}: ${r.text}`)
    br.csrf = r.json.csrf
    return br
  }
  const own = await login(`dueno@${ccName}`, 'ClaveDuenoIvr1')
  const bulk = await own.post(`${pd}/v1/cc/users/bulk`, { rows: [{ username: 'ag1', name: 'Ana', role: 'agent' }, { username: 'ag2', name: 'Luis', role: 'agent' }] })
  const pw = Object.fromEntries(bulk.json.created.map((c) => [c.login.split('@')[0], c.password]))
  const ag1 = await login(`ag1@${ccName}`, pw.ag1)
  const ag2 = await login(`ag2@${ccName}`, pw.ag2)

  // Dos campañas de solo entrantes y una cerrada por horario
  const campaign = async (name, patch = {}) => {
    const id = (await own.post(`${pd}/v1/cc/campaigns`, { name })).json.id
    const c = (await own.get(`${pd}/v1/cc/campaigns/${id}`)).json.config
    const put = await own.put(`${pd}/v1/cc/campaigns/${id}`, { config: { ...c, voice: true, wrap_sec: 0, schedule: { ...c.schedule, days: [] }, dialer: { ...c.dialer, mode: 'inbound' }, ...patch } })
    assert.equal(put.status, 200, put.text)
    assert.equal((await own.post(`${pd}/v1/cc/campaigns/${id}/status`, { status: 'active' })).status, 200)
    return id
  }
  const ventas = await campaign('Ventas')
  const soporte = await campaign('Soporte')
  const otroDia = (new Date().getUTCDay() + 3) % 7
  const cerrada = await campaign('Cobranza', { schedule: { tz: 'America/Mexico_City', days: [{ d: otroDia, from: '09:00', to: '10:00' }], off_hours: 'message', off_message: 'Cobranza abre otro día.' } })
  assert.equal((await own.post(`${pd}/v1/cc/campaigns/${ventas}/dialer`, { running: true })).status, 400, 'solo entrantes no marca')

  // Alta: nace en pausa con las campañas activas; un asesor no lo configura
  assert.equal((await ag1.get(`${pd}/v1/cc/ivrs`)).status, 403)
  const ivr = (await own.post(`${pd}/v1/cc/ivrs`, { name: 'Línea principal' })).json.id
  const got = (await own.get(`${pd}/v1/cc/ivrs/${ivr}`)).json
  assert.equal(got.status, 'paused')
  assert.equal(got.config.menus[0].options.length, 3)
  const camp = (id) => ({ type: 'campaign', campaign_id: id })
  const config = {
    ...got.config,
    greeting: { text: 'Gracias por llamar a Línea.', audio_url: '' },
    menus: [
      { id: 'principal', name: 'Menú principal', prompt: { text: 'Ventas, 1. Soporte, 2. Cobranza, 3.', audio_url: '' }, options: [{ digit: '1', label: 'Ventas', action: camp(ventas) }, { digit: '2', label: 'Soporte', action: { type: 'menu', menu_id: 'soporte' } }, { digit: '3', label: 'Cobranza', action: camp(cerrada) }] },
      { id: 'soporte', name: 'Soporte', prompt: { text: 'Internet, 1. Volver, 9.', audio_url: '' }, options: [{ digit: '1', label: 'Internet', action: camp(soporte) }, { digit: '9', label: 'Volver', action: { type: 'menu', menu_id: 'principal' } }] },
    ],
    max_tries: 2,
    on_fail: { type: 'message', text: 'No recibimos su opción. Hasta luego.' },
    queue: { ...got.config.queue, max_wait_sec: 15, timeout_message: 'Llame más tarde.' },
  }
  const save = (status, c = config, id = ivr) => own.put(`${pd}/v1/cc/ivrs/${id}`, { name: 'Línea principal', status, config: c })
  const broken = { ...config, menus: [config.menus[0]] }
  assert.match((await save('paused', broken)).json.problem, /elige un submenú/, 'en pausa se guarda a medias y avisa')
  assert.equal((await save('active', broken)).status, 400, 'incompleto no se activa')
  assert.equal((await save('active')).status, 200)
  const ivr2 = (await own.post(`${pd}/v1/cc/ivrs`, { name: 'Otro' })).json.id
  assert.equal((await save('active', config, ivr2)).json.error.code, 'default', 'dos IVR no pueden atender todos los números')
  assert.match((await save('active', { ...config, numbers: ['+525500000077'] }, ivr2)).text, /no está dado de alta/, 'solo números del inventario')
  const [{ id: ccRow }] = await ccsOf(t.json.id)
  assert.equal((await admin.post(`/admin/v1/tenants/${t.json.id}/contact-centers/${ccRow}/numbers`, { number: '55 0000 0077', can_in: true, can_out: false })).status, 200)
  assert.equal((await save('active', { ...config, numbers: ['+525500000077'] }, ivr2)).status, 200)
  assert.equal((await own.del(`${pd}/v1/cc/ivrs/${ivr2}`)).status, 400, 'activo no se borra')

  // Campaña desde la lista: al crear y con «Asociar campaña»
  assert.equal((await own.post(`${pd}/v1/cc/ivrs`, { name: 'Pedidos', campaign_id: 'no-existe' })).status, 404)
  const ivr3 = (await own.post(`${pd}/v1/cc/ivrs`, { name: 'Pedidos', campaign_id: soporte })).json.id
  const link = (br, campaign_id) => br.post(`${pd}/v1/cc/ivrs/${ivr3}/campaigns`, { campaign_id })
  assert.equal((await link(ag1, ventas)).status, 403)
  assert.equal((await link(own, 'no-existe')).status, 404)
  assert.equal((await link(own, ventas)).json.digit, '2')
  assert.equal((await link(own, ventas)).json.error.code, 'exists')
  const li = (await own.get(`${pd}/v1/cc/ivrs`)).json.items.find((i) => i.id === ivr3)
  assert.deepEqual(li.campaigns.map((c) => [c.name, c.via]), [['Soporte', ['tecla 1', 'si no marca nada']], ['Ventas', ['tecla 2']]])
  assert.equal(li.status, 'paused')
  assert.equal(li.next_key, '3')
  assert.equal((await own.del(`${pd}/v1/cc/ivrs/${ivr3}`)).status, 200)

  // ---- Prueba sin teléfono: submenú → Soporte → cola → Ana ----
  const start = await own.post(`${pd}/v1/cc/ivrs/${ivr}/test`, { from: '55 1111 2222' })
  assert.equal(start.status, 200, start.text)
  const cid = start.json.call.id
  assert.equal(start.json.call.to, '+525511112222')
  assert.equal(start.json.steps[0].text, 'Gracias por llamar a Línea.')
  assert.equal(start.json.steps[1].do, 'gather')
  const press = (id, digit) => own.post(`${pd}/v1/cc/ivr-test/${id}/key`, { digit })
  const bad = (await press(cid, '7')).json
  assert.match(bad.steps[0].text, /no es válida/)
  assert.equal((await press(cid, '2')).json.steps[0].prompt[0].text, 'Internet, 1. Volver, 9.')
  const queued = (await press(cid, '1')).json
  assert.equal(queued.call.status, 'waiting')
  assert.equal(queued.campaign, 'Soporte')
  assert.equal(queued.position, 1)
  // Ana está en Ventas: la llamada de Soporte no le llega
  await ag1.put(`${pd}/v1/cc/state`, { state: 'available' })
  await ag1.post(`${pd}/v1/cc/dialer/join`, { campaign_id: ventas })
  const sv = (await ag1.get(`${pd}/v1/cc/dialer/session?campaign=${ventas}`)).json
  assert.equal(sv.call, null)
  assert.equal(sv.inbound.ivr, true)
  assert.ok(Math.abs(Number((await ag1.get(`${pd}/v1/cc/me`)).headers.get('x-now')) - Date.now()) < 10_000, 'falta la hora del servidor')
  // La sesión dice el estado real: si quedó desconectada, la pantalla lo avisa en vez de esperar una llamada que no llega
  assert.equal(sv.state, 'available')
  await ag1.put(`${pd}/v1/cc/state`, { state: 'offline' })
  assert.equal((await ag1.get(`${pd}/v1/cc/dialer/session?campaign=${ventas}`)).json.state, 'offline')
  await ag1.put(`${pd}/v1/cc/state`, { state: 'available' })
  assert.equal((await own.get(`${pd}/v1/cc/ivr-test/${cid}`)).json.call.status, 'waiting')
  // Pasa a Soporte y la recibe, con el recorrido y su contacto para tipificar
  await ag1.post(`${pd}/v1/cc/dialer/join`, { campaign_id: soporte })
  const s1 = await until(async () => {
    const s = (await ag1.get(`${pd}/v1/cc/dialer/session?campaign=${soporte}`)).json
    return s.call?.status === 'bridged' && s.contact ? s : null
  }, 10_000)
  assert.ok(s1, 'Ana no recibió la entrante')
  assert.equal(s1.call.direction, 'in')
  assert.equal(s1.call.ivr_path, '2 Soporte › 1 Internet')
  assert.equal(s1.contact.phone, '525511112222')
  assert.equal((await own.get(`${pd}/v1/cc/ivr-test/${cid}`)).json.agent, 'Ana')
  const lv = (await own.get(`${pd}/v1/cc/live?campaign=${soporte}`)).json.dialer.campaigns.find((c) => c.campaign_id === soporte)
  assert.deepEqual([lv.inbound.offered, lv.inbound.answered, lv.today.attempts], [1, 1, 0], 'las entrantes no cuentan como intentos del marcador')
  assert.equal((await ag1.post(`${pd}/v1/cc/calls/${cid}/hangup`)).status, 200)
  assert.equal((await ag1.post(`${pd}/v1/cc/dialer/contacts/${s1.contact.id}/result`, { code: 'contacto_efectivo/resuelto', form: {} })).status, 200)

  // Campaña fuera de horario y sin marcar nada
  const c2 = (await own.post(`${pd}/v1/cc/ivrs/${ivr}/test`, {})).json.call
  assert.equal(c2.to, 'privado')
  const closed = (await press(c2.id, '3')).json
  assert.deepEqual(closed.steps, [{ do: 'say', text: 'Cobranza abre otro día.' }, { do: 'hangup' }])
  assert.equal(closed.call.live, false)
  const c3 = (await own.post(`${pd}/v1/cc/ivrs/${ivr}/test`, {})).json.call
  assert.equal((await press(c3.id, null)).json.steps[0].do, 'gather', 'primer silencio: repite el menú')
  assert.equal((await press(c3.id, null)).json.steps[0].text, 'No recibimos su opción. Hasta luego.')

  // ---- Webhooks firmados, como los manda Twilio ----
  const ccId = (await own.get(`${pd}/v1/cc/tel/status`)).json.inbound_url.split('/').pop()
  const tid = (await own.get(`${pd}/v1/cc/tel/status`)).json.inbound_url.split('/').at(-2)
  const hook = async (path, params, sign = true) => {
    const p = `/v1/tel/twilio/${path}`
    const data = Object.keys(params).sort().map((k) => k + params[k]).join('')
    const sig = createHmac('sha1', 'tw_test_token').update(BASE + p + data).digest('base64')
    const r = await fetch(BASE + p, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(sign ? { 'X-Twilio-Signature': sig } : {}) }, body: new URLSearchParams(params) })
    return { status: r.status, text: await r.text() }
  }
  const inboundPath = `inbound/${tid}/${ccId}`
  const idIn = (xml) => xml.match(/\/ivr\/([0-9a-f-]{36})/)?.[1]
  const callOf = async (id) => (await own.get(`${pd}/v1/cc/ivr-calls`)).json.items.find((c) => c.id === id)
  assert.equal((await hook(inboundPath, { CallSid: 'CA1', From: '+525533334444', To: '+525500000001' }, false)).status, 403, 'sin firma')
  const w1 = await hook(inboundPath, { CallSid: 'CA1', From: '+525533334444', To: '+525500000001' })
  assert.match(w1.text, /Gracias por llamar a Línea\.<\/Say><Gather /)
  const id1 = idIn(w1.text)
  assert.equal(idIn((await hook(inboundPath, { CallSid: 'CA1', From: '+525533334444', To: '+525500000001' })).text), id1, 'un reintento no duplica la llamada')
  assert.equal((await hook(`ivr/${id1}`, { CallSid: 'CAotro', Digits: '1' })).status, 403, 'otra llamada')
  const q1 = await hook(`ivr/${id1}`, { CallSid: 'CA1', Digits: '1' })
  assert.match(q1.text, new RegExp(`<Conference [^>]*waitUrl="[^"]*/hold/${id1}"[^>]*>cc-${id1}</Conference>`))
  // Segunda en la fila, por troncal SIP de otro proveedor
  const w2 = await hook(inboundPath, { CallSid: 'CA2', From: 'sip:5533335555@10.0.0.1', To: 'sip:+525500000001@linea.sip.twilio.com' })
  const id2 = idIn(w2.text)
  await hook(`ivr/${id2}`, { CallSid: 'CA2', Digits: '1' })
  const h2 = await hook(`hold/${id2}`, { CallSid: 'CA2' })
  assert.match(h2.text, /número 2 en la fila\.<\/Say><Play>[^<]*\/v1\/tel\/hold\.mp3<\/Play><Redirect/)
  assert.equal((await callOf(id2)).to, '+525533335555')
  const mp3 = await fetch(`${BASE}/v1/tel/hold.mp3`)
  assert.equal(mp3.headers.get('content-type'), 'audio/mpeg')
  assert.ok((await mp3.arrayBuffer()).byteLength > 50_000)
  // La segunda cuelga en la fila: abandonada, una sola vez
  await hook(`conf/${id2}`, { StatusCallbackEvent: 'participant-leave', CallSid: 'CA2' })
  await hook('inbound-status', { CallSid: 'CA2', CallStatus: 'completed' })
  assert.deepEqual([(await callOf(id2)).status, (await callOf(id2)).abandoned], ['abandoned', true])

  // Luis la toma pero nunca entra (se le cerró la pestaña): vuelve a la cola y la atiende Ana
  await ag1.post(`${pd}/v1/cc/dialer/leave`, { campaign_id: soporte })
  await ag2.put(`${pd}/v1/cc/state`, { state: 'available' })
  await ag2.post(`${pd}/v1/cc/dialer/join`, { campaign_id: ventas })
  const took = await until(async () => ((await ag2.get(`${pd}/v1/cc/dialer/session?campaign=${ventas}`)).json.call?.id === id1 ? true : null), 8000)
  assert.ok(took, 'Luis no recibió la entrante')
  await sleep(1700)
  assert.match((await hook(`hold/${id1}`, { CallSid: 'CA1' })).text, /número 1 en la fila/)
  const l2 = (await ag2.get(`${pd}/v1/cc/dialer/session?campaign=${ventas}`)).json
  assert.deepEqual([l2.joined, l2.call, l2.contact], [false, null, null], 'Luis sale y no se queda con el contacto')
  await ag1.post(`${pd}/v1/cc/dialer/join`, { campaign_id: ventas })
  const a2 = await until(async () => {
    const s = (await ag1.get(`${pd}/v1/cc/dialer/session?campaign=${ventas}`)).json
    return s.call?.id === id1 && s.contact ? s : null
  }, 8000)
  assert.ok(a2, 'Ana no recibió la llamada devuelta a la cola')
  assert.equal(a2.contact.phone, '525533334444')
  // El supervisor o el asesor que sale de la sala no la cierra; la sala cerrada sí
  await hook(`conf/${id1}`, { StatusCallbackEvent: 'participant-leave', CallSid: 'CAsupervisor' })
  assert.equal((await callOf(id1)).status, 'bridged')
  await hook(`conf/${id1}`, { StatusCallbackEvent: 'conference-end' })
  assert.equal((await callOf(id1)).status, 'completed')
  assert.equal((await ag1.post(`${pd}/v1/cc/dialer/contacts/${a2.contact.id}/result`, { code: 'volver_a_llamar', form: {} })).json.status, 'pending')
  await ag1.post(`${pd}/v1/cc/dialer/leave`, { campaign_id: ventas })

  // ---- El formulario ya conoce a quien llama ----
  const field = (key, label, type = 'text', options = []) => ({ key, label, type, required: false, options })
  const setFormOf = async (id, form) => {
    const lib = await own.post(`${pd}/v1/cc/forms`, { name: `Formulario ${form.length}-${form.at(-1).options.length}`, form })
    assert.equal(lib.status, 200, lib.text)
    assert.equal((await own.put(`${pd}/v1/cc/campaigns/${id}`, { form_id: lib.json.id })).status, 200)
  }
  // Como los arma la gente: «Teléfono» de tipo texto y antes otro campo de tipo teléfono
  const fields = [field('nombre', 'Nombre'), field('emial', 'Emial'), field('contacto_2', 'Contacto 2', 'phone'), field('telefono', 'Teléfono'), field('plan', 'Plan', 'list', ['Básico', 'Pro'])]
  await setFormOf(ventas, fields)
  const attend = async (br, sid, from, digit, camp) => {
    await br.put(`${pd}/v1/cc/state`, { state: 'available' })
    assert.equal((await br.post(`${pd}/v1/cc/dialer/join`, { campaign_id: camp })).status, 200)
    const id = idIn((await hook(inboundPath, { CallSid: sid, From: from, To: '+525500000001' })).text)
    await hook(`ivr/${id}`, { CallSid: sid, Digits: digit })
    const s = await until(async () => {
      const x = (await br.get(`${pd}/v1/cc/dialer/session?campaign=${camp}`)).json
      return x.call?.id === id && x.contact ? x : null
    }, 8000)
    assert.ok(s, `no llegó la llamada ${sid}`)
    const known = await br.get(`${pd}/v1/cc/dialer/contacts/${s.contact.id}/form`)
    assert.equal(known.status, 200, known.text)
    return { id, contact: s.contact, known: known.json, done: async (form) => {
      await br.post(`${pd}/v1/cc/calls/${id}/hangup`)
      assert.equal((await br.post(`${pd}/v1/cc/dialer/contacts/${s.contact.id}/result`, { code: 'contacto_efectivo/resuelto', form })).status, 200)
      await br.post(`${pd}/v1/cc/dialer/leave`, { campaign_id: camp })
    } }
  }
  const k1 = await attend(ag1, 'CAk1', '+525533339999', '1', ventas)
  const { fields: asked, logo, script, name_key, ...known } = k1.known
  assert.deepEqual([asked.map((f) => f.key), logo, script, name_key], [fields.map((f) => f.key), null, [], 'nombre'])
  assert.deepEqual(known, { form: { telefono: '+525533339999' }, name: null, saved_at: null, draft: null }, 'primera vez: solo el número')
  assert.equal((await ag2.get(`${pd}/v1/cc/dialer/contacts/${k1.contact.id}/form`)).status, 404, 'solo quien lo atiende')
  await k1.done({ nombre: 'Rosa Díaz', emial: 'rosa@correo.mx', telefono: '5511112222', plan: 'Pro' })
  // Vuelve a llamar y la atiende otra persona
  const k2 = await attend(ag2, 'CAk2', '+525533339999', '1', ventas)
  assert.deepEqual(k2.known.form, { nombre: 'Rosa Díaz', emial: 'rosa@correo.mx', telefono: '+525533339999', plan: 'Pro' })
  assert.ok(k2.known.saved_at)
  assert.deepEqual([k2.contact.id, k2.contact.name], [k1.contact.id, 'Rosa Díaz'], 'el contacto ya tiene nombre')
  await k2.done({ ...k2.known.form, nombre: 'Rosa Díaz Luna', emial: '' })
  // La opción ya no existe: no se arrastra. Lo que se corrigió o se borró, tampoco
  await setFormOf(ventas, fields.map((x) => (x.key === 'plan' ? { ...x, options: ['Básico'] } : x)))
  const k3 = await attend(ag1, 'CAk3', '+525533339999', '1', ventas)
  assert.deepEqual([k3.known.form, k3.contact.name], [{ nombre: 'Rosa Díaz Luna', telefono: '+525533339999' }, 'Rosa Díaz Luna'])
  await k3.done({})
  // Otro número no ve nada de ella
  const k4 = await attend(ag1, 'CAk4', '+525533330000', '1', ventas)
  assert.deepEqual(k4.known.form, { telefono: '+525533330000' })
  await k4.done({})

  // Cuelga en el menú · espera máxima cumplida sin nadie conectado
  const id3 = idIn((await hook(inboundPath, { CallSid: 'CA3', From: '+525533336666', To: '+525500000001' })).text)
  await hook('inbound-status', { CallSid: 'CA3', CallStatus: 'completed' })
  assert.equal((await callOf(id3)).status, 'completed')
  const id4 = idIn((await hook(inboundPath, { CallSid: 'CA4', From: '+525533337777', To: '+525500000001' })).text)
  await hook(`ivr/${id4}`, { CallSid: 'CA4', Digits: '1' })
  await sleep(15_200)
  await hook(`hold/${id4}`, { CallSid: 'CA4' })
  const gone = await until(async () => ((await callOf(id4)).status === 'abandoned' ? true : null), 5000)
  assert.ok(gone, 'cumplida la espera máxima se despide y cuelga')

  // Los datos de conexión solo los ve un administrador, y la entrada con clave del número de prueba ya no existe
  const st = (await own.get(`${pd}/v1/cc/tel/status`)).json
  assert.ok(st.inbound_url && st.inbound_status_url)
  assert.equal(st.trial_url, undefined)
  const stAgent = (await ag1.get(`${pd}/v1/cc/tel/status`)).json
  assert.equal(stAgent.inbound_url, undefined, 'el asesor no ve los datos de la troncal')
  assert.equal(stAgent.inbound_status_url, undefined)
  const ag2id = (await ag2.get(`${pd}/v1/inbox/bootstrap`)).json.me.id
  const editorIvr = (await own.post(`${pd}/v1/cc/roles`, { name: 'Editor de IVR', base_role: 'agent', perms: ['workspace', 'flows.manage', 'dialer.manage'] })).json.id
  assert.equal((await own.put(`${pd}/v1/cc/users/${ag2id}/role`, { cc_role_id: editorIvr })).status, 200)
  assert.equal((await ag2.get(`${pd}/v1/cc/ivrs`)).status, 200)
  assert.equal((await ag2.get(`${pd}/v1/cc/tel/status`)).json.inbound_url, undefined, 'edita el IVR, pero no es administrador')
  assert.equal((await own.put(`${pd}/v1/cc/users/${ag2id}/role`, { cc_role_id: null })).status, 200)
  const oldKey = createHmac('sha256', 'tw_test_token').update(`zentekia-numero-de-prueba:${tid}:${ccId}`).digest('hex').slice(0, 40)
  assert.equal((await hook(`prueba/${oldKey}/${inboundPath}`, { CallSid: 'CAprueba', From: '+525533331234' }, false)).status, 403, 'la clave de prueba ya no abre nada')

  // Fuera de horario del IVR · IVR en pausa: vuelve al reparto directo de antes
  assert.equal((await save('active', { ...config, schedule: { ...config.schedule, days: [{ d: otroDia, from: '09:00', to: '10:00' }], closed_message: 'Cerrado por hoy.' } })).status, 200)
  assert.match((await hook(inboundPath, { CallSid: 'CA5', From: '+525533338888', To: '+525500000001' })).text, /Cerrado por hoy\.<\/Say><Hangup\/>/)
  assert.equal((await save('paused')).status, 200)
  assert.match((await hook(inboundPath, { CallSid: 'CA6', From: '+525533339999', To: '+525500000001' })).text, /asesores están ocupados/)

  // Otro cliente no ve ni prueba este IVR
  const o = await admin.post('/admin/v1/tenants', { name: 'Ajeno', slug: `ivrx-${run}`, monthly_limit_usd: 20, enabled_models: [], owner_username: 'dueno', owner_password: 'ClaveDuenoIvr2', products: { va: false, cc: true, cc_seats: 1, cc_name: `ivrx-${run}` } })
  assert.equal(o.status, 200, o.text)
  const other = new Browser()
  other.csrf = (await other.post(`/p/ivrx-${run}/v1/auth/login`, { email: `dueno@ivrx-${run}`, password: 'ClaveDuenoIvr2' })).json.csrf
  assert.equal((await other.get(`/p/ivrx-${run}/v1/cc/ivrs/${ivr}`)).status, 404)
  assert.equal((await other.post(`/p/ivrx-${run}/v1/cc/ivrs/${ivr}/test`, {})).status, 404)
  await ag1.put(`${pd}/v1/cc/state`, { state: 'offline' })
  await ag2.put(`${pd}/v1/cc/state`, { state: 'offline' })
})

/* ---------- seguridad: accesos, 2FA, permisos y países del marcador ---------- */
test('contact center v20: historial de llamadas y grabaciones (copia a R2, permisos, ligas, registro, borrado y conservación)', async (t) => {
  // Twilio simulado: entrega el mp3 y acepta el borrado; primero falla para probar el reintento
  const audio = Buffer.from(Array.from({ length: 5000 }, (_, i) => i % 251))
  const tw = { gets: [], deletes: [], fail: false }
  const srv = createServer((q, r) => {
    const sid = q.url.match(/^\/2010-04-01\/Accounts\/AC_test\/Recordings\/(RE[0-9a-f]{32})\.(mp3|json)$/)?.[1]
    if (!sid || q.headers.authorization !== `Basic ${Buffer.from('AC_test:tw_test_token').toString('base64')}`) return r.writeHead(401).end()
    if (tw.fail) return r.writeHead(500).end()
    if (q.method === 'DELETE') return tw.deletes.push(sid), r.writeHead(204).end()
    tw.gets.push(sid)
    r.writeHead(200, { 'Content-Type': 'audio/mpeg' }).end(audio)
  })
  await new Promise((ok) => srv.listen(8797, '127.0.0.1', ok))
  t.after(() => srv.close())
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const until = async (fn, ms = 15_000) => {
    for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) {
      const v = await fn()
      if (v) return v
    }
    return null
  }

  const slug = `rec-${run}`
  const pd = `/p/${slug}`
  const ccName = `rec-${run}`
  assert.equal((await admin.post('/admin/v1/tenants', { name: 'Grabaciones', slug, monthly_limit_usd: 20, enabled_models: [], owner_username: 'dueno', owner_password: 'ClaveDuenoRec1', products: { va: false, cc: true, cc_seats: 4, cc_name: ccName } })).status, 200)
  const login = async (u, pw) => {
    const br = new Browser()
    const r = await br.post(`${pd}/v1/auth/login`, { email: u, password: pw })
    assert.equal(r.status, 200, `${u}: ${r.text}`)
    br.csrf = r.json.csrf
    return br
  }
  const own = await login(`dueno@${ccName}`, 'ClaveDuenoRec1')
  const bulk = await own.post(`${pd}/v1/cc/users/bulk`, { rows: [{ username: 'ag1', name: 'Ana', role: 'agent' }, { username: 'ag2', name: 'Luis', role: 'agent' }, { username: 'sup', name: 'Sofía', role: 'supervisor' }] })
  const pw = Object.fromEntries(bulk.json.created.map((c) => [c.login.split('@')[0], c.password]))
  const ag1 = await login(`ag1@${ccName}`, pw.ag1)
  const ag2 = await login(`ag2@${ccName}`, pw.ag2)
  const sup = await login(`sup@${ccName}`, pw.sup)
  const camp = (await own.post(`${pd}/v1/cc/campaigns`, { name: 'Ventas' })).json.id
  const camp2 = (await own.post(`${pd}/v1/cc/campaigns`, { name: 'Otra' })).json.id
  const base = (await own.get(`${pd}/v1/cc/campaigns/${camp}`)).json.config
  const config = { ...base, voice: true, schedule: { ...base.schedule, days: [] }, wrap_sec: 0, dialer: { ...base.dialer, mode: 'preview', record: true, legal_hours: { ...base.dialer.legal_hours, enabled: false } } }
  assert.equal((await own.put(`${pd}/v1/cc/campaigns/${camp}`, { config })).status, 200)
  assert.equal((await own.post(`${pd}/v1/cc/campaigns/${camp}/status`, { status: 'active' })).status, 200)
  // Terminan en 9: la llamada simulada espera al webhook
  assert.equal((await own.post(`${pd}/v1/cc/campaigns/${camp}/lists`, { name: 'L', rows: [{ name: 'Carla', phone: '5512341119' }, { name: 'Diego', phone: '5512342229' }] })).status, 200)

  const hook = async (call, kind, params, sign = true) => {
    const path = `/v1/tel/twilio/${kind}/${call.id}`
    const p = { CallSid: `SIM${call.id.replace(/-/g, '').slice(0, 31)}`, ...params }
    const data = Object.keys(p).sort().map((k) => k + p[k]).join('')
    const sig = createHmac('sha1', 'tw_test_token').update(BASE + path + data).digest('base64')
    const r = await fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(sign ? { 'X-Twilio-Signature': sig } : {}) }, body: new URLSearchParams(p) })
    return { status: r.status, text: await r.text() }
  }
  // Llamada completa: el asesor pide el contacto, llama, contestan y cuelga
  const talk = async (br, name) => {
    assert.equal((await br.put(`${pd}/v1/cc/state`, { state: 'available' })).status, 200)
    const nx = await br.post(`${pd}/v1/cc/dialer/next`, { campaign_id: camp })
    assert.equal(nx.json.contact?.name, name, nx.text)
    const c = (await br.post(`${pd}/v1/cc/calls/manual`, { contact_id: nx.json.contact.id })).json.call
    const xml = (await hook(c, 'voice', { CallStatus: 'in-progress' })).text
    assert.match(xml, /record="record-from-start"/, 'la campaña graba')
    assert.match(xml, new RegExp(`recordingStatusCallback="[^"]+/recording/${c.id}"`))
    assert.ok(await until(async () => (await br.get(`${pd}/v1/cc/dialer/session?campaign=${camp}`)).json.call?.status === 'bridged'))
    assert.equal((await hook(c, 'status', { CallStatus: 'completed' })).status, 200)
    return { ...c, contact_id: nx.json.contact.id }
  }
  const c1 = await talk(ag1, 'Carla')
  const c2 = await talk(ag2, 'Diego')
  const sid1 = `RE${'a'.repeat(32)}`
  const sid2 = `RE${'b'.repeat(32)}`
  const done = (sid) => ({ RecordingSid: sid, RecordingUrl: `https://malo.example/${sid}`, RecordingStatus: 'completed', RecordingDuration: '42' })
  const log = async (br, q = '') => {
    const r = await br.get(`${pd}/v1/cc/call-log?${q}`)
    assert.equal(r.status, 200, r.text)
    return r.json
  }

  // Aviso sin firma: no se registra. Con firma: se copia a R2 y se borra de Twilio, una sola vez aunque el aviso se repita
  assert.equal((await hook(c1, 'recording', done(sid1), false)).status, 403)
  assert.equal((await log(ag1)).items[0].recordings.length, 0)
  assert.equal((await hook(c1, 'recording', done(sid1))).status, 200)
  assert.ok(await until(() => tw.deletes.includes(sid1)), 'el original se borra de Twilio al tener la copia')
  assert.equal((await hook(c1, 'recording', done(sid1))).status, 200)
  await sleep(300)
  assert.equal(tw.gets.length, 1)
  // Twilio falla: la grabación queda registrada y no se borra el original
  tw.fail = true
  assert.equal((await hook(c2, 'recording', done(sid2))).status, 200)
  await sleep(500)
  tw.fail = false
  assert.ok(!tw.deletes.includes(sid2))

  // Asesor: solo sus llamadas, aunque pida las de otro. Supervisor y administrador: todas, con filtros
  const mine = await log(ag1, `agent=${c2.agent_user_id ?? 'x'}`)
  assert.equal(mine.all, false)
  assert.equal(mine.agents.length, 0)
  assert.deepEqual(mine.items.map((x) => x.id), [c1.id])
  assert.equal(mine.items[0].contact_name, 'Carla')
  assert.equal(mine.items[0].campaign, 'Ventas')
  assert.equal(mine.items[0].recordings[0].duration_sec, 42)
  assert.equal(mine.items[0].recordings[0].can_listen, true)
  const every = await log(sup)
  assert.equal(every.all, true)
  assert.equal(every.can_manage, false)
  assert.deepEqual(every.items.map((x) => x.id), [c2.id, c1.id])
  assert.equal((await log(own)).can_manage, true)
  const luis = every.agents.find((u) => u.name === 'Luis').id
  const ids = async (q) => (await log(sup, q)).items.map((x) => x.id)
  assert.deepEqual(await ids(`agent=${luis}`), [c2.id])
  assert.deepEqual(await ids('phone=1234-1119'), [c1.id])
  assert.deepEqual(await ids(`campaign=${camp2}`), [])
  assert.deepEqual(await ids(`from=${Date.now() + 60_000}`), [])
  assert.deepEqual(await ids(`to=${Date.now() - 3600_000}`), [])
  assert.deepEqual(await ids('dir=in'), [])
  assert.equal((await ids('rec=1')).length, 2)
  const r1 = mine.items[0].recordings[0].id
  const r2 = every.items[0].recordings[0].id

  // Escuchar: liga firmada, por tramos, y solo sirve en la sesión de quien la sacó
  assert.equal((await ag2.post(`${pd}/v1/cc/recordings/${r1}/link`)).status, 404, 'un asesor no escucha la de otro')
  const link = await ag1.post(`${pd}/v1/cc/recordings/${r1}/link`)
  assert.equal(link.status, 200, link.text)
  const audioUrl = `${pd}/v1/${link.json.path}`
  const raw = async (br, url, headers = {}) => {
    const r = await fetch(BASE + url, { headers: { ...headers, ...(br ? { Cookie: Object.entries(br.cookies).map(([k, v]) => `${k}=${v}`).join('; ') } : {}) } })
    return { status: r.status, headers: r.headers, body: Buffer.from(await r.arrayBuffer()) }
  }
  const full = await raw(ag1, audioUrl)
  assert.equal(full.status, 200)
  assert.equal(full.headers.get('content-type'), 'audio/mpeg')
  assert.ok(full.body.equals(audio))
  const part = await raw(ag1, audioUrl, { Range: 'bytes=100-199' })
  assert.equal(part.status, 206)
  assert.equal(part.headers.get('content-range'), 'bytes 100-199/5000')
  assert.ok(part.body.equals(audio.subarray(100, 200)))
  assert.equal((await raw(ag1, audioUrl, { Range: 'bytes=9000-' })).status, 416)
  assert.equal((await raw(null, audioUrl)).status, 401, 'sin sesión')
  assert.equal((await raw(sup, audioUrl)).status, 403, 'la liga de otra persona no sirve')
  assert.equal((await raw(ag1, `${audioUrl}x`)).status, 403, 'liga alterada')
  // La que no se pudo copiar se escucha desde Twilio mientras tanto
  const l2 = await sup.post(`${pd}/v1/cc/recordings/${r2}/link`)
  assert.ok((await raw(sup, `${pd}/v1/${l2.json.path}`)).body.equals(audio))

  // Descargar, borrar, ver quién escuchó y la conservación: solo administradores
  for (const br of [ag1, sup]) {
    assert.equal((await br.post(`${pd}/v1/cc/recordings/${r1}/link`, { download: true })).status, 403)
    assert.equal((await br.del(`${pd}/v1/cc/recordings/${r1}`)).status, 403)
    assert.equal((await br.get(`${pd}/v1/cc/recordings/${r1}/access`)).status, 403)
    assert.equal((await br.get(`${pd}/v1/cc/recordings/settings`)).status, 403)
  }
  const dl = await own.post(`${pd}/v1/cc/recordings/${r1}/link`, { download: true })
  assert.match((await raw(own, `${pd}/v1/${dl.json.path}`)).headers.get('content-disposition'), /^attachment; filename="llamada-.+\.mp3"$/)
  const acc = (await own.get(`${pd}/v1/cc/recordings/${r1}/access`)).json.items
  assert.deepEqual(acc.map((a) => a.action), ['download', 'listen'])
  assert.equal(acc[1].user, 'Ana')

  // Historial del contacto: el asesor solo el que tiene en curso; ve la grabación solo si la llamada es suya
  const h1 = await ag1.get(`${pd}/v1/cc/call-log/contact/${c1.contact_id}`)
  assert.equal(h1.status, 200, h1.text)
  assert.equal(h1.json.items[0].recordings[0].id, r1)
  assert.equal((await ag2.get(`${pd}/v1/cc/call-log/contact/${c1.contact_id}`)).status, 404)
  assert.equal((await sup.get(`${pd}/v1/cc/call-log/contact/${c1.contact_id}`)).json.items.length, 1)

  // Otro cliente no la ve
  const slug2 = `rex-${run}`
  assert.equal((await admin.post('/admin/v1/tenants', { name: 'Ajeno', slug: slug2, monthly_limit_usd: 20, enabled_models: [], owner_username: 'dueno', owner_password: 'ClaveDuenoRec2', products: { va: false, cc: true, cc_seats: 2, cc_name: slug2 } })).status, 200)
  const other = new Browser()
  const ol = await other.post(`/p/${slug2}/v1/auth/login`, { email: `dueno@${slug2}`, password: 'ClaveDuenoRec2' })
  other.csrf = ol.json.csrf
  assert.equal((await other.post(`/p/${slug2}/v1/cc/recordings/${r1}/link`)).status, 404)
  assert.equal((await other.del(`/p/${slug2}/v1/cc/recordings/${r1}`)).status, 404)

  // Borrar: el audio deja de existir (también con una liga vigente); la llamada sigue en el historial
  assert.equal((await own.del(`${pd}/v1/cc/recordings/${r1}`)).status, 200)
  assert.equal((await raw(ag1, audioUrl)).status, 404)
  assert.equal((await ag1.post(`${pd}/v1/cc/recordings/${r1}/link`)).status, 410)
  const gone = (await log(ag1)).items[0].recordings[0]
  assert.equal(gone.deleted, true)
  assert.equal(gone.expired, false)
  assert.deepEqual(await ids('rec=1'), [c2.id])

  // Conservación: 90 días por defecto; bajarla avisa antes de borrar y el cron borra lo vencido
  const set = await own.get(`${pd}/v1/cc/recordings/settings`)
  assert.deepEqual(set.json, { days: 90, stored: true })
  assert.equal((await own.put(`${pd}/v1/cc/recordings/settings`, { days: 0 })).status, 400)
  assert.equal((await own.put(`${pd}/v1/cc/recordings/settings`, { days: 30 })).status, 200)
  sql(`UPDATE cc_recordings SET created_at = created_at - ${40 * 86_400_000} WHERE id = '${r2}'`)
  const warn = await own.put(`${pd}/v1/cc/recordings/settings`, { days: 20 })
  assert.equal(warn.status, 409)
  assert.equal(warn.json.error.code, 'confirm')
  assert.equal((await own.put(`${pd}/v1/cc/recordings/settings`, { days: 60, confirm: true })).status, 200)
  const cron = () => fetch(`${BASE}/cdn-cgi/handler/scheduled`)
  // Con 60 días sigue vigente: el cron termina la copia que falló y ahora sí borra el original
  sql(`UPDATE cc_recordings SET next_try_at = 0 WHERE id = '${r2}'`)
  assert.equal((await cron()).status, 200)
  assert.ok(await until(() => tw.deletes.includes(sid2)), 'el cron reintenta la copia')
  assert.ok((await raw(sup, `${pd}/v1/${l2.json.path}`)).body.equals(audio))
  assert.equal((await own.put(`${pd}/v1/cc/recordings/settings`, { days: 30, confirm: true })).status, 200)
  assert.equal((await cron()).status, 200)
  assert.ok(await until(async () => (await log(ag2)).items[0].recordings[0].expired), 'venció su plazo')
  assert.equal((await raw(sup, `${pd}/v1/${l2.json.path}`)).status, 404)
})

/* ---------- contactos por teléfono (v21) ---------- */
/** Cliente con Contact Center, dueño y los usuarios que se pidan ya dentro */
async function ccTeam(prefix, users) {
  const slug = `${prefix}-${run}`
  const pd = `/p/${slug}`
  const t = await admin.post('/admin/v1/tenants', { name: prefix, slug, monthly_limit_usd: 20, enabled_models: [], owner_username: 'dueno', owner_password: 'ClaveDuenoTel1', products: { va: false, cc: true, cc_seats: 6, cc_name: slug } })
  assert.equal(t.status, 200, t.text)
  const login = async (u, pw) => {
    const br = new Browser()
    const r = await br.post(`${pd}/v1/auth/login`, { email: `${u}@${slug}`, password: pw })
    assert.equal(r.status, 200, `${u}: ${r.text}`)
    br.csrf = r.json.csrf
    /** API del Contact Center */
    br.cc = (m, p, b) => br.req(m, `${pd}/v1/cc/${p}`, b)
    return br
  }
  const own = await login('dueno', 'ClaveDuenoTel1')
  const bulk = await own.post(`${pd}/v1/cc/users/bulk`, { rows: users.map(([username, role]) => ({ username, name: username.toUpperCase(), role })) })
  assert.equal(bulk.status, 200, bulk.text)
  const out = { own, pd, tenantId: t.json.id, ccId: (await ccsOf(t.json.id))[0].id }
  for (const c of bulk.json.created) out[c.login.split('@')[0]] = await login(c.login.split('@')[0], c.password)
  return out
}
/** Formulario compartido */
async function ccForm(own, name, form) {
  const r = await own.cc('POST', 'forms', { name, form })
  assert.equal(r.status, 200, r.text)
  return r.json.id
}
/** Campaña activa, sin horario, con el marcador que se pida */
async function ccCampaign(own, name, patch = {}, dialer = {}) {
  const id = (await own.cc('POST', 'campaigns', { name })).json.id
  const base = (await own.cc('GET', `campaigns/${id}`)).json.config
  const config = { ...base, voice: true, wrap_sec: 0, schedule: { ...base.schedule, days: [] }, ...patch, dialer: { ...base.dialer, mode: 'preview', legal_hours: { ...base.dialer.legal_hours, enabled: false }, ...dialer } }
  const form_id = patch.form ? await ccForm(own, name, patch.form) : undefined
  const r = await own.cc('PUT', `campaigns/${id}`, { config, form_id })
  assert.equal(r.status, 200, r.text)
  assert.equal((await own.cc('POST', `campaigns/${id}/status`, { status: 'active' })).status, 200)
  return { id, config, form_id }
}

test('contactos v21: normalizar teléfonos y valores de propiedades (unidad)', async () => {
  const m = await unit("export * from './worker/src/lib/phone.ts'; export { propValue } from './worker/src/db/people-repo.ts'")
  for (const same of ['5512345678', '55 1234 5678', '(55) 1234-5678', '+52 55 1234 5678', '+5215512345678', '5215512345678', '0445512345678', '015512345678', '00525512345678', 5512345678]) assert.equal(m.normPhone(same), '+525512345678', String(same))
  assert.equal(m.normPhone('+1 415 555 2671'), '+14155552671')
  assert.equal(m.normPhone('+252555123405'), '+252555123405')
  for (const bad of ['', null, '12345', '5.51E+09', 'sin teléfono', '55123456789012345', '+52551234567', '+0551234567', '55+1234567890']) assert.equal(m.normPhone(bad), null, String(bad))
  assert.equal(m.propValue({ type: 'number', options: [] }, '$1,250.50'), '1250.5')
  assert.equal(m.propValue({ type: 'number', options: [] }, 'mucho'), null)
  assert.equal(m.propValue({ type: 'date', options: [] }, '3/2/2026'), '2026-02-03')
  assert.equal(m.propValue({ type: 'date', options: [] }, '31/02/2026'), null)
  assert.equal(m.propValue({ type: 'list', options: ['Tarjeta', 'Crédito'] }, 'tarjeta'), 'Tarjeta')
})

test('contact center v21: contactos únicos por teléfono, propiedades, duplicados por campaña, carga con mapeo, API e historial', async () => {
  const { own, ag1, ag2, sup, pd, tenantId } = await ccTeam('cont', [['ag1', 'agent'], ['ag2', 'agent'], ['sup', 'supervisor']])
  const { id: camp, config } = await ccCampaign(own, 'Tarjetas')

  // Propiedades: con tipo, sin repetir y sin pisar los datos fijos
  assert.equal((await ag1.cc('POST', 'props', { label: 'Edad', type: 'number' })).status, 403)
  assert.equal((await own.cc('POST', 'props', { label: 'Edad', type: 'number' })).json.key, 'edad')
  assert.equal((await own.cc('POST', 'props', { label: 'Tipo de producto', type: 'list', options: ['Oro', 'Clásica'] })).json.key, 'tipo_de_producto')
  assert.equal((await own.cc('POST', 'props', { label: 'edad' })).status, 409)
  assert.equal((await own.cc('POST', 'props', { label: 'Teléfono' })).status, 400)

  // Carga: el mismo número escrito de tres formas es uno; sin teléfono o inválido no entra y se dice por qué
  const imp = await own.cc('POST', `campaigns/${camp}/lists`, {
    name: 'Enero',
    rows: [
      { phone: '55 1111 0005', name: 'Ana', edad: '30', tipo_de_producto: 'oro', folio: 'A1' },
      { phone: '+5215511110005', name: 'Ana Pérez', edad: '31' },
      { phone: '5511110006', name: 'Beto', edad: 'treinta' },
      { phone: '12345', name: 'Corto' },
      { name: 'Sin teléfono', email: 'x@y.com' },
    ],
  })
  assert.equal(imp.status, 200, imp.text)
  assert.deepEqual([imp.json.total, imp.json.duplicates, imp.json.skipped], [2, 1, 2])
  assert.deepEqual(imp.json.errors.map((e) => [e.row, e.reason]), [[4, 'Teléfono inválido'], [5, 'Falta el teléfono']])
  assert.deepEqual(imp.json.warnings.map((e) => [e.row, e.field]), [[3, 'Edad']])
  const all = (await own.cc('GET', 'people')).json
  assert.equal(all.total, 2)
  const ana = all.items.find((p) => p.phone === '+525511110005')
  assert.equal(ana.name, 'Ana Pérez')
  assert.deepEqual(ana.props, { edad: '31', tipo_de_producto: 'Oro' })
  assert.equal((await own.cc('GET', `people?q=${encodeURIComponent('55 1111 0005')}`)).json.total, 1)

  // Regla de duplicados: actualizar (la de siempre), omitir y volver a marcar
  const up = (await own.cc('POST', `campaigns/${camp}/lists`, { name: 'Repetida', rows: [{ phone: '5511110005', edad: '32' }] })).json
  assert.deepEqual([up.total, up.duplicates, up.duplicate_action, up.id], [0, 1, 'update', null])
  assert.equal((await own.cc('GET', `people/${ana.id}`)).json.props.edad, '32')
  const setDedup = async (dedup) => assert.equal((await own.cc('PUT', `campaigns/${camp}`, { config: { ...config, dedup } })).status, 200)
  await setDedup({ window: 30, unit: 'days', action: 'skip' })
  const sk = (await own.cc('POST', `campaigns/${camp}/contacts`, { phone: '5511110005', props: { edad: '99' } })).json
  assert.deepEqual([sk.added, sk.duplicate, sk.person.props.edad], [false, true, '32'], 'omitir no toca los datos')
  // Fuera de la ventana ya no es duplicado: entra otra vez, con la misma persona
  await setDedup({ window: 1, unit: 'hours', action: 'skip' })
  sql(`UPDATE cc_contacts SET created_at = created_at - 7200000 WHERE tenant_id = '${tenantId}' AND campaign_id = '${camp}'`)
  const again = (await own.cc('POST', `campaigns/${camp}/contacts`, { phone: '5511110005' })).json
  assert.deepEqual([again.added, again.person.id], [true, ana.id])
  await setDedup({ window: 0, unit: 'days', action: 'update' })
  // Ventana 0 = siempre duplicado; ocho altas simultáneas dan un solo contacto y una sola persona
  const many = await Promise.all(['5511110077', '+525511110077', '5215511110077', '55-1111-0077', '5511110077', '0445511110077', '5511110077', '(55)11110077'].map((phone) => own.cc('POST', `campaigns/${camp}/contacts`, { phone })))
  assert.equal(many.filter((r) => r.json.added).length, 1, 'solo una alta gana')
  assert.equal(new Set(many.map((r) => r.json.person.id)).size, 1)

  // API: la llave se ve una vez y solo da acceso a las campañas de su Contact Center
  assert.equal((await sup.cc('POST', 'api-keys', { name: 'CRM' })).status, 403)
  const key = (await own.cc('POST', 'api-keys', { name: 'CRM' })).json.key
  assert.match(key, /^zkc_/)
  assert.ok(!(await own.cc('GET', 'api-keys')).text.includes(key))
  const call = (path, body, k = key) => fetch(`${BASE}/v1/cc-api/${path}`, { method: body ? 'POST' : 'GET', headers: { Authorization: `Bearer ${k}`, 'Content-Type': 'application/json' }, body: body && JSON.stringify(body) })
  assert.equal((await call('campaigns', null, 'zkc_llave_que_no_existe_000000')).status, 401)
  assert.deepEqual((await (await call('campaigns')).json()).items.map((c) => c.id), [camp])
  const viaApi = await (await call(`campaigns/${camp}/contacts`, { contacts: [{ telefono: '5511110088', nombre: 'Por API', edad: 40 }, { telefono: '5511110005' }, { nombre: 'Nadie' }] })).json()
  assert.deepEqual([viaApi.added, viaApi.duplicates, viaApi.invalid], [1, 1, 1])
  const other = await ccTeam('cont2', [['ag1', 'agent']])
  const { id: camp2 } = await ccCampaign(other.own, 'Ajena')
  assert.equal((await call(`campaigns/${camp2}/contacts`, { contacts: [{ telefono: '5511110099' }] })).status, 404)
  assert.equal((await other.own.cc('GET', `people/${ana.id}`)).status, 404, 'otro cliente no ve el contacto')

  // Un asesor no ve a quien no ha atendido; al tomarlo en el marcador, sí
  assert.equal((await ag1.cc('GET', `people/${ana.id}`)).status, 404)
  assert.equal((await ag1.cc('GET', 'people')).json.total, 0)
  let nx = null
  for (let i = 0; i < 6 && nx?.person_id !== ana.id; i++) {
    if (nx) await ag1.cc('POST', `dialer/contacts/${nx.id}/result`, { code: 'contacto_efectivo/resuelto' })
    nx = (await ag1.cc('POST', 'dialer/next', { campaign_id: camp })).json.contact
  }
  assert.equal(nx.person_id, ana.id)
  assert.equal((await ag1.cc('GET', `people/${ana.id}`)).json.name, 'Ana Pérez')
  assert.equal((await ag2.cc('GET', `people/${ana.id}`)).status, 404)

  // Historial: llamada, tipificación con nota y nota suelta, con filtros
  const mc = await ag1.cc('POST', 'calls/manual', { contact_id: nx.id })
  assert.equal(mc.status, 200, mc.text)
  await until(async () => (await ag1.cc('GET', `dialer/session?campaign=${camp}`)).json.call?.status === 'bridged')
  assert.equal((await ag1.cc('POST', `calls/${mc.json.call.id}/hangup`)).status, 200)
  assert.equal((await ag1.cc('POST', `dialer/contacts/${nx.id}/result`, { code: 'contacto_efectivo/venta', note: 'Quiere la Oro' })).status, 200)
  assert.equal((await ag1.cc('POST', `people/${ana.id}/notes`, { text: 'Prefiere por la tarde' })).status, 200)
  const h = (await ag1.cc('GET', `people/${ana.id}/history`)).json
  assert.deepEqual(h.items.map((x) => x.type), ['note', 'disposition', 'call'])
  assert.equal(h.items[1].note, 'Quiere la Oro')
  assert.equal(h.items[2].agent, 'AG1')
  assert.deepEqual((await ag1.cc('GET', `people/${ana.id}/history?channel=call`)).json.items.map((x) => x.type), ['disposition', 'call'])
  assert.deepEqual((await ag1.cc('GET', `people/${ana.id}/history?channel=whatsapp`)).json.items, [])
  assert.equal((await ag1.cc('GET', `people/${ana.id}/history?before=${h.items[1].at}`)).json.items[0].type, 'call')

  // El chat del mismo teléfono cae en el mismo contacto
  const wk = (await own.cc('GET', 'channels')).json.items[0].widget_key
  const conv = (await widgetChat(wk, new URL(BASE).origin, 'Hola')).conv
  assert.equal((await own.put(`${pd}/v1/conversations/${conv}/lead`, { contact_phone: '55 1111 0005' })).status, 200)
  const web = (await own.cc('GET', `people/${ana.id}/history?channel=web`)).json.items
  assert.deepEqual(web.map((x) => [x.type, x.id]), [['conversation', conv]])
  assert.equal((await own.cc('GET', `conversations/${conv}/work`)).json.person_id, ana.id)

  // «Volver a marcarle»: el duplicado regresa a la lista con intentos nuevos
  await setDedup({ window: 0, unit: 'days', action: 'retry' })
  assert.equal((await own.cc('POST', `campaigns/${camp}/contacts`, { phone: '5511110005' })).json.duplicate, true)
  const back = (await own.cc('GET', `campaigns/${camp}/contacts`)).json.items.find((c) => c.id === nx.id)
  assert.deepEqual([back.status, back.attempts], ['pending', 0])

  // Editar la ficha y borrar una propiedad
  assert.equal((await ag1.cc('PUT', `people/${ana.id}`, { props: { edad: 'x' } })).status, 400)
  assert.equal((await ag1.cc('PUT', `people/${ana.id}`, { name: 'Ana P.', props: { tipo_de_producto: 'Clásica' } })).json.props.tipo_de_producto, 'Clásica')
  assert.equal((await own.cc('DELETE', 'props/edad')).status, 200)
  assert.deepEqual((await own.cc('GET', `people/${ana.id}`)).json.props, { tipo_de_producto: 'Clásica' })
})

/** Módulos del Worker compilados para probarlos sin servidor */
async function unit(contents) {
  const { build } = await import('esbuild')
  const r = await build({ stdin: { contents, resolveDir: fileURLToPath(new URL('..', import.meta.url)), loader: 'ts' }, bundle: true, format: 'esm', platform: 'neutral', write: false, logLevel: 'silent' })
  return import(`data:text/javascript;base64,${Buffer.from(r.outputFiles[0].text).toString('base64')}`)
}

test('formularios v22: campos dependientes y datos del contacto (unidad)', async () => {
  const m = await unit("export * from './worker/src/lib/form-rules.ts'; export { campaignConfigSchema, prefillForm, validateForm, personPatch } from './worker/src/lib/cc-campaign.ts'")
  const f = (key, type = 'text', x = {}) => ({ key, label: key, type, required: false, options: [], ...x })
  const cfg = m.campaignConfigSchema.parse({
    form: [
      f('interes', 'list', { options: ['Sí', 'No'] }),
      f('motivo', 'text', { required: true, show_if: { field: 'interes', op: 'is', values: ['No'] } }),
      f('competencia', 'text', { show_if: { field: 'motivo', op: 'filled' } }),
      f('estado', 'list', { options: ['Jalisco', 'Nuevo León'] }),
      f('ciudad', 'list', { options: ['Zapopan', 'Tonalá', 'Monterrey'], options_by: { field: 'estado', map: { Jalisco: ['Zapopan', 'Tonalá'], 'Nuevo León': ['Monterrey'] } } }),
      f('nombre', 'text', { prop: 'name' }),
      f('edad', 'number', { prop: 'edad' }),
      f('correo_alterno', 'text', { prop: 'correo_2', sync: false }),
    ],
  })
  const keys = (v) => m.visibleFields(cfg.form, v).map((x) => x.key)
  assert.equal(m.checkRules(cfg.form), null)
  assert.ok(!keys({ interes: 'Sí', motivo: 'viejo' }).includes('motivo'))
  assert.ok(!keys({ interes: 'Sí', motivo: 'viejo' }).includes('competencia'), 'lo que depende de un campo oculto también se oculta')
  assert.ok(keys({ interes: 'No', motivo: 'caro' }).includes('competencia'))
  // Oculto: ni se exige ni se guarda. Visible: se exige
  assert.equal(m.validateForm(cfg, { interes: 'Sí' }), null)
  assert.equal(m.validateForm(cfg, { interes: 'No' }), 'Falta «motivo».')
  assert.deepEqual(m.formValues(cfg.form, { interes: 'Sí', motivo: 'viejo', competencia: 'X', ajeno: '1' }), { interes: 'Sí' })
  assert.deepEqual(m.visibleFields(cfg.form, { estado: 'Jalisco' }).find((x) => x.key === 'ciudad').options, ['Zapopan', 'Tonalá'])
  assert.match(m.validateForm(cfg, { estado: 'Jalisco', ciudad: 'Monterrey' }), /elige una opción/)
  assert.deepEqual(m.formValues(cfg.form, { estado: 'Jalisco', ciudad: 'Monterrey' }), { estado: 'Jalisco' })
  // Reglas rotas
  const [a, b] = cfg.form
  assert.match(m.checkRules([b, a]), /va después/)
  assert.match(m.checkRules([{ ...a, options: ['Sí'] }, b]), /ya no es una opción/)
  // Ficha → formulario y formulario → ficha
  const who = { phone: '525511110005', name: 'Ana', email: null, props: { edad: '31', correo_2: 'b@x.com' } }
  assert.deepEqual(m.prefillForm(cfg, who, { edad: '20', correo_alterno: 'viejo@x.com' }), { nombre: 'Ana', edad: '31', correo_alterno: 'viejo@x.com' })
  const defs = [{ key: 'edad', label: 'Edad', type: 'number', options: [] }, { key: 'correo_2', label: 'Correo 2', type: 'text', options: [] }]
  const person = { name: 'Ana', email: null, props_json: '{"edad":"31"}' }
  assert.deepEqual(m.personPatch(cfg, { nombre: 'Ana P.', edad: '32', correo_alterno: 'c@x.com' }, defs, person), { name: 'Ana P.', props: { edad: '32' } })
  assert.equal(m.personPatch(cfg, { nombre: 'Ana', edad: '31' }, defs, person), null)
})

test('contact center v22: formulario ligado al contacto, versiones, borrador y campos dependientes', async () => {
  const { own, ag1, ag2 } = await ccTeam('form', [['ag1', 'agent'], ['ag2', 'agent']])
  assert.equal((await own.cc('POST', 'props', { label: 'Edad', type: 'number' })).status, 200)
  const field = (key, type, x = {}) => ({ key, label: key, type, required: false, options: [], ...x })
  const form = [
    field('edad', 'number', { label: 'Edad', prop: 'edad' }),
    field('interes', 'list', { label: '¿Le interesa?', options: ['Sí', 'No'], required: true }),
    field('motivo', 'text', { label: 'Motivo', required: true, show_if: { field: 'interes', op: 'is', values: ['No'] } }),
  ]
  const channel = (await own.cc('GET', 'channels')).json.items[0]
  const { id: camp, config, form_id } = await ccCampaign(own, 'Créditos', { form, channel_ids: [channel.id] })
  const put = async (form) => own.cc('PUT', `forms/${form_id}`, { name: 'Créditos', form, version: (await own.cc('GET', `forms/${form_id}`)).json.version })
  // El servidor no acepta reglas rotas ni vínculos con propiedades que no existen
  assert.equal((await put([form[2], form[1]])).status, 400)
  assert.match((await put([{ ...form[0], prop: 'no_existe' }])).text, /ya no existe/)

  const add = await own.cc('POST', `campaigns/${camp}/contacts`, { phone: '5511110005', name: 'Ana', props: { edad: 30 } })
  const person = add.json.person.id
  const next = async () => (await ag1.cc('POST', 'dialer/next', { campaign_id: camp })).json.contact
  const k = await next()
  const open = () => ag1.cc('GET', `dialer/contacts/${k.id}/form`)
  assert.deepEqual((await open()).json.form, { edad: '30' }, 'se abre con lo que trajo la lista')

  // Borrador: al cerrar la pestaña no se pierde, es de cada asesor y desaparece al guardar
  const draft = { ref: `contact:${k.id}`, data: { form: { edad: '31', interes: 'No' }, code: 'contacto_efectivo/venta', note: 'va a medias' } }
  assert.equal((await ag1.cc('PUT', 'form-draft', draft)).status, 200)
  assert.equal((await ag2.cc('PUT', 'form-draft', draft)).status, 404)
  assert.equal((await ag1.cc('PUT', 'form-draft', { ...draft, ref: 'otro:1' })).status, 400)
  const d = (await open()).json.draft
  assert.deepEqual([d.form, d.note], [draft.data.form, 'va a medias'])

  const mc = await ag1.cc('POST', 'calls/manual', { contact_id: k.id })
  await until(async () => (await ag1.cc('GET', `dialer/session?campaign=${camp}`)).json.call?.status === 'bridged')
  await ag1.cc('POST', `calls/${mc.json.call.id}/hangup`)
  const result = (form) => ag1.cc('POST', `dialer/contacts/${k.id}/result`, { code: 'contacto_efectivo/venta', form })
  assert.match((await result({ interes: 'No' })).text, /Falta «Motivo»/)
  assert.equal((await result({ edad: '32', interes: 'Sí', motivo: 'no debe guardarse' })).status, 200)
  assert.equal((await ag1.cc('PUT', 'form-draft', draft)).status, 404, 'ya se guardó: el borrador no revive')
  assert.equal((await own.cc('GET', `people/${person}`)).json.props.edad, '32', 'el campo ligado actualiza la ficha')

  // Cambia el formulario: la interacción vieja se sigue leyendo con las etiquetas de su versión
  const v2 = [{ ...form[0], label: 'Años cumplidos', sync: false }, form[1]]
  assert.equal((await put(v2)).status, 200)
  assert.equal((await own.cc('PUT', `campaigns/${camp}`, { config: { ...config, wrap_sec: 5 }, form_id })).status, 200, 'otro cambio no crea versión')
  const wk = (await widgetChat(channel.widget_key, new URL(BASE).origin, 'Hola')).conv
  assert.equal((await own.put(`/p/form-${run}/v1/conversations/${wk}/lead`, { contact_phone: '5511110005' })).status, 200)
  const w = (await own.cc('GET', `conversations/${wk}/work`)).json
  assert.deepEqual([w.person_id, w.form.edad, w.form.interes], [person, '32', 'Sí'], 'el chat conoce lo que se capturó por teléfono')
  assert.equal((await own.cc('PUT', 'form-draft', { ref: `conv:${wk}`, data: { note: 'nota' } })).status, 200)
  assert.equal((await own.cc('GET', `conversations/${wk}/work`)).json.draft.note, 'nota')
  assert.equal((await own.cc('POST', `conversations/${wk}/disposition`, { code: 'contacto_efectivo/venta', form: { edad: '50', interes: 'Sí' } })).status, 200)
  assert.equal((await own.cc('GET', `conversations/${wk}/work`)).json.draft, null)
  assert.equal((await own.cc('GET', `people/${person}`)).json.props.edad, '32', 'sin «actualizar» la ficha no cambia')
  const h = (await own.cc('GET', `people/${person}/history`)).json.items.filter((x) => x.type === 'disposition')
  assert.deepEqual(h.map((x) => x.form), [[{ label: 'Años cumplidos', value: '50' }, { label: '¿Le interesa?', value: 'Sí' }], [{ label: 'Edad', value: '32' }, { label: '¿Le interesa?', value: 'Sí' }]])
})

test('formularios v26: listas en cascada, pestañas y secciones (unidad)', async () => {
  const m = await unit("export * from './worker/src/lib/form-rules.ts'; export * from './worker/src/lib/form-catalog.ts'; export { campaignConfigSchema, validateForm, formProblem } from './worker/src/lib/cc-campaign.ts'")
  // «Sedán» existe en las dos marcas, con años distintos
  const rows = [['Honda', 'Sedán', '2019-2021'], ['Nissan', 'Sedán', '2015 | 2016'], ['honda', 'CR-V', '2020'], ['Tesla'], ['Honda', 'Sedán', '2019']]
  const { levels, error } = m.buildCatalog(rows, 3)
  assert.equal(error, null)
  assert.deepEqual(levels[0].options, ['Honda', 'Nissan', 'Tesla'], 'sin repetir por mayúsculas')
  assert.deepEqual(levels[1].map, { Honda: ['Sedán', 'CR-V'], Nissan: ['Sedán'] })
  assert.deepEqual(levels[2].map, { 'Honda › Sedán': ['2019', '2020', '2021'], 'Nissan › Sedán': ['2015', '2016'], 'Honda › CR-V': ['2020'] })
  assert.match(m.buildCatalog([['Honda', '', '2020']], 3).error, /Renglón 1/)
  const f = (key, type, x = {}) => ({ key, label: key, type, required: false, options: [], ...x })
  const list = (key, i, from) => f(key, 'list', { required: true, options: levels[i].options, options_by: from ? { field: from, map: levels[i].map, strict: true } : null })
  const cfg = m.campaignConfigSchema.parse({
    form: [
      f('nombre', 'text'),
      f('auto', 'tab'), list('marca', 0), list('modelo', 1, 'marca'), list('anio', 2, 'modelo'),
      f('credito', 'tab', { show_if: { field: 'marca', op: 'is', values: ['Honda'] } }), f('ingresos', 'number', { required: true }),
      f('aval', 'section'), f('nombre_aval', 'text'),
      f('cierre', 'tab'), f('notas', 'textarea'),
    ],
  })
  assert.equal(m.formProblem(cfg.form, []), null)
  const see = (v) => m.visibleFields(cfg.form, v)
  const opts = (v, k) => see(v).find((x) => x.key === k)?.options
  assert.deepEqual(opts({}, 'modelo'), [], 'sin marca no hay modelos')
  assert.deepEqual(opts({ marca: 'Nissan', modelo: 'Sedán' }, 'anio'), ['2015', '2016'])
  assert.deepEqual(opts({ marca: 'Honda', modelo: 'Sedán' }, 'anio'), ['2019', '2020', '2021'])
  assert.equal(opts({ marca: 'Tesla' }, 'modelo'), undefined, 'una marca sin modelos no los pide')
  assert.deepEqual(m.formValues(cfg.form, { marca: 'Nissan', modelo: 'Sedán', anio: '2019' }), { marca: 'Nissan', modelo: 'Sedán' }, 'un año de otra marca no se guarda')
  // Una pestaña que no toca se lleva todo lo suyo; las siguientes siguen
  assert.deepEqual(see({ marca: 'Tesla' }).map((x) => x.key), ['nombre', 'auto', 'marca', 'cierre', 'notas'])
  assert.deepEqual(see({ marca: 'Honda' }).map((x) => x.key).slice(-6), ['credito', 'ingresos', 'aval', 'nombre_aval', 'cierre', 'notas'])
  assert.equal(m.validateForm(cfg, { marca: 'Tesla' }), null)
  assert.match(m.validateForm(cfg, { marca: 'Honda', modelo: 'CR-V', anio: '2020' }), /ingresos/)
  assert.deepEqual(m.formValues(cfg.form, { auto: 'x', aval: 'x', nombre: 'Ana' }), { nombre: 'Ana' }, 'una pestaña no guarda valor')
  // De regreso a renglones da el mismo catálogo
  const chain = m.catalogChain(cfg.form, 'modelo')
  assert.deepEqual(chain.map((x) => x.key), ['marca', 'modelo', 'anio'])
  assert.deepEqual(m.catalogRows(chain).slice(0, 2), [['Honda', 'Sedán', '2019-2021'], ['Honda', 'CR-V', '2020']])
  assert.deepEqual(m.buildCatalog(m.catalogRows(chain), 3).levels.map((l) => l.map), levels.map((l) => l.map))
  // Quitar una marca que otra lista usa se avisa
  assert.match(m.checkRules(cfg.form.map((x) => (x.key === 'marca' ? { ...x, options: ['Honda'] } : x))), /ya no es una opción/)
})

test('formularios v28: qué campo es el nombre del contacto y los datos de «Qué decir» (unidad)', async () => {
  const m = await unit("export * from './worker/src/lib/contact-fields.ts'; export * from './worker/src/lib/script.ts'")
  const name = (label, x = {}) => m.contactFields({ form: [{ key: 'k', label, type: 'text', ...x }] }).name
  for (const l of ['Nombre cliente', 'Nombre del cliente', 'NOMBRE COMPLETO', 'Nombre(s)', 'Nombre y apellidos', 'Cliente', 'Nombre de quien llama', 'Nombre completo del paciente']) assert.equal(name(l), 'k', l)
  for (const l of ['Nombre de la empresa', 'Nombre del aval', 'Nombre del producto', 'Tipo de cliente', 'Número de cliente']) assert.equal(name(l), null, l)
  assert.equal(name('Nombre cliente', { auto: false }), null, 'quien arma el formulario puede decir que no')
  assert.equal(name('Titular', { prop: 'name' }), 'k', 'o ligarlo')
  assert.equal(m.contactFields({ form: [{ key: 'n', label: 'Numero telefonico', type: 'text' }] }).phone, 'n')
  const say = m.fillScript('Hola {nombre}, soy {Asesor}. {Otra cosa} {campana}', { Nombre: '', Asesor: 'Laura', Campaña: 'Autos' })
  assert.equal(say.map((p) => p.text).join(''), 'Hola nombre, soy Laura. {Otra cosa} Autos')
  assert.deepEqual(say.filter((p) => p.missing).map((p) => p.data), ['nombre'])
})

test('contact center v28: el nombre capturado es el del contacto, cada llamada empieza limpia y «Qué decir» por campaña', async () => {
  const { own, ag1, pd } = await ccTeam('nom', [['ag1', 'agent']])
  const field = (key, label) => ({ key, label, type: 'text', required: false, options: [] })
  const { id: camp, form_id, config } = await ccCampaign(own, 'Pedidos', { form: [field('quien', 'A nombre de'), field('pedido', 'Pedido')] })
  const setForm = async (form) => assert.equal((await own.cc('PUT', `forms/${form_id}`, { name: 'Pedidos', form, version: (await own.cc('GET', `forms/${form_id}`)).json.version })).status, 200)
  await own.cc('POST', `campaigns/${camp}/contacts`, { phone: '5511110090' })
  const open = async () => {
    sql(`UPDATE cc_contacts SET next_at = 0 WHERE campaign_id = '${camp}'`)
    const k = (await ag1.cc('POST', 'dialer/next', { campaign_id: camp })).json.contact
    return { k, f: (await ag1.cc('GET', `dialer/contacts/${k.id}/form`)).json }
  }
  const save = async (k, form, x = {}) => assert.equal((await ag1.cc('POST', `dialer/contacts/${k.id}/result`, { code: 'volver_a_llamar', form, ...x })).status, 200)
  const person = async (k) => (await own.cc('GET', `people/${k.person_id}`)).json.name
  const a = await open()
  assert.equal(a.f.name, null)
  await save(a.k, { quien: 'Geovany', pedido: '1' }, { rename: true })
  assert.equal(await person(a.k), null, 'nadie dijo que ese campo es el nombre')
  // Se corrige el formulario: lo que ya se había capturado también vale
  await setForm([field('quien', 'Nombre cliente'), field('pedido', 'Pedido')])
  assert.equal(await person(a.k), 'Geovany')

  // Un borrador que quedó de la llamada anterior no vuelve en la siguiente; el de esta sí
  const user = (await ag1.cc('GET', 'me')).json
  assert.ok(user)
  const b = await open()
  assert.equal(b.k.name, 'Geovany')
  assert.equal((await ag1.cc('PUT', 'form-draft', { ref: `contact:${b.k.id}`, data: { form: {}, code: 'contacto_efectivo/resuelto', note: 'vieja' } })).status, 200)
  assert.equal((await ag1.cc('GET', `dialer/contacts/${b.k.id}/form`)).json.draft.note, 'vieja')
  sql(`UPDATE cc_form_drafts SET updated_at = ${b.k.since} - 1 WHERE ref = 'contact:${b.k.id}'`)
  assert.equal((await ag1.cc('GET', `dialer/contacts/${b.k.id}/form`)).json.draft, null)
  // El nombre que ya tiene solo cambia si el asesor lo decide
  await save(b.k, { quien: 'Otra persona' }, { rename: false })
  assert.equal(await person(b.k), 'Geovany')
  const c = await open()
  await save(c.k, { quien: 'Geovany Gil' }, { rename: true })
  assert.equal(await person(c.k), 'Geovany Gil')
  assert.equal((await open()).k.name, 'Geovany Gil')

  // Qué decir: de cada campaña; guardar la campaña no lo toca
  const script = [{ at: 'step', title: 'Saludo', text: 'Hola {Nombre}', ref: null }, { at: 'field', title: '', text: 'Pregunta el tamaño', ref: 'pedido' }]
  assert.equal((await ag1.cc('PUT', `campaigns/${camp}/script`, { script })).status, 403)
  assert.equal((await own.cc('PUT', `campaigns/${camp}/script`, { script: [{ at: 'step', text: ' ' }] })).status, 400)
  assert.equal((await own.cc('PUT', `campaigns/${camp}/script`, { script })).status, 200)
  assert.equal((await own.cc('PUT', `campaigns/${camp}`, { config: { ...config, form: [], script: [] }, form_id })).status, 200)
  assert.deepEqual((await own.cc('GET', `campaigns/${camp}`)).json.config.script, script)
  const other = (await own.cc('POST', 'campaigns', { name: 'Otra', form_id })).json.id
  assert.deepEqual((await own.cc('GET', `campaigns/${other}`)).json.config.script, [])
  assert.deepEqual((await ag1.cc('GET', `dialer/contacts/${c.k.id}/form`)).json.script, script)
  const stranger = await ccTeam('nomb', [['ag1', 'agent']])
  assert.equal((await stranger.own.cc('PUT', `campaigns/${camp}/script`, { script })).status, 404)
})

test('contact center v26: un formulario para varias campañas, su logo y lo que ya se sabe de quien llama', async () => {
  const { own, ag1, pd, ccId } = await ccTeam('comp', [['ag1', 'agent']])
  const field = (key, type, x = {}) => ({ key, label: key, type, required: false, options: [], ...x })
  const v1 = [field('pedido', 'text'), field('direccion', 'textarea')]
  assert.equal((await ag1.cc('GET', 'forms')).status, 403)
  const { id: a, form_id } = await ccCampaign(own, 'Norte', { form: v1 })
  const b = (await own.cc('POST', 'campaigns', { name: 'Sur', form_id })).json.id
  const camp = async (id) => (await own.cc('GET', `campaigns/${id}`)).json
  const keys = async (id) => (await camp(id)).config.form.map((f) => f.key)
  assert.deepEqual([await keys(a), await keys(b)], [['pedido', 'direccion'], ['pedido', 'direccion']])
  assert.deepEqual((await own.cc('GET', 'forms')).json.items.map((f) => [f.name, f.fields, f.campaigns.map((c) => c.name)]), [['Norte', 2, ['Norte', 'Sur']]])

  // Se cambia una vez y llega a las dos
  const put = (form, version) => own.cc('PUT', `forms/${form_id}`, { name: 'Pedidos', form, version })
  const next = [...v1, field('correo', 'email')]
  assert.equal((await put(next, 1)).status, 200)
  assert.deepEqual([(await keys(a)).at(-1), (await keys(b)).at(-1)], ['correo', 'correo'])
  assert.equal((await put(v1, 1)).status, 409, 'alguien más lo cambió')
  assert.equal((await own.cc('POST', 'forms', { name: 'pedidos', form: [] })).status, 409, 'nombre repetido')
  // Una pestaña vieja que todavía manda los campos dentro de la campaña
  const old = await own.cc('PUT', `campaigns/${a}`, { config: { ...(await camp(a)).config, form: v1 } })
  assert.deepEqual([old.status, old.json.error.code], [409, 'form_moved'])
  assert.equal((await own.cc('PUT', `campaigns/${a}`, { config: (await camp(a)).config })).status, 200)
  assert.equal((await keys(a)).length, 3)

  // En uso no se borra; al soltarlo, sí. Otro cliente no lo ve
  assert.match((await own.cc('DELETE', `forms/${form_id}`)).text, /«Norte», «Sur»/)
  const other = await ccTeam('compb', [['ag1', 'agent']])
  assert.equal((await other.own.cc('GET', `forms/${form_id}`)).status, 404)
  assert.equal((await other.own.cc('POST', 'campaigns', { name: 'X', form_id })).status, 404)
  assert.equal((await own.cc('PUT', `campaigns/${b}`, { form_id: null })).status, 200)
  assert.deepEqual(await keys(b), [])

  // Logo: el de la campaña, si no el del proyecto
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
  const project = (await own.cc('POST', 'projects', { name: 'Cliente' })).json.id
  assert.equal((await ag1.cc('PUT', `campaigns/${a}/logo`, { logo: png })).status, 403)
  assert.equal((await own.cc('PUT', `projects/${project}/logo`, { logo: 'data:image/svg+xml;base64,AAAA' })).status, 400)
  assert.equal((await own.cc('PUT', `projects/${project}/logo`, { logo: png })).status, 200)
  assert.equal((await camp(a)).logo, null)
  await own.cc('PUT', `campaigns/${a}`, { project_id: project })
  assert.match((await camp(a)).logo, new RegExp(`of=${project}`))
  assert.equal((await own.cc('PUT', `campaigns/${a}/logo`, { logo: png })).status, 200)
  const logo = (await camp(a)).logo
  assert.match(logo, new RegExp(`cc=${ccId}&of=${a}`))
  const img = await ag1.get(`${pd}/v1/${logo}`)
  assert.deepEqual([img.status, img.headers.get('content-type')], [200, 'image/png'])
  assert.equal((await other.own.get(`${other.pd}/v1/cc/logo?of=${a}`)).status, 404)

  // El asesor: vacío la primera vez; la segunda, lo que se capturó, y puede completar lo que faltó
  await own.cc('POST', `campaigns/${a}/contacts`, { phone: '5511110077', name: 'Ana' })
  const turn = async (form) => {
    const k = (await ag1.cc('POST', 'dialer/next', { campaign_id: a })).json.contact
    const open = (await ag1.cc('GET', `dialer/contacts/${k.id}/form`)).json
    assert.equal((await ag1.cc('POST', `dialer/contacts/${k.id}/result`, { code: 'volver_a_llamar', form: { ...open.form, ...form } })).status, 200)
    return open
  }
  const first = await turn({ pedido: 'Dos kilos' })
  assert.deepEqual([first.form, first.logo, first.fields.map((f) => f.key)], [{}, logo, ['pedido', 'direccion', 'correo']])
  sql(`UPDATE cc_contacts SET next_at = 0 WHERE campaign_id = '${a}'`)
  assert.deepEqual((await turn({ direccion: 'Calle 5' })).form, { pedido: 'Dos kilos' })
  sql(`UPDATE cc_contacts SET next_at = 0 WHERE campaign_id = '${a}'`)
  const third = await turn({})
  assert.deepEqual(third.form, { pedido: 'Dos kilos', direccion: 'Calle 5' })
  // La sesión se pide cada pocos segundos: sin los campos, salvo para pestañas de la versión anterior
  assert.equal((await ag1.cc('GET', `dialer/session?slim=1&campaign=${a}`)).json.campaign.form, undefined)
  assert.equal((await ag1.cc('GET', `dialer/session?campaign=${a}`)).json.campaign.form.length, 3)

  assert.equal((await own.cc('POST', `campaigns/${a}/status`, { status: 'archived' })).status, 200)
  assert.equal((await own.cc('DELETE', `forms/${form_id}`)).status, 200)
  assert.equal((await keys(a)).length, 3, 'la campaña archivada conserva su copia para leer su historial')
})

test('números, reintentos y agendas v23: zona horaria, prioridad y reglas por resultado (unidad)', async () => {
  const m = await unit("export * from './worker/src/lib/tz.ts'; export { campaignConfigSchema } from './worker/src/lib/cc-campaign.ts'; export { retryRuleOf } from './worker/src/telephony/dialer.ts'")
  assert.equal(new Date(m.localToUtc('2026-12-24T17:00', 'America/Mexico_City')).toISOString(), '2026-12-24T23:00:00.000Z')
  assert.equal(new Date(m.localToUtc('2026-07-01T17:00', 'America/Tijuana')).toISOString(), '2026-07-02T00:00:00.000Z', 'con horario de verano')
  assert.equal(m.localToUtc('mañana', 'America/Mexico_City'), null)
  assert.equal(m.validTz('America/Nada'), false)
  // Una campaña de antes, sin reglas: todo se reintenta con la espera general, salvo la fallida
  const cfg = m.campaignConfigSchema.parse({ dialer: { retry_gap_min: 30, retry_rules: { busy: { gap_min: 5 } } } })
  assert.deepEqual(['no_answer', 'busy', 'machine', 'failed', 'abandoned'].map((k) => m.retryRuleOf(cfg, k)), [{ retry: true, gap: 30 }, { retry: true, gap: 5 }, { retry: true, gap: 30 }, { retry: false, gap: 30 }, { retry: true, gap: 30 }])
  assert.deepEqual([cfg.dialer.redial.enabled, cfg.agenda.action, cfg.dialer.out_pick], [false, 'notify', 'rotate'])
})

test('reintentos por código SIP v27: catálogo y reglas (unidad)', async () => {
  const m = await unit("export * from './worker/src/lib/sip-codes.ts'; export { campaignConfigSchema, defaultCampaignConfig } from './worker/src/lib/cc-campaign.ts'; export { retryRuleOf } from './worker/src/telephony/dialer.ts'")
  assert.equal(new Set(m.SIP_CODES.map((c) => c.code)).size, m.SIP_CODES.length)
  assert.equal(new Set(m.CAUSES.map((c) => c.code)).size, m.CAUSES.length)
  assert.ok(m.SIP_CODES.every((c) => m.SIP_GROUPS.some((g) => g.key === c.group)))
  for (const c of [...m.CAUSES.flatMap((x) => x.sip), ...Object.keys(m.RECOMMENDED_CODES).map(Number)]) assert.ok(m.sipCode(c), `${c} no está en el catálogo`)
  assert.deepEqual(m.causesOf(486), [17])
  // Una campaña de antes no cambia: con cualquier código vale la regla del resultado
  const old = m.campaignConfigSchema.parse({ dialer: { retry_gap_min: 30 } })
  assert.deepEqual(old.dialer.retry_codes, {})
  assert.deepEqual([m.retryRuleOf(old, 'busy', 486), m.retryRuleOf(old, 'failed', 503)], [{ retry: true, gap: 30 }, { retry: false, gap: 30 }])
  // El código manda sobre el resultado, pero no sobre un buzón ni un abandono; sin minutos usa la espera general
  const cfg = m.campaignConfigSchema.parse({ dialer: { retry_gap_min: 30, retry_codes: { 503: { retry: true, gap_min: 5 }, 408: { retry: true }, 603: { retry: false } } } })
  assert.deepEqual(m.retryRuleOf(cfg, 'failed', 503), { retry: true, gap: 5 })
  assert.deepEqual(m.retryRuleOf(cfg, 'failed', 408), { retry: true, gap: 30 })
  assert.equal(m.retryRuleOf(cfg, 'busy', 603).retry, false)
  assert.equal(m.retryRuleOf(cfg, 'machine', 603).retry, true)
  assert.equal(m.retryRuleOf(cfg, 'abandoned', 603).retry, true)
  assert.deepEqual(m.retryRuleOf(cfg, 'failed', 404), { retry: false, gap: 30 })
  // Las nuevas nacen con las recomendadas; un código que no es de falla no se acepta
  assert.deepEqual(m.defaultCampaignConfig().dialer.retry_codes, m.RECOMMENDED_CODES)
  assert.equal(m.campaignConfigSchema.safeParse({ dialer: { retry_codes: { 200: { retry: true } } } }).success, false)
})

test('reintentos por código SIP v27: el código de Twilio decide el reintento y queda en el historial', async () => {
  const { own, ag1 } = await ccTeam('sip', [['ag1', 'agent']])
  const { id: camp } = await ccCampaign(own, 'Códigos', {}, { retry_codes: { 503: { retry: true, gap_min: 7 }, 603: { retry: false, gap_min: null } } })
  assert.equal((await own.cc('GET', `campaigns/${camp}`)).json.config.dialer.retry_codes[503].gap_min, 7)
  await ag1.cc('PUT', 'state', { state: 'available' })
  // Los números terminados en 9 esperan el aviso de Twilio
  const end = async (phone, CallStatus, SipResponseCode) => {
    assert.equal((await own.cc('POST', `campaigns/${camp}/contacts`, { phone, name: phone })).status, 200)
    const k = (await ag1.cc('POST', 'dialer/next', { campaign_id: camp })).json.contact
    const c = (await ag1.cc('POST', 'calls/manual', { contact_id: k.id })).json.call
    const path = `/v1/tel/twilio/status/${c.id}`
    const params = { CallSid: `SIM${c.id.replace(/-/g, '').slice(0, 31)}`, CallStatus, ...(SipResponseCode ? { SipResponseCode } : {}) }
    const sig = createHmac('sha1', 'tw_test_token').update(BASE + path + Object.keys(params).sort().map((x) => x + params[x]).join('')).digest('base64')
    const r = await fetch(BASE + path, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': sig }, body: new URLSearchParams(params) })
    assert.equal(r.status, 200)
    const contact = (await own.cc('GET', `campaigns/${camp}/contacts`)).json.items.find((x) => x.id === k.id)
    const log = (await own.cc('GET', `call-log?campaign=${camp}`)).json.items.find((x) => x.id === c.id)
    return { status: contact.status, min: contact.next_at ? Math.round((contact.next_at - Date.now()) / 60_000) : null, sip: log.sip }
  }
  // Congestión: «fallida» no se reintenta, pero su código sí y a los 7 minutos
  assert.deepEqual(await end('5533330019', 'failed', '503'), { status: 'pending', min: 7, sip: { code: 503, label: 'Red congestionada o sin líneas libres' } })
  // Rechazada: aunque «ocupado» sí se reintenta, su código no
  assert.equal((await end('5533330029', 'busy', '603')).status, 'failed')
  // Sin regla propia, con un código desconocido o sin código: la del resultado
  assert.deepEqual(await end('5533330039', 'no-answer', '487'), { status: 'pending', min: 120, sip: { code: 487, label: 'Timbró y se acabó el tiempo sin contestar' } })
  assert.deepEqual((await end('5533330049', 'failed', '499')).sip, { code: 499, label: null })
  assert.deepEqual(await end('5533330059', 'failed'), { status: 'failed', min: null, sip: null })
})

test('contact center v23: números con un solo destino, rotación de salida, agotado, remarcado y agendas', async () => {
  const { own, ag1, ag2, sup, tenantId, ccId } = await ccTeam('num', [['ag1', 'agent'], ['ag2', 'agent'], ['sup', 'supervisor']])
  const nums = `/admin/v1/tenants/${tenantId}/contact-centers/${ccId}/numbers`
  const last = String(run).replace(/\D/g, '').slice(-4).padStart(4, '0')
  const [IN, OUT1, OUT2] = ['71', '72', '73'].map((x) => `+5255${x}00${last}`)

  // ---- Solo Zentekia da de alta números ----
  assert.equal((await own.post(nums, { number: IN, can_in: true, can_out: false })).status, 401)
  assert.equal((await admin.post(nums, { number: IN, can_in: false, can_out: false })).status, 400)
  const mk = async (number, can_in, can_out) => (await admin.post(nums, { number, can_in, can_out })).json.id
  const inId = await mk(IN, true, true)
  const out1 = await mk(OUT1, false, true)
  await mk(OUT2, false, true)
  assert.equal((await admin.post(nums, { number: IN, can_in: true, can_out: false })).status, 409, 'repetido')
  const other = await ccTeam('numb', [['ag1', 'agent']])
  assert.match((await admin.post(`/admin/v1/tenants/${other.tenantId}/contact-centers/${other.ccId}/numbers`, { number: IN, can_in: true, can_out: false })).text, /ya recibe llamadas en el Contact Center/)

  // ---- Entrada: una campaña o un IVR, nunca dos ----
  const { id: camp, config } = await ccCampaign(own, 'Ventas', {}, { out_numbers: [OUT1, OUT2, IN], retries: 2, daily_max: 10 })
  const { id: camp2 } = await ccCampaign(own, 'Cobranza', {}, { out_numbers: [OUT1] })
  const route = (type, id) => own.cc('PUT', `numbers/${inId}/route`, { type, id })
  assert.equal((await ag1.cc('GET', 'numbers')).status, 403)
  assert.equal((await route('campaign', camp)).status, 200)
  const dup = await route('campaign', camp2)
  assert.equal(dup.status, 409)
  assert.match(dup.text, /ya entra a la campaña «Ventas»/)
  assert.equal((await own.cc('PUT', `numbers/${out1}/route`, { type: 'campaign', id: camp })).status, 400, 'solo de salida')
  const list = (await own.cc('GET', 'numbers')).json.items
  assert.deepEqual(list.find((n) => n.number === OUT1).out.sort(), ['Cobranza', 'Ventas'], 'un número sale en varias campañas')
  assert.match((await admin.del(`${nums}/${inId}`)).text, /Todavía entra a la campaña «Ventas»/)
  assert.match((await admin.put(`${nums}/${out1}`, { can_in: true, can_out: false })).text, /número de salida de/)
  // Desde la campaña: los números de entrada se toman y se sueltan al guardar; los ocupados no, y entonces no cambia nada
  const inn = (c, in_numbers, more = {}) => own.cc('PUT', `campaigns/${c}`, { in_numbers, ...more })
  const IN2 = `+525574 00${last}`.replace(' ', '')
  const in2 = await mk(IN2, true, false)
  const destOf = async (n) => (await own.cc('GET', 'numbers')).json.items.find((x) => x.number === n).dest?.id ?? null
  const taken = await inn(camp2, [in2, inId], { name: 'No debe cambiar' })
  assert.equal(taken.status, 409)
  assert.match(taken.text, /ya entra a la campaña «Ventas»/)
  assert.deepEqual([await destOf(IN2), (await own.cc('GET', `campaigns/${camp2}`)).json.name], [null, 'Cobranza'])
  assert.match((await inn(camp2, [out1])).text, /es solo de salida/)
  assert.equal((await inn(camp2, ['no-existe'])).status, 409)
  assert.equal((await ag1.cc('PUT', `campaigns/${camp2}`, { in_numbers: [] })).status, 403)
  assert.equal((await inn(camp2, [in2])).status, 200)
  assert.equal(await destOf(IN2), camp2)
  assert.equal((await own.cc('PUT', `campaigns/${camp2}`, { name: 'Cobranza' })).status, 200)
  assert.equal(await destOf(IN2), camp2, 'sin in_numbers no se toca')
  assert.equal((await inn(camp2, [])).status, 200)
  assert.deepEqual([await destOf(IN2), await destOf(IN)], [null, camp], 'solo suelta los suyos')
  const line = (await own.cc('POST', 'ivrs', { name: 'Línea', campaign_id: camp2 })).json.id
  assert.deepEqual((await own.cc('GET', 'numbers')).json.ivrs.map((i) => [i.id, i.campaigns]), [[line, [camp2]]], 'se sabe qué IVR le manda llamadas')
  assert.equal((await own.cc('DELETE', `ivrs/${line}`)).status, 200)

  const put = (dialer, patch = {}) => own.cc('PUT', `campaigns/${camp}`, { config: { ...config, ...patch, dialer: { ...config.dialer, ...dialer } } })
  assert.match((await put({ out_numbers: ['+525599999999'] })).text, /no está habilitado para llamadas de salida/)

  // La llamada entra directo a la cola de la campaña, sin IVR
  const hook = async (path, params) => {
    const p = `/v1/tel/twilio/${path}`
    const sig = createHmac('sha1', 'tw_test_token').update(BASE + p + Object.keys(params).sort().map((k) => k + params[k]).join('')).digest('base64')
    return (await fetch(BASE + p, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': sig }, body: new URLSearchParams(params) })).text()
  }
  const inbound = { CallSid: `CA${run}n1`, From: '+525533330000', To: IN }
  const xml = await hook(`inbound/${tenantId}/${ccId}`, inbound)
  const callId = xml.match(/cc-([0-9a-f-]{36})<\/Conference>/)?.[1]
  assert.ok(callId, xml)
  assert.match(await hook(`hold/${callId}`, { CallSid: inbound.CallSid }), /hold\.mp3/)
  await ag1.cc('PUT', 'state', { state: 'available' })
  await ag1.cc('POST', 'dialer/join', { campaign_id: camp })
  const got = await until(async () => {
    const s = (await ag1.cc('GET', `dialer/session?campaign=${camp}`)).json
    return s.call?.id === callId ? s : null
  }, 8000)
  assert.ok(got?.inbound.ivr, 'no le llegó al asesor de la campaña')
  await hook('inbound-status', { CallSid: inbound.CallSid, CallStatus: 'completed' })
  const s0 = (await ag1.cc('GET', `dialer/session?campaign=${camp}`)).json
  if (s0.contact) assert.equal((await ag1.cc('POST', `dialer/contacts/${s0.contact.id}/result`, { code: 'contacto_efectivo/venta', form: {} })).status, 200)
  await ag1.cc('POST', 'dialer/leave', { campaign_id: camp })

  // ---- Salida: rota entre sus números; reintentos hasta «agotado» ----
  assert.equal((await put({ retry_rules: { ...config.dialer.retry_rules, no_answer: { retry: true, gap_min: 0 } } })).status, 200)
  const add = async (phone, name) => (await own.cc('POST', `campaigns/${camp}/contacts`, { phone, name })).json.person.id
  const ana = await add('5511117701', 'Ana') // termina en 1: no contesta
  const from = []
  for (let i = 0; i < 2; i++) {
    const k = (await ag1.cc('POST', 'dialer/next', { campaign_id: camp })).json.contact
    assert.equal(k?.name, 'Ana')
    const c = (await ag1.cc('POST', 'calls/manual', { contact_id: k.id })).json.call
    // La primera no contesta y se tipifica sola; en la segunda el asesor cuelga y tipifica
    if (i) await ag1.cc('POST', `calls/${c.id}/hangup`)
    else await until(async () => (await ag1.cc('GET', `dialer/session?campaign=${camp}`)).json.contact === null)
    from.push((await own.cc('GET', `call-log?campaign=${camp}`)).json.items.find((x) => x.id === c.id)?.line)
    if (i) assert.equal((await ag1.cc('POST', 'calls/manual', { contact_id: k.id })).json.error.code, 'exhausted')
    if (i) assert.equal((await ag1.cc('POST', `dialer/contacts/${k.id}/result`, { code: 'no_contacto/no_contesta', form: {} })).status, 200)
  }
  const status = async (person) => (await own.cc('GET', `people/${person}`)).json.campaigns.find((c) => c.campaign_id === camp).status
  assert.equal(await status(ana), 'exhausted')
  assert.equal((await own.cc('GET', `campaigns/${camp}/lists`)).json.stats.exhausted, 1)

  // ---- Remarcado: apagado no se puede; pide número; respeta intentos, exclusión y horario ----
  const redial = (b, br = ag1) => br.cc('POST', 'redial', { campaign_id: camp, ...b })
  assert.equal((await redial({ phone: '5511117705' })).json.error.code, 'redial_off')
  assert.match((await put({ redial: { enabled: true, number: '' } })).text, /elige el número/)
  assert.equal((await put({ redial: { enabled: true, number: OUT2 } })).status, 200)
  assert.equal((await redial({ person_id: ana }, sup)).json.error.code, 'exhausted')
  await own.cc('POST', 'exclusions', { phones: ['5511117715'] })
  assert.equal((await redial({ phone: '5511117715' })).json.error.code, 'excluded')
  // Dos asesores al mismo número nuevo a la vez: un solo contacto y una sola llamada
  const both = await Promise.all([redial({ phone: '55 1111 7705' }), redial({ phone: '+525511117705' }, ag2)])
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409], both.map((r) => r.text).join())
  const winner = both[0].status === 200 ? ag1 : ag2
  const luis = both.find((r) => r.status === 200).json
  assert.equal((await own.cc('GET', 'people?q=5511117705')).json.total, 1)
  const w = await until(async () => {
    const s = (await winner.cc('GET', `dialer/session?campaign=${camp}`)).json
    return s.call?.status === 'bridged' && s.contact ? s : null
  })
  assert.equal(w.contact.person_id, luis.person_id)
  assert.equal((await redial({ phone: '5511117706' }, winner)).status, 409, 'una llamada a la vez')
  await winner.cc('POST', `calls/${luis.call.id}/hangup`)

  // ---- Agenda: se crea al tipificar, avisa a su hora, la ve supervisión si se vence ----
  const soon = new Date(Date.now() + 3 * 3600_000 - 6 * 3600_000).toISOString().slice(0, 16)
  const result = (agenda) => winner.cc('POST', `dialer/contacts/${w.contact.id}/result`, { code: 'volver_a_llamar', form: {}, note: 'por la tarde', agenda })
  assert.equal((await result({ at: '2020-01-01T10:00', tz: 'America/Mexico_City', user_id: null })).json.error.code, 'past')
  const saved = await result({ at: soon, tz: 'Etc/GMT+6', user_id: null })
  assert.equal(saved.status, 200, saved.text)
  assert.equal(await status(luis.person_id), 'scheduled')
  let [item] = (await ag1.cc('GET', 'agenda')).json.items
  assert.deepEqual([item.person.id, item.user_id, item.note, item.due], [luis.person_id, null, 'por la tarde', false])
  assert.ok(Math.abs(item.due_at - Date.now() - 3 * 3600_000) < 61_000)
  assert.equal((await ag1.cc('GET', 'agenda?view=all')).status, 403)
  // Un asesor no le agenda a otro; supervisión sí. La nueva reemplaza a la anterior
  const a1 = (await sup.cc('GET', 'agenda?view=all')).json.team.find((u) => u.name === 'AG1').id
  const plan = { person_id: luis.person_id, campaign_id: camp, at: soon, tz: 'Etc/GMT+6', user_id: a1 }
  assert.equal((await winner.cc('POST', 'agenda', { ...plan, user_id: 'otra-persona' })).status, 403)
  assert.equal((await sup.cc('POST', 'agenda', plan)).status, 200)
  const all = (await sup.cc('GET', 'agenda?view=all')).json.items
  assert.deepEqual(all.map((a) => a.user_id), [a1])
  assert.equal((await ag2.cc('GET', 'agenda')).json.items.length, 0, 'la de otro no se ve')
  assert.equal((await ag2.cc('POST', `agenda/${all[0].id}/call`)).status, 404)
  sql(`UPDATE cc_agenda SET due_at = ${Date.now() - 6 * 60_000} WHERE id = '${all[0].id}'`)
  ;[item] = (await ag1.cc('GET', 'agenda')).json.items
  assert.deepEqual([item.due, item.overdue], [true, true])
  assert.deepEqual((await sup.cc('GET', 'live')).json.agenda_overdue.map((a) => a.id), [item.id])
  // Llamar desde la agenda: una sola vez aunque den clic dos
  const twice = await Promise.all([ag1.cc('POST', `agenda/${item.id}/call`), sup.cc('POST', `agenda/${item.id}/call`)])
  assert.equal(twice.filter((r) => r.status === 200).length, 1, twice.map((r) => r.text).join())
  assert.equal((await ag1.cc('GET', 'agenda')).json.items.length, 0)
  const caller = twice[0].status === 200 ? ag1 : sup
  const cs = await until(async () => {
    const s = (await caller.cc('GET', `dialer/session?campaign=${camp}`)).json
    return s.call?.status === 'bridged' ? s : null
  })
  await caller.cc('POST', `calls/${cs.call.id}/hangup`)
  await caller.cc('POST', `dialer/contacts/${cs.contact.id}/result`, { code: 'contacto_efectivo/venta', form: {} })
  const hist = (await own.cc('GET', `people/${luis.person_id}/history`)).json.items.filter((x) => x.type === 'agenda')
  assert.deepEqual(hist.map((x) => x.status), ['done', 'canceled'])

  // ---- La campaña puede marcar sola a la hora ----
  assert.equal((await put({ redial: { enabled: true, number: OUT2 } }, { agenda: { action: 'dial' } })).status, 200)
  await ag1.cc('PUT', 'state', { state: 'available' })
  assert.equal((await sup.cc('POST', 'agenda', plan)).status, 200)
  sql(`UPDATE cc_agenda SET due_at = ${Date.now() - 1000} WHERE tenant_id = '${tenantId}' AND status = 'pending'`)
  assert.equal((await ag1.cc('GET', 'agenda')).json.items.length, 0, 'se marcó sola')
  const auto = (await ag1.cc('GET', `dialer/session?campaign=${camp}`)).json
  assert.equal(auto.contact.person_id, luis.person_id)
  // Fuera del horario permitido no se llama ni a mano
  await until(async () => (await ag1.cc('GET', `dialer/session?campaign=${camp}`)).json.call?.status === 'bridged')
  await ag1.cc('POST', `calls/${auto.call.id}/hangup`)
  await ag1.cc('POST', `dialer/contacts/${auto.contact.id}/result`, { code: 'contacto_efectivo/venta', form: {} })
  const h = new Date(Date.now() - 6 * 3600_000).getUTCHours()
  const shut = h < 12 ? { from: '22:00', to: '23:00' } : { from: '01:00', to: '02:00' }
  assert.equal((await put({ redial: { enabled: true, number: OUT2 }, legal_hours: { enabled: true, weekdays: shut, weekend: shut } })).status, 200)
  assert.equal((await redial({ phone: '5511117708' })).json.error.code, 'hours')

  // Salió con números distintos y todo quedó en auditoría
  assert.equal(new Set(from).size, 2, from.join())
  assert.equal((await route(null, '')).status, 200)
  assert.equal((await route('campaign', camp2)).status, 200, 'liberado, ya se puede asignar')
  const audit = (await admin.get(`/admin/v1/tenants/${tenantId}`)).json.audit.map((a) => a.action)
  assert.ok(audit.includes('tenant.number_added') && audit.includes('cc.number_routed'))
})

/** Cambia algo directo en la base local de la prueba (p. ej. envejecer un registro) */
function sql(command) {
  const r = spawnSync(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'd1', 'execute', 'DB', '--local', '--persist-to', 'tests/.state', '--config', 'tests/wrangler.test.toml', '--command', command], { cwd: fileURLToPath(new URL('..', import.meta.url)), encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr + r.stdout)
  return r.stdout
}

test('seguridad: límite de intentos por cuenta, 2FA, roles, colas y países permitidos', async () => {
  const cc = `seg${run}`
  const slug = `seguridad-${run}`
  const pd = `/p/${slug}/v1`
  const PW = 'ClaveSegura123'
  const t = await admin.post('/admin/v1/tenants', { name: 'Seguridad', slug, monthly_limit_usd: 20, enabled_models: [], owner_username: 'dueno', owner_password: PW, products: { va: false, cc: true, cc_seats: 9, cc_name: cc, cc_ai: true } })
  assert.equal(t.status, 200, t.text)
  assert.equal((await admin.post(`/admin/v1/tenants/${t.json.id}/cc-admin`, { username: 'jefe', password: PW, scope: 'cc' })).status, 200)
  const tryLogin = (u, password, ip, br = new Browser()) => br.post(`${pd}/auth/login`, { email: `${u}@${cc}`, password }, { 'CF-Connecting-IP': ip })
  const login = async (u, ip = '10.90.0.1') => {
    const br = new Browser()
    const r = await tryLogin(u, PW, ip, br)
    assert.equal(r.status, 200, r.text)
    br.csrf = r.json.csrf
    return br
  }
  const jefe = await login('jefe')
  for (const [username, role] of [['ag1', 'agent'], ['ag2', 'agent'], ['sup', 'supervisor']]) {
    const r = await jefe.post(`${pd}/team/agents`, { username, password: PW, role })
    assert.equal(r.status, 200, r.text)
  }
  const users = (await jefe.get(`${pd}/team`)).json.users
  const uid = (n) => users.find((u) => u.email === `${n}@${cc}`).id

  // Editar un Contact Center sin mandar `ai` no le apaga la IA
  const ccId = (await ccsOf(t.json.id))[0].id
  assert.equal((await admin.put(`/admin/v1/tenants/${t.json.id}/contact-centers/${ccId}`, { label: 'Con IA' })).status, 200)
  assert.ok((await ccsOf(t.json.id))[0].ai, 'la IA sigue prendida')

  /* 1. Intentos */
  // Una oficina entera entra desde la misma IP: los accesos correctos no gastan el límite
  const office = await Promise.all(Array.from({ length: 12 }, () => tryLogin('ag1', PW, '10.90.0.9')))
  assert.ok(office.filter((r) => r.status === 200).length >= 6)
  for (let i = 0; i < 25; i++) assert.equal((await tryLogin(i % 2 ? 'ag2' : 'sup', PW, '10.90.0.8')).status, 200)
  // La misma IP con el mismo usuario: 6 fallos y se bloquea, aunque lleguen todos a la vez
  const burst = await Promise.all(Array.from({ length: 15 }, () => tryLogin('jefe', 'mala', '10.90.1.1')))
  assert.equal(burst.filter((r) => r.status === 401).length, 6)
  assert.equal(burst.filter((r) => r.status === 429).length, 9)
  // Repartido entre muchas IP: el tope por cuenta (50 por hora) lo detiene aunque luego atinen a la contraseña
  let tries = 6
  for (let k = 0; k < 10; k++) {
    const rs = await Promise.all(Array.from({ length: 5 }, (_, i) => tryLogin('jefe', 'mala', `10.91.${k}.${i + 1}`)))
    tries += rs.filter((r) => r.status === 401).length
  }
  assert.equal(tries, 50)
  assert.equal((await tryLogin('jefe', PW, '10.92.0.1')).status, 429, 'IP nueva: bloqueada')
  const viaCc = await new Browser().post('/cc/v1/login', { login: `jefe@${cc}`, password: PW }, { 'CF-Connecting-IP': '10.92.0.2' })
  assert.equal(viaCc.status, 429, 'la entrada única comparte el límite')
  // …pero la persona sigue entrando desde donde siempre entra
  assert.equal((await tryLogin('jefe', PW, '10.90.0.1')).status, 200)

  /* 2. 2FA: con la sesión abierta no se puede apagar sin la contraseña */
  const ag2 = await login('ag2')
  const setup = await ag2.post(`${pd}/auth/totp/setup`)
  assert.equal((await ag2.post(`${pd}/auth/totp/enable`, { code: totp(setup.json.secret) })).status, 200)
  assert.equal((await ag2.post(`${pd}/auth/totp/setup`)).json.error.code, 'totp_active')
  assert.equal((await ag2.get(`${pd}/auth/me`)).json.user.totp_enabled, true)
  assert.equal((await tryLogin('ag2', PW, '10.90.0.1')).json.state, 'totp')
  assert.equal((await ag2.post(`${pd}/auth/totp/disable`, { password: 'mala' })).status, 401)
  assert.equal((await ag2.post(`${pd}/auth/totp/disable`, { password: PW })).status, 200)
  // Cambiar la contraseña también tiene límite
  const pws = []
  for (let i = 0; i < 9; i++) pws.push((await ag2.post(`${pd}/auth/password`, { current: 'mala', next: 'OtraClave1234' })).status)
  assert.deepEqual(pws, [...Array(8).fill(401), 429])

  /* 3. Roles: quien solo tiene «Roles y acceso» no degrada a un administrador ni toca roles de administración */
  const role = await jefe.post(`${pd}/cc/roles`, { name: 'Accesos', base_role: 'supervisor', perms: ['access.manage', 'workspace'] })
  assert.equal((await jefe.put(`${pd}/cc/users/${uid('sup')}/role`, { cc_role_id: role.json.id })).status, 200)
  const sup = await login('sup')
  assert.equal((await sup.put(`${pd}/cc/users/${uid('jefe')}/role`, { role: 'agent', cc_role_id: null })).status, 403)
  assert.equal((await jefe.get(`${pd}/team`)).status, 200, 'sigue siendo administrador')
  assert.equal((await sup.put(`${pd}/cc/roles/${role.json.id}`, { name: 'x', base_role: 'agent', perms: [] })).status, 403)
  assert.equal((await sup.del(`${pd}/cc/roles/${role.json.id}`)).status, 403)
  assert.equal((await sup.put(`${pd}/cc/users/${uid('ag2')}/role`, { role: 'backoffice', cc_role_id: null })).status, 200, 'lo demás sí puede')
  await sup.put(`${pd}/cc/users/${uid('ag2')}/role`, { role: 'agent', cc_role_id: null })

  /* 4. Conversaciones de colas ajenas */
  const ag1 = await login('ag1')
  const q = await jefe.post(`${pd}/inbox/queues`, { name: 'VIP', members: [uid('ag1')] })
  assert.equal(q.status, 200, q.text)
  await ag1.put(`${pd}/cc/state`, { state: 'available' })
  const key = (await jefe.get(`${pd}/cc/channels`)).json.items[0].widget_key
  const chat = await widgetChat(key, BASE, 'quiero hablar con una persona')
  assert.ok(chat.conv, JSON.stringify(chat))
  assert.equal((await jefe.post(`${pd}/inbox/conversations/${chat.conv}/transfer`, { queue_id: q.json.id })).status, 200)
  const conv = `${pd}/cc/conversations/${chat.conv}`
  assert.equal((await ag2.get(`${conv}/work`)).status, 404)
  assert.equal((await ag2.post(`${conv}/assist`)).status, 404)
  assert.equal((await ag2.post(`${conv}/case`, { subject: 'No es mía' })).status, 404)
  assert.equal((await ag1.get(`${conv}/work`)).status, 200)
  assert.equal((await ag1.post(`${conv}/assist`)).status, 200)
  assert.equal((await jefe.get(`${conv}/work`)).status, 200)
  // Backoffice la ve cuando ya se la derivaron como caso
  await jefe.put(`${pd}/cc/users/${uid('ag2')}/role`, { role: 'backoffice', cc_role_id: null })
  assert.equal((await ag2.get(`${conv}/work`)).status, 404)
  assert.equal((await ag1.post(`${conv}/case`, { subject: 'Revisar factura' })).status, 200)
  assert.equal((await ag2.get(`${conv}/work`)).status, 200)

  /* 5. Marcador: solo México mientras no se permitan otros países */
  const camp = await jefe.post(`${pd}/cc/campaigns`, { name: 'Países' })
  assert.equal(camp.status, 200, camp.text)
  const cid = camp.json.id
  const base = (await jefe.get(`${pd}/cc/campaigns/${cid}`)).json.config
  const dialer = { ...base.dialer, mode: 'predictive', legal_hours: { ...base.dialer.legal_hours, enabled: false } }
  assert.equal((await jefe.put(`${pd}/cc/campaigns/${cid}`, { config: { ...base, voice: true, schedule: { ...base.schedule, days: [] }, dialer } })).status, 200)
  assert.equal((await jefe.post(`${pd}/cc/campaigns/${cid}/status`, { status: 'active' })).status, 200)
  assert.equal((await jefe.post(`${pd}/cc/campaigns/${cid}/lists`, { name: 'Fuera', rows: [{ name: 'Satélite', phone: '+88213000005' }, { name: 'Somalia', phone: '+252555123405' }] })).status, 200)
  // Llamada manual: se rechaza con un mensaje claro
  const next = await ag1.post(`${pd}/cc/dialer/next`, { campaign_id: cid })
  assert.ok(next.json?.contact, next.text)
  const call = await ag1.post(`${pd}/cc/calls/manual`, { contact_id: next.json.contact.id })
  assert.equal(call.json.error?.code, 'country', call.text)
  const done = await ag1.post(`${pd}/cc/dialer/contacts/${next.json.contact.id}/result`, { code: 'no_contacto/no_contesta' })
  assert.equal(done.status, 200, done.text)
  // Automática: el contacto queda excluido y se marca el de México
  assert.equal((await jefe.post(`${pd}/cc/campaigns/${cid}/lists`, { name: 'México', rows: [{ name: 'Persona', phone: '5512349905' }] })).status, 200)
  assert.equal((await jefe.post(`${pd}/cc/campaigns/${cid}/dialer`, { running: true })).status, 200)
  await ag1.put(`${pd}/cc/state`, { state: 'available' })
  assert.equal((await ag1.post(`${pd}/cc/dialer/join`, { campaign_id: cid })).status, 200)
  const calls = await until(async () => {
    await ag1.get(`${pd}/cc/dialer/session?campaign=${cid}`)
    const r = (await jefe.get(`${pd}/cc/calls?campaign=${cid}`)).json.items
    return r.length ? r : null
  }, 20_000)
  assert.deepEqual(calls?.map((c) => c.to), ['+525512349905'])
  const contacts = (await jefe.get(`${pd}/cc/campaigns/${cid}/contacts`)).json.items
  assert.equal(contacts.filter((c) => c.status === 'excluded' && c.last_code === 'pais_no_permitido').length, 1)
  await jefe.post(`${pd}/cc/campaigns/${cid}/dialer`, { running: false })
  await ag1.post(`${pd}/cc/dialer/leave`, { campaign_id: cid })
  await ag1.put(`${pd}/cc/state`, { state: 'offline' })
})

test('recuperar contraseña: administradores por correo, asesores por su administrador', async (t) => {
  const mails = []
  const srv = createServer((req, res) => {
    let raw = ''
    req.on('data', (d) => (raw += d))
    req.on('end', () => {
      mails.push(JSON.parse(raw))
      res.setHeader('Content-Type', 'application/json')
      res.end('{"id":"1"}')
    })
  })
  await new Promise((r) => srv.listen(8798, '127.0.0.1', r))
  t.after(() => srv.close())
  const mailTo = async (to, n = 1) => {
    for (let i = 0; i < 40; i++) {
      const got = mails.filter((x) => x.to[0] === to)
      if (got.length >= n) return got[n - 1]
      await new Promise((r) => setTimeout(r, 100))
    }
    assert.fail(`no llegó el correo a ${to}`)
  }
  const tokenOf = (m) => m.text.match(/#\/recuperar\/([\w-]+)/)[1]

  const cc = `rec${run}`
  const slug = `recupera-${run}`
  const pd = `/p/${slug}/v1`
  const PW = 'ClaveSegura123'
  const c = await admin.post('/admin/v1/tenants', { name: 'Recupera', slug, monthly_limit_usd: 20, enabled_models: [], owner_username: 'dueno', owner_password: PW, products: { va: false, cc: true, cc_seats: 5, cc_name: cc } })
  assert.equal(c.status, 200, c.text)
  assert.equal((await admin.post(`/admin/v1/tenants/${c.json.id}/cc-admin`, { username: 'jefe', password: PW, scope: 'cc' })).status, 200)
  const jefeLogin = `jefe@${cc}`
  let n = 0
  const ip = () => ({ 'CF-Connecting-IP': `10.95.0.${++n}` })
  const login = async (email, password, h = ip()) => {
    const br = new Browser()
    const r = await br.post(`${pd}/auth/login`, { email, password }, h)
    br.csrf = r.json?.csrf
    return { br, status: r.status }
  }
  const { br: jefe } = await login(jefeLogin, PW)
  assert.equal((await jefe.post(`${pd}/team/agents`, { username: 'ag1', password: PW, role: 'agent' })).status, 200)
  const { br: ag } = await login(`ag1@${cc}`, PW)

  /* 1. Correo de recuperación: pide contraseña y código */
  assert.deepEqual((await jefe.get(`${pd}/auth/me`)).json.user.recovery, { email: null, login_is_email: false })
  assert.equal((await ag.get(`${pd}/auth/me`)).json.user.recovery, null)
  const mine = `jefe-${run}@correo.test`
  assert.equal((await jefe.post(`${pd}/auth/recovery-email`, { email: mine, password: 'otra' })).status, 401)
  assert.equal((await ag.post(`${pd}/auth/recovery-email`, { email: mine, password: PW })).status, 403, 'un asesor no registra correo')
  assert.equal((await jefe.post(`${pd}/auth/recovery-email`, { email: mine, password: PW })).status, 200)
  const code = (await mailTo(mine)).subject.match(/^\d{6}/)[0]
  assert.equal((await jefe.post(`${pd}/auth/recovery-email/confirm`, { code: code === '000000' ? '000001' : '000000' })).status, 401)
  assert.equal((await jefe.get(`${pd}/auth/me`)).json.user.recovery.email, null, 'sin confirmar no se guarda')
  assert.equal((await jefe.post(`${pd}/auth/recovery-email/confirm`, { code })).status, 200)
  assert.equal((await jefe.get(`${pd}/auth/me`)).json.user.recovery.email, mine)

  /* 2. La respuesta no revela qué cuentas hay, y solo le llega a administradores con correo */
  const before = mails.length
  const forgot = (login) => new Browser().post('/cc/v1/forgot', { login }, ip())
  const answers = [await forgot(`ag1@${cc}`), await forgot(`dueno@${cc}`), await forgot(`nadie@${cc}`), await forgot('jefe@noexiste')]
  for (const r of answers) assert.deepEqual([r.status, r.json], [200, { ok: true, email_enabled: true }])
  await new Promise((r) => setTimeout(r, 500))
  assert.equal(mails.length, before)

  /* 3. Entrada única → liga → contraseña nueva, aunque ya se hubiera bloqueado por fallar */
  const h = { 'CF-Connecting-IP': '10.95.1.1' }
  for (let i = 0; i < 6; i++) await login(jefeLogin, 'mala', h)
  assert.equal((await login(jefeLogin, PW, h)).status, 429)
  assert.deepEqual((await forgot(jefeLogin)).json, { ok: true, email_enabled: true })
  const m1 = await mailTo(mine, 2)
  assert.ok(m1.text.includes(`/p/${slug}/cc/#/recuperar/`), m1.text)
  const tk = tokenOf(m1)
  assert.equal((await new Browser().get(`${pd}/auth/reset?t=${tk}`, ip())).json.email, jefeLogin)
  assert.equal((await new Browser().get(`${pa()}/v1/auth/reset?t=${tk}`, ip())).status, 404, 'no sirve en otro cliente')
  assert.equal((await new Browser().post('/admin/v1/auth/reset', { token: tk, password: 'NuevaClave456' }, ip())).status, 404, 'ni en el panel admin')
  assert.equal((await new Browser().post(`${pd}/auth/reset`, { token: tk, password: 'corta' }, h)).status, 400)
  assert.equal((await new Browser().post(`${pd}/auth/reset`, { token: tk, password: 'NuevaClave456' }, h)).status, 200)
  assert.equal((await new Browser().post(`${pd}/auth/reset`, { token: tk, password: 'NuevaClave789' }, h)).status, 404, 'un solo uso')
  assert.equal((await jefe.get(`${pd}/auth/me`)).status, 401, 'se cierran sus sesiones')
  assert.equal((await login(jefeLogin, PW)).status, 401)
  const { br: jefe2, status } = await login(jefeLogin, 'NuevaClave456', h)
  assert.equal(status, 200, 'entra ya desde la misma IP')

  /* 4. Desde el portal; cambiar la contraseña anula la liga pendiente */
  assert.equal((await new Browser().post(`${pd}/auth/forgot`, { email: jefeLogin }, ip())).status, 200)
  const tk2 = tokenOf(await mailTo(mine, 3))
  assert.equal((await jefe2.post(`${pd}/auth/password`, { current: 'NuevaClave456', next: PW })).status, 200)
  assert.equal((await new Browser().get(`${pd}/auth/reset?t=${tk2}`, ip())).status, 404)

  /* 5. Quien entra con correo no registra nada: la liga llega a ese correo */
  const ownerMail = `ana-${run}@cliente.test`
  const inv = await admin.post(`/admin/v1/tenants/${c.json.id}/invite`, { email: ownerMail })
  assert.equal(inv.status, 200, inv.text)
  await acceptInvite(new Browser(), `/p/${slug}`, inv.json.invite_link, PW)
  await new Browser().post(`${pd}/auth/forgot`, { email: ownerMail }, ip())
  assert.ok(tokenOf(await mailTo(ownerMail, 2)))

  /* 6. El administrador restablece a su asesor, pero no la suya sin la contraseña actual */
  const users = (await jefe2.get(`${pd}/team`)).json.users
  const uid = (e) => users.find((u) => u.email === e).id
  assert.equal((await jefe2.post(`${pd}/team/${uid(`ag1@${cc}`)}/password`, { password: 'OtraClave123' })).status, 200)
  assert.equal((await ag.get(`${pd}/auth/me`)).status, 401)
  assert.equal((await login(`ag1@${cc}`, 'OtraClave123')).status, 200)
  assert.equal((await jefe2.post(`${pd}/team/${uid(jefeLogin)}/password`, { password: 'OtraClave123' })).status, 400)

  /* 7. El superadmin sigue recuperando la suya */
  assert.equal((await new Browser().post('/admin/v1/auth/forgot', { email: ADMIN.email }, ip())).status, 200)
  const adm = await mailTo(ADMIN.email)
  assert.ok(adm.text.includes('/admin/#/recuperar/'))
  assert.equal((await new Browser().get(`/admin/v1/auth/reset?t=${tokenOf(adm)}`, ip())).json.email, ADMIN.email)
})

/* ================= Con Twilio «conectado» (sin servidor): lo que el modo simulado no puede probar ================= */
/** D1 en memoria para correr los módulos del Worker con otras variables de entorno */
async function memoryDb() {
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(':memory:')
  const stmt = (text, v = []) => ({
    bind: (...x) => stmt(text, x.map((y) => (y === undefined ? null : typeof y === 'boolean' ? Number(y) : y))),
    first: async (col) => { const r = db.prepare(text).get(...v); return r ? (col ? r[col] : { ...r }) : null },
    all: async () => ({ results: db.prepare(text).all(...v).map((r) => ({ ...r })) }),
    run: async () => ({ meta: { changes: Number(db.prepare(text).run(...v).changes) } }),
    exec: () => (/^\s*(select|pragma)/i.test(text) ? { results: db.prepare(text).all(...v) } : { meta: { changes: Number(db.prepare(text).run(...v).changes) } }),
  })
  return { prepare: (text) => stmt(text), batch: async (list) => list.map((x) => x.exec()), raw: db }
}
const TW_ENV = { TWILIO_ACCOUNT_SID: 'AC_vivo', TWILIO_AUTH_TOKEN: 'tw_vivo', TWILIO_API_KEY_SID: 'SK1', TWILIO_API_KEY_SECRET: 's', TWILIO_TWIML_APP_SID: 'AP1' }
/** Inserta con valores por defecto en las columnas obligatorias que no se indiquen */
function put(db, table, row) {
  const full = { ...row }
  for (const c of db.raw.prepare(`PRAGMA table_info(${table})`).all()) if (c.notnull && c.dflt_value === null && !(c.name in full)) full[c.name] = /INT/i.test(c.type) ? 0 : ''
  const k = Object.keys(full)
  db.raw.prepare(`INSERT INTO ${table} (${k.join(',')}) VALUES (${k.map(() => '?').join(',')})`).run(...Object.values(full))
}
let liveN = 0
/** Copia nueva cada vez: ensureSchema recuerda que ya corrió, y cada prueba trae su base */
const liveModules = () => unit(`export const n = ${++liveN}; ` + "export { ensureSchema } from './worker/src/db/schema.ts'; export { Dialer } from './worker/src/telephony/dialer.ts'; export { AgendaRepo } from './worker/src/db/agenda-repo.ts'; export { campaignConfigSchema } from './worker/src/lib/cc-campaign.ts'; export { sampleIvr } from './worker/src/telephony/ivr.ts'; export { inboundCheck, scheduleGaps, scheduleText } from './worker/src/telephony/inbound-check.ts'")

test('formularios v26: los que ya vivían dentro de cada campaña pasan al apartado sin perder nada', async () => {
  const db = await memoryDb()
  await (await liveModules()).ensureSchema(db)
  const form = JSON.stringify([{ key: 'pedido', label: 'Pedido', type: 'text', required: true, options: [] }])
  const camp = (id, status, form) => put(db, 'cc_campaigns', { id, tenant_id: 't', cc_id: 'cc', name: `Campaña ${id}`, status, config_json: `{"form":${form}}`, created_at: 1, updated_at: 1 })
  camp('a', 'active', form)
  camp('b', 'draft', '[]')
  camp('c', 'archived', form)
  // La base queda como estaba en la v25; se actualiza dos veces, como si la segunda viniera de una versión posterior
  for (let i = 0; i < 2; i++) {
    db.raw.prepare("UPDATE meta SET v = '25' WHERE k = 'schema'").run()
    await (await liveModules()).ensureSchema(db)
    const all = (q) => db.raw.prepare(q).all().map((r) => Object.values(r))
    assert.deepEqual(all('SELECT id, form_id, config_json FROM cc_campaigns ORDER BY id'), [['a', 'f-a', `{"form":${form}}`], ['b', null, '{"form":[]}'], ['c', null, `{"form":${form}}`]])
    assert.deepEqual(all('SELECT id, tenant_id, cc_id, name, form_json, version FROM cc_forms'), [['f-a', 't', 'cc', 'Campaña a', form, 1]])
  }
})

test('contactos v28: los que no tenían nombre reciben el que ya se capturó; los demás no cambian', async () => {
  const db = await memoryDb()
  await (await liveModules()).ensureSchema(db)
  const x = { tenant_id: 't', cc_id: 'cc' }
  put(db, 'cc_campaigns', { ...x, id: 'c', name: 'C', status: 'active', config_json: JSON.stringify({ form: [{ key: 'nom', label: 'Nombre cliente', type: 'text' }] }) })
  for (const [id, name] of [['p1', null], ['p2', 'Rosa'], ['p3', null]]) {
    put(db, 'cc_people', { ...x, id, phone: `+52${id}`, name })
    put(db, 'cc_contacts', { tenant_id: 't', id: `k${id}`, campaign_id: 'c', person_id: id, name })
  }
  const said = (id, person_id, nom, created_at) => put(db, 'cc_dispositions', { ...x, id, campaign_id: 'c', person_id, form_json: JSON.stringify({ nom }), created_at })
  said('d1', 'p1', 'Geo', 1), said('d2', 'p1', 'Geovany', 2), said('d3', 'p1', ' ', 3), said('d4', 'p2', 'Otra', 1)
  db.raw.prepare("UPDATE meta SET v = '27' WHERE k = 'schema'").run()
  await (await liveModules()).ensureSchema(db)
  const names = (t) => db.raw.prepare(`SELECT name FROM ${t} ORDER BY id`).all().map((r) => r.name)
  assert.deepEqual([names('cc_people'), names('cc_contacts')], [['Geovany', 'Rosa', null], ['Geovany', 'Rosa', null]])
})

test('agenda con telefonía real: sin número de salida no sale, sigue pendiente y el contacto no queda abierto', async (t) => {
  const calls = []
  const srv = createServer((q, r) => {
    calls.push(q.url)
    r.writeHead(201, { 'Content-Type': 'application/json' }).end('{"sid":"CA1"}')
  })
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok))
  t.after(() => srv.close())
  const m = await liveModules()
  const db = await memoryDb()
  await m.ensureSchema(db)
  const env = { ...TW_ENV, DB: db, TWILIO_API_BASE: `http://127.0.0.1:${srv.address().port}` }
  const cfg = m.campaignConfigSchema.parse({ voice: true, agenda: { action: 'dial' }, dialer: { legal_hours: { enabled: false } } })
  const now = Date.now()
  put(db, 'cc_campaigns', { id: 'c1', tenant_id: 't1', cc_id: 'cc1', name: 'Cobranza', status: 'active', config_json: JSON.stringify(cfg) })
  put(db, 'cc_people', { id: 'p1', tenant_id: 't1', cc_id: 'cc1', phone: '+525511112222', name: 'Ana' })
  put(db, 'cc_contacts', { id: 'k1', tenant_id: 't1', campaign_id: 'c1', list_id: 'l1', person_id: 'p1', phone: '+525511112222', status: 'scheduled', attempts: 1, created_at: now })
  put(db, 'agent_presence', { tenant_id: 't1', user_id: 'u1', status: 'online' })
  const id = await new m.AgendaRepo(db, 't1', 'cc1').create({ campaign_id: 'c1', person_id: 'p1', user_id: 'u1', due_at: now - 1000, tz: 'America/Mexico_City', note: null, created_by: 'u1' })
  const agenda = () => new m.AgendaRepo(db, 't1', 'cc1').get(id)
  const contact = () => db.raw.prepare('SELECT status, assigned_user_id, attempts FROM cc_contacts WHERE id = ?').get('k1')
  const d = new m.Dialer(env, 't1', 'https://dev.example')

  // A mano y sola: nada cambia
  await assert.rejects(async () => d.callAgenda(await agenda(), 'u1'), (e) => e.code === 'caller_id' && /Canales/.test(e.message))
  await d.runAgenda('cc1')
  assert.equal((await agenda()).status, 'pending')
  assert.deepEqual({ ...contact() }, { status: 'scheduled', assigned_user_id: null, attempts: 1 })
  assert.equal(db.raw.prepare('SELECT COUNT(*) AS n FROM cc_calls').get().n, 0, 'no queda una llamada fallida')
  assert.equal(calls.length, 0)

  // Con número sí sale, y entonces sí le queda al asesor para tipificar
  const d2 = new m.Dialer({ ...env, TWILIO_CALLER_ID: '+525500000001' }, 't1', 'https://dev.example')
  await d2.callAgenda(await agenda(), 'u1')
  assert.equal((await agenda()).status, 'done')
  assert.deepEqual({ ...contact() }, { status: 'in_progress', assigned_user_id: 'u1', attempts: 2 })
  assert.match(calls[0], /Calls\.json$/)
})

test('¿por qué no entra mi llamada? con Twilio: URL del número, IVR en pausa, horarios cruzados y asesores', async (t) => {
  const m = await liveModules()
  const T = '11111111-1111-4111-8111-111111111111'
  const CC = '22222222-2222-4222-8222-222222222222'
  const HOOK = 'https://dev.example/v1/tel/twilio'
  const mine = { voice_url: `${HOOK}/inbound/${T}/${CC}`, voice_method: 'POST', status_callback: `${HOOK}/inbound-status` }
  let reply = mine
  const srv = createServer((q, r) => {
    const number = new URL(q.url, 'http://x').searchParams.get('PhoneNumber')
    if (reply === 'error') return r.writeHead(500).end('{}')
    assert.equal(q.method, 'GET', 'nunca cambia nada en Twilio')
    r.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ incoming_phone_numbers: reply ? [{ phone_number: number, ...reply }] : [] }))
  })
  await new Promise((ok) => srv.listen(0, '127.0.0.1', ok))
  t.after(() => srv.close())
  const db = await memoryDb()
  await m.ensureSchema(db)
  const env = { ...TW_ENV, DB: db, TWILIO_API_BASE: `http://127.0.0.1:${srv.address().port}` }
  put(db, 'cc_campaigns', { id: 'c1', tenant_id: T, cc_id: CC, name: 'Ventas', status: 'active', config_json: JSON.stringify(m.campaignConfigSchema.parse({ voice: true })) })
  put(db, 'users', { id: 'u1', tenant_id: T, email: 'ana@x', name: 'Ana', role: 'agent' })
  const set = (sqlText, ...v) => db.raw.prepare(sqlText).run(...v)
  const check = async (o = {}) => m.inboundCheck(new m.Dialer(env, T, 'https://dev.example'), { ...db.raw.prepare("SELECT * FROM cc_campaigns WHERE id = 'c1'").get() }, { pauses: [], showUrls: true, ...o })
  const by = (list, key) => list.find((x) => x.key === key)

  let r = await check()
  assert.equal(r.state, 'bad')
  assert.deepEqual([by(r.checks, 'route').state, by(r.checks, 'agents').state, by(r.checks, 'telephony').state], ['bad', 'bad', 'ok'])

  // Número directo y asesor libre: entra
  put(db, 'cc_numbers', { id: 'n1', tenant_id: T, cc_id: CC, number: '+525570000001', can_in: 1, can_out: 1, source: 'twilio', dest_type: 'campaign', dest_id: 'c1' })
  put(db, 'agent_presence', { tenant_id: T, user_id: 'u1', status: 'online' })
  put(db, 'cc_dialer_agents', { tenant_id: T, campaign_id: 'c1', user_id: 'u1', joined_at: 1, seen_at: Date.now(), idle_since: 0 })
  r = await check()
  assert.equal(r.state, 'ok', JSON.stringify(r))
  assert.equal(r.last, null)

  // Conectado, pero en descanso
  set("UPDATE agent_presence SET status = 'away', aux = 'break'")
  assert.match(by((await check()).checks, 'agents').detail, /Ana: su estado es «Descanso»/)
  set("UPDATE agent_presence SET status = 'online', aux = NULL")

  // Lo que diga Twilio del número
  const tw = async (x, o) => { reply = x; return by((await check(o)).routes[0].checks, 'twilio') }
  let k = await tw({ ...mine, voice_url: `${HOOK}/inbound/${T}/33333333-3333-4333-8333-333333333333` })
  assert.deepEqual([k.state, k.copy], ['bad', mine.voice_url])
  assert.match(k.title, /otro Contact Center/)
  assert.equal((await tw(reply, { showUrls: false })).copy, undefined, 'la dirección es solo para administradores')
  assert.match((await tw({ ...mine, voice_url: 'https://demo.twilio.com/welcome/voice/' })).detail, /demo\.twilio\.com/)
  assert.equal((await tw({ ...mine, voice_url: '' })).state, 'bad')
  assert.equal((await tw({ ...mine, voice_method: 'GET' })).state, 'bad')
  assert.equal((await tw({ ...mine, voice_application_sid: 'AP9' })).state, 'bad')
  assert.equal((await tw({ ...mine, trunk_sid: 'TK9' })).state, 'bad')
  assert.equal((await tw(null)).state, 'bad', 'no está en la cuenta')
  assert.equal((await tw('error')).state, 'unknown', 'si Twilio no contesta, no se da por bueno')
  assert.equal((await check()).state, 'unknown')
  reply = { ...mine, status_callback: '' }
  assert.equal((await check()).state, 'warn')
  reply = mine

  // Con IVR: el número directo se lo salta; en pausa no contesta, pero la campaña sigue entrando por el número
  const ivr = m.sampleIvr('Prueba', [{ id: 'c1', name: 'Ventas' }])
  put(db, 'cc_ivrs', { id: 'i1', tenant_id: T, cc_id: CC, name: 'Línea', status: 'paused', config_json: JSON.stringify({ ...ivr, numbers: ['+525570000002'] }) })
  put(db, 'cc_numbers', { id: 'n2', tenant_id: T, cc_id: CC, number: '+525570000002', can_in: 1, can_out: 0, source: 'external', dest_type: 'ivr', dest_id: 'i1' })
  r = await check()
  assert.equal(r.state, 'warn')
  assert.equal(by(r.routes[0].checks, 'direct').state, 'warn')
  assert.equal(by(r.routes[1].checks, 'ivr').state, 'bad')
  assert.equal(by(r.routes[1].checks, 'twilio').state, 'unknown', 'otro proveedor: no se puede ver')
  set("UPDATE cc_numbers SET dest_type = NULL, dest_id = NULL WHERE id = 'n1'")
  assert.equal((await check()).state, 'bad', 'su único camino está en pausa')

  // IVR siempre abierto y campaña con horario
  set("UPDATE cc_ivrs SET status = 'active'")
  const days = [0, 1, 2, 3, 4, 5, 6].map((d) => ({ d, from: '00:00', to: '23:59' }))
  const sched = (x, off_hours = 'message') => set("UPDATE cc_campaigns SET config_json = ? WHERE id = 'c1'", JSON.stringify(m.campaignConfigSchema.parse({ voice: true, schedule: { days: x, off_hours } })))
  sched(days.map((x) => (x.d === 1 ? { ...x, to: '19:00' } : x)))
  assert.match(by((await check()).routes[0].checks, 'ivr_schedule').detail, /los lunes de 19:00 a 24:00/)
  const today = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Mexico_City' })).getDay()
  const shut = days.filter((x) => x.d !== today)
  sched(shut)
  assert.equal(by((await check()).checks, 'schedule').state, 'bad')
  sched(shut, 'queue')
  assert.equal(by((await check()).checks, 'schedule').state, 'warn', 'fuera de horario, pero pasa a la cola')

  // Horarios (sin depender de la hora en que corre la prueba): jueves 24 dic 2026, 21:30 en CDMX
  const at = Date.UTC(2026, 11, 25, 3, 30)
  const office = [1, 2, 3, 4, 5].map((d) => ({ d, from: '09:00', to: '19:00' }))
  assert.equal(m.scheduleText({ tz: 'America/Mexico_City', days: office }, at), 'Son las 21:30 y hoy atiende de 09:00 a 19:00. Abre mañana a las 09:00.')
  assert.deepEqual(m.scheduleGaps([{ d: 1, from: '08:00', to: '20:00' }], [{ d: 1, from: '09:00', to: '14:00' }, { d: 1, from: '15:00', to: '20:00' }]), [{ d: 1, from: '08:00', to: '09:00' }, { d: 1, from: '14:00', to: '15:00' }])
  assert.deepEqual(m.scheduleGaps(office, []), [], 'campaña 24 horas')
})

test('¿por qué no entra mi llamada? por la API: permisos y telefonía simulada', async () => {
  const { own, ag1, tenantId, ccId } = await ccTeam('rev', [['ag1', 'agent']])
  const { id } = await ccCampaign(own, 'Soporte')
  assert.equal((await ag1.cc('GET', `campaigns/${id}/inbound-check`)).status, 403)
  const get = async () => (await own.cc('GET', `campaigns/${id}/inbound-check`)).json
  const st = (r) => Object.fromEntries(r.checks.map((c) => [c.key, c.state]))
  assert.deepEqual(st(await get()), { campaign: 'ok', telephony: 'bad', schedule: 'ok', agents: 'bad', route: 'bad' })
  const n = await admin.post(`/admin/v1/tenants/${tenantId}/contact-centers/${ccId}/numbers`, { number: `+525575${String(run).replace(/\D/g, '').slice(-6).padStart(6, '0')}`, can_in: true, can_out: false })
  assert.equal(n.status, 200, n.text)
  assert.equal((await own.cc('PUT', `numbers/${n.json.id}/route`, { type: 'campaign', id })).status, 200)
  await ag1.cc('PUT', 'state', { state: 'available' })
  await ag1.cc('POST', 'dialer/join', { campaign_id: id })
  const r = await get()
  assert.deepEqual(st(r), { campaign: 'ok', telephony: 'bad', schedule: 'ok', agents: 'ok' })
  assert.deepEqual(r.routes.map((x) => [x.type, x.state]), [['number', 'ok']])
  assert.equal(r.state, 'bad', 'la telefonía simulada no recibe llamadas reales')
})

test('contact center v24: inicio (llamadas de hoy, alertas y primeros pasos), lista de campañas y marca', async () => {
  const { own, ag1, sup, tenantId, ccId, pd } = await ccTeam('ini', [['ag1', 'agent'], ['sup', 'supervisor']])
  const home = async (br = own) => {
    const r = await br.cc('GET', 'home')
    assert.equal(r.status, 200, r.text)
    return r.json
  }
  const steps = (h) => h.guide.steps.filter((s) => s.done).map((s) => s.key)
  const alerts = (h) => h.alerts.map((a) => a.text).join('\n')

  // Permisos: el asesor no lo ve; supervisión lo ve, pero no cambia la guía
  assert.equal((await ag1.cc('GET', 'home')).status, 403)
  assert.equal((await sup.cc('GET', 'home')).status, 200)
  assert.equal((await sup.cc('PUT', 'home', { guide_hidden: true })).status, 403)

  // Recién creado: solo tiene a su equipo
  let h = await home()
  assert.deepEqual(steps(h), ['agents'])
  assert.deepEqual(h.calls, { incoming: 0, outgoing: 0, answered: 0, lost: 0, menu_only: 0, live: 0 })
  assert.equal(h.alerts.length, 0)

  // Número sin destino → campaña → IVR en pausa → IVR activo
  const number = `+525576${String(run).replace(/\D/g, '').slice(-6).padStart(6, '0')}`
  const n = await admin.post(`/admin/v1/tenants/${tenantId}/contact-centers/${ccId}/numbers`, { number, can_in: true, can_out: false })
  assert.equal(n.status, 200, n.text)
  assert.match(alerts(await home()), /no tiene destino/)
  const { id } = await ccCampaign(own, 'Ventas')
  const ivrId = (await own.cc('POST', 'ivrs', { name: 'Línea', campaign_id: id })).json.id
  const { config } = (await own.cc('GET', `ivrs/${ivrId}`)).json
  const ivr = async (status) => {
    const r = await own.cc('PUT', `ivrs/${ivrId}`, { name: 'Línea', status, config: { ...config, numbers: [number], schedule: { ...config.schedule, days: [] } } })
    assert.equal(r.status, 200, r.text)
  }
  await ivr('paused')
  h = await home()
  assert.match(alerts(h), /Tu IVR «Línea» está en pausa: quien llama al \+525576/)
  assert.deepEqual(steps(h), ['number', 'campaign', 'agents'])
  await ivr('active')
  h = await home()
  assert.deepEqual(steps(h), ['number', 'campaign', 'ivr', 'agents'])
  assert.doesNotMatch(alerts(h), /en pausa/)
  assert.match(alerts(h), /Nadie está conectado a «Ventas»/)

  // Una que cuelga en el menú, una que espera y cuelga, y una que contesta el asesor
  const key = config.menus[0].options.find((o) => o.action.type === 'campaign').digit
  const call = async (press) => {
    const c = (await own.cc('POST', `ivrs/${ivrId}/test`, {})).json.call.id
    if (press) assert.equal((await own.cc('POST', `ivr-test/${c}/key`, { digit: key })).status, 200)
    return c
  }
  const hang = (c) => own.cc('POST', `ivr-test/${c}/hangup`)
  await hang(await call(false))
  await hang(await call(true))
  await ag1.cc('PUT', 'state', { state: 'available' })
  await ag1.cc('POST', 'dialer/join', { campaign_id: id })
  const answered = await call(true)
  assert.equal((await own.cc('GET', `ivr-test/${answered}`)).json.call.status, 'bridged')
  h = await home()
  assert.deepEqual(h.calls, { incoming: 3, outgoing: 0, answered: 1, lost: 1, menu_only: 1, live: 1 })
  assert.equal(h.agents.online, 1)
  assert.deepEqual(steps(h), ['number', 'campaign', 'ivr', 'agents', 'test'])
  assert.doesNotMatch(alerts(h), /Nadie está conectado/)
  await hang(answered)

  // La lista de campañas dice por dónde entra, las llamadas de hoy y quién está conectado
  const c = (await own.cc('GET', 'campaigns')).json.items.find((x) => x.id === id)
  assert.deepEqual([c.calls, c.lost, c.connected, c.numbers, c.ivrs.map((i) => [i.name, i.status])], [2, 1, 1, [], [['Línea', 'active']]])

  // Campaña en pausa con el IVR mandándole llamadas
  await own.cc('POST', `campaigns/${id}/status`, { status: 'paused' })
  assert.match(alerts(await home()), /Entran llamadas a «Ventas», pero la campaña no está activa/)

  // La guía se oculta y se puede volver a mostrar
  assert.equal((await own.cc('PUT', 'home', { guide_hidden: true })).status, 200)
  assert.equal((await home()).guide.hidden, true)

  // Marca: solo administradores, solo imágenes de verdad, y sin tocar los demás ajustes
  const png = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
  assert.equal((await ag1.cc('PUT', 'brand', { name: 'X' })).status, 403)
  assert.equal((await sup.cc('PUT', 'brand', { name: 'X' })).status, 403)
  for (const bad of ['data:image/svg+xml;base64,PHN2Zy8+', `data:image/png;base64,${btoa('<script>alert(1)</script>')}`, 'https://otro.sitio/logo.png']) assert.equal((await own.cc('PUT', 'brand', { logo: bad })).status, 400, bad)
  assert.equal((await ag1.cc('GET', 'logo')).status, 404)
  assert.equal((await own.cc('PUT', 'brand', { name: 'Carnitas Asadas', logo: png })).status, 200)
  const boot = (await ag1.get(`${pd}/v1/inbox/bootstrap`)).json.cc
  assert.equal(boot.label, 'Carnitas Asadas')
  assert.ok(boot.logo_v > 0)
  assert.equal(boot.domain, `ini-${run}`, 'los usuarios entran igual')
  assert.equal((await ag1.cc('GET', `logo?cc=${ccId}&v=${boot.logo_v}`)).status, 200)
  assert.equal((await new Browser().get(`${pd}/v1/cc/logo`)).status, 401)
  assert.equal((await home()).guide.hidden, true, 'el logo no borra los demás ajustes')
  const other = await ccTeam('ini2', [['ag1', 'agent']])
  assert.equal((await other.own.cc('GET', `logo?cc=${ccId}`)).status, 404, 'otro cliente no puede ver este logo')
  assert.equal((await own.cc('PUT', 'brand', { logo: null })).status, 200)
  assert.equal((await ag1.cc('GET', 'logo')).status, 404)
})

/* ---------- v25: IVR que consulta la API del cliente, buzón, WhatsApp por llamada perdida, plantillas y números ---------- */

/** Webhook de Twilio firmado */
async function twHook(path, params) {
  const p = `/v1/tel/twilio/${path}`
  const sig = createHmac('sha1', 'tw_test_token').update(BASE + p + Object.keys(params).sort().map((k) => k + params[k]).join('')).digest('base64')
  const r = await fetch(BASE + p, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Twilio-Signature': sig }, body: new URLSearchParams(params) })
  return r.text()
}
const callIdIn = (xml) => xml.match(/([0-9a-f]{8}-[0-9a-f-]{27})/)?.[1]

test('ivr v25: datos de la llamada, direcciones permitidas, comparar y horario (unidad)', async () => {
  const m = await unit("export { CallVars, spoken, shown, toNumber } from './worker/src/telephony/ivr-vars.ts'; export { checkApiUrl, pick, flatten, headerProblem } from './worker/src/lib/cc-api.ts'; export { nextOpening } from './worker/src/lib/cc-campaign.ts'; export { renderSteps } from './worker/src/telephony/twiml.ts'")
  // Ni redes internas, ni IP, ni el propio Zentekia, ni http
  const env = { BASE_DOMAIN: 'zentekia.com' }
  for (const bad of ['http://api.tienda.mx', 'https://localhost', 'https://localhost./x', 'https://127.0.0.1', 'https://2130706433/', 'https://0x7f.1/', 'https://169.254.169.254/latest', 'https://[::1]/', 'https://[::ffff:10.0.0.1]/', 'https://metadata.google.internal', 'https://10.1.2.3', 'https://8.8.8.8/x', 'https://dev.zentekia.com/v1', 'https://ZENTEKIA.com', 'https://intranet', 'https://u:p@api.tienda.mx', 'https://api.tienda.mx:22', 'file:///etc/passwd', 'no es una liga'])
    assert.ok('error' in m.checkApiUrl(env, bad), bad)
  assert.equal(m.checkApiUrl(env, 'https://api.tienda.mx/v1?k=1').url, 'https://api.tienda.mx/v1?k=1')
  assert.ok('error' in m.checkApiUrl(env, 'http://127.0.0.1:8796/x'), 'el origen de pruebas no existe en producción')
  for (const h of ['Host', 'content-length', 'CF-Connecting-IP', 'x y', 'Cookie']) assert.ok(m.headerProblem(h), h)
  assert.equal(m.headerProblem('X-Api-Key'), null)

  const v = new m.CallVars({ to_num: '+525511112222', did: '+525500000001', ivr_data: null, ivr_secret: null })
  v.set('saldo', '1250.5', { label: 'Saldo', format: 'money' })
  v.set('vence', '2026-12-31T00:00:00Z', { label: 'Vence', format: 'date' })
  v.set('nip', '4321', { label: 'NIP', secret: true })
  assert.equal(v.say('Debe {saldo}, vence el {vence}. NIP {nip}. Tel {telefono}'), 'Debe 1250 pesos con 50 centavos, vence el 31 de diciembre de 2026. NIP . Tel 5 5 1 1 1 1 2 2 2 2')
  assert.equal(v.fill('/c/{telefono}?n={nip}', encodeURIComponent), '/c/5511112222?n=4321')
  v.set('raro', '"},"admin":true,"x":"', { label: 'x' })
  assert.deepEqual(v.fillJson({ a: '{raro}', n: '{nip:numero}', l: ['{telefono}'] }), { a: '"},"admin":true,"x":"', n: 4321, l: ['5511112222'] })
  assert.doesNotMatch(v.json().data, /4321/, 'el NIP va aparte')
  assert.match(m.shown('1250.5', 'money'), /\$1,250\.50/)
  assert.equal(m.toNumber('$1,250.50'), 1250.5)
  assert.equal(m.pick({ a: [{ b: 0 }] }, 'a[0].b'), '0')
  assert.equal(m.pick({ a: {} }, 'a.constructor'), null)
  assert.equal(m.pick({ a: ' ' }, 'a'), null)
  assert.deepEqual(m.flatten({ c: { saldo: 5, x: null }, l: ['a'] }), [{ path: 'c.saldo', value: '5' }, { path: 'c.x', value: '' }, { path: 'l[0]', value: 'a' }])

  // Viernes 25 dic 2026, 20:00 en CDMX → lunes 9:00
  const sch = { tz: 'America/Mexico_City', days: [1, 2, 3, 4, 5].map((d) => ({ d, from: '09:00', to: '19:00' })) }
  const fri = Date.parse('2026-12-26T02:00:00Z')
  assert.equal(new Date(m.nextOpening(sch, fri)).toISOString(), '2026-12-28T15:00:00.000Z')
  const open = Date.parse('2026-12-28T18:00:00Z')
  assert.equal(m.nextOpening(sch, open), open)
  const u = { room: 'r', key: 'https://x/ivr/1', hold: 'h', conf: 'c', voicemail: 'https://x/recording/1' }
  assert.match(m.renderSteps([{ do: 'gather', prompt: [], timeout_sec: 6, hash: false, digits: 8 }], u), /numDigits="8"/)
  assert.match(m.renderSteps([{ do: 'say', text: 'Un momento' }, { do: 'next' }], u), /<Redirect method="POST">https:\/\/x\/ivr\/1<\/Redirect>/)
  assert.match(m.renderSteps([{ do: 'record', max_sec: 90 }], u), /<Record maxLength="90" [^>]*action="https:\/\/x\/ivr\/1"[^>]*recordingStatusCallback="https:\/\/x\/recording\/1"/)
})

test('contact center v25: el IVR consulta la API del cliente, y el asesor ve los datos', async (t) => {
  // API del cliente: saldo por número de cliente y NIP
  const seen = []
  const srv = createServer((req, res) => {
    let body = ''
    req.on('data', (c) => (body += c))
    req.on('end', () => {
      const u = new URL(req.url, 'http://x')
      seen.push({ method: req.method, path: u.pathname + u.search, auth: req.headers['x-llave'] || req.headers.authorization, type: req.headers['content-type'], body })
      const send = (st, j, h = {}) => (res.writeHead(st, { 'Content-Type': 'application/json', ...h }), res.end(typeof j === 'string' ? j : JSON.stringify(j)))
      if (u.pathname === '/token') return body.includes('client_secret=s3creto-oauth') ? send(200, { access_token: 'tok-abc-123456', expires_in: 3600 }) : send(401, {})
      if (u.pathname === '/v1/oauth') return send(200, { auth: req.headers.authorization })
      if (req.headers['x-llave'] !== 'llave-secreta-9876') return send(401, { error: 'no' })
      if (u.pathname === '/v1/clientes/1001') return send(200, { cliente: { nombre: 'Rosa Díaz', saldo: 1250.5, vence: '2026-12-31', nip: '4321' }, eco: req.headers['x-llave'] })
      if (u.pathname === '/v1/clientes/1002') return send(200, { cliente: { nombre: 'Sin saldo', saldo: null } })
      if (u.pathname === '/v1/salta') return send(302, '', { Location: 'http://169.254.169.254/' })
      if (u.pathname === '/v1/html') return send(200, '<h1>hola</h1>')
      if (u.pathname === '/v1/cae') return send(500, {})
      if (u.pathname === '/v1/grande') return send(200, JSON.stringify({ x: 'a'.repeat(300 * 1024) }))
      if (u.pathname === '/v1/pagos') return send(200, { folio: 'F-77', recibido: JSON.parse(body) })
      send(404, { error: 'no existe' })
    })
  })
  await new Promise((ok) => srv.listen(8796, '127.0.0.1', ok))
  t.after(() => srv.close())
  const API = 'http://127.0.0.1:8796/v1'

  const { own, ag1, sup, ccId, tenantId } = await ccTeam('api', [['ag1', 'agent'], ['sup', 'supervisor']])
  const { id: camp } = await ccCampaign(own, 'Cobranza', {}, { mode: 'inbound' })

  // Alta: solo administradores; la llave no vuelve a salir; nada de redes internas
  const conn = { name: 'Sistema de cobranza', base_url: API, auth_type: 'header', auth_name: 'X-Llave', secret: 'llave-secreta-9876' }
  assert.equal((await ag1.cc('POST', 'api-conns', conn)).status, 403)
  assert.equal((await sup.cc('POST', 'api-conns', conn)).status, 403)
  for (const base_url of ['http://127.0.0.1:9999', 'https://169.254.169.254', 'https://localhost', 'http://api.tienda.mx']) assert.equal((await own.cc('POST', 'api-conns', { ...conn, base_url })).status, 400, base_url)
  assert.equal((await own.cc('POST', 'api-conns', { ...conn, secret: '' })).status, 400, 'sin llave')
  assert.equal((await own.cc('POST', 'api-conns', { ...conn, auth_name: 'Host' })).status, 400)
  const made = await own.cc('POST', 'api-conns', conn)
  assert.equal(made.status, 200, made.text)
  const cid = made.json.id
  const list = await own.cc('GET', 'api-conns')
  assert.equal(list.json.items[0].has_secret, true)
  assert.doesNotMatch(list.text, /llave-secreta|secret_enc/)
  assert.doesNotMatch(sql(`SELECT secret_enc FROM cc_api_conns WHERE id = '${cid}'`), /llave-secreta/, 'cifrada en la base')
  // Editar sin escribirla la conserva; a otro servidor no se va sola
  assert.equal((await own.cc('PUT', `api-conns/${cid}`, { ...conn, name: 'Cobranza API', secret: '' })).status, 200)
  assert.match((await own.cc('PUT', `api-conns/${cid}`, { ...conn, base_url: 'https://api.otro-servidor.mx', secret: '' })).json.error.message, /escribe otra vez/)
  assert.equal((await own.cc('PUT', `api-conns/${cid}`, { ...conn, auth_type: 'query', auth_name: 'k', secret: '' })).status, 400)

  // Probar
  const probe = async (path, extra = {}, id = cid) => (await own.cc('POST', `api-conns/${id}/test`, { path, ...extra })).json
  const ok = await probe('/clientes/{cliente}', { vars: { cliente: '1001' } })
  assert.equal(ok.ok, true, JSON.stringify(ok))
  assert.ok(ok.fields.some((f) => f.path === 'cliente.saldo' && f.value === '1250.5'))
  assert.doesNotMatch(JSON.stringify(ok), /llave-secreta/, 'aunque la API la repita')
  assert.equal((await probe('/clientes/9')).status, 404)
  assert.match((await probe('/salta')).error, /redirección/)
  assert.match((await probe('/html')).error, /no es JSON/)
  assert.match((await probe('/grande')).error, /demasiado grande/)
  const n0 = seen.length
  assert.match((await probe('/clientes/{cliente}', { vars: { cliente: '..' } })).error, /no es válido/)
  await probe('@169.254.169.254/x')
  await probe('//169.254.169.254/x')
  await probe('/clientes/{cliente}', { vars: { cliente: '1001/../../token?x=1' } })
  assert.deepEqual(seen.slice(n0).map((x) => x.path), ['/v1/@169.254.169.254/x', '/v1/169.254.169.254/x', '/v1/clientes/1001%2F..%2F..%2Ftoken%3Fx%3D1'], 'nada sale del servidor de la conexión')
  const post = await probe('/pagos', { method: 'POST', body: '{"cliente":"{cliente}","monto":"{monto:numero}"}', vars: { cliente: 'a","x":"', monto: '10.5' } })
  assert.deepEqual(JSON.parse(post.text).recibido, { cliente: 'a","x":"', monto: 10.5 })
  assert.match((await probe('/pagos', { method: 'POST', body: '{mal' })).error, /JSON válido/)
  // OAuth2
  const oa = await own.cc('POST', 'api-conns', { name: 'OAuth', base_url: API, auth_type: 'oauth2', auth_name: 'cli', secret: 's3creto-oauth', token_url: 'http://127.0.0.1:8796/token' })
  assert.equal(oa.status, 200, oa.text)
  assert.equal((await probe('/oauth', {}, oa.json.id)).ok, true)
  assert.equal(seen.at(-1).auth, 'Bearer tok-abc-123456')
  // Otro Contact Center no la ve ni la usa
  const other = await ccTeam('apix', [['ag1', 'agent']])
  assert.equal((await other.own.cc('POST', `api-conns/${cid}/test`, {})).status, 404)
  assert.deepEqual((await other.own.cc('GET', 'api-conns')).json.items, [])

  // IVR: pide cliente y NIP, consulta, valida y dice el saldo
  const go = { type: 'campaign', campaign_id: camp }
  const step = (id) => ({ type: 'step', step_id: id })
  const p = (text) => ({ text, audio_url: '' })
  const ivrId = (await own.cc('POST', 'ivrs', { name: 'Saldos', campaign_id: camp })).json.id
  const got = (await own.cc('GET', `ivrs/${ivrId}`)).json
  assert.equal(got.connections.length, 2)
  const config = {
    ...got.config, max_tries: 2, greeting: p('Hola.'),
    menus: [{ id: 'principal', name: 'Principal', prompt: p('Saldo, 1.'), options: [{ digit: '1', label: 'Saldo', action: step('cliente') }] }],
    steps: [
      { id: 'cliente', name: 'Pedir cliente', kind: 'ask', var: 'cliente', label: 'Número de cliente', prompt: p('Marque su número de cliente.'), min: 4, max: 6, next: step('nip'), fail: go },
      { id: 'nip', name: 'Pedir NIP', kind: 'ask', var: 'nip', label: 'NIP', prompt: p('Marque su NIP.'), min: 4, max: 4, secret: true, next: step('consulta'), fail: go },
      { id: 'consulta', name: 'Consultar saldo', kind: 'api', connection_id: cid, method: 'GET', path: '/clientes/{cliente}', fields: [{ var: 'nombre', label: 'Nombre', path: 'cliente.nombre' }, { var: 'saldo', label: 'Saldo', path: 'cliente.saldo', format: 'money' }, { var: 'nip_real', label: 'NIP real', path: 'cliente.nip', show: false, required: false }], wait_text: 'Un momento.', next: step('valida'), not_found: step('no_esta'), error: go },
      { id: 'valida', name: 'Validar NIP', kind: 'check', var: 'nip', op: 'eq', value: '{nip_real}', yes: step('decir'), no: { type: 'message', text: 'NIP incorrecto.' } },
      { id: 'decir', name: 'Decir saldo', kind: 'say', prompt: p('{nombre}, tu saldo es de {saldo}.'), next: go },
      { id: 'no_esta', name: 'No está', kind: 'say', prompt: p('No encontramos ese cliente.'), next: go },
    ],
    on_fail: go,
  }
  const save = (c, status = 'active') => own.cc('PUT', `ivrs/${ivrId}`, { name: 'Saldos', status, config: c })
  const with_ = (i, patch) => ({ ...config, steps: config.steps.map((s, k) => (k === i ? { ...s, ...patch } : s)) })
  assert.match((await save(with_(2, { connection_id: 'otra' }), 'paused')).json.problem, /elige la conexión/)
  assert.match((await save(with_(4, { prompt: p('{salario}') }), 'paused')).json.problem, /usa \{salario\}/)
  assert.match((await save(with_(4, { next: step('nada') }))).json.error.message, /elige un paso/)
  const saved = await save(config)
  assert.equal(saved.status, 200, saved.text)
  assert.deepEqual((await own.cc('GET', 'ivrs')).json.items[0].campaigns[0].id, camp, 'se sabe a qué campaña llega por los pasos')
  assert.equal((await own.cc('DELETE', `api-conns/${cid}`)).status, 400, 'en uso no se borra')

  const start = async () => (await own.cc('POST', `ivrs/${ivrId}/test`, { from: '5511112222' })).json.call.id
  const key = async (id, digit) => (await own.cc('POST', `ivr-test/${id}/key`, { digit })).json
  const said = (r) => r.steps.filter((s) => s.do === 'say').map((s) => s.text).join(' ')
  await ag1.cc('PUT', 'state', { state: 'available' })
  await ag1.cc('POST', 'dialer/join', { campaign_id: camp })
  const c1 = await start()
  assert.equal((await key(c1, '1')).steps[0].digits, 6)
  assert.match(said(await key(c1, '12')), /no es válida/, 'faltan dígitos')
  await key(c1, '1001')
  const wait = await key(c1, '4321')
  assert.deepEqual(wait.steps, [{ do: 'say', text: 'Un momento.' }, { do: 'next' }])
  const done = await key(c1, null)
  assert.equal(said(done), 'Rosa Díaz, tu saldo es de 1250 pesos con 50 centavos.')
  assert.equal(done.steps.at(-1).do, 'queue')
  assert.equal(seen.at(-1).auth, 'llave-secreta-9876')
  const s = (await ag1.cc('GET', `dialer/session?campaign=${camp}`)).json
  assert.equal(s.call.id, c1)
  assert.deepEqual(s.call.ivr_data.map((x) => [x.label, x.value.replace(/\s/g, ' ')]), [['Número de cliente', '1001'], ['Nombre', 'Rosa Díaz'], ['Saldo', '$1,250.50']], 'ni el NIP ni lo oculto')
  assert.doesNotMatch(sql(`SELECT ivr_data, ivr_secret, ivr_path FROM cc_calls WHERE id = '${c1}'`).replace(/nip_real.{0,60}/, ''), /4321/, 'el NIP no queda guardado')
  await own.cc('POST', `ivr-test/${c1}/hangup`)
  await ag1.cc('POST', 'dialer/leave', { campaign_id: camp })

  // NIP equivocado, cliente que no está, dato vacío y API caída
  const run4 = async (cliente, nip) => {
    const id = await start()
    await key(id, '1')
    await key(id, cliente)
    await key(id, nip)
    const r = await key(id, null)
    await own.cc('POST', `ivr-test/${id}/hangup`)
    return r
  }
  assert.equal(said(await run4('1001', '0000')), 'NIP incorrecto.')
  assert.match(said(await run4('5555', '0000')), /No encontramos/)
  const empty = await run4('1002', '0000')
  assert.match(said(empty), /No encontramos/)
  assert.match(empty.call.ivr_path, /Consultar saldo: no encontrado/)
  await save(with_(2, { path: '/cae' }))
  const down = await run4('1001', '4321')
  assert.equal(down.call.status, 'waiting', 'si no responde, pasa a un asesor')
  assert.match(down.call.ivr_path, /HTTP 500/)
  // Pasos en círculo: la llamada termina sola
  await save({ ...config, steps: [{ id: 'cliente', name: 'A', kind: 'say', prompt: p('a'), next: step('b') }, { id: 'b', name: 'B', kind: 'say', prompt: p('b'), next: step('cliente') }] })
  const loop = await start()
  assert.equal((await key(loop, '1')).call.status, 'completed')

  // El mismo recorrido por los webhooks de Twilio
  await save(config)
  const inbound = `inbound/${tenantId}/${ccId}`
  const x1 = callIdIn(await twHook(inbound, { CallSid: `CAapi${run}`, From: '+525533330001', To: '+525500000055' }))
  assert.match(await twHook(`ivr/${x1}`, { CallSid: `CAapi${run}`, Digits: '1' }), /numDigits="6"/)
  await twHook(`ivr/${x1}`, { CallSid: `CAapi${run}`, Digits: '1001' })
  assert.match(await twHook(`ivr/${x1}`, { CallSid: `CAapi${run}`, Digits: '4321' }), /Un momento\.<\/Say><Redirect/)
  assert.match(await twHook(`ivr/${x1}`, { CallSid: `CAapi${run}` }), /1250 pesos con 50 centavos\.<\/Say><Dial>/)
  await twHook('inbound-status', { CallSid: `CAapi${run}`, CallStatus: 'completed' })
})

test('contact center v25: buzón de voz, «te devolvemos la llamada» y WhatsApp por llamada perdida', async (t) => {
  if (!bspServer?.listening) {
    await startBsp()
    t.after(() => bspServer.close())
  }
  const { own, ag1, ag2, ccId, tenantId, pd } = await ccTeam('buzon', [['ag1', 'agent'], ['ag2', 'agent']])
  const { id: camp, config } = await ccCampaign(own, 'Ventas', {}, { mode: 'inbound' })
  const inbound = `inbound/${tenantId}/${ccId}`
  let n = 0
  const sid = () => `CAbz${++n}${run}`
  assert.equal((await admin.post(`/admin/v1/tenants/${tenantId}/contact-centers/${ccId}/numbers`, { number: '+525500000088', can_in: true, can_out: true })).status, 200)
  const num = (await own.cc('GET', 'numbers')).json.items[0].id
  const save = async (patch) => {
    const r = await own.cc('PUT', `campaigns/${camp}`, { config: { ...config, ...patch }, in_numbers: [num] })
    assert.equal(r.status, 200, r.text)
  }
  const ring = async (from, s = sid()) => {
    const xml = await twHook(inbound, { CallSid: s, From: from, To: '+525500000088' })
    return { s, xml, id: callIdIn(xml) }
  }
  const agenda = async (br = own) => (await br.cc('GET', br === own ? 'agenda?view=all' : 'agenda')).json.items
  const callOf = async (id) => (await own.cc('GET', 'calls?limit=300')).json.items.find((c) => c.id === id)

  // En el Marcador pero «Desconectado»: no hay quien conteste, no se queda oyendo música
  await ag2.cc('POST', 'dialer/join', { campaign_id: camp })
  await ag2.cc('PUT', 'state', { state: 'offline' })
  // Nadie conectado: directo al buzón; marca 1 (también durante el aviso) y queda en la Agenda
  await save({ mailbox: { closed: true, busy: true } })
  const a = await ring('+525540000001')
  assert.match(a.xml, /<Gather[^>]*><Say[^>]*>En este momento no podemos contestarle.*o marque 1 y le devolvemos la llamada/)
  await ag2.cc('POST', 'dialer/leave', { campaign_id: camp })
  assert.match(await twHook(`ivr/${a.id}`, { CallSid: a.s, Digits: '1' }), /Le devolvemos la llamada.*<Hangup\/>/)
  let items = await agenda()
  assert.deepEqual(items.map((x) => [x.person.phone, x.source, x.message]), [['+525540000001', 'callback', null]])
  assert.ok(items[0].due)
  const ca = await callOf(a.id)
  assert.deepEqual([ca.status, ca.abandoned, ca.voicemail], ['abandoned', true, 'callback'])
  // Reintento del proveedor: no duplica
  await twHook(`ivr/${a.id}`, { CallSid: a.s, Digits: '1' })
  assert.equal((await agenda()).length, 1)

  // Deja un mensaje, aunque el aviso de «colgó» llegue primero
  const b = await ring('+525540000002')
  assert.match(await twHook(`ivr/${b.id}`, { CallSid: b.s }), /<Record maxLength="120" timeout="5" finishOnKey="1#"/)
  await twHook('inbound-status', { CallSid: b.s, CallStatus: 'completed' })
  const rec = `RE${'ab12'.repeat(8)}`
  await twHook(`ivr/${b.id}`, { CallSid: b.s, Digits: 'hangup', RecordingUrl: `https://api.twilio.com/x/${rec}`, RecordingDuration: '32' })
  await twHook(`recording/${b.id}`, { CallSid: b.s, RecordingSid: rec, RecordingStatus: 'completed', RecordingDuration: '32', RecordingUrl: `https://api.twilio.com/x/${rec}` })
  const msg = (await agenda()).find((x) => x.person.phone === '+525540000002')
  assert.match(msg.note, /mensaje de voz \(0:32\)/)
  assert.equal(msg.message.sec, 32)
  // Lo oye cualquiera del equipo; si la campaña es solo de otra persona, no
  assert.equal((await ag1.cc('POST', `recordings/${msg.message.id}/link`, {})).status, 200)
  const id1 = (await ag1.get(`${pd}/v1/inbox/bootstrap`)).json.me.id
  await save({ mailbox: { closed: true, busy: true }, user_ids: [id1] })
  assert.equal((await ag2.cc('POST', `recordings/${msg.message.id}/link`, {})).status, 404)
  assert.equal((await ag1.cc('GET', 'agenda')).json.items.length, 2)
  assert.equal((await ag2.cc('GET', 'agenda')).json.items.length, 0)

  // Mensaje vacío: llamada perdida, una por número, que no se marca sola · número privado: solo mensaje
  const e = await ring('+525540000003')
  await twHook(`ivr/${e.id}`, { CallSid: e.s })
  assert.match(await twHook(`ivr/${e.id}`, { CallSid: e.s, RecordingUrl: 'x', RecordingDuration: '0' }), /Hasta luego/)
  const lostOf = async (from) => (await agenda()).filter((x) => x.person.phone === from)
  assert.deepEqual((await lostOf('+525540000003')).map((x) => [x.source, x.auto]), [['missed', false]])
  // Vuelve a colgar, ahora sin esperar el tono: no se duplica
  const e2 = await ring('+525540000003')
  await twHook('inbound-status', { CallSid: e2.s, CallStatus: 'completed' })
  assert.equal((await lostOf('+525540000003')).length, 1)
  // Si después deja mensaje, el pendiente pasa a ser ese mensaje
  const e3 = await ring('+525540000003')
  await twHook(`ivr/${e3.id}`, { CallSid: e3.s })
  await twHook(`ivr/${e3.id}`, { CallSid: e3.s, RecordingUrl: 'x', RecordingDuration: '6' })
  assert.deepEqual((await lostOf('+525540000003')).map((x) => x.source), ['voicemail'])
  // Marca 1 después del tono: también cuenta; si antes habló, es un mensaje
  const late = await ring('+525540000006')
  await twHook(`ivr/${late.id}`, { CallSid: late.s })
  assert.match(await twHook(`ivr/${late.id}`, { CallSid: late.s, Digits: '1', RecordingUrl: 'x', RecordingDuration: '1' }), /Le devolvemos la llamada/)
  const spoke = await ring('+525540000007')
  await twHook(`ivr/${spoke.id}`, { CallSid: spoke.s })
  assert.match(await twHook(`ivr/${spoke.id}`, { CallSid: spoke.s, Digits: '1', RecordingUrl: 'x', RecordingDuration: '9' }), /Recibimos su mensaje/)
  assert.deepEqual((await agenda()).filter((x) => /000[67]$/.test(x.person.phone)).map((x) => x.source).sort(), ['callback', 'voicemail'])
  const priv = await ring('anonymous')
  assert.match(priv.xml, /Deje su mensaje después del tono\.<\/Say><Record/)

  // Una agenda ya acordada no se pierde: se le suma la nota
  const person = msg.person.id
  await own.cc('DELETE', `agenda/${msg.id}`)
  const later = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 16)
  assert.equal((await own.cc('POST', 'agenda', { person_id: person, campaign_id: camp, at: later, tz: 'UTC', user_id: id1, note: 'Quiere cotización' })).status, 200)
  const again = await ring('+525540000002')
  await twHook(`ivr/${again.id}`, { CallSid: again.s, Digits: '1' })
  const merged = (await agenda()).filter((x) => x.person.id === person)
  assert.equal(merged.length, 1)
  assert.match(merged[0].note, /devolvamos la llamada · Quiere cotización/)
  assert.deepEqual([merged[0].user_id, merged[0].due], [id1, true])

  // Fuera de horario: el pendiente toca al abrir
  const day = (new Date().getUTCDay() + 3) % 7
  await save({ mailbox: { closed: true, busy: true, mode: 'callback' }, schedule: { ...config.schedule, days: [{ d: day, from: '09:00', to: '10:00' }], off_hours: 'message', off_message: 'Cerrado.' } })
  const off = await ring('+525540000004')
  assert.match(off.xml, /Cerrado\..*Marque 1 y le devolvemos la llamada/)
  await twHook(`ivr/${off.id}`, { CallSid: off.s, Digits: '1' })
  const next = (await agenda()).find((x) => x.person.phone === '+525540000004')
  assert.ok(next.due_at > Date.now() + 86_400_000, 'para cuando abra')
  assert.equal((await callOf(off.id)).status, 'completed', 'fuera de horario no cuenta como abandonada')

  // Con asesores conectados espera su turno; cumplida la espera, sale de la cola al buzón sin contarse terminada
  await save({ mailbox: { closed: false, busy: true, mode: 'voicemail' } })
  await ag1.cc('PUT', 'state', { state: 'break' })
  await ag1.cc('POST', 'dialer/join', { campaign_id: camp })
  const q = await ring('+525540000005')
  assert.match(q.xml, /<Conference/)
  sql(`UPDATE cc_calls SET wait_until = 1 WHERE id = '${q.id}'`)
  await twHook(`hold/${q.id}`, { CallSid: q.s })
  assert.ok(await until(async () => ((await callOf(q.id)).status === 'mailbox' ? 1 : null)))
  await twHook(`conf/${q.id}`, { StatusCallbackEvent: 'conference-end' })
  assert.equal((await callOf(q.id)).status, 'mailbox')
  assert.match(await twHook(`mailbox/${q.id}`, { CallSid: q.s }), /Deje su mensaje después del tono\.<\/Say><Record/)
  await twHook(`ivr/${q.id}`, { CallSid: q.s, RecordingUrl: 'x', RecordingDuration: '4' })
  assert.equal((await callOf(q.id)).status, 'abandoned')
  assert.ok((await agenda()).some((x) => x.person.phone === '+525540000005'))

  // ---- WhatsApp por llamada perdida ----
  const ch = (await own.cc('GET', 'campaigns')).json.channels[0].id
  const wa = await own.post(`${pd}/v1/whatsapp/${ch}`, { provider: 'ycloud', api_key: BSP_KEYS.yc, phone: '5215520000003' })
  assert.equal(wa.status, 200, wa.text)
  const channel_id = wa.json.channel.id
  assert.equal((await own.cc('PUT', `campaigns/${camp}`, { config: { ...config, missed_wa: { enabled: true } } })).status, 400, 'falta la plantilla')
  assert.equal((await own.cc('PUT', `campaigns/${camp}`, { config: { ...config, missed_wa: { enabled: true, channel_id: 'ajeno', name: 'x' } } })).status, 400)
  const missed_wa = { enabled: true, channel_id, name: 'seguimiento', language: 'es_MX', params: ['nombre', 'campana'] }
  await save({ missed_wa })
  const sentTo = (d) => BSP.sent.filter((s) => JSON.stringify(s).includes(d))
  const lost = async (from) => {
    const c = await ring(from)
    await twHook('inbound-status', { CallSid: c.s, CallStatus: 'completed' })
    return c
  }
  const w1 = await lost('+525540000011')
  const out = await bspWait((s) => JSON.stringify(s).includes('5540000011'))
  assert.ok(out, 'no salió el WhatsApp')
  assert.match(JSON.stringify(out), /seguimiento.*cliente.*Ventas/)
  assert.ok(await until(async () => ((await callOf(w1.id)).missed_wa === 'sent' ? 1 : null)))
  assert.equal(sql(`SELECT campaign_id FROM conversations WHERE visitor_id LIKE '%5540000011'`).includes(camp), true, 'la respuesta llega con su campaña')
  // Uno por número al día; nunca a la lista de exclusión, ni en la prueba del IVR, ni si dejó mensaje
  await lost('+525540000011')
  await own.cc('POST', 'exclusions', { phones: ['5540000012'] })
  await lost('+525540000012')
  await save({ missed_wa, mailbox: { busy: true } })
  await ag1.cc('POST', 'dialer/leave', { campaign_id: camp })
  const left = await ring('+525540000013')
  await twHook(`ivr/${left.id}`, { CallSid: left.s, Digits: '1' })
  const hung = await ring('+525540000014')
  await twHook('inbound-status', { CallSid: hung.s, CallStatus: 'completed' })
  assert.ok(await bspWait((s) => JSON.stringify(s).includes('5540000014')), 'colgó en el buzón sin dejar nada')
  await sleep(500)
  assert.deepEqual([sentTo('5540000011').length, sentTo('5540000012').length, sentTo('5540000013').length], [1, 0, 0])
  // En la Agenda: la que colgó en el buzón. Sin buzón encendido, o en la lista de exclusión, no
  await lost('+525540000012')
  assert.deepEqual((await agenda()).filter((x) => /001[1-4]$/.test(x.person.phone)).map((x) => [x.person.phone, x.source]).sort(), [['+525540000013', 'callback'], ['+525540000014', 'missed']])
  await own.del(`${pd}/v1/whatsapp/${ch}`)
})

test('contact center v25: plantillas por giro y todos los números en el panel de Zentekia', async () => {
  const { own, ag1, ccId, tenantId } = await ccTeam('giro', [['ag1', 'agent']])
  assert.equal((await ag1.cc('GET', 'blueprints')).status, 403)
  const list = (await own.cc('GET', 'blueprints')).json.items
  assert.deepEqual(list.map((b) => b.id), ['restaurante', 'cobranza', 'citas'])
  for (const b of list) {
    const r = await own.cc('POST', `blueprints/${b.id}`, { company: 'La Fonda' })
    assert.equal(r.status, 200, r.text)
    for (const id of r.json.campaigns) {
      const c = (await own.cc('GET', `campaigns/${id}`)).json
      assert.equal(c.status, 'active')
      assert.ok(c.config.dispositions.length > 3 && c.config.form.length > 4, 'con resultados y formulario')
      assert.equal((await own.cc('PUT', `campaigns/${id}`, { config: c.config })).status, 200, 'se puede guardar tal cual')
    }
    const i = (await own.cc('GET', `ivrs/${r.json.ivr_id}`)).json
    assert.equal(i.status, 'paused')
    assert.match(i.config.greeting.text, /La Fonda/)
    // Lo que depende del negocio hay que escribirlo antes de contestar llamadas
    if (b.id === 'cobranza') assert.equal(r.json.problem, null)
    else assert.match(r.json.problem, /escribe el mensaje/)
  }
  assert.equal((await own.cc('POST', 'blueprints/citas', {})).status, 200)
  assert.ok((await own.cc('GET', 'campaigns')).json.items.some((c) => c.name === 'Citas 2'))

  // Números: de quién es, dónde se usa y cuáles están libres
  const base = `/admin/v1/tenants/${tenantId}/contact-centers/${ccId}/numbers`
  const suf = String(Date.now()).slice(-7)
  for (const d of [1, 2, 3]) assert.equal((await admin.post(base, { number: `+5255${d}${suf}`, can_in: true, can_out: true })).status, 200)
  const nums = (await own.cc('GET', 'numbers')).json.items
  const cob = (await own.cc('GET', 'campaigns')).json.items.find((c) => c.name === 'Cobranza')
  const cfg = (await own.cc('GET', `campaigns/${cob.id}`)).json.config
  assert.equal((await own.cc('PUT', `campaigns/${cob.id}`, { config: { ...cfg, dialer: { ...cfg.dialer, out_numbers: [nums[1].number] } }, in_numbers: [nums[0].id] })).status, 200)
  assert.equal((await own.get('/admin/v1/numbers')).status, 401)
  const all = (await admin.get('/admin/v1/numbers')).json
  const mine = all.items.filter((x) => x.tenant.id === tenantId)
  assert.deepEqual(mine.map((x) => [x.number, x.dest?.name ?? null, x.out, x.free]), [[nums[0].number, 'Cobranza', [], false], [nums[1].number, null, ['Cobranza'], false], [nums[2].number, null, [], true]])
  assert.equal(mine[0].cc.id, ccId)
})

test('mis campañas: qué usa cada una (entrada, salida, chat), a quién le toca y los chats de cada campaña', async () => {
  const { own, ag1, ag2, sup, pd, tenantId, ccId } = await ccTeam('mis', [['ag1', 'agent'], ['ag2', 'agent'], ['sup', 'supervisor']])
  const mine = async (br) => Object.fromEntries((await br.cc('GET', 'me')).json.campaigns.map((c) => [c.name, c]))
  const kinds = (c) => ['in', 'out', 'web', 'whatsapp'].filter((k) => c.use[k])
  const ag1Id = (await ag1.get(`${pd}/v1/inbox/bootstrap`)).json.me.id
  const channel = (await own.cc('GET', 'campaigns')).json.channels[0].id

  // Progresiva con la que nace una campaña: sin número ni listas solo puede ser de salida; al recibir por IVR, solo de entrada
  const pedidos = await ccCampaign(own, 'Pedidos', { user_ids: [ag1Id] }, { mode: 'progressive' })
  assert.deepEqual(kinds((await mine(ag1)).Pedidos), ['out'])
  assert.equal((await own.cc('POST', 'ivrs', { name: 'Línea', campaign_id: pedidos.id })).status, 200)
  let c = (await mine(ag1)).Pedidos
  assert.deepEqual([kinds(c), c.use.ivrs.map((i) => i.name)], [['in'], ['Línea']])
  // Con una lista cargada, también marca
  const imp = await own.cc('POST', `campaigns/${pedidos.id}/lists`, { name: 'Marzo', rows: [{ name: 'Eva', phone: '5510000001' }] })
  assert.equal(imp.status, 200, imp.text)
  assert.deepEqual(kinds((await mine(ag1)).Pedidos), ['in', 'out'])

  // Número directo, y una campaña que es solo de chat
  const soporte = await ccCampaign(own, 'Soporte', {}, { mode: 'inbound' })
  const n = await admin.post(`/admin/v1/tenants/${tenantId}/contact-centers/${ccId}/numbers`, { number: `+525577${String(run).replace(/\D/g, '').slice(-6).padStart(6, '0')}`, can_in: true, can_out: false })
  assert.equal((await own.cc('PUT', `numbers/${n.json.id}/route`, { type: 'campaign', id: soporte.id })).status, 200)
  const chat = await ccCampaign(own, 'Chat', { voice: false, channel_ids: [channel] }, { mode: 'progressive' })
  const all = await mine(ag1)
  assert.deepEqual([kinds(all.Soporte), all.Soporte.use.numbers.length], [['in'], 1])
  assert.deepEqual(kinds(all.Chat), ['web'])

  // Con equipo, solo le toca a su equipo y a quien supervisa
  assert.deepEqual([(await mine(ag1)).Pedidos.access, (await mine(ag2)).Pedidos.access, (await mine(sup)).Pedidos.access], [true, false, true])
  assert.equal((await mine(ag2)).Soporte.access, true)

  // En pausa ya no se atiende
  await own.cc('POST', `campaigns/${soporte.id}/status`, { status: 'paused' })
  assert.equal((await mine(ag1)).Soporte.use, null)

  // Los chats se ven dentro de su campaña, no en las demás
  const wk = (await own.cc('GET', 'channels')).json.items[0].widget_key
  const v = await visitorChat(wk, new URL(BASE).origin, 'Hola, necesito ayuda')
  const list = (id) => ag1.get(`${pd}/v1/inbox/conversations?view=waiting&campaign=${id}`)
  const inChat = (await list(chat.id)).json
  assert.deepEqual([inChat.items.map((x) => x.id), inChat.counts.waiting], [[v.conv], 1])
  const inPedidos = (await list(pedidos.id)).json
  assert.deepEqual([inPedidos.items, inPedidos.counts.waiting], [[], 0])
  assert.equal((await list('no-existe')).status, 404)
})

test('envíos de WhatsApp v29: qué se reintenta, qué pausa y qué no se repite; variables vacías (unidad)', async () => {
  const m = await unit("export { classifyWaError, waParams } from './worker/src/lib/cc-wa-sends.ts'; export { WaError } from './worker/src/channels/whatsapp.ts'")
  const kind = (upstream, code, status = 502) => m.classifyWaError(new m.WaError('x', status, undefined, upstream, code))
  assert.deepEqual([kind(429), kind(503), kind(400, 130429)], ['retry', 'retry', 'retry'])
  assert.deepEqual([kind(401), kind(400, 132015), kind(400, 131042), kind(undefined, undefined, 409)], ['pause', 'pause', 'pause', 'pause'])
  assert.deepEqual([kind(400), kind(400, 131026)], ['fail', 'fail'])
  // No se sabe si salió: no se repite
  assert.deepEqual([kind(undefined), kind(504), kind(524), m.classifyWaError(new Error('D1'))], ['unknown', 'unknown', 'unknown', 'unknown'])
  const ct = { name: null, phone: '525512345678', email: null, data_json: JSON.stringify({ monto: '1500' }) }
  assert.deepEqual(m.waParams(ct, ['nombre', 'monto', 'plan']), ['cliente', '1500', '-'])
})

test('contact center v29: envío masivo de WhatsApp en segundo plano, programado, con pausa, reintentos y sin duplicados', async (t) => {
  if (!bspServer?.listening) {
    await startBsp()
    t.after(() => bspServer.close())
  }
  t.after(() => {
    BSP.fail.clear()
    BSP.delay = 0
  })
  const { own, ag1, pd } = await ccTeam('masivo', [['ag1', 'agent']])
  const ch = (await own.cc('GET', 'campaigns')).json.channels[0].id
  const wa = await own.post(`${pd}/v1/whatsapp/${ch}`, { provider: 'ycloud', api_key: BSP_KEYS.yc, phone: '5215520000003' })
  assert.equal(wa.status, 200, wa.text)
  t.after(() => own.del(`${pd}/v1/whatsapp/${ch}`))
  const template = { channel_id: wa.json.channel.id, name: 'seguimiento', language: 'es_MX', params: ['nombre', 'pedido'] }
  const { id: camp } = await ccCampaign(own, 'Masiva', { voice: false, channel_ids: [ch] }, { template })
  const load = async (name, phones) => {
    const r = await own.cc('POST', `campaigns/${camp}/lists`, { name, rows: phones.map((phone, i) => ({ phone, name: i % 2 ? '' : `Persona ${i}` })) })
    assert.equal(r.status, 200, r.text)
    return r.json.id
  }
  const phones = (pre, n) => Array.from({ length: n }, (_, i) => `${pre}${String(i).padStart(4, '0')}`)
  const sends = async () => (await own.cc('GET', `campaigns/${camp}/wa-sends`)).json.items
  const get = async (id) => (await sends()).find((s) => s.id === id)
  const waitFor = async (id, status, ms = 20_000) => {
    const s = await until(async () => { const x = await get(id); return x.status === status ? x : null }, ms)
    assert.ok(s, `no llegó a ${status}: ${JSON.stringify(await get(id))}`)
    return s
  }
  const create = (b = {}) => own.cc('POST', `campaigns/${camp}/wa-sends`, b)
  const act = (id, action) => own.cc('POST', `wa-sends/${id}/action`, { action })
  const got = (phone) => BSP.sent.filter((s) => String(s.to).endsWith(phone)).length
  const cron = async () => assert.equal((await fetch(`${BASE}/cdn-cgi/handler/scheduled`)).status, 200)

  // ---- varias tandas, sin que nadie las empuje ----
  assert.equal((await create()).json.error.code, 'empty')
  assert.equal((await ag1.cc('POST', `campaigns/${camp}/wa-sends`, {})).status, 403)
  assert.equal((await ag1.cc('GET', `campaigns/${camp}/wa-sends`)).status, 403)
  const l1 = await load('Lista 1', phones('556100', 95))
  const bad = '5561000003', cut = '5561000004', busy = '5561000005', out = '5561000006'
  BSP.fail.set(bad, { status: 400, body: { error: { code: 'BAD', message: 'Recipient not on WhatsApp', whatsappApiError: { code: 131026 } } } })
  BSP.fail.set(cut, 'corte')
  BSP.fail.set(busy, { status: 503, body: { error: { message: 'busy' } } })
  // Excluido después de importar, y un teléfono repetido
  sql(`INSERT INTO cc_exclusions SELECT tenant_id, cc_id, '${out}', 1 FROM cc_campaigns WHERE id = '${camp}'; UPDATE cc_contacts SET phone = '525561000000' WHERE campaign_id = '${camp}' AND phone LIKE '%5561000007'`)
  BSP.delay = 40
  const [a, twice] = await Promise.all([create({ list_id: l1 }), create({ list_id: l1 })])
  assert.deepEqual([a.status, twice.status].sort(), [200, 409], 'dos clics no hacen dos envíos')
  const id = (a.json.id ?? twice.json.id)
  // Sin consultar la pantalla: avanza solo hasta que solo falta el que espera su reintento
  assert.ok(await until(() => BSP.sent.filter((s) => /556100\d{4}$/.test(s.to)).length >= 90, 30_000), 'no avanzó en segundo plano')
  let s = await until(async () => { const x = await get(id); return x.pending === 1 ? x : null }, 10_000)
  assert.ok(s, JSON.stringify(await get(id)))
  assert.deepEqual([s.status, s.total, s.sent, s.failed, s.unconfirmed, s.skipped], ['running', 95, 90, 1, 1, 2])
  assert.deepEqual([got(bad), got(cut), got(out), got('5561000000')], [0, 0, 0, 1])
  assert.match(JSON.stringify(s.errors), /Recipient not on WhatsApp/)
  const first = BSP.sent.find((x) => x.to.endsWith('5561000001'))
  assert.deepEqual(first.template.components[0].parameters.map((x) => x.text), ['cliente', '-'], 'Meta rechaza variables vacías')

  // El saturado sale en su reintento; el cron lo rescata si se perdió su tanda
  BSP.fail.delete(busy)
  sql(`UPDATE cc_wa_send_items SET next_at = 1 WHERE send_id = '${id}' AND status = 'pending'; UPDATE cc_wa_sends SET next_at = 1 WHERE id = '${id}'`)
  await cron()
  s = await waitFor(id, 'done')
  assert.deepEqual([s.sent, got(busy)], [91, 1])
  // Reintentar rechazados: solo ese, no el que quedó sin confirmar
  BSP.fail.clear()
  assert.equal((await act(id, 'retry')).status, 200)
  s = await waitFor(id, 'done')
  assert.deepEqual([s.sent, s.failed, s.unconfirmed, got(bad), got(cut)], [92, 0, 1, 1, 0])

  // Avisos del proveedor: leído cuenta como entregado; rechazado por Meta después de aceptarlo
  const status = (to, st, extra = {}) => ycHook(template.channel_id, { id: `evt_m${++evtN}`, type: 'whatsapp.message.updated', whatsappMessage: { wamid: BSP.sent.find((x) => x.to.endsWith(to)).id, status: st, from: '+5215520000003', ...extra } })
  await status('5561000010', 'read')
  await status('5561000010', 'delivered')
  await status('5561000011', 'failed', { errorCode: 131049, errorMessage: 'ecosystem' })
  s = await until(async () => { const x = await get(id); return x.read && x.undelivered ? x : null })
  assert.deepEqual([s?.delivered, s?.read, s?.undelivered], [1, 1, 1])
  assert.match(JSON.stringify(s.errors), /Meta no lo entregó: 131049/)

  // ---- pausar, reanudar y cancelar ----
  BSP.delay = 250
  await load('Lista 2', phones('556200', 60))
  const b = (await create()).json.id
  await until(() => BSP.sent.some((x) => /556200/.test(x.to)))
  assert.equal((await act(b, 'pause')).status, 200)
  await sleep(1200)
  const at = BSP.sent.length
  await sleep(1000)
  assert.equal(BSP.sent.length, at, 'en pausa no sale nada')
  const paused = await get(b)
  assert.ok(paused.status === 'paused' && paused.pending > 0)
  assert.equal((await create()).json.error.code, 'busy')
  BSP.delay = 0
  assert.equal((await act(b, 'resume')).status, 200)
  assert.equal((await waitFor(b, 'done')).sent, 60)
  assert.ok(phones('556200', 60).every((x) => got(x) === 1), 'cada quien una vez')

  // ---- programado ----
  await load('Lista 3', phones('556300', 5))
  assert.equal((await create({ start: { at: '2020-01-01T10:00', tz: 'UTC' } })).json.error.code, 'past')
  const later = { at: new Date(Date.now() + 3 * 86_400_000).toISOString().slice(0, 16), tz: 'UTC' }
  const c = (await create({ start: later })).json.id
  await cron()
  await sleep(500)
  assert.deepEqual([(await get(c)).status, got('5563000000')], ['scheduled', 0])
  // Al llegar la hora lo arranca el cron, con quien esté pendiente en ese momento
  await load('Lista 4', phones('556400', 2))
  sql(`UPDATE cc_wa_sends SET start_at = ${Date.now() - 1000} WHERE id = '${c}'`)
  await cron()
  assert.equal((await waitFor(c, 'done')).sent, 7)

  // Cancelar no toca a los contactos; «Enviar ahora» adelanta el programado
  await load('Lista 5', phones('556500', 3))
  const d = (await create({ start: later })).json.id
  assert.equal((await act(d, 'cancel')).status, 200)
  assert.equal((await act(d, 'resume')).status, 409)
  const e = (await create({ start: later })).json.id
  assert.equal((await act(e, 'now')).status, 200)
  assert.equal((await waitFor(e, 'done')).sent, 3)

  // ---- se pausa solo ----
  const down = phones('556600', 30)
  for (const x of down) BSP.fail.set(x, { status: 400, body: { error: { message: 'Template does not exist', whatsappApiError: { code: 132001 } } } })
  await load('Lista 6', down)
  const f = (await create()).json.id
  s = await waitFor(f, 'paused')
  assert.match(s.reason, /últimos 10 mensajes fueron rechazados.*Template does not exist/)
  assert.deepEqual([s.failed, s.pending], [10, 20])
  // Llave inválida: se pausa sin gastar contactos
  for (const x of down) BSP.fail.set(x, { status: 401, body: { error: { message: 'invalid key' } } })
  assert.equal((await act(f, 'retry')).status, 200)
  s = await waitFor(f, 'paused')
  assert.match(s.reason, /API key/)
  assert.deepEqual([s.failed, s.pending], [0, 30])
  // La campaña en pausa detiene el envío
  BSP.fail.clear()
  await own.cc('POST', `campaigns/${camp}/status`, { status: 'paused' })
  assert.equal((await act(f, 'resume')).json.error.code, 'inactive')
  assert.equal((await act(f, 'cancel')).status, 200)
  assert.equal((await get(f)).pending, 0)
})
