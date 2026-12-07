#!/usr/bin/env bash
# ADR-009: utilidad para cargar/actualizar de forma segura el token de Meta
# Ads (System User) en Fenix, sin que el token pase nunca por un chat de IA
# ni quede en el historial de la shell (usa `read -s`).
#
# Uso: ejecutar este script TU MISMO en tu propia terminal (no a traves de un
# asistente). Te pedira: URL de la API, credenciales de un usuario con rol
# SUPPORT o ADMIN, el Ad Account ID de Meta y el token de System User.
#
# Requisitos: curl y python3 (para parsear JSON) disponibles en el sistema.

set -euo pipefail

read -rp "URL base de la API de Fenix [http://localhost:3000]: " API_URL
API_URL="${API_URL:-http://localhost:3000}"
API_URL="${API_URL%/}"

read -rp "Email del usuario (rol SUPPORT o ADMIN) para autenticarte: " FENIX_EMAIL
read -rsp "Password: " FENIX_PASSWORD
echo

echo "Autenticando..."
LOGIN_RESPONSE=$(curl -sS -X POST "$API_URL/auth/login" \
  -H "Content-Type: application/json" \
  -d "$(python3 -c 'import json,sys; print(json.dumps({"email": sys.argv[1], "password": sys.argv[2]}))' "$FENIX_EMAIL" "$FENIX_PASSWORD")")

ACCESS_TOKEN=$(echo "$LOGIN_RESPONSE" | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d.get("accessToken",""))' 2>/dev/null || true)

if [ -z "$ACCESS_TOKEN" ]; then
  echo "No se pudo autenticar. Respuesta del servidor:"
  echo "$LOGIN_RESPONSE"
  exit 1
fi
echo "Autenticado correctamente."

read -rp "Meta Ad Account ID [744355266312147]: " META_AD_ACCOUNT_ID
META_AD_ACCOUNT_ID="${META_AD_ACCOUNT_ID:-744355266312147}"

read -rsp "Token de System User de Meta (no se mostrara en pantalla): " META_ACCESS_TOKEN
echo

read -rp "Activar sincronizacion automatica diaria ahora? [s/N]: " ENABLE_SYNC
if [[ "$ENABLE_SYNC" =~ ^[sS]$ ]]; then
  SYNC_BOOL=true
else
  SYNC_BOOL=false
fi

BODY=$(python3 -c '
import json, sys
print(json.dumps({
    "adAccountId": sys.argv[1],
    "accessToken": sys.argv[2],
    "syncEnabled": sys.argv[3] == "true",
}))
' "$META_AD_ACCOUNT_ID" "$META_ACCESS_TOKEN" "$SYNC_BOOL")

echo "Guardando configuracion en Fenix (el token se cifra en el servidor antes de guardarse)..."
UPDATE_RESPONSE=$(curl -sS -X PATCH "$API_URL/acquisition/meta/settings" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $ACCESS_TOKEN" \
  -d "$BODY")

echo "Respuesta del servidor:"
echo "$UPDATE_RESPONSE" | python3 -m json.tool 2>/dev/null || echo "$UPDATE_RESPONSE"

unset META_ACCESS_TOKEN FENIX_PASSWORD BODY
echo "Listo. El token nunca se muestra de nuevo (Fenix solo guarda un 'hint')."
