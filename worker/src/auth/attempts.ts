/*
  Límite de intentos (contraseña, código de 6 dígitos, recuperación) guardado en D1.
  Antes vivía en la memoria de cada copia del Worker: Cloudflare corre muchas a la vez, así que el tope real era
  «6 por copia» y se reiniciaba solo. En la base el contador es uno para todo el mundo.

  Se cuenta ANTES de revisar la contraseña (en una sola instrucción, para que muchas peticiones a la vez no se
  cuelen) y, si era correcta, se devuelve: una oficina completa puede entrar desde la misma IP sin bloquearse.
*/
import { sha256Hex } from '../lib/http'

const MINUTE = 60_000

/** Por IP + correo */
export const LOGIN_MAX = 6
/** Por IP, con cualquier correo */
export const LOGIN_IP_MAX = 30
/** Por cuenta, venga de donde venga (ataque repartido entre muchas IP) */
export const LOGIN_ACCOUNT_MAX = 50
export const LOGIN_ACCOUNT_WINDOW = 60 * MINUTE

/** Suma un intento y dice si ya se pasó del máximo dentro de la ventana */
export async function tooManyAttempts(db: D1Database, key: string, max: number, windowMs = 10 * MINUTE): Promise<boolean> {
  const t = Date.now()
  const r = await db
    .prepare(
      `INSERT INTO auth_attempts (k, n, reset_at) VALUES (?1, 1, ?2)
       ON CONFLICT(k) DO UPDATE SET
         n = CASE WHEN reset_at <= ?3 THEN 1 ELSE n + 1 END,
         reset_at = CASE WHEN reset_at <= ?3 THEN excluded.reset_at ELSE reset_at END
       RETURNING n`,
    )
    .bind(await sha256Hex(key), t + windowMs, t)
    .first<{ n: number }>()
  return (r?.n ?? 1) > max
}

/** El intento era bueno: `clear` empieza de cero; `refund` descuenta solo ese (así un ataque en curso no se reinicia) */
export async function attemptOk(db: D1Database, o: { clear?: string[]; refund?: string[] }): Promise<void> {
  const stmts: D1PreparedStatement[] = []
  for (const k of o.clear ?? []) stmts.push(db.prepare('DELETE FROM auth_attempts WHERE k = ?').bind(await sha256Hex(k)))
  for (const k of o.refund ?? []) stmts.push(db.prepare('UPDATE auth_attempts SET n = n - 1 WHERE k = ? AND n > 0').bind(await sha256Hex(k)))
  if (stmts.length) await db.batch(stmts)
}

/** Llave del límite por cuenta: la misma en el portal y en la entrada única del Contact Center */
export const accountKey = (tenantId: string | null, email: string) => `acct:${tenantId ?? 'admin'}:${email}`

/**
  Límite por cuenta. Para que nadie pueda dejar fuera a una persona a propósito (fallando con su correo desde muchas IP),
  no aplica desde una IP donde esa persona ya entró en los últimos 30 días; ahí siguen los límites por IP.
*/
export async function accountLocked(db: D1Database, key: string, userId: string | null, ip: string): Promise<boolean> {
  if (!(await tooManyAttempts(db, key, LOGIN_ACCOUNT_MAX, LOGIN_ACCOUNT_WINDOW))) return false
  if (!userId) return true
  const known = await db
    .prepare("SELECT 1 AS x FROM audit_log WHERE action = 'auth.login' AND actor_id = ? AND ip = ? AND created_at > ? LIMIT 1")
    .bind(userId, ip, Date.now() - 30 * 24 * 60 * MINUTE)
    .first()
  return !known
}
