/* Marca: nombre y logo del Contact Center, como los ve todo el equipo en el menú (cc/brand) */
import { useRef, useState } from 'preact/hooks'
import { toast } from '../shared/toast.jsx'
import { Field, PageHead, fileToDataUrl, useAction } from '../portal/sections/common.jsx'

/** Logo del Contact Center, o la inicial de su nombre */
export function BrandMark({ src, name, size = 38 }) {
  const [broken, setBroken] = useState(null)
  const box = `width:${size}px;height:${size}px`
  return src && broken !== src ? (
    <span class="cc-logo has-img" style={box}><img src={src} alt="" onError={() => setBroken(src)} /></span>
  ) : (
    <span class="cc-logo" style={box} aria-hidden="true">{name.trim().charAt(0).toUpperCase()}</span>
  )
}

const MAX_SIDE = 320
/** Cualquier imagen → PNG de hasta 320 px, sin deformarla */
async function shrink(file) {
  const img = new Image()
  img.src = await fileToDataUrl(file)
  await img.decode()
  const w = img.naturalWidth || MAX_SIDE
  const h = img.naturalHeight || MAX_SIDE
  const paint = (side, type) => {
    const k = Math.min(1, side / Math.max(w, h))
    const c = document.createElement('canvas')
    c.width = Math.max(1, Math.round(w * k))
    c.height = Math.max(1, Math.round(h * k))
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height)
    return c.toDataURL(type, 0.9)
  }
  const png = paint(MAX_SIDE, 'image/png')
  // Una foto en PNG puede pesar de más: en ese caso, WEBP
  return png.length < 200_000 ? png : paint(MAX_SIDE, 'image/webp')
}

export default function Marca({ api, brand, onSaved, readOnly }) {
  const [name, setName] = useState(brand.name)
  const [logo, setLogo] = useState(undefined) // undefined = sin cambios · null = quitar
  const [busy, run] = useAction()
  const input = useRef(null)
  const src = logo === undefined ? brand.logo : logo
  const dirty = logo !== undefined || name.trim() !== brand.name
  const pick = async (e) => {
    const f = e.target.files[0]
    e.target.value = ''
    if (!f) return
    try {
      setLogo(await shrink(f))
    } catch {
      toast('No pude leer esa imagen. Prueba con un PNG o JPG.', true)
    }
  }
  const save = async (e) => {
    e.preventDefault()
    const r = await run(() => api.put('cc/brand', { name: name.trim() === brand.name ? undefined : name.trim(), logo }), 'Marca guardada')
    if (r) onSaved()
  }
  return (
    <>
      <PageHead title="Marca" sub="El nombre y el logo que ve tu equipo en el menú." />
      <form class="card" style="max-width:640px" onSubmit={save}>
        <div class="cc-brand-edit">
          <BrandMark src={src} name={name || brand.name} size={72} />
          <div>
            <div class="cc-page-acts">
              <button type="button" class="b b-outline b-sm" disabled={readOnly || busy} onClick={() => input.current.click()}>{src ? 'Cambiar logo' : 'Subir logo'}</button>
              {src && !readOnly && <button type="button" class="link link-danger" onClick={() => setLogo(brand.logo ? null : undefined)}>Quitar</button>}
            </div>
            <span class="small muted">PNG, JPG, WEBP o SVG. Se ve mejor si es cuadrado.</span>
            <input ref={input} type="file" accept="image/png,image/jpeg,image/webp,image/svg+xml" hidden aria-label="Logo" onChange={pick} />
          </div>
        </div>
        <Field label="Nombre" hint="No cambia los usuarios con los que entra tu equipo."><input value={name} maxLength={60} required disabled={readOnly} onInput={(e) => setName(e.target.value)} /></Field>
        {!readOnly && <button class="b b-primary" style="margin-top:14px" disabled={busy || !dirty || !name.trim()}>Guardar</button>}
      </form>
    </>
  )
}
