/*
  Zentekia · Worker único
  ============================
  Sirve el widget, la API pública de chat, el portal de cada cliente y el panel de superadmin.
  Ver lib/hosts.ts para el modo de dominios (rutas en workers.dev o subdominios con BASE_DOMAIN).
*/
import type { Env } from './env'
import type { TenantRow } from './db/types'
import { ensureSchema } from './db/schema'
import { PlatformRepo } from './db/platform-repo'
import { TenantRepo } from './db/tenant-repo'
import { areaFor, chatOrigin } from './lib/hosts'
import { errorResponse, json, SECURITY_HEADERS, sha256Hex } from './lib/http'
import { adminCookieName, createSession, loadSession, portalCookieName, sessionCookieMaxAge, setCookie } from './auth/session'
import { authRoutes } from './routes/auth'
import { adminRoutes } from './routes/admin'
import { portalRoutes } from './routes/portal'
import { widgetRoutes } from './routes/widget'
import { processSource } from './rag/kb'
import { sweepVoiceCalls } from './routes/voice'
import { sweepAnalysis } from './leads/analyze'
import { inboxRoutes } from './routes/inbox'
import { whatsappRoutes } from './routes/whatsapp'
import { handleWaWebhook } from './channels/process'
import { ccRoutes } from './routes/cc'
import { sendScheduledReports } from './routes/cc-ops'
import { telephonyWebhook } from './routes/telephony'
import { contactsApi } from './routes/cc-people'
import { runAgendas, tickAllRunning } from './telephony/dialer'
import { sweepRecordings } from './telephony/recordings'
import { holdMusic } from './telephony/hold-music'
import { sweepWaSends, tickWaSend, type WaQueueMessage } from './lib/cc-wa-sends'
import { ccForgotApi, ccLoginApi, ccLoginExchange, ccLoginPage, ccLoginScript } from './routes/cc-login'
import { ccDisplayName, productsOf } from './lib/products'
import { asset } from './assets'
import { FAVICON_B64 } from './favicon'

// Durable Objects de la bandeja omnicanal (los declara wrangler.toml)
export { ConversationDO, InboxHubDO } from './inbox/durable'

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url)
    try {
      return await route(request, env, ctx, url)
    } catch (e) {
      return errorResponse(e)
    }
  },

  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(cron(env))
  },

  /** Cloudflare Queues: una tanda de un envío masivo de WhatsApp por mensaje */
  async queue(batch: MessageBatch<WaQueueMessage>, env: Env) {
    await ensureSchema(env.DB)
    for (const msg of batch.messages) {
      try {
        await tickWaSend(env, msg.body.send_id)
        msg.ack()
      } catch (e) {
        console.error('wa_send_tick', e)
        msg.retry({ delaySeconds: 30 })
      }
    }
  },
}

