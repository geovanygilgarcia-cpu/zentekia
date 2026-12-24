#!/usr/bin/env bash
# Deja listo el bucket R2 de grabaciones antes de publicar (lo usan deploy-dev.yml y deploy.yml).
#   bash scripts/preparar-r2.sh <dev|prod> <wrangler.toml>
# Si no se puede (R2 sin activar o token sin permiso), quita el binding del archivo para que el Worker se publique igual:
# las grabaciones se quedan en Twilio y se escuchan desde ahí.
set -euo pipefail
amb=$1
cfg=$2
ini="# >>> r2-grabaciones $amb"
fin="# <<< r2-grabaciones $amb"
bucket=$(sed -n "/^$ini\$/,/^$fin\$/s/^bucket_name = \"\(.*\)\"/\1/p" "$cfg")
[ -n "$bucket" ] || { echo "::error::No encontré el bloque «$ini» en $cfg"; exit 1; }

for intento in 1 2 3; do
  if npx wrangler r2 bucket info "$bucket" >/dev/null 2>&1; then
    echo "R2 $bucket ya existe"
    exit 0
  fi
  if salida=$(npx wrangler r2 bucket create "$bucket" 2>&1); then
    echo "R2 $bucket creado"
    exit 0
  fi
  sleep $((intento * 3))
done
echo "$salida"
echo "::warning::Sin R2 ($bucket): las grabaciones se quedan en Twilio. Activa R2 en Cloudflare y dale al token el permiso «Workers R2 Storage: Edit». Ver TELEFONIA.md."
sed -i "/^$ini\$/,/^$fin\$/d" "$cfg"
