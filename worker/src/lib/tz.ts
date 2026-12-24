/* Hora local de una zona ↔ instante UTC (agendas) */
function offset(tz: string, at: number) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' })
      .formatToParts(new Date(at))
      .map((x) => [x.type, Number(x.value)]),
  ) as Record<string, number>
  return Date.UTC(p.year!, p.month! - 1, p.day!, p.hour!, p.minute!, p.second!) - Math.floor(at / 1000) * 1000
}

export function validTz(tz: string) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
    return true
  } catch {
    return false
  }
}

/** «2026-12-24T17:00» en esa zona → instante en ms. null = no es una fecha */
export function localToUtc(local: string, tz: string): number | null {
  const guess = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(local) ? Date.parse(`${local}:00Z`) : NaN
  if (!Number.isFinite(guess)) return null
  // Dos pasos: el primero puede caer del otro lado de un cambio de horario
  return guess - offset(tz, guess - offset(tz, guess))
}