async function route(request: Request, env: Env, ctx: ExecutionContext, url: URL): Promise<Response> {
  const path = url.pathname.replace(/\/{2,}/g, '/')
  if (path === '/health') return json({ ok: true, ai: Boolean(env.AI), db: Boolean(env.DB), vectorize: Boolean(env.VECTORIZE), master_key: Boolean(env.MASTER_KEY) })

  const area = areaFor(env, url)
  if (area.kind === 'unknown' || area.kind === 'api') return json({ error: { code: 'not_found', message: 'No encontrado.' } }, 404)

  if (path.startsWith('/assets/')) return serveAsset(path.slice('/assets/'.length))
  if (path === '/favicon.ico') {
    const bytes = Uint8Array.from(atob(FAVICON_B64), (c) => c.charCodeAt(0))
    return new Response(bytes, { headers: { 'Content-Type': 'image/x-icon', 'Cache-Control': 'public, max-age=86400', ...SECURITY_HEADERS } })
  }

  // Música de espera del IVR (la pide el proveedor de telefonía; pública)
  if (path === '/v1/tel/hold.mp3') return new Response(holdMusic(), { headers: { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'public, max-age=604800', ...SECURITY_HEADERS } })

  await ensureSchema(env.DB)

  // Webhooks de WhatsApp (BSP): POST /v1/wa/<proveedor>/<canal>; la firma se valida con el secreto del canal
  if ((area.kind === 'combined' || area.kind === 'chat') && request.method === 'POST') {
    const wm = path.match(/^\/v1\/wa\/(360dialog|ycloud)\/([0-9a-f-]{36})$/)
    if (wm) return handleWaWebhook(env, request, ctx, wm[1]!, wm[2]!)
  }

  // Webhooks de telefonía (Twilio): POST /v1/tel/twilio/...; la firma se valida con TWILIO_AUTH_TOKEN
  if ((area.kind === 'combined' || area.kind === 'chat') && path.startsWith('/v1/tel/twilio/')) return telephonyWebhook(env, request, url, ctx, path)

  // API de contactos del Contact Center (otros sistemas, con llave)
  if ((area.kind === 'combined' || area.kind === 'chat') && path.startsWith('/v1/cc-api/')) return contactsApi(env, request, path)

  // Widget y API pública
  if (area.kind === 'combined' || area.kind === 'chat') {
    const r = await widgetRoutes(env, request, url, path, ctx)
    if (r) return r
    if (area.kind === 'chat') return json({ error: { code: 'not_found', message: 'No encontrado.' } }, 404)
  }

  // Panel admin
  if (area.kind === 'admin' || (area.kind === 'combined' && (path === '/admin' || path.startsWith('/admin/')))) {
    const rest = area.kind === 'admin' ? path : path.slice('/admin'.length) || '/'
    if (area.kind === 'combined' && path === '/admin') return Response.redirect(`${url.origin}/admin/`, 302)
    if (rest.startsWith('/v1/auth/')) return authRoutes(env, request, 'admin', null, rest.slice('/v1/auth/'.length), ctx)
    if (rest.startsWith('/v1/')) return adminRoutes(env, request, url, rest.slice('/v1/'.length))
    if (request.method === 'GET') return spaPage(env, url, 'admin', { base: area.kind === 'admin' ? '/v1' : '/admin/v1' })
  }

  // Entrada única del Contact Center (asesor1@nieves): dev.zentekia.com/cc/ o cc.zentekia.com
  const ccLoginBase = area.kind === 'cclogin' ? '' : area.kind === 'combined' && (path === '/cc' || path.startsWith('/cc/')) ? '/cc' : null
  if (ccLoginBase !== null) {
    const r = path.slice(ccLoginBase.length) || '/'
    if (area.kind === 'combined' && path === '/cc') return Response.redirect(`${url.origin}/cc/`, 302)
    if (r === '/' && request.method === 'GET') return ccLoginPage(`${ccLoginBase}/v1`)
    if (r === '/v1/login.js' && request.method === 'GET') return ccLoginScript(`${ccLoginBase}/v1`)
    if (r === '/v1/login' && request.method === 'POST') return ccLoginApi(env, request, url)
    if (r === '/v1/forgot' && request.method === 'POST') return ccForgotApi(env, request, url, ctx)
    return json({ error: { code: 'not_found', message: 'No encontrado.' } }, 404)
  }

  // Portal del cliente
  let slug: string | null = null
  let rest = ''
  if (area.kind === 'portal') {
    slug = area.slug
    rest = path
  } else if (area.kind === 'combined') {
    const mm = path.match(/^\/p\/([a-z0-9-]{3,32})(\/.*)?$/)
    if (mm) {
      slug = mm[1]!
      rest = mm[2] || ''
      if (!rest) return Response.redirect(`${url.origin}/p/${slug}/`, 302)
    }
  }
  if (slug) {
    const tenant = await new PlatformRepo(env.DB).tenantBySlug(slug)
    if (!tenant) return new Response('Portal no encontrado', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
    const base = area.kind === 'portal' ? '' : `/p/${slug}`
    if (rest === '/entrar' && request.method === 'GET') return impersonate(env, request, url, tenant.id, slug, base)
    // Cuenta suspendida: el portal deja de abrir (solo soporte de Zentekia, en modo "ver como cliente", puede entrar)
    if (tenant.status === 'suspended') {
      const ctx = await loadSession(env, request, 'portal', tenant)
      if (!ctx?.session.impersonator_id) {
        if (rest.startsWith('/v1/')) return json({ error: { code: 'suspended', message: 'Esta cuenta está suspendida. Contacta a Zentekia.' } }, 403)
        return suspendedPage(tenant.name)
      }
    }
    // Página de prueba del chat (demos): un «sitio» del cliente con la burbuja ya instalada. El portal siempre es
    // un dominio permitido del widget, así que funciona sin configurar nada. La llave del widget es pública.
    if (request.method === 'GET' && rest.startsWith('/prueba/')) return demoPage(env, url, tenant, rest.slice('/prueba/'.length))
    if (rest.startsWith('/v1/auth/')) return authRoutes(env, request, 'portal', tenant, rest.slice('/v1/auth/'.length), ctx)
    if (rest.startsWith('/v1/inbox/')) return inboxRoutes(env, request, url, tenant, rest.slice('/v1/inbox/'.length), ctx)
    if (rest.startsWith('/v1/whatsapp/')) return whatsappRoutes(env, request, url, tenant, rest.slice('/v1/whatsapp/'.length))
    if (rest.startsWith('/v1/cc/')) return ccRoutes(env, request, url, tenant, rest.slice('/v1/cc/'.length), ctx)
    if (rest.startsWith('/v1/')) return portalRoutes(env, request, url, tenant, rest.slice('/v1/'.length))
    // Contact Center (agentes humanos): otra aplicación, mismo inicio de sesión y misma API
    if (request.method === 'GET' && rest === '/cc') return Response.redirect(`${url.origin}${base}/cc/`, 302)
    if (request.method === 'GET' && rest === '/cc/entrar') return ccLoginExchange(env, request, url, tenant, base)
    if (request.method === 'GET' && rest.startsWith('/cc/')) {
      if (!productsOf(tenant).cc) return productMissingPage(tenant.name, 'Contact Center')
      return spaPage(env, url, 'cc', { base: `${base}/v1`, slug, tenant: ccDisplayName(tenant), portal: `${base}/` , va: productsOf(tenant).va ? '1' : '' })
    }
    // Cliente solo con Contact Center: el portal de agentes virtuales lleva directo a /cc/
    if (request.method === 'GET' && (rest === '/' || rest === '') && !productsOf(tenant).va) return Response.redirect(`${url.origin}${base}/cc/`, 302)
    // Usuarios de un Contact Center (asesor1@nieves): su lugar es /cc/, no el portal de agentes virtuales
    if (request.method === 'GET') {
      const s = await loadSession(env, request, 'portal', tenant)
      if (s?.user.cc_id && !s.session.impersonator_id) return Response.redirect(`${url.origin}${base}/cc/`, 302)
    }
    if (request.method === 'GET') return spaPage(env, url, 'portal', { base: `${base}/v1`, slug, tenant: tenant.name, cc: productsOf(tenant).cc ? `${base}/cc/` : '' })
  }

  if (area.kind === 'combined' && path === '/') return Response.redirect(`${url.origin}/admin/`, 302)
  return json({ error: { code: 'not_found', message: 'No encontrado.' } }, 404)
}

function serveAsset(name: string): Response {
  const a = asset(name)
  if (!a) return new Response('No encontrado', { status: 404 })
  return new Response(a.body, { headers: { 'Content-Type': a.type, 'Cache-Control': 'public, max-age=300', ...SECURITY_HEADERS } })
}

function spaPage(env: Env, url: URL, app: 'admin' | 'portal' | 'cc', data: Record<string, string>): Response {
  const chat = chatOrigin(env, url)
  const attrs = Object.entries({ ...data, chat })
    .map(([k, v]) => `data-${k}="${v.replace(/[&"<>]/g, (c) => `&#${c.charCodeAt(0)};`)}"`)
    .join(' ')
  const title = app === 'admin' ? 'Zentekia Admin' : app === 'cc' ? `Contact Center · ${data.tenant ?? ''}` : `Zentekia · ${data.tenant ?? ''}`
  const html = `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, nofollow"><title>${title.replace(/[<>&]/g, '')}</title>
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Plus+Jakarta+Sans:wght@400;500;600;700&family=Space+Grotesk:wght@500;700&family=JetBrains+Mono:wght@400;500&display=swap">
<script src="/assets/theme.js"></script><link rel="icon" href="/favicon.ico" sizes="any"><link rel="stylesheet" href="/assets/${app}.css"></head><body><div id="root" ${attrs}></div><script src="/assets/${app}.js"></script></body></html>`
  const csp = [
    "default-src 'none'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    'font-src https://fonts.gstatic.com',
    `img-src 'self' data: blob: ${chat}`,
    // Muestras de voz (ElevenLabs)
    // + grabaciones de llamadas (mismo host)
    "media-src 'self' https: blob:",
    // WebSocket de la bandeja (mismo host)
    // + Twilio Voice SDK del softphone (señalización y medios)
    `connect-src 'self' ${url.origin.replace(/^http/, 'ws')} https://*.twilio.com wss://*.twilio.com`,
    `frame-src ${chat}`,
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'",
  ].join('; ')
  return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': csp, 'X-Frame-Options': 'DENY', ...SECURITY_HEADERS } })
}

/** Página de prueba del chat web de un canal: para enseñar el Contact Center o probarlo desde el celular */
async function demoPage(env: Env, url: URL, tenant: TenantRow, key: string): Promise<Response> {
  const w = /^[A-Za-z0-9_-]{8,80}$/.test(key) ? await new PlatformRepo(env.DB).widgetByKey(key) : null
  if (!w || w.tenant_id !== tenant.id) return new Response('Página de prueba no encontrada', { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
  const chat = chatOrigin(env, url)
  const esc = (s: string) => s.replace(/[&"<>]/g, (c) => `&#${c.charCodeAt(0)};`)
  const name = esc(tenant.name)
  const html = `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, nofollow"><title>${name} · Página de prueba</title><link rel="icon" href="/favicon.ico" sizes="any">
<style>
:root{color-scheme:light;--ink:#0f172a;--muted:#5b6578;--line:#e5e8ef;--blue:#2f6bff}
*{box-sizing:border-box}body{margin:0;font:16px/1.6 system-ui,-apple-system,'Segoe UI',sans-serif;color:var(--ink);background:#f6f7fb}
.bar{background:#0f172a;color:#cbd5e1;font-size:13px;text-align:center;padding:8px 14px}.bar b{color:#fff}
header{display:flex;align-items:center;justify-content:space-between;max-width:1080px;margin:0 auto;padding:22px 20px}
.logo{font-weight:800;font-size:20px;letter-spacing:-.02em}.logo span{color:var(--blue)}
nav a{color:var(--muted);text-decoration:none;margin-left:22px;font-size:15px}
.hero{max-width:1080px;margin:0 auto;padding:56px 20px 40px;display:grid;grid-template-columns:1.2fr 1fr;gap:40px;align-items:center}
h1{font-size:clamp(30px,5vw,48px);line-height:1.1;margin:0 0 16px;letter-spacing:-.02em}.lead{color:var(--muted);font-size:18px;margin:0 0 26px}
.cta{display:inline-block;background:var(--blue);color:#fff;border-radius:999px;padding:12px 22px;font-weight:600;text-decoration:none}
.card{background:#fff;border:1px solid var(--line);border-radius:20px;padding:26px;box-shadow:0 20px 50px -30px rgba(15,23,42,.35)}
.card h2{margin:0 0 8px;font-size:18px}.card ol{margin:0;padding-left:20px;color:var(--muted)}.card li{margin:6px 0}
.grid{max-width:1080px;margin:0 auto;padding:10px 20px 90px;display:grid;grid-template-columns:repeat(3,1fr);gap:18px}
.f{background:#fff;border:1px solid var(--line);border-radius:16px;padding:20px}.f b{display:block;margin-bottom:4px}.f p{margin:0;color:var(--muted);font-size:14px}
@media (max-width:760px){.hero,.grid{grid-template-columns:1fr}nav{display:none}.hero{padding-top:24px}}
</style></head><body>
<div class="bar">Página de prueba de <b>${name}</b> · Contact Center por <b>Zentekia</b></div>
<header><div class="logo">${name}<span>.</span></div><nav><a href="#">Productos</a><a href="#">Sucursales</a><a href="#">Contacto</a></nav></header>
<section class="hero"><div><h1>Atención en vivo, desde cualquier dispositivo.</h1><p class="lead">Así se ve el chat de ${name} en tu sitio web. Escribe en la burbuja de abajo a la derecha y un asesor te contesta en tiempo real.</p><a class="cta" href="#">Conoce más</a></div>
<div class="card"><h2>Cómo probarlo</h2><ol><li>Abre la burbuja de chat (abajo a la derecha).</li><li>Escribe tu pregunta.</li><li>Un asesor la recibe en el Contact Center y te contesta aquí mismo.</li></ol></div></section>
<section class="grid"><div class="f"><b>Respuesta inmediata</b><p>La conversación llega a la bandeja del primer asesor libre.</p></div><div class="f"><b>Sin perder el hilo</b><p>Si cierras la página y vuelves, sigue la misma conversación.</p></div><div class="f"><b>Web y WhatsApp</b><p>Todo llega a la misma bandeja del Contact Center.</p></div></section>
<script src="${chat}/widget.js" data-key="${esc(key)}" async></script>
</body></html>`
  const csp = [
    "default-src 'none'",
    `script-src ${chat}`,
    "style-src 'unsafe-inline'",
    `img-src 'self' data: ${chat}`,
    `connect-src ${chat}`,
    `frame-src ${chat}`,
    "frame-ancestors 'none'",
    "base-uri 'none'",
  ].join('; ')
  return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': csp, 'X-Frame-Options': 'DENY', ...SECURITY_HEADERS } })
}

/** El cliente no tiene contratado ese producto */
function productMissingPage(tenantName: string, product: string): Response {
  const name = tenantName.replace(/[<>&"]/g, '')
  const html = `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, nofollow"><title>${product} · Zentekia</title><link rel="icon" href="/favicon.ico" sizes="any">
<style>:root{color-scheme:dark;--bg:#07090d;--ink:#e8ebf2;--muted:#9aa3b5;--line:rgba(255,255,255,.1);--card:rgba(255,255,255,.04)}@media (prefers-color-scheme:light){:root{color-scheme:light;--bg:#f4f6fb;--ink:#0f172a;--muted:#5b6578;--line:rgba(15,23,42,.1);--card:#fff}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px 16px;background:var(--bg);color:var(--ink);font:15px/1.55 system-ui,-apple-system,'Segoe UI',sans-serif}.c{width:min(440px,100%);text-align:center;background:var(--card);border:1px solid var(--line);border-radius:20px;padding:36px 28px}h1{margin:0 0 8px;font-size:22px}p{margin:0;color:var(--muted)}a{color:#5b8cff}</style></head>
<body><main class="c"><h1>${product} no está activo</h1><p>La cuenta de <b>${name}</b> no tiene este producto. Pídelo a Zentekia.</p><p style="margin-top:14px"><a href="../">Volver</a></p></main></body></html>`
  return new Response(html, { status: 403, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; frame-ancestors 'none'", 'X-Frame-Options': 'DENY', ...SECURITY_HEADERS } })
}

/** Página que ve un cliente suspendido en lugar de su portal */
function suspendedPage(tenantName: string): Response {
  const name = tenantName.replace(/[<>&"]/g, '')
  const html = `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, nofollow"><title>Cuenta suspendida · Zentekia</title><link rel="icon" href="/favicon.ico" sizes="any">
<style>
:root{color-scheme:dark;--bg:#07090d;--ink:#e8ebf2;--muted:#9aa3b5;--line:rgba(255,255,255,.1);--card:rgba(255,255,255,.04)}
@media (prefers-color-scheme:light){:root{color-scheme:light;--bg:#f4f6fb;--ink:#0f172a;--muted:#5b6578;--line:rgba(15,23,42,.1);--card:#fff}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px 16px;background:radial-gradient(800px 480px at 80% -10%,rgba(47,107,255,.18),transparent 60%),var(--bg);color:var(--ink);font:15px/1.55 system-ui,-apple-system,'Segoe UI',sans-serif}
.c{width:min(440px,100%);text-align:center;background:var(--card);border:1px solid var(--line);border-radius:20px;padding:36px 28px;box-shadow:0 30px 70px -40px rgba(47,107,255,.5)}
.logo{font:700 20px system-ui,sans-serif;letter-spacing:-.02em}.logo b{color:#2f6bff}
.ic{width:56px;height:56px;margin:26px auto 16px;border-radius:50%;display:grid;place-items:center;background:rgba(251,191,36,.12);color:#f59e0b;border:1px solid rgba(251,191,36,.3)}
h1{margin:0;font-size:22px;letter-spacing:-.01em}p{margin:10px 0 0;color:var(--muted)}.t{font-weight:600;color:var(--ink)}
</style></head><body><main class="c"><div class="logo">zentekia<b>.</b></div>
<div class="ic" aria-hidden="true"><svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg></div>
<h1>Cuenta suspendida</h1><p>El portal de <span class="t">${name}</span> no está disponible por ahora.</p><p>Si crees que es un error, contacta a Zentekia para reactivarla.</p></main></body></html>`
  return new Response(html, { status: 403, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; frame-ancestors 'none'", 'X-Frame-Options': 'DENY', ...SECURITY_HEADERS } })
}

/** "Ver como cliente": cambia un token de 60 s por una sesión de solo lectura en ese portal */
async function impersonate(env: Env, request: Request, url: URL, tenantId: string, slug: string, base: string): Promise<Response> {
  const t = url.searchParams.get('t') || ''
  const platform = new PlatformRepo(env.DB)
  const hash = await sha256Hex(t)
  const tok = await platform.peekOneTime(hash, 'impersonate')
  if (!tok || tok.tenant_id !== tenantId || !(await platform.consumeOneTime(hash))) return new Response('La liga venció. Vuelve a intentarlo desde el panel.', { status: 403, headers: { 'Content-Type': 'text/plain; charset=utf-8' } })
  const admin = await platform.userById(tok.user_id!)
  if (!admin || admin.role !== 'superadmin') return new Response('No autorizado', { status: 403 })
  const { raw } = await createSession(env, request, { user: admin, kind: 'portal', tenantId, mfaOk: true, impersonatorId: admin.id, readOnly: true })
  await platform.audit({ actor_id: admin.id, actor_email: admin.email, tenant_id: tenantId, action: 'tenant.impersonation_session', ip: request.headers.get('CF-Connecting-IP') })
  return new Response(null, { status: 302, headers: { Location: `${base}/`, 'Set-Cookie': setCookie(portalCookieName(slug), raw, Math.min(sessionCookieMaxAge, 3600)), 'Cache-Control': 'no-store' } })
}

async function cron(env: Env) {
  await ensureSchema(env.DB)
  const platform = new PlatformRepo(env.DB)
  const start = Date.now()
  for (const s of await platform.pendingKbSources(10)) {
    if (Date.now() - start > 20_000) break
    await processSource(env, new TenantRepo(env.DB, s.tenant_id), s.id, 8_000)
  }
  // Retención de conversaciones por cliente
  for (const t of await platform.allTenantIds()) {
    await new TenantRepo(env.DB, t.id).purgeOlderThan(Date.now() - t.retention_days * 86_400_000)
  }
  await platform.purgeSessions()
  // Borradores de formulario que nadie retomó
  await env.DB.prepare('DELETE FROM cc_form_drafts WHERE updated_at < ?').bind(Date.now() - 30 * 86_400_000).run()
  // Llamadas de voz que el navegador no alcanzó a guardar
  await sweepVoiceCalls(env).catch((e) => console.error('voice_sweep', e))
  // Resumen y prospecto de las conversaciones cerradas o inactivas
  await sweepAnalysis(env).catch((e) => console.error('analysis_sweep', e))
  // Contact Center: reportes programados por correo
  await sendScheduledReports(env).catch((e) => console.error('cc_reports', e))
  // Contact Center: grabaciones (copiar a R2, borrar de Twilio y vencer las que pasaron su plazo)
  await sweepRecordings(env).catch((e) => console.error('recordings_sweep', e))
  // Contact Center: envíos masivos de WhatsApp (arranca los programados y revive los detenidos)
  await sweepWaSends(env).catch((e) => console.error('wa_sends', e))
  // Agendas a las que ya les toca (lo normal es que las disparen los asesores conectados, cada pocos segundos)
  await runAgendas(env, env.TELEPHONY_PUBLIC_URL || '').catch((e) => console.error('agenda_cron', e))
  // Marcador: un ciclo de las campañas con el marcador corriendo (el ritmo normal lo dan los asesores conectados)
  await tickAllRunning(env, env.TELEPHONY_PUBLIC_URL || '').catch((e) => console.error('dialer_cron', e))
}

export { adminCookieName }
