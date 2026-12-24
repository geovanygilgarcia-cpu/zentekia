/*
  Formularios del Contact Center: se arman una vez y los usan las campañas que los elijan.
    #/formularios                      lista, con las campañas que usan cada uno
    #/formularios/<id>                 creador y vista previa
    #/formularios/nuevo[/<campaña>]    uno nuevo; al crearlo, la campaña queda con él
  FormTab es la pestaña «Formulario» de la campaña: cuál usa y con qué logo.
*/
import { useEffect, useState } from 'preact/hooks'
import { date } from '../shared/api.js'
import { Field, Loading, PageHead, useAction, useLoad } from '../portal/sections/common.jsx'
import { Icon } from '../portal/sections/icons.jsx'
import { FormBuilder, FormPreview } from './Constructor.jsx'
import { ScriptEditor } from './Guion.jsx'
import { LogoPicker } from './Marca.jsx'

const names = (list) => list.map((c) => c.name).join(', ')
const logoSrc = (api, path) => (path ? `${api.base}/${path}` : null)

export default function Formularios({ api, me, id, campaignId, readOnly }) {
  if (id) return <Editor key={id} api={api} me={me} id={id === 'nuevo' ? null : id} campaignId={campaignId} ro={readOnly} />
  return <List api={api} ro={readOnly} />
}

/** Copia de lo guardado, con un nombre libre; abre la copia */
async function duplicate(api, run, id) {
  const r = await run(async () => {
    const [x, all] = await Promise.all([api.get(`cc/forms/${id}`), api.get('cc/forms')])
    let name = `${x.name.slice(0, 70)} (copia)`
    for (let i = 2; all.items.some((y) => y.name.toLowerCase() === name.toLowerCase()); i++) name = `${x.name.slice(0, 68)} (copia ${i})`
    return api.post('cc/forms', { name, form: x.form })
  }, 'Formulario duplicado. Ya estás en la copia')
  if (r) location.hash = `#/formularios/${r.id}`
}

