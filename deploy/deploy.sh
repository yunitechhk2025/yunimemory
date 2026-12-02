#!/usr/bin/env bash
# Usage (on the server, from anywhere): sudo bash deploy/deploy.sh
set -euo pipefail

DEPLOY_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(dirname "$DEPLOY_DIR")"
ENV_FILE="$DEPLOY_DIR/.env.prod"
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
export MTLS="${env_mtls:-${MTLS:-on}}"
: "${DOMAIN:?DOMAIN is not set}" "${LETSENCRYPT_EMAIL:?LETSENCRYPT_EMAIL is not set}"

if [[ "$MTLS" == "on" && ! -f "$DEPLOY_DIR/nginx/certs/meta-outbound-api-ca-2025-12.pem" ]]; then
  echo "MTLS=on but deploy/nginx/certs/meta-outbound-api-ca-2025-12.pem is missing (see deploy/nginx/certs/README.md)." >&2
  exit 1
fi

if ! command -v docker >/dev/null 2>&1; then
  curl -fsSL https://get.docker.com | sh
  systemctl enable --now docker
fi

compose() {
  docker compose -f "$DEPLOY_DIR/docker-compose.prod.yml" --env-file "$ENV_FILE" --profile tls "$@"
}

LE_DIR="$DEPLOY_DIR/letsencrypt"
mkdir -p "$LE_DIR"
if [[ ! -f "$LE_DIR/live/$DOMAIN/fullchain.pem" ]]; then
  # nginx cannot start without a certificate, so the first one is issued in standalone mode on port 80.
  compose stop nginx 2>/dev/null || true
  docker run --rm -p 80:80 -v "$LE_DIR:/etc/letsencrypt" certbot/certbot:latest \
    certonly --standalone --non-interactive --agree-tos \
    -m "$LETSENCRYPT_EMAIL" -d "$DOMAIN"
fi

compose up -d --build --remove-orphans
compose ps
echo "Health: curl https://$DOMAIN/health"
