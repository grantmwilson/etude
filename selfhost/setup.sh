#!/usr/bin/env bash
# Set Etude up on the server that runs the checklist app, behind its Caddy.
#   cd ~/etude && ./selfhost/setup.sh
# Run it as your normal user (it uses sudo only where it says so). It:
#   1. checks that Docker and the checklist app's shared "edge" network exist;
#   2. asks for the address and a login name, makes the login password and
#      Etude's token, and writes selfhost/.env (readable only by you);
#   3. writes Etude's site file into the checklist app's docker/sites/ folder
#      (Etude, and its MCP address for AI apps) and reloads Caddy;
#   4. builds and starts the newest Etude release and checks the login works;
#   5. sets up nightly backups to the checklist app's S3 bucket, the weekly
#      update, and healthchecks.io pings;
#   6. offers automatic reboots for Ubuntu's security updates.
# It is safe to run again: a step that's already done is skipped.
set -euo pipefail
cd "$(dirname "$0")"
here=$(pwd)

say() { printf '\n==> %s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }
ask() { local a; read -r -p "$1${2:+ [$2]}: " a; printf '%s' "${a:-${2:-}}"; }
setenv() { # setenv NAME VALUE: add or replace one line of .env, value single-quoted
  local tmp; tmp=$(mktemp)
  grep -v "^$1=" .env > "$tmp" 2>/dev/null || true
  printf "%s='%s'\n" "$1" "$2" >> "$tmp"
  install -m 600 "$tmp" .env; rm -f "$tmp"
}

# --- 1. Prerequisites ---------------------------------------------------------
command -v docker >/dev/null || die "Docker isn't installed (the checklist app's setup installs it)."
docker network inspect edge >/dev/null 2>&1 \
  || die "There is no 'edge' network yet. Merge the checklist pull request that adds it, let it deploy, then run this again."
[ "$(id -u)" = 1000 ] || echo "Note: Etude's container runs as user 1000; data/ and backups/ are handed to it with sudo."

touch .env; chmod 600 .env
set -a; . ./.env; set +a

checklist=${CHECKLIST_DIR:-$(ask "Checklist app folder" "$HOME/checklist")}
[ -f "$checklist/docker-compose.yml" ] || die "No docker-compose.yml in $checklist."
[ -d "$checklist/docker/sites" ] || die "$checklist/docker/sites is missing: deploy the checklist pull request first."
setenv CHECKLIST_DIR "$checklist"
caddy() { docker compose -f "$checklist/docker-compose.yml" exec -T caddy caddy "$@"; }

# --- 2. Address, login and token ---------------------------------------------
if [ -z "${ETUDE_DOMAIN:-}" ]; then
  ETUDE_DOMAIN=$(ask "Etude's address" etude.grantmwilson.com)
  setenv ETUDE_DOMAIN "$ETUDE_DOMAIN"
fi
if [ -z "${ETUDE_TOKEN:-}" ] || [ -z "${ETUDE_PASSWORD_HASH:-}" ]; then
  say "Login"
  ETUDE_USER=$(ask "Login name for the browser prompt" grant)
  password=$(openssl rand -base64 48 | tr -dc 'A-Za-z0-9' | head -c 28)
  ETUDE_TOKEN=$(openssl rand -hex 32)
  ETUDE_PASSWORD_HASH=$(printf '%s\n' "$password" | caddy hash-password | tail -1)
  [[ $ETUDE_PASSWORD_HASH == \$2* ]] || die "Caddy didn't return a password hash."
  setenv ETUDE_USER "$ETUDE_USER"
  setenv ETUDE_TOKEN "$ETUDE_TOKEN"
  setenv ETUDE_PASSWORD_HASH "$ETUDE_PASSWORD_HASH"
  cat <<MSG

Save these two in 1Password now (one item, for $ETUDE_DOMAIN). They are shown
only this once; the server keeps the token and only a hash of the password.

  Login name:   $ETUDE_USER
  Password:     $password
  Etude token:  $ETUDE_TOKEN

MSG
  read -r -p "Press Enter once they're saved. " _
fi

# --- 3. Caddy site file -------------------------------------------------------
say "Writing Etude's site for Caddy"
site="$checklist/docker/sites/etude.caddy"
tmp=$(mktemp)
cat > "$tmp" <<SITE
# Written by $here/setup.sh. Run it again to change; don't edit by hand.
$ETUDE_DOMAIN {
	encode zstd gzip
	header Strict-Transport-Security "max-age=31536000"

	# Etude for AI apps such as Claude (the etude-mcp gateway). These answer
	# without the login, because the apps can't type it: /mcp checks the
	# gateway's own tokens, and the rest is OAuth's public part.
	@mcp path /mcp /.well-known/oauth-protected-resource /.well-known/oauth-protected-resource/* /.well-known/oauth-authorization-server /.well-known/oauth-authorization-server/* /oauth/register /oauth/token /oauth/revoke
	handle @mcp {
		reverse_proxy etude-mcp:4620
	}

	# The Allow page an app sends you to: behind the login, which Caddy passes
	# on as X-Etude-Login (replacing any the browser sent).
	handle /oauth/authorize {
		basic_auth {
			$ETUDE_USER $ETUDE_PASSWORD_HASH
		}
		reverse_proxy etude-mcp:4620 {
			header_up X-Etude-Login {http.auth.user.id}
		}
	}

	# Everything else is Etude. Every request needs the login, except Etude's
	# public code and media named by content hash (card frames fetch them
	# without the login), the install file and its icons (Chrome fetches them
	# without the login before it offers Install), and requests that carry
	# Etude's token (the web app's API calls, which replace the browser's
	# login with the token). Etude checks the token as well.
	handle {
		@locked {
			not path /runtime/* /type-assets/* /media/files/* /manifest.webmanifest /apple-touch-icon.png /icon-512.png
			not header Authorization "Bearer $ETUDE_TOKEN"
			not query token=$ETUDE_TOKEN
		}
		basic_auth @locked {
			$ETUDE_USER $ETUDE_PASSWORD_HASH
		}
		reverse_proxy etude:4610
	}
}
SITE
install -m 600 "$tmp" "$site"; rm -f "$tmp"

# --- 4. Build, start, check ---------------------------------------------------
mkdir -p data backups
[ "$(stat -c %u data)" = 1000 ] || sudo chown 1000:1000 data backups
./update.sh
caddy reload --config /etc/caddy/Caddyfile >/dev/null
say "Checking https://$ETUDE_DOMAIN"
code=""
for _ in $(seq 1 24); do
  code=$(curl -s -o /dev/null -w '%{http_code}' "https://$ETUDE_DOMAIN/" || true)
  [ "$code" = 401 ] && break
  sleep 5
done
[ "$code" = 401 ] || die "https://$ETUDE_DOMAIN/ answered $code, not 401 (password required). Check the DNS record and 'docker compose -f $checklist/docker-compose.yml logs caddy'."
echo "The address asks for the password, as it should."
code=$(curl -s -o /dev/null -w '%{http_code}' -X POST "https://$ETUDE_DOMAIN/mcp" || true)
[ "$code" = 401 ] || die "https://$ETUDE_DOMAIN/mcp answered $code, not 401 (sign-in required). Check 'docker compose logs etude-mcp'."
echo "The MCP address for AI apps asks them to sign in, as it should."
if [ -n "${password:-}" ]; then
  code=$(curl -s -o /dev/null -w '%{http_code}' --netrc-file <(printf 'machine %s login %s password %s\n' "$ETUDE_DOMAIN" "$ETUDE_USER" "$password") "https://$ETUDE_DOMAIN/" || true)
  [ "$code" = 200 ] || die "The new password didn't open https://$ETUDE_DOMAIN/ (answered $code). Delete the ETUDE_PASSWORD_HASH line in $here/.env and run setup.sh again."
  echo "The new password opens it."
fi

# --- 5. Backups, updates and alerts --------------------------------------------
if [ -z "${BACKUP_REMOTE+x}" ]; then
  say "Off-server backups"
  bucket=$(grep -E '^BACKUP_BUCKET=' "$checklist/.env" 2>/dev/null | cut -d= -f2- | tr -d "'\"" || true)
  default=""
  if [ -n "$bucket" ] && rclone listremotes 2>/dev/null | grep -qx 'checklist-backup:'; then default="checklist-backup:$bucket/etude"; fi
  BACKUP_REMOTE=$(ask "rclone destination for backups (blank keeps them on this server only)" "$default")
  setenv BACKUP_REMOTE "$BACKUP_REMOTE"
fi
if [ -z "${HC_BACKUP_URL+x}" ]; then
  say "Alerts (healthchecks.io). Paste each check's ping URL, or leave blank to skip."
  setenv HC_BACKUP_URL "$(ask "Ping URL for 'Etude nightly backup'")"
  setenv HC_UPDATE_URL "$(ask "Ping URL for 'Etude weekly update'")"
fi

say "Scheduling the nightly backup (03:45 UTC) and weekly update (Sunday 07:30 UTC)"
( crontab -l 2>/dev/null | grep -v '# etude-selfhost' || true
  echo "45 3 * * * $here/nightly-backup.sh >> $here/backups/backup.log 2>&1 # etude-selfhost"
  echo "30 7 * * 0 $here/weekly-update.sh >> $here/backups/update.log 2>&1 # etude-selfhost"
) | crontab -
./nightly-backup.sh && echo "First backup taken."

# --- 6. Ubuntu security updates -------------------------------------------------
say "Ubuntu security updates"
if [ -f /etc/apt/apt.conf.d/20auto-upgrades ] && grep -q 'Unattended-Upgrade "1"' /etc/apt/apt.conf.d/20auto-upgrades; then
  echo "Automatic security updates are on."
  if [ ! -f /etc/apt/apt.conf.d/52etude-auto-reboot ]; then
    if [ "$(ask "Let the server reboot itself at 08:30 UTC when an update needs it? (y/n)" n)" = y ]; then
      printf 'Unattended-Upgrade::Automatic-Reboot "true";\nUnattended-Upgrade::Automatic-Reboot-Time "08:30";\n' \
        | sudo tee /etc/apt/apt.conf.d/52etude-auto-reboot >/dev/null
      echo "Done. Every container restarts by itself after a reboot."
    fi
  fi
else
  echo "Automatic security updates look off. Turn them on with:"
  echo "  sudo apt-get install -y unattended-upgrades && sudo dpkg-reconfigure -plow unattended-upgrades"
fi

say "Done"
cat <<MSG
Open this once in each browser (it logs in, then Etude keeps the token and
removes it from the address bar):

  https://$ETUDE_DOMAIN/?token=<the Etude token from 1Password>

The browser asks for the login name and password first.

To use Etude from Claude, add a custom connector with the address

  https://$ETUDE_DOMAIN/mcp

and allow it on the page it opens (README.md, "AI apps (MCP)").
MSG
