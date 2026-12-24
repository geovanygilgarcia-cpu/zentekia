/*
  Qué campos de un formulario son el teléfono, el nombre y el correo del contacto. Lo usan el servidor (llenar y guardar) y
  el creador de formularios (avisar cuáles reconoció).
*/
export interface ContactField {
  key: string
  label: string
  type: string
  prop?: string | null
  /** false = quien arma el formulario pidió que no se reconozca por su nombre */
  auto?: boolean
}

const plain = (s: string) => s.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim()
const OF_CLIENT = '( (de |del |de la |de el )?(cliente|contacto|persona|paciente|prospecto|solicitante|interesad[oa]|quien llama))?'
const PHONE_LABEL = new RegExp(`^((numero|no|num)( de)? )?(telefono|telefonico|tel|celular|cel|movil|phone)( (celular|movil|principal))?${OF_CLIENT}$`)
const NAME_LABEL = new RegExp(`^(nombres?( s)?( completo)?( y apellidos?)?${OF_CLIENT}|cliente|quien llama|name)$`)
const EMAIL_LABEL = new RegExp(`^(e ?mail|mail|correo( electronico)?)${OF_CLIENT}$`)
/** Otro teléfono u otro correo del cliente: no es el número desde el que llama */
const SECONDARY = /\b([2-9]|dos|tres|segundo|secundari[oa]|altern[oa]|alternativ[oa]|adicional|referencia|otro|aval|trabajo|oficina)\b/

/**
 * Manda el vínculo que se puso en el creador; en los campos que no lo tienen, la etiqueta («Teléfono», aunque su tipo sea
 * texto) y, si ninguna coincide, el primer campo de ese tipo.
 */
export function contactFields(cfg: { form: ContactField[] }): { phone: string | null; name: string | null; email: string | null } {
  const free = cfg.form.filter((f) => !f.prop && f.auto !== false)
  const linked = (prop: string) => cfg.form.find((f) => f.prop === prop)?.key
  const find = (label: RegExp, types: string[], type?: string) =>
    (free.find((f) => types.includes(f.type) && label.test(plain(f.label))) ?? free.find((f) => f.type === type && !SECONDARY.test(plain(f.label))))?.key ?? null
  return {
    phone: linked('phone') ?? find(PHONE_LABEL, ['phone', 'text', 'number'], 'phone'),
    name: linked('name') ?? find(NAME_LABEL, ['text']),
    email: linked('email') ?? find(EMAIL_LABEL, ['email', 'text'], 'email'),
  }
}

/**
 * A las personas sin nombre les pone el último que se capturó en el formulario de estas campañas. Nunca cambia un nombre
 * que ya está. Se corre al actualizar la base y cuando cambia un formulario (por si ahora sí se sabe cuál es el nombre).
 */
export async function fillNames(db: D1Database, camps: Array<{ id: string; tenant_id: string; config_json: string }>) {
  const stmts: D1PreparedStatement[] = []
  for (const c of camps) {
    let form: ContactField[] = []
    try {
      form = (JSON.parse(c.config_json) as { form?: ContactField[] }).form ?? []
    } catch {}
    const key = contactFields({ form }).name
    if (!key) continue
    const last = `SELECT substr(trim(json_extract(d.form_json, ?3)), 1, 120) FROM cc_dispositions d
      WHERE d.tenant_id = ?1 AND d.campaign_id = ?2 AND d.person_id = cc_people.id AND trim(COALESCE(json_extract(d.form_json, ?3), '')) <> '' ORDER BY d.created_at DESC LIMIT 1`
    stmts.push(
      db.prepare(`UPDATE cc_people SET name = (${last}) WHERE tenant_id = ?1 AND COALESCE(name, '') = '' AND id IN (SELECT person_id FROM cc_dispositions WHERE tenant_id = ?1 AND campaign_id = ?2) AND EXISTS (${last})`).bind(c.tenant_id, c.id, `$."${key}"`),
      db.prepare("UPDATE cc_contacts SET name = p.name FROM cc_people p WHERE cc_contacts.tenant_id = ? AND cc_contacts.campaign_id = ? AND COALESCE(cc_contacts.name, '') = '' AND p.tenant_id = cc_contacts.tenant_id AND p.id = cc_contacts.person_id AND p.name IS NOT NULL").bind(c.tenant_id, c.id),
    )
  }
  for (let i = 0; i < stmts.length; i += 50) await db.batch(stmts.slice(i, i + 50))
}
