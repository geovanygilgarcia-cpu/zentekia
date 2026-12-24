import { useState } from 'preact/hooks'
import { date } from '../../shared/api.js'
import { toast } from '../../shared/toast.jsx'
import { Field, Loading, PageHead, useAction, useLoad } from './common.jsx'

const ROLE = { owner: 'Owner', editor: 'Editor', supervisor: 'Supervisor', agent: 'Agente (bandeja)', backoffice: 'Backoffice' }
const ROLE_OPTIONS = [
  ['editor', 'Editor'],
  ['owner', 'Owner'],
  ['supervisor', 'Supervisor'],
  ['agent', 'Agente (bandeja)'],
  ['backoffice', 'Backoffice (casos)'],
]

export default function Equipo({ api, readOnly }) {
  const { data, error, reload } = useLoad(() => api.get('team'))
  const [email, setEmail] = useState('')
  const [role, setRole] = useState('editor')
  const [link, setLink] = useState(null)
  const [nu, setNu] = useState({ username: '', name: '', password: '', role: 'agent' })
  const [created, setCreated] = useState(null)
  const [busy, run] = useAction()
  if (!data) return <Loading error={error} />
  // Solo los roles de los productos contratados; agentes y supervisores ocupan licencia del Contact Center
  const options = ROLE_OPTIONS.filter(([v]) => data.products?.cc || (v !== 'agent' && v !== 'supervisor' && v !== 'backoffice'))
  const seats = data.seats
  const dom = data.cc_domain
  const isCcLogin = (u) => dom && u.email.endsWith(`@${dom}`)
  const createUser = async (e) => {
    e.preventDefault()
    const r = await run(() => api.post('team/agents', nu), 'Usuario creado')
    if (r) {
      setCreated(r.login)
      setNu({ username: '', name: '', password: '', role: nu.role })
      reload()
    }
  }
  const resetPw = (u) => {
    const pw = prompt(`Contraseña nueva para ${u.email} (mínimo 10 caracteres, con letras y números):`)
    if (pw) run(() => api.post(`team/${u.id}/password`, { password: pw }), 'Contraseña cambiada. Se cerraron sus sesiones.')
  }
  const invite = async (e) => {
    e.preventDefault()
    const r = await run(() => api.post('team/invite', { email, role }))
    if (r) {
      setLink(r)
      setEmail('')
      reload()
    }
  }
  return (
    <>
      <PageHead title="Equipo" sub="Invita a tu equipo. Los editores administran la configuración; no ven API keys ni facturación. Supervisores y agentes atienden el Contact Center y cada uno ocupa una licencia." />
      {seats?.enabled && (
        <div class={'cc-seats' + (seats.used >= seats.total ? ' full' : '')}>
          <span>Licencias de agente humano</span>
          <b>{seats.used} de {seats.total}</b>
          <span class="small muted">{seats.used >= seats.total ? 'Ya usas todas: para sumar a alguien, pide más licencias a Zentekia o quita el acceso a otra persona.' : `Te quedan ${seats.total - seats.used}.`}</span>
        </div>
      )}
      <div class="cols">
        <div class="col-main">
          <div class="card">
            <div class="tbl-wrap">
              <table class="tbl">
                <thead><tr><th>Persona</th><th>Rol</th><th>Estado</th><th>Último acceso</th></tr></thead>
                <tbody>
                  {data.users.map((u) => (
                    <tr key={u.id}>
                      <td>
                        {u.name || u.email}{u.name && <div class="small muted">{u.email}</div>}
                        {u.id !== data.me && !readOnly && (
                          <div class="row small" style="gap:4px 12px;margin-top:4px">
                            {u.cc_id && (u.status === 'active' || isCcLogin(u)) && <button class="link" style="text-align:left" onClick={() => resetPw(u)}>Restablecer contraseña</button>}
                            {u.status !== 'active' && !isCcLogin(u) && <button class="link" onClick={() => run(() => api.post('team/invite', { email: u.email, role: u.role })).then((r) => r && setLink(r))}>Reenviar</button>}
                            <button class="link link-danger" onClick={() => confirm(`¿Quitar el acceso de ${u.email}?`) && run(() => api.del(`team/${u.id}`), 'Acceso quitado').then(reload)}>Quitar</button>
                          </div>
                        )}
                      </td>
                      <td>
                        {u.id === data.me || readOnly ? ROLE[u.role] : (
                          <select class="in" style="margin-top:0;padding:6px 8px;width:auto" value={u.role} onChange={(e) => run(() => api.put(`team/${u.id}`, { role: e.target.value }), 'Rol actualizado').then(reload)} aria-label={`Rol de ${u.email}`}>
                            {options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                          </select>
                        )}
                      </td>
                      <td><span class={'badge ' + (u.status === 'active' ? 'badge-ok' : 'badge-warn')}>{u.status === 'active' ? 'Activo' : 'Invitado'}</span>{u.totp_enabled ? <span class="badge" style="margin-left:4px">2FA</span> : null}</td>
                      <td class="small">{u.last_login_at ? date(u.last_login_at) : '—'}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
        {!readOnly && (
          <div class="col-side">
            {data.products?.cc && dom && (
              <form class="card" onSubmit={createUser} style="margin-bottom:16px">
                <div class="card-title">Crear usuario del Contact Center</div>
                <Field label="Usuario">
                  <div class="row" style="gap:6px;align-items:center;flex-wrap:nowrap">
                    <input value={nu.username} autocapitalize="none" spellcheck={false} placeholder="asesor1" style="min-width:0" onInput={(e) => setNu({ ...nu, username: e.target.value.toLowerCase().replace(/\s+/g, '') })} required />
                    <span class="mono small nowrap">@{dom}</span>
                  </div>
                </Field>
                <Field label="Nombre (opcional)"><input value={nu.name} onInput={(e) => setNu({ ...nu, name: e.target.value })} /></Field>
                <Field label="Contraseña inicial"><input type="text" autocomplete="off" value={nu.password} onInput={(e) => setNu({ ...nu, password: e.target.value })} required /></Field>
                <Field label="Rol">
                  <select value={nu.role} onChange={(e) => setNu({ ...nu, role: e.target.value })}>
                    <option value="agent">Asesor (bandeja)</option>
                    <option value="supervisor">Supervisor</option>
                    <option value="backoffice">Backoffice (casos derivados)</option>
                    <option value="editor">Administrador (no ocupa licencia)</option>
                  </select>
                </Field>
                <p class="small muted" style="margin:8px 0 0">Entra al Contact Center con <b>{(nu.username || 'usuario') + '@' + dom}</b> y esta contraseña. No necesita correo; si la olvida, cámbiala desde la tabla.</p>
                <button class="b b-primary" style="margin-top:16px" disabled={busy}>Crear usuario</button>
                {created && <div class="info" style="margin-top:14px">Listo: <b class="mono">{created}</b> ya puede entrar.</div>}
              </form>
            )}
            {data.products?.cc && !dom && (
              <div class="info" style="margin-bottom:16px">Los usuarios de cada Contact Center (<b>asesor1@nombre</b>) se crean dentro del Contact Center, en «Equipo y licencias».</div>
            )}
            <form class="card" onSubmit={invite}>
              <div class="card-title">{dom ? 'Invitar por correo' : 'Invitar'}</div>
              <Field label="Correo"><input type="email" value={email} onInput={(e) => setEmail(e.target.value)} required /></Field>
              <Field label="Rol">
                <select value={role} onChange={(e) => setRole(e.target.value)}>
                  {options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                </select>
              </Field>
              <p class="small muted" style="margin:8px 0 0">Supervisores y agentes solo entran a la Bandeja: atienden las conversaciones que la IA pasa a tu equipo. El supervisor ve todas y reasigna.</p>
              <button class="b b-primary" style="margin-top:16px" disabled={busy}>Crear invitación</button>
              {link && (
                <div class="info" style="margin-top:14px">
                  {link.emailed ? 'Le enviamos un correo. ' : 'Comparte esta liga (vence en 7 días): '}
                  <div class="mono" style="word-break:break-all;margin-top:6px;user-select:all">{link.link}</div>
                  <button type="button" class="link" style="margin-top:6px;color:inherit" onClick={() => navigator.clipboard?.writeText(link.link).then(() => toast('Liga copiada'))}>Copiar liga</button>
                </div>
              )}
            </form>
          </div>
        )}
      </div>
    </>
  )
}