function List({ api, ro }) {
  const { data, error, reload } = useLoad(() => api.get('cc/forms'))
  const [busy, run] = useAction()
  if (!data) return <Loading error={error} />
  const copy = (f) => duplicate(api, run, f.id)
  const del = (f) => confirm(`¿Eliminar «${f.name}»? Lo que ya se capturó con él se conserva.`) && run(() => api.del(`cc/forms/${f.id}`), 'Formulario eliminado').then(reload)
  return (
    <>
      <PageHead title="Formularios" sub="Lo que llena el asesor en cada llamada o chat. Arma uno y úsalo en todas las campañas que quieras.">
        {!ro && <a class="b b-primary" href="#/formularios/nuevo"><Icon name="plus" size={14} /> Nuevo formulario</a>}
      </PageHead>
      <div class="card">
        {!data.items.length ? (
          <div class="cc-dial-empty">
            <b>Crea tu primer formulario</b>
            <span class="small">Después lo eliges en cada campaña, en la pestaña «Formulario».</span>
          </div>
        ) : (
          <div class="tbl-wrap">
            <table class="tbl">
              <thead><tr><th>Formulario</th><th>Campos</th><th>Campañas que lo usan</th><th>Último cambio</th><th /></tr></thead>
              <tbody>
                {data.items.map((f) => (
                  <tr key={f.id}>
                    <td><a href={`#/formularios/${f.id}`}><b>{f.name}</b></a></td>
                    <td>{f.fields}</td>
                    <td class="small">{f.campaigns.length ? f.campaigns.map((c, i) => <span key={c.id}>{i > 0 && ', '}<a href={`#/campanas/${c.id}/formulario`}>{c.name}</a></span>) : <span class="muted">Ninguna</span>}</td>
                    <td class="small">{date(f.updated_at)}</td>
                    <td>
                      {!ro && (
                        <div class="cc-page-acts">
                          <button type="button" class="link" disabled={busy} onClick={() => copy(f)}>Duplicar</button>
                          {!f.campaigns.length && <button type="button" class="link link-danger" disabled={busy} onClick={() => del(f)}>Eliminar</button>}
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </>
  )
}

function Editor({ api, me, id, campaignId, ro }) {
  const [x, setX] = useState(id ? null : { name: '', form: [], campaigns: [] })
  const [err, setErr] = useState(null)
  const [dirty, setDirty] = useState(false)
  const [tab, setTab] = useState('campos')
  const [say, setSay] = useState(null) // campaña de la que se escribe «Qué decir»
  const [busy, run] = useAction()
  const load = () => api.get(`cc/forms/${id}`).then((r) => { setX(r); setDirty(false) }).catch((e) => setErr(e.message))
  useEffect(() => {
    if (id) load()
  }, [id])
  if (!x) return <Loading error={err} />
  const up = (patch) => {
    setX({ ...x, ...patch })
    setDirty(true)
  }
  const save = async () => {
    const body = { name: x.name, form: x.form, version: x.version }
    if (id) return (await run(() => api.put(`cc/forms/${id}`, body), x.campaigns.length > 1 ? `Guardado en ${x.campaigns.length} campañas` : 'Formulario guardado')) && load()
    const r = await run(() => api.post('cc/forms', body), 'Formulario creado')
    if (!r) return
    if (campaignId && (await run(() => api.put(`cc/campaigns/${campaignId}`, { form_id: r.id }), 'La campaña ya lo usa'))) location.hash = `#/campanas/${campaignId}/formulario`
    else location.hash = `#/formularios/${r.id}`
  }
  const problem = !x.name.trim() ? 'Ponle nombre al formulario.' : x.form.some((f) => !f.label.trim()) ? 'Hay un campo sin nombre.' : null
  const sayOf = say || x.campaigns[0]?.id
  return (
    <>
      <div class="crumbs" style="margin-bottom:10px"><a href="#/formularios">Formularios</a> / <span>{id ? x.name : 'Nuevo'}</span></div>
      <div class="cc-camp-head">
        <div><input class="cc-title-input cc-form-name" value={x.name} maxLength={80} disabled={ro} autoFocus={!id} placeholder="Nombre del formulario" aria-label="Nombre del formulario" onInput={(e) => up({ name: e.target.value })} /></div>
        {!ro && (
          <div class="cc-head-actions">
            {id && <button type="button" class="b b-outline" disabled={busy || dirty} title={dirty ? 'Guarda tus cambios antes de duplicar' : undefined} onClick={() => duplicate(api, run, id)}>Duplicar</button>}
            <button type="button" class="b b-primary" disabled={busy || !dirty || Boolean(problem)} title={problem || undefined} onClick={save}>{id ? 'Guardar cambios' : 'Crear formulario'}</button>
          </div>
        )}
      </div>
      {x.campaigns.length > 0 && <p class="small muted" style="margin:0 0 12px">{x.campaigns.length === 1 ? `Lo usa la campaña ${names(x.campaigns)}.` : `Lo usan ${x.campaigns.length} campañas: ${names(x.campaigns)}. Lo que guardes cambia en todas.`}</p>}
      {dirty && <div class="alert alert-warn small" style="margin-bottom:12px">{problem || 'Tienes cambios sin guardar.'}</div>}
      <div class="tabs" role="tablist">
        {[['campos', 'Campos'], ['vista', 'Vista previa'], ['decir', 'Qué decir']].map(([k, label]) => (
          <button key={k} type="button" role="tab" aria-selected={tab === k} class={`cc-ft-${k}` + (tab === k ? ' on' : '')} onClick={() => setTab(k)}>{label}</button>
        ))}
      </div>
      {tab === 'decir' ? (
        !x.campaigns.length ? (
          <div class="card cc-dial-empty"><b>Las sugerencias son de cada campaña</b><span class="small">{id ? 'Elige este formulario en una campaña y aquí podrás escribir qué dice el asesor.' : 'Crea el formulario y elígelo en una campaña para escribir qué dice el asesor.'}</span></div>
        ) : (
          <>
            {x.campaigns.length > 1 && (
              <div class="cc-say-pick" role="group" aria-label="Campaña">
                <span class="small muted">¿Para qué campaña?</span>
                {x.campaigns.map((c) => <button key={c.id} type="button" class={sayOf === c.id ? 'on' : ''} aria-pressed={sayOf === c.id} onClick={() => setSay(c.id)}>{c.name}</button>)}
              </div>
            )}
            <ScriptEditor key={sayOf} api={api} me={me} campaignId={sayOf} others={x.campaigns} ro={ro} />
          </>
        )
      ) : (
        <div class={`cc-split cc-split-${tab}`}>
          <div><FormBuilder api={api} form={x.form} set={(form) => up({ form })} ro={ro} /></div>
          <div class="cc-split-side"><FormPreview form={x.form} name={x.name} logo={logoSrc(api, x.campaigns.find((c) => c.logo)?.logo)} /></div>
        </div>
      )}
    </>
  )
}

/** Pestaña «Formulario» de la campaña */
export function FormTab({ api, c, formId, setFormId, forms, dirty, reload, ro }) {
  const { data: f } = useLoad(() => (formId ? api.get(`cc/forms/${formId}`) : Promise.resolve(null)), [formId])
  const [busy, run] = useAction()
  const leave = (hash) => (!dirty || confirm('Tienes cambios sin guardar en la campaña. ¿Salir sin guardarlos?')) && (location.hash = hash)
  const logo = async (v) => {
    if (await run(() => api.put(`cc/campaigns/${c.id}/logo`, { logo: v }), v ? 'Logo guardado' : 'Logo quitado')) reload()
  }
  return (
    <>
      <div class="card">
        <div class="cc-form-pick">
          <div>
            <Field label="Formulario que llena el asesor">
              <select value={formId || ''} disabled={ro} onChange={(e) => setFormId(e.target.value || null)}>
                <option value="">Sin formulario</option>
                {forms.map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
              </select>
            </Field>
            {!ro && (
              <div class="cc-page-acts" style="margin-top:12px">
                {formId && <button type="button" class="b b-outline b-sm" onClick={() => leave(`#/formularios/${formId}`)}>Editar formulario</button>}
                <button type="button" class="b b-outline b-sm" onClick={() => leave(`#/formularios/nuevo/${c.id}`)}><Icon name="plus" size={14} /> Crear uno nuevo</button>
              </div>
            )}
          </div>
          <div class="l" role="group" aria-label="Logo de la campaña">
            Logo de la campaña
            <LogoPicker wide src={logoSrc(api, c.logo)} name={c.name} removable={Boolean(c.own_logo)} disabled={ro || busy} onPick={logo} hint={c.own_logo ? 'Sale arriba del formulario.' : 'Sale arriba del formulario. Sin logo propio se usa el del proyecto o el del Contact Center.'} />
          </div>
        </div>
      </div>
      {formId && f?.id === formId && <FormPreview form={f.form} name={f.name} logo={logoSrc(api, c.logo)} />}
    </>
  )
}
