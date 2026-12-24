/*
  Formularios del Contact Center (v26) · /v1/cc/forms…   (la llama routes/cc-ops.ts)

    GET    forms        con sus campañas
    POST   forms        { name, form }
    GET    forms/:id    con sus campos
    PUT    forms/:id    { name, form, version }  el cambio llega a todas las campañas que lo usan
    DELETE forms/:id    solo si ninguna campaña lo usa

  La campaña elige el suyo con form_id (PUT campaigns/:id). Los de calidad son otros: qa/forms.
*/
import { z } from 'zod'
import { campaignConfigSchema, formFields, formProblem } from '../lib/cc-campaign'
import { fillNames } from '../lib/contact-fields'
import { isMark } from '../lib/form-rules'
import { CcOpsRepo, type CampaignRow, type FormRow } from '../db/cc-ops-repo'
import { PeopleRepo } from '../db/people-repo'
import { logosOf } from '../lib/cc-logos'
import { fail, json, readJson } from '../lib/http'
import { match } from '../lib/router'
import type { TelCtx } from './cc-tel'

const MAX_FORMS = 100
/** Con sus catálogos (el tope de los campos lo pone formProblem) */
const MAX_REQUEST = 500_000
const body = z.object({ name: z.string().trim().min(1).max(80), form: campaignConfigSchema.shape.form })

export async function ccFormRoutes(x: TelCtx, sub: string): Promise<Response | null> {
  if (!/^forms(\/|$)/.test(sub)) return null
  const { env, request, tenant, cc } = x
  const m = request.method
  x.need('campaigns.manage')
  const ops = new CcOpsRepo(env.DB, tenant.id)
  const usedBy = (camps: CampaignRow[], id: string) => camps.filter((c) => c.form_id === id).map((c) => ({ id: c.id, name: c.name, status: c.status }))
  /** Nombre libre y campos sin problemas */
  const check = async (b: z.infer<typeof body>, old?: FormRow) => {
    const list = await ops.formNames(cc.id)
    const same = (a: string) => a.toLowerCase() === b.name.toLowerCase()
    if (!(old && same(old.name)) && list.some((f) => f.id !== old?.id && same(f.name))) fail(409, 'duplicate', 'Ya hay un formulario con ese nombre.')
    if (!old && list.length >= MAX_FORMS) fail(400, 'limit', `Máximo ${MAX_FORMS} formularios por Contact Center.`)
    const problem = formProblem(b.form, await new PeopleRepo(env.DB, tenant.id, cc.id).props())
    if (problem) fail(400, 'form', problem)
  }

  if (sub === 'forms' && m === 'GET') {
    const [rows, camps] = await Promise.all([ops.forms(cc.id), ops.campaigns(cc.id)])
    return json({ items: rows.map((f) => ({ id: f.id, name: f.name, fields: formFields(f).filter((y) => !isMark(y)).length, updated_at: f.updated_at, campaigns: usedBy(camps, f.id) })) })
  }
  if (sub === 'forms' && m === 'POST') {
    const b = await readJson(request, body, MAX_REQUEST)
    await check(b)
    const id = await ops.createForm(cc.id, b.name, b.form)
    await x.audit('cc.form_created', { form_id: id, name: b.name })
    return json({ id })
  }

  const p = match('forms/:id', sub)
  if (!p) return null
  const f = (await ops.form(cc.id, p.id!)) ?? fail(404, 'not_found', 'Formulario no encontrado.')
  if (m === 'GET') {
    const [camps, logos] = await Promise.all([ops.campaigns(cc.id), logosOf(env.DB, cc)])
    return json({ id: f.id, name: f.name, version: f.version, form: formFields(f), campaigns: usedBy(camps, f.id).map((c) => ({ ...c, logo: logos.campaign(camps.find((y) => y.id === c.id)!) })), updated_at: f.updated_at })
  }
  if (m === 'PUT') {
    const b = await readJson(request, body.extend({ version: z.number().int() }), MAX_REQUEST)
    await check(b, f)
    if (!(await ops.updateForm(f, b.version, b.name, b.form, x.me.id))) fail(409, 'changed', 'Alguien más cambió este formulario mientras lo editabas. Recarga la página para ver cómo quedó.')
    await fillNames(env.DB, (await ops.campaigns(cc.id)).filter((c) => c.form_id === f.id))
    await x.audit('cc.form_updated', { form_id: f.id, name: b.name })
    return json({ ok: true })
  }
  if (m === 'DELETE') {
    if (!(await ops.deleteForm(f.id))) fail(400, 'in_use', `Lo usa ${usedBy(await ops.campaigns(cc.id), f.id).map((c) => `«${c.name}»`).join(', ')}. Elige otro formulario en esas campañas antes de eliminarlo.`)
    await x.audit('cc.form_deleted', { form_id: f.id, name: f.name })
    return json({ ok: true })
  }
  return null
}
