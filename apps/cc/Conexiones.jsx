/*
  Conexiones a las API del cliente (v25) · #/ivr/conexiones
  El administrador da de alta su sistema (dirección y llave) y lo usa en el paso «Consultar API» del IVR. La llave se
  guarda cifrada y no vuelve a salir: aquí solo se sabe si ya tiene una.
*/
import { useState } from 'preact/hooks'
import { date } from '../shared/api.js'
import { Field, Loading, PageHead, useAction, useLoad } from '../portal/sections/common.jsx'
import { Icon } from '../portal/sections/icons.jsx'
import { Modal } from './lib.jsx'

/** Cómo entra a la API: etiqueta, nombre del dato que la acompaña y nombre de la llave */
const AUTH = {
  none: { label: 'Sin llave' },
  bearer: { label: 'Token (Authorization: Bearer)', secret: 'Token' },
  header: { label: 'Llave en un encabezado', name: 'Nombre del encabezado', ph: 'X-Api-Key', secret: 'Llave' },
  query: { label: 'Llave en la dirección (?api_key=…)', name: 'Nombre del parámetro', ph: 'api_key', secret: 'Llave' },
  basic: { label: 'Usuario y contraseña', name: 'Usuario', secret: 'Contraseña' },
  oauth2: { label: 'OAuth 2.0 (client credentials)', name: 'client_id', secret: 'client_secret' },
}

