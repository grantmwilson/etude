#!/usr/bin/env bash
# Write Etude's site file into the checklist app's Caddy, from selfhost/.env.
#   ./caddy-site.sh           # write it and reload Caddy (nothing happens if it's unchanged)
#   ./caddy-site.sh --check   # only check that the site this checkout would write is valid
# setup.sh and deploy.sh run it. Caddy also serves the checklist app, so the new
# file is checked before it replaces the old one, and the old one is put back
# if Caddy won't reload with it. Don't edit the site file by hand: change this
# script and deploy.
set -euo pipefail
cd "$(dirname "$0")"
here=$(pwd)
set -a; . ./.env; set +a
: "${CHECKLIST_DIR:?run setup.sh first}" "${ETUDE_DOMAIN:?run setup.sh first}" "${ETUDE_USER:?run setup.sh first}"
: "${ETUDE_TOKEN:?run setup.sh first}" "${ETUDE_PASSWORD_HASH:?run setup.sh first}"

compose=(docker compose -f "$CHECKLIST_DIR/docker-compose.yml")
site="$CHECKLIST_DIR/docker/sites/etude.caddy"
tmp=$(mktemp)
trap 'rm -f "$tmp" "$tmp.old"' EXIT

cat > "$tmp" <<SITE
# Written by $here/caddy-site.sh. Change that script and deploy; don't edit by hand.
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
			not path /runtime/* /type-assets/* /media/files/* /manifest.webmanifest /apple-touch-icon.png /icon-512.png /icon-maskable-192.png /icon-maskable-512.png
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

# Check the site on its own, inside the Caddy container, before it goes live.
# shellcheck disable=SC2016 # expanded by the container's shell
if ! "${compose[@]}" exec -T caddy sh -c 'f=$(mktemp) && cat > "$f" && caddy validate --adapter caddyfile --config "$f" >/dev/null; s=$?; rm -f "$f"; exit $s' < "$tmp"; then
  echo "error: Caddy says Etude's new site file isn't valid; the old one is still in place." >&2
  exit 1
fi
if [ "${1:-}" = --check ]; then
  echo "Etude's site file is valid."
  exit 0
fi

if [ -f "$site" ] && cmp -s "$tmp" "$site"; then
  echo "Etude's site file is unchanged."
  exit 0
fi

had_old=no
if [ -f "$site" ]; then cp -p "$site" "$tmp.old"; had_old=yes; fi
install -m 600 "$tmp" "$site"
if "${compose[@]}" exec -T caddy caddy reload --config /etc/caddy/Caddyfile >/dev/null; then
  echo "Etude's site file is updated and Caddy reloaded."
  exit 0
fi

echo "error: Caddy wouldn't reload with Etude's new site file; putting the old one back." >&2
if [ "$had_old" = yes ]; then install -m 600 "$tmp.old" "$site"; else rm -f "$site"; fi
"${compose[@]}" exec -T caddy caddy reload --config /etc/caddy/Caddyfile >/dev/null || true
exit 1
