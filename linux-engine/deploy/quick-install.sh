#!/usr/bin/env bash
# One-command install of the Viora Linux Engine on a FRESH Ubuntu Server 24.04 LTS machine.
#
#   curl -fsSL https://raw.githubusercontent.com/Viora-Community/Viora-auth/main/linux-engine/deploy/quick-install.sh | sudo bash
#
# What it does, in order:
#   1. gets the engine code (or uses the checkout it is run from)
#   2. runs setup-ubuntu-24.04.sh (sandbox, firewall, services, a generated secret)
#   3. gives the server a free HTTPS address and puts Caddy in front of the engine
#   4. runs verify-host.sh and refuses to call the install ready unless every check passes
#   5. prints the two values to paste into Render
#
# Options (environment variables):
#   ENGINE_DOMAIN   your own domain or subdomain that already points at this server (recommended for long-term use).
#                   Without it, a free <ip>.sslip.io name is used.
#   VIORA_REPO      where to fetch the code from (default: the public Viora-auth repository)
#   VIORA_REF       branch or tag to fetch (default: main)
set -euo pipefail

REPO="${VIORA_REPO:-https://github.com/Viora-Community/Viora-auth}"
REF="${VIORA_REF:-main}"
SRC_DIR=/opt/viora-src

say()  { printf '\n\033[1m== %s ==\033[0m\n' "$*"; }
die()  { printf '\nERROR: %s\n' "$*" >&2; exit 1; }

# A public IPv4 address becomes a free hostname that resolves back to it, e.g. 203.0.113.7 -> 203-0-113-7.sslip.io
domain_for_ip() {
  local ip="$1"
  [[ "$ip" =~ ^([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})\.([0-9]{1,3})$ ]] || { echo "not an IPv4 address: $ip" >&2; return 1; }
  local a=${BASH_REMATCH[1]} b=${BASH_REMATCH[2]} c=${BASH_REMATCH[3]} d=${BASH_REMATCH[4]}
  local o
  for o in "$a" "$b" "$c" "$d"; do [ "$o" -le 255 ] || { echo "not an IPv4 address: $ip" >&2; return 1; }; done
  # Private, loopback, link-local, carrier-grade NAT and other non-public ranges cannot get a certificate.
  if [ "$a" -eq 10 ] || [ "$a" -eq 127 ] || [ "$a" -eq 0 ] || [ "$a" -ge 224 ] \
     || { [ "$a" -eq 172 ] && [ "$b" -ge 16 ] && [ "$b" -le 31 ]; } \
     || { [ "$a" -eq 192 ] && [ "$b" -eq 168 ]; } \
     || { [ "$a" -eq 169 ] && [ "$b" -eq 254 ]; } \
     || { [ "$a" -eq 100 ] && [ "$b" -ge 64 ] && [ "$b" -le 127 ]; }; then
    echo "$ip is not a public address" >&2; return 1
  fi
  echo "${a}-${b}-${c}-${d}.sslip.io"
}

# Lets the logic be tested without touching the machine:  bash quick-install.sh --domain-for 203.0.113.7
if [ "${1:-}" = "--domain-for" ]; then domain_for_ip "${2:-}"; exit $?; fi

[ "$(id -u)" = 0 ] || die "Run as root: put 'sudo' before 'bash'."
. /etc/os-release
{ [ "${ID:-}" = ubuntu ] && [ "${VERSION_ID:-}" = "24.04" ]; } || die "This needs Ubuntu Server 24.04 LTS (found ${PRETTY_NAME:-unknown}). Create the server again with that image."

say "1/5 Getting the engine code"
export DEBIAN_FRONTEND=noninteractive
HERE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" 2>/dev/null && pwd || true)"
if [ -n "$HERE_DIR" ] && [ -f "$HERE_DIR/../src/server.js" ] && [ -f "$HERE_DIR/setup-ubuntu-24.04.sh" ]; then
  ENGINE_SRC="$(cd "$HERE_DIR/.." && pwd)"
  echo "Using the checkout at $ENGINE_SRC"
else
  apt-get update -qq
  apt-get install -y -qq --no-install-recommends git curl ca-certificates >/dev/null
  rm -rf "$SRC_DIR"
  git clone --quiet --depth 1 --branch "$REF" "$REPO" "$SRC_DIR" || die "Could not download $REPO (branch $REF). Check that the server has internet access."
  ENGINE_SRC="$SRC_DIR/linux-engine"
