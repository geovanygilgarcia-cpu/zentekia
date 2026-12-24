/*
  Ritmo del marcador (sin dependencias: se prueba solo, ver tests/plataforma.test.mjs).

  Cuántas llamadas nuevas lanzar en este ciclo según el modo:
    preview      0: el asesor decide cuándo llamar (click-to-call desde «Marcador»)
    progressive  1 llamada por asesor libre (nunca hay abandono)
    predictive   llamadas por asesor libre = 1 ÷ tasa de contestación (personas), con freno por abandono
    inbound      0: la campaña solo recibe llamadas del IVR
    auto         sin asesores: N líneas simultáneas (mensaje o IVR); el tope lo pone la campaña

  Predictivo, paso a paso:
    1. Calentamiento: con menos de WARMUP intentos en la ventana no hay estadística confiable → razón 1 (progresivo).
    2. Razón base = 1 ÷ contestación humana (las máquinas y los no contesta no ocupan asesor), tope max_ratio.
    3. Freno por abandono: si el abandono de la ventana pasa la meta (p. ej. 3 %), la razón baja en proporción
       (meta ÷ abandono real); si pasa el doble de la meta, se vuelve a 1. Si está muy por debajo, se usa la base.
    4. Líneas = ⌈asesores libres × razón⌉ − llamadas que ya están timbrando o esperando asesor.
*/

export type DialMode = 'preview' | 'progressive' | 'predictive' | 'auto' | 'inbound'

export interface PacingInput {
  mode: DialMode
  /** Asesores conectados al marcador, disponibles y sin llamada */
  freeAgents: number
  /** Llamadas lanzadas que todavía no terminan de decidirse (timbrando, AMD o esperando asesor) */
  inFlight: number
  /** Ventana reciente (p. ej. la última hora) */
  attempts: number
  /** Contestadas por una persona (sin máquinas) */
  humans: number
  /** Personas que contestaron y no alcanzaron asesor */
  abandoned: number
  /** Meta de abandono en % (p. ej. 3) */
  abandonTarget: number
  /** Tope de llamadas por asesor libre */
  maxRatio: number
  /** Solo modo auto: líneas simultáneas */
  autoLines?: number
}

export interface PacingResult {
  /** Llamadas nuevas a lanzar en este ciclo */
  lines: number
  /** Llamadas por asesor libre que se usó */
  ratio: number
  /** Contestación humana de la ventana (0–1) o null sin datos */
  answerRate: number | null
  /** Abandono de la ventana en % o null sin datos */
  abandonRate: number | null
  /** No marca porque nadie está libre */
  no_agents?: boolean
  /** Por qué se decidió así (se muestra en Supervisión) */
  reason: string
}

export const WARMUP = 20

const round2 = (n: number) => Math.round(n * 100) / 100

export function pacing(i: PacingInput): PacingResult {
  const answerRate = i.attempts > 0 ? i.humans / i.attempts : null
  const abandonRate = i.humans > 0 ? (i.abandoned / i.humans) * 100 : null
  const out = (lines: number, ratio: number, reason: string): PacingResult => ({ lines: Math.max(0, Math.floor(lines)), ratio: round2(ratio), answerRate: answerRate == null ? null : round2(answerRate), abandonRate: abandonRate == null ? null : round2(abandonRate), reason })

  if (i.mode === 'preview') return out(0, 0, 'Vista previa: el asesor llama cuando quiere.')
  if (i.mode === 'inbound') return out(0, 0, 'Solo entrantes: no marca.')
  if (i.mode === 'auto') {
    const max = Math.max(0, i.autoLines ?? 0)
    return out(max - i.inFlight, 0, `Automático: hasta ${max} líneas simultáneas.`)
  }
  if (i.freeAgents <= 0) return { ...out(0, 0, 'Sin asesores libres.'), no_agents: true }
  if (i.mode === 'progressive') return out(i.freeAgents - i.inFlight, 1, 'Progresivo: una llamada por asesor libre.')

  // Predictivo
  const maxRatio = Math.max(1, i.maxRatio || 1)
  if (i.attempts < WARMUP || answerRate == null) return out(i.freeAgents - i.inFlight, 1, `Calentamiento: ${i.attempts} de ${WARMUP} intentos para calcular el ritmo.`)
  let ratio = answerRate > 0 ? Math.min(maxRatio, 1 / answerRate) : maxRatio
  let reason = `Contestación ${Math.round(answerRate * 100)} % → ${round2(ratio)} llamadas por asesor libre.`
  const target = Math.max(0, i.abandonTarget)
  if (abandonRate != null && abandonRate > target) {
    if (target === 0 || abandonRate >= target * 2) {
      ratio = 1
      reason = `Abandono ${round2(abandonRate)} % muy arriba de la meta (${target} %): se marca 1 a 1.`
    } else {
      ratio = Math.max(1, ratio * (target / abandonRate))
      reason = `Abandono ${round2(abandonRate)} % arriba de la meta (${target} %): se frena a ${round2(ratio)}.`
    }
  }
  return out(Math.ceil(i.freeAgents * ratio) - i.inFlight, ratio, reason)
}

/* ---------- reglas de marcación ---------- */

export interface LegalHours {
  enabled: boolean
  weekdays: { from: string; to: string }
  weekend: { from: string; to: string }
}

const DAY_IDX: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }

/** ¿Se puede llamar a esta hora en la zona del contacto? (horario permitido de lunes a viernes y fin de semana) */
export function withinLegalHours(h: LegalHours, tz: string, at = Date.now()): boolean {
  if (!h.enabled) return true
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date(at))
      .map((x) => [x.type, x.value]),
  )
  const d = DAY_IDX[p.weekday ?? ''] ?? 1
  const now = `${p.hour}:${p.minute}`
  const w = d === 0 || d === 6 ? h.weekend : h.weekdays
  return now >= w.from && now < w.to
}
