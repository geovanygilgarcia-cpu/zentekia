/*
  Números del Contact Center (v23) · /v1/cc/numbers…   (la llama routes/cc-ops.ts)

    GET  numbers              inventario, a dónde entra cada número, con cuáles salen las campañas y a cuáles manda cada IVR
    PUT  numbers/:id/route    { type: 'campaign' | 'ivr' | null, id }  a dónde entran sus llamadas

  Dar de alta, cambiar o quitar números es del Super Admin (routes/admin.ts). Un número ocupado no se pasa de un destino
  a otro sin liberarlo antes: así nadie le quita sus llamadas a una campaña sin darse cuenta.
*/
import { z } from 'zod'
import { fail, json, readJson } from '../lib/http'
import { match } from '../lib/router'
import { campaignConfig } from '../lib/cc-campaign'
import { CcOpsRepo } from '../db/cc-ops-repo'
import { NumbersRepo } from '../db/numbers-repo'
import { ivrCampaigns, ivrConfig, type IvrRow } from '../telephony/ivr'
import type { TelCtx } from './cc-tel'

export async function ccNumberRoutes(x: TelCtx, sub: string): Promise<Response | null> {
  if (!/^numbers(\/|$)/.test(sub)) return null
  const { env, request, tenant, cc } = x
  const m = request.method
  const repo = new NumbersRepo(env.DB, tenant.id, cc.id)
  const ops = new CcOpsRepo(env.DB, tenant.id)
  const need = () => {
    x.check()
    if (!x.perms.has('campaigns.manage') && !x.perms.has('flows.manage')) fail(403, 'forbidden', 'Tu rol no tiene permiso para configurar números.')
  }
  const ivrs = () => env.DB.prepare('SELECT * FROM cc_ivrs WHERE tenant_id = ? AND cc_id = ? ORDER BY created_at').bind(tenant.id, cc.id).all<IvrRow>().then((r) => r.results)

  if (sub === 'numbers' && m === 'GET') {
    need()
    const [rows, camps, lines] = await Promise.all([repo.list(), ops.campaigns(cc.id), ivrs()])
    const used = camps.map((c) => ({ name: c.name, cfg: campaignConfig(c).dialer }))
    return json({
      items: rows.map((n) => ({
        id: n.id,
        number: n.number,
        label: n.label,
        can_in: Boolean(n.can_in),
        can_out: Boolean(n.can_out),
        dest: n.dest_type && { type: n.dest_type, id: n.dest_id, name: (n.dest_type === 'ivr' ? lines : camps).find((d) => d.id === n.dest_id)?.name ?? '—' },
        out: used.filter((c) => c.cfg.out_numbers.includes(n.number) || (c.cfg.redial.enabled && c.cfg.redial.number === n.number)).map((c) => c.name),
      })),
      campaigns: camps.map((c) => ({ id: c.id, name: c.name, status: c.status })),
      ivrs: lines.map((i) => {
        const cfg = ivrConfig(i)
        return { id: i.id, name: i.name, status: i.status, numbers: cfg?.numbers ?? [], campaigns: cfg ? ivrCampaigns(cfg).map((c) => c.id) : [] }
      }),
    })
  }

  const p = match('numbers/:id/route', sub)
  if (p && m === 'PUT') {
    need()
    const b = await readJson(request, z.object({ type: z.enum(['campaign', 'ivr']).nullable(), id: z.string().max(64).default('') }))
    const n = await repo.get(p.id!)
    if (!n) fail(404, 'not_found', 'Número no encontrado.')
    if (!b.type) {
      // Un IVR activo sin números atendería todos los que no tengan destino: eso se decide en el IVR
      if (n!.dest_type === 'ivr') {
        const line = (await ivrs()).find((i) => i.id === n!.dest_id)
        if (line?.status === 'active' && (await repo.list()).filter((o) => o.dest_id === n!.dest_id).length === 1) fail(400, 'last_number', `Es el único número de «${line.name}», que está activo. Pausa el IVR o dale otro número antes de liberarlo.`)
      }
      await repo.release(n!.id)
      if (n!.dest_type === 'ivr') await repo.syncIvr(n!.dest_id!)
      await x.audit('cc.number_released', { number: n!.number })
      return json({ ok: true })
    }
    if (!n!.can_in) fail(400, 'no_inbound', `El número ${n!.number} es solo de salida.`)
    const target = b.type === 'campaign' ? await ops.campaign(cc.id, b.id) : (await ivrs()).find((i) => i.id === b.id)
    if (!target || target.status === 'archived') fail(400, 'dest', b.type === 'campaign' ? 'Esa campaña no existe.' : 'Ese IVR no existe.')
    if (!(await repo.assign(n!.id, b.type, b.id))) fail(409, 'assigned', `El número ${n!.number} ya entra a ${(await repo.destName((await repo.get(n!.id))!)) ?? 'otro destino'}. Libéralo ahí antes de asignarlo.`)
    if (b.type === 'ivr') await repo.syncIvr(b.id)
    await x.audit('cc.number_routed', { number: n!.number, type: b.type, id: b.id })
    return json({ ok: true })
  }
  return null
}
