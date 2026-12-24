#!/usr/bin/env bash
# Usage (on the server, from anywhere): sudo bash deploy/deploy.sh
#
# Uses the host nginx (already on :80) as the public edge for $DOMAIN.
# Does not stop host nginx or other services. Certbot uses webroot, never
# binds port 80. If $DOMAIN already has a Certbot-managed vhost (e.g. the
# previous Telegram CS Agent site), that vhost is retargeted to the app
# instead of installing a duplicate server_name.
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

reload_nginx() {
  if ! nginx -t; then
    echo "Host nginx config test failed." >&2
    nginx -t 2>&1 || true
    exit 1
  fi
  # Reload only — never stop host nginx or other sites/processes.
  if command -v systemctl >/dev/null 2>&1 && systemctl is-active --quiet nginx; then
    systemctl reload nginx
  else
    nginx -s reload
  fi
}

render_host_site() {
  local template="$1" dest="$2"
  sed -e "s/__DOMAIN__/${DOMAIN}/g" -e "s/__APP_UPSTREAM__/${APP_UPSTREAM}/g" "$template" >"$dest"
}

# Retarget existing server_name $DOMAIN vhosts to APP_UPSTREAM (keeps Certbot SSL lines).
patch_existing_domain_sites() {
  python3 - "$DOMAIN" "$APP_UPSTREAM" "$HOST_TMPL_DIR/yunimemory.conf.template" /etc/nginx <<'PY'
import pathlib, re, sys

domain, upstream, template, nginx_dir = sys.argv[1:]
media_path = "/admin/api/agent-chat/media"
template_text = pathlib.Path(template).read_text()
start = template_text.index("    location = " + media_path)
media = template_text[start:].split("\n\n", 1)[0].replace("__APP_UPSTREAM__", upstream)
roots = [pathlib.Path(nginx_dir) / folder for folder in ("sites-enabled", "conf.d", "sites-available")]
name_re = re.compile(r"(?m)^[ \t]*server_name\s+([^;]+);")
root_location = re.compile(r"(?m)^[ \t]*location\s+(?:\^~\s+)?/\s*\{")
proxy_re = re.compile(r"(proxy_pass\s+)https?://[^;]+(;)")
seen_inodes = set()
changed = []

for root in roots:
    if not root.is_dir():
        continue
    for path in sorted(root.iterdir()):
        if not path.is_file():
            continue
        if path.name.startswith(f"yunimemory-{domain}"):
            continue
        try:
            inode = path.stat().st_ino
        except OSError:
            continue
        if inode in seen_inodes:
            continue
        seen_inodes.add(inode)
        text = path.read_text()
        blocks = re.split(r"(?m)(?=^[ \t]*server\s*\{)", text)
        matched = False
        for index, block in enumerate(blocks):
            if not any(domain in names.split() for names in name_re.findall(block)):
                continue
            block, n = proxy_re.subn(rf"\g<1>http://{upstream}\g<2>", block)
            if not n:
                continue
            matched = True
            location = root_location.search(block)
            if location and media_path not in block:
                nested = "\n".join("    " + line for line in media.splitlines())
                block = block[:location.end()] + "\n" + nested + "\n" + block[location.end():]
            blocks[index] = block
        if not matched:
            continue
        new_text = "".join(blocks)
        path.write_text(new_text)
        changed.append(str(path))

if not changed:
    sys.exit(2)
print("Patched existing nginx site(s) for", domain + ":")
for c in changed:
    print(" ", c)
PY
}

install_new_host_site() {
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
}

remove_duplicate_yunimemory_site() {
  rm -f "/etc/nginx/sites-enabled/yunimemory-${DOMAIN}.conf"
  # Keep sites-available copy for reference but disable it so it cannot win/lose races.
}

ensure_host_routing() {
  mkdir -p "$ACME_ROOT"
  # Prefer retargeting the existing Certbot vhost for $DOMAIN (avoids duplicate server_name).
  remove_duplicate_yunimemory_site
  if patch_existing_domain_sites; then
    echo "Using existing host nginx vhost for ${DOMAIN} → ${APP_UPSTREAM}"
  else
    echo "No existing vhost for ${DOMAIN}; installing yunimemory site templates."
    CERT_LIVE="/etc/letsencrypt/live/${DOMAIN}/fullchain.pem"
    if [[ ! -f "$CERT_LIVE" ]]; then
      install_new_host_site "$HOST_TMPL_DIR/yunimemory.http-only.conf.template"
      reload_nginx
      certbot certonly --webroot -w "$ACME_ROOT" \
        --non-interactive --agree-tos --no-eff-email \
        -m "$LETSENCRYPT_EMAIL" -d "$DOMAIN"
    fi
    install_new_host_site "$HOST_TMPL_DIR/yunimemory.conf.template"
  fi
  reload_nginx
}

# App + db only; no container binds :80/:443.
compose up -d --build --remove-orphans db app
compose ps

ensure_host_routing

echo "Local app health:"
# A just-recreated container resets the port until Node is listening.
ok=""
for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
  if ok="$(curl -fsS --max-time 3 "http://127.0.0.1:${APP_HOST_PORT}/health" 2>/dev/null)"; then
    break
  fi
  ok=""
  sleep 2
done
if [[ -z "$ok" ]]; then
  echo "App did not become healthy on 127.0.0.1:${APP_HOST_PORT}" >&2
  docker logs --tail 40 yunimemory-app-1 2>&1 | grep -E 'listening|Error|error' | sed -E 's/[A-Za-z0-9+\/]{20,}/***redacted***/g' >&2 || true
  exit 1
fi
echo "$ok"
echo "Origin HTTPS health (SNI ${DOMAIN}):"
body="$(curl -skS --resolve "${DOMAIN}:443:127.0.0.1" "https://${DOMAIN}/health")"
echo "$body"
echo "$body" | grep -q '"ok":\s*true\|"ok":true'
