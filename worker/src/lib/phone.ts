/*
  Teléfono en E.164: es la identidad del contacto en llamadas y WhatsApp.
  Sin «+» y con 10 dígitos se asume México. También se entienden las formas viejas de México (044, 045, 01 y el 1 de
  WhatsApp: +52 1 55…), que son el mismo número.
*/

/** Número normalizado (+525512345678) o null si no es un teléfono válido */
export function normPhone(raw: string | number | null | undefined): string | null {
  const s = String(raw ?? '').trim()
  // Letras = no es un teléfono (Excel guarda los números largos como 5.51E+11 y se pierden dígitos)
  if (!s || /[^\d\s().+\-/]/.test(s) || s.lastIndexOf('+') > 0) return null
  let d = s.replace(/\D/g, '')
  let plus = s.startsWith('+')
  if (!plus && d.startsWith('00')) {
    d = d.slice(2)
    plus = true
  }
  if (!plus) {
    if (/^04[45]\d{10}$/.test(d)) d = d.slice(3)
    else if (/^01\d{10}$/.test(d)) d = d.slice(2)
    if (d.length === 10) return `+52${d}`
    if (d.length < 11) return null
  }
  if (/^521\d{10}$/.test(d)) d = `52${d.slice(3)}`
  if (d.startsWith('0') || d.length < 8 || d.length > 15) return null
  // México siempre son 10 dígitos después del 52
  if (d.startsWith('52') && d.length !== 12) return null
  return `+${d}`
}

/** Como lo guardan los contactos de campaña: solo dígitos (con «+» si es tan corto que se confundiría con uno de México) */
export const storedPhone = (e164: string) => (e164.length > 11 ? e164.slice(1) : e164)