export default function Conexiones({ api, readOnly }) {
  const { data, error, reload } = useLoad(() => api.get('cc/api-conns'))
  const [edit, setEdit] = useState(null)
  const [test, setTest] = useState(null)
  const [busy, run] = useAction()
  if (!data) return <Loading error={error} />
  const manage = data.can_manage && !readOnly
  const remove = async (c) => {
    if (!confirm(`¿Borrar la conexión «${c.name}»?`)) return
    if (await run(() => api.del(`cc/api-conns/${c.id}`), 'Conexión borrada')) reload()
  }
  return (
    <>
      <div class="crumbs" style="margin-bottom:10px"><a href="#/ivr">IVR</a> / <span>Conexiones</span></div>
      <PageHead title="Conexiones a tu API" sub="Conecta tu sistema para que el IVR consulte saldos, pedidos, citas o lo que necesites, sin programar.">
        {manage && <div class="cc-page-acts"><button type="button" class="b b-primary" onClick={() => setEdit({})}><Icon name="plus" size={14} /> Nueva conexión</button></div>}
      </PageHead>
      <div class="card">
        {data.items.length === 0 ? (
          <p class="small muted" style="margin:0">{manage ? 'Todavía no hay conexiones. Agrega la primera con la dirección de tu API y su llave.' : 'Todavía no hay conexiones. Las da de alta un administrador.'}</p>
        ) : (
          <table class="tbl">
            <thead><tr><th>Conexión</th><th>Dirección</th><th>Llave</th><th>La usa</th><th /></tr></thead>
            <tbody>
              {data.items.map((c) => (
                <tr key={c.id}>
                  <td><b>{c.name}</b><div class="small muted">{date(c.updated_at)}</div></td>
                  <td class="mono cc-url">{c.base_url}</td>
                  <td>{c.has_secret ? '••••••••' : 'Sin llave'}<div class="small muted">{AUTH[c.auth_type].label}</div></td>
                  <td>{c.ivrs.length ? c.ivrs.map((i, k) => <span key={i.id}>{k ? ', ' : ''}<a href={`#/ivr/${i.id}`}>{i.name}</a></span>) : <span class="muted">Ningún IVR</span>}</td>
                  <td>
                    {!readOnly && (
                      <div class="cc-row-acts">
                        <button type="button" class="b b-outline b-sm" onClick={() => setTest(c)}>Probar</button>
                        {manage && <button type="button" class="b b-outline b-sm" onClick={() => setEdit(c)}>Editar</button>}
                        {manage && !c.ivrs.length && <button type="button" class="link link-danger small" disabled={busy} onClick={() => remove(c)}>Borrar</button>}
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
      <div class="card">
        <div class="card-title">Qué necesita tu API</div>
        <ul class="small muted cc-trunk-how">
          <li>Una dirección pública con https (no localhost ni una IP).</li>
          <li>Responder en JSON en menos de 7 segundos. Si tarda más, la llamada sigue por la salida «no responde».</li>
          <li>Usa una llave que solo pueda consultar lo que el IVR necesita.</li>
        </ul>
      </div>
      {edit && <ConnForm api={api} c={edit} onClose={() => setEdit(null)} onSaved={() => { setEdit(null); reload() }} />}
      {test && <ConnTest api={api} c={test} onClose={() => setTest(null)} />}
    </>
  )
}

function ConnForm({ api, c, onClose, onSaved }) {
  const [f, setF] = useState({ name: c.name ?? '', base_url: c.base_url ?? '', auth_type: c.auth_type ?? 'bearer', auth_name: c.auth_name ?? '', secret: '', headers: c.headers ?? [], token_url: c.token_url ?? '', scope: c.scope ?? '' })
  const [busy, run] = useAction()
  const up = (patch) => setF({ ...f, ...patch })
  const a = AUTH[f.auth_type]
  const save = async (e) => {
    e.preventDefault()
    const body = { ...f, headers: f.headers.filter((h) => h.name.trim()) }
    if (await run(() => (c.id ? api.put(`cc/api-conns/${c.id}`, body) : api.post('cc/api-conns', body)), 'Conexión guardada')) onSaved()
  }
  const keeps = c.id && c.has_secret && f.auth_type === c.auth_type
  const setH = (i, patch) => up({ headers: f.headers.map((h, k) => (k === i ? { ...h, ...patch } : h)) })
  return (
    <Modal title={c.id ? 'Editar conexión' : 'Nueva conexión'} onClose={onClose}>
      <form onSubmit={save} autocomplete="off">
        <Field label="Nombre"><input value={f.name} maxLength={60} required autoFocus placeholder="p. ej. Sistema de cobranza" onInput={(e) => up({ name: e.target.value })} /></Field>
        <Field label="Dirección de la API" hint="La parte que no cambia. La ruta de cada consulta se escribe en el IVR."><input type="url" value={f.base_url} maxLength={500} required placeholder="https://api.tuempresa.com/v1" onInput={(e) => up({ base_url: e.target.value.trim() })} /></Field>
        <Field label="Cómo se entra"><select value={f.auth_type} onChange={(e) => up({ auth_type: e.target.value })}>{Object.entries(AUTH).map(([k, v]) => <option key={k} value={k}>{v.label}</option>)}</select></Field>
        {f.auth_type === 'oauth2' && <Field label="Dirección para pedir el token"><input type="url" value={f.token_url} required placeholder="https://login.tuempresa.com/oauth/token" onInput={(e) => up({ token_url: e.target.value.trim() })} /></Field>}
        {a.name && <Field label={a.name}><input value={f.auth_name} maxLength={200} required placeholder={a.ph} autocomplete="off" onInput={(e) => up({ auth_name: e.target.value })} /></Field>}
        {a.secret && <Field label={a.secret} hint={keeps ? 'Ya hay una guardada. Déjalo vacío para conservarla.' : 'Se guarda cifrada y no se vuelve a mostrar.'}><input type="password" value={f.secret} maxLength={4000} required={!keeps} autocomplete="new-password" onInput={(e) => up({ secret: e.target.value })} /></Field>}
        {f.auth_type === 'oauth2' && <Field label="Permisos (scope), si los pide"><input value={f.scope} maxLength={500} onInput={(e) => up({ scope: e.target.value })} /></Field>}
        <details class="cc-conn-more" open={f.headers.length > 0}>
          <summary class="small">Encabezados adicionales</summary>
          <p class="small muted">No pongas aquí llaves ni contraseñas: estos sí se muestran.</p>
          {f.headers.map((h, i) => (
            <div key={i} class="cc-conn-h">
              <input value={h.name} maxLength={60} placeholder="Encabezado" aria-label="Encabezado" onInput={(e) => setH(i, { name: e.target.value })} />
              <input value={h.value} maxLength={500} placeholder="Valor" aria-label="Valor" onInput={(e) => setH(i, { value: e.target.value })} />
              <button type="button" class="icon-x" aria-label="Quitar" onClick={() => up({ headers: f.headers.filter((_, k) => k !== i) })}>✕</button>
            </div>
          ))}
          {f.headers.length < 10 && <button type="button" class="link small" onClick={() => up({ headers: [...f.headers, { name: '', value: '' }] })}>Agregar encabezado</button>}
        </details>
        <div class="cc-modal-foot">
          <button type="button" class="b b-outline" onClick={onClose}>Cancelar</button>
          <button class="b b-primary" disabled={busy}>Guardar conexión</button>
        </div>
      </form>
    </Modal>
  )
}

/** Prueba rápida de la dirección y la llave, sin armar el IVR */
function ConnTest({ api, c, onClose }) {
  const [path, setPath] = useState('')
  const [res, setRes] = useState(null)
  const [busy, run] = useAction()
  const go = async (e) => {
    e.preventDefault()
    setRes(null)
    setRes(await run(() => api.post(`cc/api-conns/${c.id}/test`, { path })))
  }
  return (
    <Modal title={`Probar «${c.name}»`} onClose={onClose} wide>
      <form onSubmit={go}>
        <Field label="Ruta" hint={`Se le suma a ${c.base_url}`}><input class="mono" value={path} maxLength={500} autoFocus placeholder="/clientes/1001" onInput={(e) => setPath(e.target.value)} /></Field>
        <button class="b b-primary b-sm" disabled={busy}><Icon name="play" size={13} /> {busy ? 'Consultando…' : 'Probar'}</button>
      </form>
      {res && (
        <div role="status">
          <p class={'small ' + (res.ok ? 'cc-ok' : 'cc-bad')}>{res.ok ? `Respondió bien (${res.ms} ms).` : res.error}</p>
          {res.text && <pre class="cc-probe-raw">{res.text}</pre>}
        </div>
      )}
    </Modal>
  )
}
