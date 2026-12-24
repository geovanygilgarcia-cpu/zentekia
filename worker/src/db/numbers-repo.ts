/*
  Números telefónicos de un Contact Center (v23).

  Los da de alta el Super Admin (panel de Zentekia); aquí nadie compra ni cambia nada en Twilio. El administrador del
  Contact Center decide a dónde entra cada uno y con cuáles salen sus campañas.
    Entrada   dest_type + dest_id: UNA campaña o UN IVR. Está en el renglón del número, así que no puede tener dos.
    Salida    can_out: lo pueden usar varias campañas a la vez (config.dialer.out_numbers).
*/
import { phoneKey } from './cc-ops-repo'
import { parseJson } from './types'

export interface NumberRow {
  id: string
  tenant_id: string
  cc_id: string
  number: string
  label: string | null
  can_in: number
  can_out: number
  /** twilio = está en la cuenta · verified = solo identificador de salida · external = llega por otra troncal SIP */
  source: 'twilio' | 'verified' | 'external' | 'unchecked'
  dest_type: 'campaign' | 'ivr' | null
  dest_id: string | null
  created_at: number
}

export class NumbersRepo {
  constructor(
    private db: D1Database,
    readonly tenantId: string,
    readonly ccId: string,
  ) {}
  private q(sql: string, ...v: unknown[]) {
    return this.db.prepare(sql).bind(...v)
  }
  async list(): Promise<NumberRow[]> {
    return (await this.q('SELECT * FROM cc_numbers WHERE tenant_id = ? AND cc_id = ? ORDER BY created_at, number', this.tenantId, this.ccId).all<NumberRow>()).results
  }
  get(id: string) {
    return this.q('SELECT * FROM cc_numbers WHERE tenant_id = ? AND cc_id = ? AND id = ?', this.tenantId, this.ccId, id).first<NumberRow>()
  }
  /** El número marcado puede llegar en otro formato por una troncal SIP: se compara por sus últimos 10 dígitos */
  async byDid(did: string | null): Promise<NumberRow | null> {
    const key = phoneKey(did)
    return key.length < 8 ? null : ((await this.list()).find((n) => n.can_in && phoneKey(n.number) === key) ?? null)
  }
  /** Nombre de la campaña o el IVR a donde entra */
  async destName(n: Pick<NumberRow, 'dest_type' | 'dest_id'>): Promise<string | null> {
    if (!n.dest_type) return null
    const r = await this.q(`SELECT name FROM ${n.dest_type === 'ivr' ? 'cc_ivrs' : 'cc_campaigns'} WHERE tenant_id = ? AND id = ?`, this.tenantId, n.dest_id).first<{ name: string }>()
    return r ? `${n.dest_type === 'ivr' ? 'el IVR' : 'la campaña'} «${r.name}»` : null
  }
  /** Asigna solo si está libre (o ya era suyo). La condición va en el UPDATE: dos a la vez no ganan los dos */
  async assign(id: string, type: 'campaign' | 'ivr', destId: string): Promise<boolean> {
    const r = await this.q('UPDATE cc_numbers SET dest_type = ?, dest_id = ? WHERE tenant_id = ? AND cc_id = ? AND id = ? AND can_in = 1 AND (dest_id IS NULL OR (dest_type = ? AND dest_id = ?))', type, destId, this.tenantId, this.ccId, id, type, destId).run()
    return r.meta.changes > 0
  }
  async release(id: string) {
    await this.q('UPDATE cc_numbers SET dest_type = NULL, dest_id = NULL WHERE tenant_id = ? AND cc_id = ? AND id = ?', this.tenantId, this.ccId, id).run()
  }
  /** Suelta los números de una campaña o un IVR que se archivó o se borró */
  async releaseOf(type: 'campaign' | 'ivr', destId: string) {
    await this.q('UPDATE cc_numbers SET dest_type = NULL, dest_id = NULL WHERE tenant_id = ? AND cc_id = ? AND dest_type = ? AND dest_id = ?', this.tenantId, this.ccId, type, destId).run()
  }
  /**
   * Deja a la campaña justo con estos números de entrada: toma los libres y suelta los que ya no van.
   * Devuelve el problema (y no cambia nada) si alguno no existe, es solo de salida o ya tiene otro destino.
   */
  async setCampaignInbound(campaignId: string, ids: string[]): Promise<string | null> {
    const inv = await this.list()
    const own = (n: NumberRow) => n.dest_type === 'campaign' && n.dest_id === campaignId
    const taken = async (n: NumberRow) => `El número ${n.number} ya entra a ${(await this.destName(n)) ?? 'otro destino'}. Libéralo ahí antes de asignarlo.`
    const want: NumberRow[] = []
    for (const id of new Set(ids)) {
      const n = inv.find((x) => x.id === id)
      if (!n) return 'Uno de los números de entrada ya no está en este Contact Center.'
      if (!n.can_in) return `El número ${n.number} es solo de salida.`
      if (n.dest_id && !own(n)) return taken(n)
      want.push(n)
    }
    const added: NumberRow[] = []
    for (const n of want.filter((x) => !own(x))) {
      if (!(await this.assign(n.id, 'campaign', campaignId))) {
        // Alguien lo tomó en este momento: se deshace lo que ya se había asignado
        for (const a of added) await this.release(a.id)
        return taken((await this.get(n.id)) ?? n)
      }
      added.push(n)
    }
    for (const n of inv) if (own(n) && !want.includes(n)) await this.release(n.id)
    return null
  }
  /** El IVR guarda su lista en su configuración: se mantiene igual al inventario */
  async syncIvr(ivrId: string) {
    const r = await this.q('SELECT config_json FROM cc_ivrs WHERE tenant_id = ? AND id = ?', this.tenantId, ivrId).first<{ config_json: string }>()
    if (!r) return
    const numbers = (await this.list()).filter((n) => n.dest_type === 'ivr' && n.dest_id === ivrId).map((n) => n.number)
    await this.q('UPDATE cc_ivrs SET config_json = ? WHERE tenant_id = ? AND id = ?', JSON.stringify({ ...parseJson<object>(r.config_json, {}), numbers }), this.tenantId, ivrId).run()
  }
}
