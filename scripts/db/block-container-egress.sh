#!/usr/bin/env bash
# =============================================================================
# scripts/db/block-container-egress.sh (SEC-70, ADR-279)
#
# CI: corta la salida a internet de los contenedores Docker ANTES de
# `supabase start`. Varias migraciones viejas (inmutables) programan jobs
# pg_cron con la URL de las Edge de PRODUCCIÓN fija; desde que se aplica la
# primera hasta 20270205120000_ops61 (~1 min de `supabase start`) el pg_cron de
# la base de CI le pegaba a prod vía pg_net. Con esta regla esos pedidos mueren
# en el runner (conexión rechazada) y nunca salen.
#
# Cómo: una regla en la cadena DOCKER-USER (la que Docker reserva para el
# usuario y consulta antes que las suyas en FORWARD) rechaza toda conexión
# NUEVA que entra desde un bridge de Docker (docker0 o br-<id>, la red
# supabase_network_<project_id> del CLI) y sale por una interfaz que no es un
# bridge (o sea, a internet). Sigue funcionando:
#   * contenedor ↔ contenedor (Kong → Auth/REST, pg_net → Kong local),
#   * host ↔ contenedor por los puertos publicados (127.0.0.1:54321/54322:
#     docker-proxy / DNAT van por OUTPUT/INPUT, no por FORWARD),
#   * las respuestas de conexiones ya establecidas,
#   * el pull de imágenes (lo hace dockerd en el host, no un contenedor),
#   * el DNS embebido de Docker (lo resuelve dockerd desde el host).
# No depende del DNS ni de las IP de prod (Cloudflare, cambian).
#
# Sólo para runners Linux efímeros de GitHub Actions (necesita sudo + iptables).
# No se usa en dev local (Docker Desktop no expone el firewall de la VM): ahí
# sigue la ventana, ver ADR-279. Idempotente.
#
# La verificación (que pg_net de la base NO llega a internet) la hace
# `node scripts/db/unschedule-prod-crons.mjs --assert-egress-blocked`.
# =============================================================================
set -euo pipefail

if [ "$(uname -s)" != "Linux" ]; then
  echo "[sec70] sólo para runners Linux de CI" >&2
  exit 1
fi

SUDO=""
if [ "$(id -u)" -ne 0 ]; then SUDO="sudo"; fi

add_rule() {
  local ipt="$1"
  shift
  if $SUDO "$ipt" -C DOCKER-USER "$@" 2>/dev/null; then return 0; fi
  $SUDO "$ipt" -I DOCKER-USER 1 "$@"
}

block() {
  local ipt="$1"
  # docker0 (red por defecto) y br-+ (redes de usuario, la del CLI incluida).
  add_rule "$ipt" -i br-+ ! -o br-+ -m conntrack --ctstate NEW -m comment --comment sec70-no-egress -j REJECT
  add_rule "$ipt" -i docker0 ! -o docker0 -m conntrack --ctstate NEW -m comment --comment sec70-no-egress -j REJECT
}

if ! $SUDO iptables -n -L DOCKER-USER >/dev/null 2>&1; then
  echo "[sec70] no existe la cadena DOCKER-USER (¿Docker no está corriendo o usa otro firewall?)" >&2
  exit 1
fi
block iptables

# IPv6: las redes del CLI no tienen IPv6, pero si Docker lo habilita la regla
# también aplica. Sin ip6tables o sin la cadena, no hay egress IPv6 de Docker.
if command -v ip6tables >/dev/null 2>&1 && $SUDO ip6tables -n -L DOCKER-USER >/dev/null 2>&1; then
  block ip6tables
fi

echo "[sec70] egress de contenedores bloqueado:"
$SUDO iptables -n -v -L DOCKER-USER --line-numbers
