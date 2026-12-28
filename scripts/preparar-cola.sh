#!/usr/bin/env bash
# Deja lista la cola de los envíos masivos de WhatsApp antes de publicar (lo usan deploy-dev.yml y deploy.yml).
#   bash scripts/preparar-cola.sh <dev|prod> <wrangler.toml>
# Si no se puede (token sin permiso), quita la cola del archivo para que el Worker se publique igual: los envíos avanzan
# con el cron, más lento.
set -euo pipefail
amb=$1
cfg=$2
ini="# >>> cola-envios $amb"
fin="# <<< cola-envios $amb"
cola=$(sed -n "/^$ini\$/,/^$fin\$/s/^queue = \"\(.*\)\"/\1/p" "$cfg" | head -1)
[ -n "$cola" ] || { echo "::error::No encontré el bloque «$ini» en $cfg"; exit 1; }

for intento in 1 2 3; do
  if npx wrangler queues info "$cola" >/dev/null 2>&1; then
    echo "Cola $cola ya existe"
    exit 0
  fi
  if salida=$(npx wrangler queues create "$cola" 2>&1); then
    echo "Cola $cola creada"
    exit 0
  fi
  sleep $((intento * 3))
done
echo "$salida"
echo "::warning::Sin la cola $cola: los envíos masivos de WhatsApp salen más lento. Dale al token de Cloudflare el permiso «Queues: Edit» y vuelve a publicar."
sed -i "/^$ini\$/,/^$fin\$/d" "$cfg"
