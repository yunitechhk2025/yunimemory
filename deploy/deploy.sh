#!/usr/bin/env bash
# Usage (on the server, from anywhere): sudo bash deploy/deploy.sh
#
# Uses the host nginx (already on :80) as the public edge for $DOMAIN.
# Does not stop host nginx or other vhosts. Certbot uses webroot, never
# binds port 80.
set -euo pipefail

DEPLOY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(dirname "$DEPLOY_DIR")"
ENV_FILE="$DEPLOY_DIR/.env.prod"
HOST_TMPL_DIR="$DEPLOY_DIR/nginx/host"
ACME_ROOT="/var/www/certbot"
cd "$REPO_DIR"

if [[ ! -f "$ENV_FILE" ]]; then
  cp "$DEPLOY_DIR/.env.prod.example" "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  echo "Created $ENV_FILE - fill it in, then run this script again." >&2
  exit 1
fi

if ! grep -q '^POSTGRES_PASSWORD=.\+' "$ENV_FILE"; then
  pw="$(openssl rand -hex 24)"
  sed -i "s/^POSTGRES_PASSWORD=.*/POSTGRES_PASSWORD=$pw/" "$ENV_FILE"
fi

# Values from the caller's environment win over the file (compose behaves the same way).
env_domain="${DOMAIN:-}" env_email="${LETSENCRYPT_EMAIL:-}" env_mtls="${MTLS:-}"
set -a
# shellcheck disable=SC1090
source "$ENV_FILE"
set +a
export DOMAIN="${env_domain:-${DOMAIN:-}}"
export LETSENCRYPT_EMAIL="${env_email:-${LETSENCRYPT_EMAIL:-}}"
export MTLS="${env_mtls:-${MTLS:-off}}"
: "${DOMAIN:?DOMAIN is not set}" "${LETSENCRYPT_EMAIL:?LETSENCRYPT_EMAIL is not set}"

APP_HOST_PORT="${APP_HOST_PORT:-3920}"
APP_UPSTREAM="127.0.0.1:${APP_HOST_PORT}"
export APP_HOST_PORT

if [[ "$MTLS" == "on" ]]; then
  echo "MTLS=on is not supported on the host-nginx path yet; set MTLS=off in deploy/.env.prod." >&2
  exit 1
fi

if ! command -v docker >/dev/null 2>&1; then
  curl -fsSL https://get.docker.com | sh
  systemctl enable --now docker
fi

if ! command -v nginx >/dev/null 2>&1; then
  echo "Host nginx is required (port 80 is owned by the existing edge). Install nginx and re-run." >&2
  exit 1
fi

if ! command -v certbot >/dev/null 2>&1; then
  if command -v apt-get >/dev/null 2>&1; then
    apt-get update -y
    DEBIAN_FRONTEND=noninteractive apt-get install -y certbot
  else
    echo "certbot is required for TLS. Install certbot and re-run." >&2
    exit 1
  fi
fi

compose() {
  docker compose -f "$DEPLOY_DIR/docker-compose.prod.yml" --env-file "$ENV_FILE" "$@"
}

render_host_site() {
  local template="$1" dest="$2"
  sed -e "s/__DOMAIN__/${DOMAIN}/g" -e "s/__APP_UPSTREAM__/${APP_UPSTREAM}/g" "$template" >"$dest"
}

install_host_site() {
  local template="$1"
  local rendered
  rendered="$(mktemp)"
  render_host_site "$template" "$rendered"

  mkdir -p "$ACME_ROOT"
  if [[ -d /etc/nginx/sites-available && -d /etc/nginx/sites-enabled ]]; then
    local available="/etc/nginx/sites-available/yunimemory-${DOMAIN}.conf"
    local enabled="/etc/nginx/sites-enabled/yunimemory-${DOMAIN}.conf"
    cp "$rendered" "$available"
    ln -sfn "$available" "$enabled"
  elif [[ -d /etc/nginx/conf.d ]]; then
    cp "$rendered" "/etc/nginx/conf.d/yunimemory-${DOMAIN}.conf"
  else
    rm -f "$rendered"
    echo "Could not find /etc/nginx/sites-available or /etc/nginx/conf.d" >&2
    exit 1
  fi
  rm -f "$rendered"

  if ! nginx -t; then
    echo "Host nginx config test failed after installing yunimemory site." >&2
    nginx -t 2>&1 || true
    exit 1
  fi
  # Reload only — never stop host nginx or other sites.
  if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet nginx; then
    systemctl reload nginx
  else
    nginx -s reload
  fi
}

# App + db only; no container binds :80/:443.
compose up -d --build --remove-orphans db app
compose ps

CERT_LIVE="/etc/letsencrypt/live/${DOMAIN}/fullchain.pem"
if [[ ! -f "$CERT_LIVE" ]]; then
  install_host_site "$HOST_TMPL_DIR/yunimemory.http-only.conf.template"
  certbot certonly --webroot -w "$ACME_ROOT" \
    --non-interactive --agree-tos --no-eff-email \
    -m "$LETSENCRYPT_EMAIL" -d "$DOMAIN"
fi

install_host_site "$HOST_TMPL_DIR/yunimemory.conf.template"

echo "Health: curl -fsS https://${DOMAIN}/health"
curl -fsS --retry 5 --retry-delay 2 "http://127.0.0.1:${APP_HOST_PORT}/health"
echo
