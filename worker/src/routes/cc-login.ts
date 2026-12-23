/*
  Entrada única del Contact Center (v12): una sola pantalla para todos los clientes.
    GET  /cc/                 (dev: dev.zentekia.com/cc/ · producción: cc.zentekia.com/)
    POST /cc/v1/login         { login: 'asesor1@nieves', password } → { redirect }
  Por «nieves» se sabe el Contact Center y su cliente. Si la contraseña es correcta se crea un token de un solo uso
  (60 s) y el navegador va a <portal del cliente>/cc/entrar?t=…, que lo cambia por la sesión en ese portal.
  Así funciona igual con rutas (/p/<slug>/) o con subdominios (<slug>.zentekia.com), donde la cookie es de otro host.
*/
import { z } from 'zod'
import type { Env } from '../env'
import { verifyPassword } from '../auth/crypto'
import { createSession, portalCookieName, sessionCookieMaxAge, setCookie, totpNeeded } from '../auth/session'
import { accountKey, accountLocked, attemptOk, LOGIN_IP_MAX, LOGIN_MAX, tooManyAttempts } from '../auth/attempts'
import { ContactCenterRepo } from '../db/cc-repo'
import { PlatformRepo } from '../db/platform-repo'
import type { TenantRow } from '../db/types'
import { portalUrl } from '../lib/hosts'
import { ccForcesMfa } from '../lib/cc-perms'
import { clientIp, fail, json, randomToken, readJson, SECURITY_HEADERS, sha256Hex } from '../lib/http'

const TOKEN_TTL_MS = 60_000

export async function ccLoginApi(env: Env, request: Request, url: URL): Promise<Response> {
  const ip = clientIp(request)
  const b = await readJson(request, z.object({ login: z.string().trim().toLowerCase().min(3).max(200), password: z.string().min(1).max(200) }))
  const who = `cc:${ip}:${b.login}`
  const tooMany = () => fail(429, 'rate_limited', 'Demasiados intentos. Espera unos minutos.')
  if ((await tooManyAttempts(env.DB, who, LOGIN_MAX)) || (await tooManyAttempts(env.DB, `ip:${ip}`, LOGIN_IP_MAX))) tooMany()
  const platform = new PlatformRepo(env.DB)
  const bad = async (tenantId: string | null = null) => {
    await platform.audit({ actor_id: null, actor_email: b.login, tenant_id: tenantId, action: 'auth.cc_login_failed', ip })
    return fail(401, 'bad_credentials', 'Usuario o contraseña incorrectos.')
  }
  const at = b.login.lastIndexOf('@')
  if (at < 1) fail(400, 'format', 'Escribe tu usuario completo, por ejemplo asesor1@nieves.')
  const cc = await new ContactCenterRepo(env.DB).byName(b.login.slice(at + 1))
  if (!cc) return bad()
  const tenant = await platform.tenantById(cc.tenant_id)
  if (!tenant) return bad()
  const user = await platform.tenantUserByEmail(tenant.id, b.login)
  const acct = accountKey(tenant.id, b.login)
  if (await accountLocked(env.DB, acct, user?.id ?? null, ip)) tooMany()
  if (!user || user.status !== 'active' || !(await verifyPassword(b.password, user.password_hash))) return bad(tenant.id)
  await attemptOk(env.DB, { clear: [who], refund: [`ip:${ip}`, acct] })
  if (tenant.status === 'suspended') fail(403, 'suspended', 'Esta cuenta está suspendida. Contacta a Zentekia.')
  if (cc.status !== 'active') fail(403, 'cc_disabled', 'Este Contact Center no está activo. Contacta a tu administrador.')
  const portal = portalUrl(env, url, tenant.slug).replace(/\/$/, '')
  // Con verificación en dos pasos se termina de entrar en el portal del cliente
  if (totpNeeded(env, user) || (await ccForcesMfa(env.DB, user))) return json({ redirect: `${portal}/cc/`, totp: true })
  const t = randomToken(32)
  await platform.insertOneTime({ token_hash: await sha256Hex(t), kind: 'cc_login', user_id: user.id, tenant_id: tenant.id, data: null, expires_at: Date.now() + TOKEN_TTL_MS })
  return json({ redirect: `${portal}/cc/entrar?t=${encodeURIComponent(t)}` })
}

/** <portal>/cc/entrar?t=… : cambia el token de la entrada única por la sesión del portal */
export async function ccLoginExchange(env: Env, request: Request, url: URL, tenant: TenantRow, base: string): Promise<Response> {
  const platform = new PlatformRepo(env.DB)
  const hash = await sha256Hex(url.searchParams.get('t') || '')
  const tok = await platform.peekOneTime(hash, 'cc_login')
  const back = `${base}/cc/`
  if (!tok || tok.tenant_id !== tenant.id || !(await platform.consumeOneTime(hash))) return Response.redirect(`${url.origin}${back}`, 302)
  const user = await platform.userById(tok.user_id!)
  if (!user || user.tenant_id !== tenant.id || user.status !== 'active') return Response.redirect(`${url.origin}${back}`, 302)
  const { raw } = await createSession(env, request, { user, kind: 'portal', tenantId: tenant.id, mfaOk: true })
  await platform.touchLogin(user.id)
  await platform.audit({ actor_id: user.id, actor_email: user.email, tenant_id: tenant.id, action: 'auth.login', detail: { via: 'cc' }, ip: clientIp(request) })
  return new Response(null, { status: 302, headers: { Location: back, 'Set-Cookie': setCookie(portalCookieName(tenant.slug), raw, sessionCookieMaxAge), 'Cache-Control': 'no-store' } })
}

