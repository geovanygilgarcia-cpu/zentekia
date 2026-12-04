/*
  Roles y acceso del Contact Center: verificación en dos pasos obligatoria, sesión única, alerta de descanso,
  roles personalizados (rol base + permisos), rol de cada persona y alta masiva de usuarios usuario@contactcenter.
*/
import { useState } from 'preact/hooks'
import { toast } from '../shared/toast.jsx'
import { Field, Loading, PageHead, useAction, useLoad } from '../portal/sections/common.jsx'
import { Modal, download, parseCsv } from './lib.jsx'

const ROLE = { owner: 'Dueño', editor: 'Administrador', supervisor: 'Supervisor', agent: 'Agente', backoffice: 'Backoffice' }

export default function Acceso({ api, me, readOnly }) {
  const { data, error, reload } = useLoad(() => api.get('cc/access'))
  const [role, setRole] = useState(null)
  const [bulk, setBulk] = useState(false)
  const [busy, run] = useAction()
  if (!data) return <Loading error={error} />
  const s = data.settings
  const setS = (patch) => run(() => api.put('cc/access/settings', { ...s, ...patch }), 'Ajustes guardados').then(reload)
  const assign = (u, v) => {
    const body = v.startsWith('r:') ? { cc_role_id: v.slice(2) } : { role: v, cc_role_id: null }
    return run(() => api.put(`cc/users/${u.id}/role`, body), 'Rol actualizado').then(reload)
  }
  return (
    <>
      <PageHead title="Roles y acceso" sub={`Usuarios @${data.domain} · ${data.seats.used} de ${data.seats.total} licencias en uso`} />
      <div class="cols">
        <div class="col-main">
          <div class="card">
            <div class="card-title" style="display:flex;justify-content:space-between;align-items:center">
              Personas
              {!readOnly && <button class="b b-primary b-sm" onClick={() => setBulk(true)}>Alta masiva</button>}
            </div>
            <div class="tbl-wrap">
              <table class="tbl">
                <thead><tr><th>Usuario</th><th>Rol</th><th>2 pasos</th><th>Último acceso</th></tr></thead>
                <tbody>
                  {data.users.map((u) => (
                    <tr key={u.id}>
                      <td><b>{u.name || u.email}</b><div class="small muted mono">{u.email}</div></td>
                      <td>
                        {u.role === 'owner' || u.id === me.user_id ? (
                          ROLE[u.role] || u.role
                        ) : (
                          <select class="cc-mini" value={u.cc_role_id ? `r:${u.cc_role_id}` : u.role} disabled={readOnly || busy} onChange={(e) => assign(u, e.target.value)} aria-label={`Rol de ${u.email}`}>
                            <optgroup label="Roles base">{data.base_roles.map((r) => <option key={r} value={r}>{ROLE[r]}</option>)}</optgroup>
                            {data.roles.length > 0 && <optgroup label="Roles personalizados">{data.roles.map((r) => <option key={r.id} value={`r:${r.id}`}>{r.name}</option>)}</optgroup>}
                          </select>
                        )}
                      </td>
                      <td class="small">{u.totp_enabled ? 'Activa' : s.mfa_required ? 'Pendiente' : '—'}</td>
                      <td class="small">{u.last_login_at ? new Date(u.last_login_at).toLocaleString('es-MX', { dateStyle: 'short', timeStyle: 'short' }) : 'Nunca'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <p class="small muted" style="margin-bottom:0">Contraseñas y bajas: <a href="#/equipo">Equipo y licencias</a>.</p>
          </div>
          <div class="card">
            <div class="card-title" style="display:flex;justify-content:space-between;align-items:center">
              Roles personalizados
              {!readOnly && <button class="b b-outline b-sm" onClick={() => setRole({ name: '', base_role: 'agent', perms: [...data.base_perms.agent] })}>Nuevo rol</button>}
            </div>
            <p class="small muted" style="margin-top:0">Parten de un rol base (que decide licencia y bandeja) y eligen exactamente qué módulos ve la persona. Dueño y administradores siempre tienen todo.</p>
            {data.roles.length === 0 ? <p class="small muted">Sin roles personalizados.</p> : (
              <ul class="ib-qlist">
                {data.roles.map((r) => (
                  <li key={r.id}>
                    <div><b>{r.name}</b> <span class="small muted">· base {ROLE[r.base_role]}</span><div class="small muted">{r.perms.map((p) => data.perms.find((x) => x.id === p)?.label).filter(Boolean).join(' · ')}</div></div>
                    {!readOnly && <div class="nowrap"><button class="link" onClick={() => setRole(r)}>Editar</button><button class="link link-danger" style="margin-left:10px" onClick={() => confirm(`¿Borrar el rol «${r.name}»? Quien lo tenga vuelve a su rol base.`) && run(() => api.del(`cc/roles/${r.id}`), 'Rol borrado').then(reload)}>Borrar</button></div>}
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
        <div class="col-side">
          <div class="card">
            <div class="card-title">Acceso</div>
            <label class="check cc-check"><input type="checkbox" checked={s.mfa_required} disabled={readOnly || busy} onChange={(e) => setS({ mfa_required: e.target.checked })} /><span><b>Verificación en dos pasos obligatoria</b><div class="small muted">Cada persona configura su app de códigos (Google Authenticator, Authy…) la próxima vez que entre.</div></span></label>
            <label class="check cc-check"><input type="checkbox" checked={s.single_session} disabled={readOnly || busy} onChange={(e) => setS({ single_session: e.target.checked })} /><span><b>Sesión única</b><div class="small muted">Al entrar en otro equipo o navegador se cierra la sesión anterior.</div></span></label>
            <Field label="Alerta cuando un descanso pase de (min)"><input type="number" min="1" max="240" value={s.break_alert_min} disabled={readOnly} onChange={(e) => setS({ break_alert_min: Number(e.target.value) })} /></Field>
            <p class="small muted" style="margin-bottom:0">Entrada única: <span class="mono">usuario@{data.domain}</span> en la página del Contact Center.</p>
          </div>
        </div>
      </div>
      {role && <RoleDialog api={api} data={data} role={role} onClose={() => setRole(null)} done={() => { setRole(null); reload() }} />}
      {bulk && <BulkDialog api={api} domain={data.domain} onClose={() => setBulk(false)} done={reload} />}
    </>
  )
}

function RoleDialog({ api, data, role, onClose, done }) {
  const [r, setR] = useState(role)
  const [busy, run] = useAction()
  const toggle = (p, on) => setR({ ...r, perms: on ? [...r.perms, p] : r.perms.filter((x) => x !== p) })
  const save = async (e) => {
    e.preventDefault()
    const body = { name: r.name, base_role: r.base_role, perms: r.perms }
    if (await run(() => (r.id ? api.put(`cc/roles/${r.id}`, body) : api.post('cc/roles', body)), 'Rol guardado')) done()
  }
  return (
    <Modal title={r.id ? 'Editar rol' : 'Nuevo rol'} onClose={onClose}>
      <form onSubmit={save}>
        <div class="cc-grid2">
          <Field label="Nombre"><input value={r.name} required maxLength={60} onInput={(e) => setR({ ...r, name: e.target.value })} placeholder="Analista de calidad" /></Field>
          <Field label="Rol base"><select value={r.base_role} onChange={(e) => setR({ ...r, base_role: e.target.value, perms: r.id ? r.perms : [...(data.base_perms[e.target.value] || [])] })}>{data.base_roles.map((b) => <option key={b} value={b}>{ROLE[b]}</option>)}</select></Field>
        </div>
        <span class="small muted">Permisos</span>
        <div class="cc-perms">
          {data.perms.map((p) => <label key={p.id} class="check small"><input type="checkbox" checked={r.perms.includes(p.id)} onChange={(e) => toggle(p.id, e.target.checked)} /> {p.label}</label>)}
        </div>
        <div class="cc-modal-foot">
          <button type="button" class="b" onClick={onClose}>Cancelar</button>
          <button class="b b-primary" disabled={busy || !r.name.trim()}>Guardar</button>
        </div>
      </form>
    </Modal>
  )
}

function BulkDialog({ api, domain, onClose, done }) {
  const [text, setText] = useState('usuario,nombre,rol\nasesor1,Ana López,agent\nasesor2,Luis Pérez,agent\nsupervisor1,Sofía Ruiz,supervisor')
  const [res, setRes] = useState(null)
  const [busy, run] = useAction()
  const rows = parseCsv(text).map((r) => ({ username: (r.usuario || r.username || '').toLowerCase(), name: r.nombre || r.name || undefined, role: { agente: 'agent', agent: 'agent', supervisor: 'supervisor', backoffice: 'backoffice' }[(r.rol || r.role || 'agent').toLowerCase()] || 'agent', password: r['contraseña'] || r.password || undefined }))
  const go = async () => {
    const r = await run(() => api.post('cc/users/bulk', { rows }))
    if (r) {
      setRes(r)
      done()
      if (r.created.length) toast(`${r.created.length} usuario(s) creados`)
    }
  }
  return (
    <Modal title="Alta masiva de usuarios" onClose={onClose} wide>
      {!res ? (
        <>
          <p class="small muted" style="margin-top:0">Pega un CSV con columnas <span class="mono">usuario, nombre, rol</span> (agent, supervisor o backoffice) y opcionalmente <span class="mono">contraseña</span>. Si no pones contraseña se genera una. Cada usuario entra como <span class="mono">usuario@{domain}</span>.</p>
          <Field label="CSV"><textarea rows="8" class="mono" value={text} onInput={(e) => setText(e.target.value)} /></Field>
          <p class="small">{rows.length} renglones</p>
          <div class="cc-modal-foot">
            <button type="button" class="b" onClick={onClose}>Cancelar</button>
            <button type="button" class="b b-primary" disabled={busy || !rows.length} onClick={go}>Crear usuarios</button>
          </div>
        </>
      ) : (
        <>
          {res.created.length > 0 && (
            <>
              <div class="alert alert-warn small">Guarda estas contraseñas ahora: no se vuelven a mostrar.</div>
              <table class="tbl" style="margin-top:10px">
                <thead><tr><th>Usuario</th><th>Contraseña</th><th>Rol</th></tr></thead>
                <tbody>{res.created.map((c) => <tr key={c.login}><td class="mono">{c.login}</td><td class="mono">{c.password}</td><td>{ROLE[c.role]}</td></tr>)}</tbody>
              </table>
              <button class="b b-outline b-sm" style="margin-top:10px" onClick={() => download(`usuarios-${domain}.csv`, ['usuario,contraseña,rol', ...res.created.map((c) => `${c.login},${c.password},${c.role}`)].join('\n'))}>Descargar CSV</button>
            </>
          )}
          {res.errors.length > 0 && (
            <>
              <p class="small" style="margin-top:14px"><b>No se crearon:</b></p>
              <ul class="small">{res.errors.map((e) => <li key={e.row}>Renglón {e.row} ({e.username || 'vacío'}): {e.error}</li>)}</ul>
            </>
          )}
          <div class="cc-modal-foot"><button class="b b-primary" onClick={onClose}>Listo</button></div>
        </>
      )}
    </Modal>
  )
}