fi
[ -f "$ENGINE_SRC/deploy/setup-ubuntu-24.04.sh" ] || die "linux-engine was not found in the downloaded code."
command -v curl >/dev/null || { apt-get update -qq; apt-get install -y -qq curl ca-certificates >/dev/null; }

say "2/5 Installing the sandbox, firewall and services (a few minutes)"
bash "$ENGINE_SRC/deploy/setup-ubuntu-24.04.sh"
# A re-run must pick up new code: setup copied it, so restart the services.
systemctl restart viora-engine-proxy viora-engine

say "3/5 Giving the engine a secure (HTTPS) address"
if [ -n "${ENGINE_DOMAIN:-}" ]; then
  DOMAIN="$ENGINE_DOMAIN"
  [[ "$DOMAIN" =~ ^[A-Za-z0-9]([A-Za-z0-9.-]*[A-Za-z0-9])?$ ]] || die "ENGINE_DOMAIN '$DOMAIN' does not look like a domain name."
  echo "Using your domain: $DOMAIN (its DNS must already point at this server)."
else
  PUBLIC_IP="$(curl -fsS4 --max-time 10 https://api.ipify.org 2>/dev/null || curl -fsS4 --max-time 10 https://ifconfig.me 2>/dev/null || true)"
  [ -n "$PUBLIC_IP" ] || die "Could not find this server's public IP address. Set ENGINE_DOMAIN to a domain that points here and run again."
  DOMAIN="$(domain_for_ip "$PUBLIC_IP")" || die "This server's address ($PUBLIC_IP) is not a public one, so it cannot get a certificate."
  echo "Free address: $DOMAIN (points at $PUBLIC_IP)"
fi
install -d -m 0755 /etc/caddy
cat > /etc/caddy/Caddyfile <<CADDYEOF
# Written by quick-install.sh. The engine listens on 127.0.0.1 only; this is the one public door.
$DOMAIN {
  reverse_proxy 127.0.0.1:8787
}
CADDYEOF
systemctl enable caddy >/dev/null 2>&1 || true
systemctl restart caddy

URL="https://$DOMAIN"
echo "Waiting for the HTTPS certificate (up to 90 seconds)..."
HTTPS_OK=0
for _ in $(seq 1 30); do
  code="$(curl -s -o /dev/null -m 5 -w '%{http_code}' "$URL/v1/status" 2>/dev/null || true)"
  if [ -n "$code" ] && [ "$code" != "000" ]; then HTTPS_OK=1; break; fi
  sleep 3
done

say "4/5 Checking the machine (every line must say PASS)"
VERIFY_OK=1
bash "$ENGINE_SRC/deploy/verify-host.sh" || VERIFY_OK=0

say "5/5 Result"
SECRET="$(grep '^ENGINE_SECRET=' /etc/viora-engine/env | cut -d= -f2-)"
OUT=/root/viora-engine-render-settings.txt
( umask 077; printf 'LINUX_ENGINE_URL=%s\nLINUX_ENGINE_SECRET=%s\n' "$URL" "$SECRET" > "$OUT" )

if [ "$VERIFY_OK" != 1 ]; then
  echo "Some checks FAILED (see the FAIL lines above). Do NOT turn Viora Linux on yet."
  echo "Fix them, or ask for help with the FAIL lines, then run this script again. It is safe to repeat."
  exit 1
fi
if [ "$HTTPS_OK" != 1 ]; then
  echo "The machine checks passed, but $URL did not answer over HTTPS yet."
  echo "Make sure TCP ports 80 and 443 are open in your provider's firewall, wait a minute and run this script again."
  exit 1
fi

cat <<DONE

All checks passed. The Linux Engine is ready at $URL

In Render, open the Viora-auth service > Environment and add these two settings, then let it redeploy:

  LINUX_ENGINE_URL=$URL
  LINUX_ENGINE_SECRET=$SECRET

They are also saved (readable only by root) in $OUT
Treat the secret like a password: paste it only into Render, never into chat, email or GitHub.
Then open Admin > Linux Engine in Viora and check that it says online.
DONE
