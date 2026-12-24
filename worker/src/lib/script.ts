/*
  «Qué decir»: sugerencias que el cliente escribe para sus asesores, por campaña (config_json.script). Se editan con
  PUT campaigns/:id/script; guardar la campaña no las toca.
    at = step       paso del guion, en orden (saludo, preguntas, cierre)
         objection  lo que dice quien llama (title) y qué contestarle
         field      ayuda junto a un campo del formulario (ref = clave)
         result     recordatorio al elegir un resultado (ref = código)
  En los textos, lo que va entre llaves se llena solo: {Nombre}, {Asesor}, {Campaña}, {Teléfono} o el nombre de un campo.
*/
import { z } from 'zod'

export const scriptSchema = z
  .array(
    z.object({
      at: z.enum(['step', 'objection', 'field', 'result']),
      title: z.string().trim().max(120).default(''),
      text: z.string().trim().min(1).max(2000),
      ref: z.string().max(130).nullable().default(null),
    }),
  )
  .max(60)

export interface ScriptPart {
  text: string
  /** Nombre del dato; sin él es texto escrito tal cual */
  data?: string
  /** Todavía no se sabe */
  missing?: boolean
}

const plain = (s: string) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim()

/** Texto en partes, con los datos ya puestos. Lo que está entre llaves y no es un dato se deja como se escribió */
export function fillScript(text: string, data: Record<string, unknown>): ScriptPart[] {
  const known = new Map(Object.entries(data).map(([k, v]) => [plain(k), String(v ?? '').trim()]))
  return text.split(/(\{[^{}]{1,80}\})/).filter(Boolean).map((t) => {
    const name = /^\{.+\}$/.test(t) ? t.slice(1, -1).trim() : ''
    const v = name ? known.get(plain(name)) : undefined
    return v === undefined ? { text: t } : v ? { text: v, data: name } : { text: name, data: name, missing: true }
  })
}