/** Pantalla de la entrada única (HTML propio, sin la app: liviana y sin datos de ningún cliente) */
export function ccLoginPage(apiPath: string): Response {
  const html = `<!doctype html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex, nofollow"><title>Contact Center · Zentekia</title><link rel="icon" href="/favicon.ico" sizes="any">
<style>
:root{color-scheme:dark;--bg:#07090d;--ink:#e8ebf2;--muted:#9aa3b5;--line:rgba(255,255,255,.12);--card:rgba(255,255,255,.04);--blue:#2f6bff}
@media (prefers-color-scheme:light){:root{color-scheme:light;--bg:#f4f6fb;--ink:#0f172a;--muted:#5b6578;--line:rgba(15,23,42,.12);--card:#fff}}
*{box-sizing:border-box}body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px 16px;background:radial-gradient(800px 480px at 80% -10%,rgba(47,107,255,.18),transparent 60%),var(--bg);color:var(--ink);font:15px/1.5 system-ui,-apple-system,'Segoe UI',sans-serif}
.c{width:min(400px,100%);background:var(--card);border:1px solid var(--line);border-radius:20px;padding:32px 28px;box-shadow:0 30px 70px -40px rgba(47,107,255,.5)}
.logo{font:700 22px system-ui,sans-serif;letter-spacing:-.02em}.logo b{color:var(--blue)}.logo small{display:block;font:600 11px ui-monospace,monospace;letter-spacing:.14em;color:var(--muted);margin-top:2px}
h1{font-size:18px;margin:24px 0 4px}p{margin:0 0 18px;color:var(--muted);font-size:14px}
label{display:block;font-size:13px;color:var(--muted);margin-top:14px}input{width:100%;margin-top:6px;padding:12px 14px;border-radius:12px;border:1px solid var(--line);background:transparent;color:var(--ink);font:inherit}
input:focus{outline:2px solid var(--blue);outline-offset:1px}button{width:100%;margin-top:20px;padding:12px;border:0;border-radius:12px;background:var(--blue);color:#fff;font:600 15px system-ui,sans-serif;cursor:pointer}button:disabled{opacity:.6}
.err{margin-top:14px;padding:10px 12px;border-radius:10px;background:rgba(239,68,68,.12);color:#f87171;font-size:14px;display:none}
</style></head><body><main class="c">
<div class="logo">zentekia<b>.</b><small>CONTACT CENTER</small></div>
<h1>Entrar</h1><p>Usa tu usuario del Contact Center, por ejemplo <b>asesor1@nieves</b>.</p>
<form id="f" autocomplete="on">
<label>Usuario<input id="u" name="username" autocomplete="username" autocapitalize="none" spellcheck="false" placeholder="asesor1@nieves" required></label>
<label>Contraseña<input id="p" name="password" type="password" autocomplete="current-password" required></label>
<button id="b">Entrar</button><div class="err" id="e" role="alert"></div>
</form></main>
<script src="${apiPath}/login.js"></script></body></html>`
  const csp = ["default-src 'none'", "script-src 'self'", "style-src 'unsafe-inline'", "img-src 'self'", "connect-src 'self'", "form-action 'none'", "frame-ancestors 'none'", "base-uri 'none'"].join('; ')
  return new Response(html, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': csp, 'X-Frame-Options': 'DENY', ...SECURITY_HEADERS } })
}

/** Script de la pantalla (archivo aparte: la CSP no permite scripts en línea) */
export function ccLoginScript(apiPath: string): Response {
  const js = `(function(){var f=document.getElementById('f'),b=document.getElementById('b'),e=document.getElementById('e');
var last=localStorage.getItem('zk_cc_user');if(last)document.getElementById('u').value=last;
f.addEventListener('submit',function(ev){ev.preventDefault();e.style.display='none';b.disabled=true;b.textContent='Entrando…';
var u=document.getElementById('u').value.trim().toLowerCase(),p=document.getElementById('p').value;
fetch(${JSON.stringify(apiPath)}+'/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({login:u,password:p})})
.then(function(r){return r.json().then(function(j){return{ok:r.ok,j:j}})})
.then(function(x){if(x.ok&&x.j.redirect){try{localStorage.setItem('zk_cc_user',u)}catch(_){}location.href=x.j.redirect;return}
e.textContent=(x.j&&x.j.error&&x.j.error.message)||'No se pudo entrar.';e.style.display='block';b.disabled=false;b.textContent='Entrar'})
.catch(function(){e.textContent='Sin conexión. Intenta de nuevo.';e.style.display='block';b.disabled=false;b.textContent='Entrar'})})})();`
  return new Response(js, { headers: { 'Content-Type': 'text/javascript; charset=utf-8', 'Cache-Control': 'no-store', ...SECURITY_HEADERS } })
}
