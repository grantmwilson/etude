# Self-hosting this fork

Etude runs on the same server as the checklist app, behind its Caddy, at `https://etude.grantmwilson.com`. Everything for that lives in this folder, so Etude's own releases never conflict with it.

- **Login:** Caddy asks for a login name and password before anything loads. Two kinds of request pass without them: Etude's public code (`/runtime/`, `/type-assets/`) and media named by content hash (`/media/files/`), which card frames load without the login, and requests that carry Etude's token, which the web app sends with every API call in place of the login. Etude checks the token too.
- **Code:** the app is built from upstream's newest release tag, checked out in `selfhost/app` (not committed). This folder holds only the Dockerfile, Compose file and scripts.
- **AI apps:** Claude connects at `/mcp`, through its own sign-in (see "AI apps (MCP)" below).
- **Data:** `selfhost/data` on the server (database, media, and API keys in `data/.env`). Backups go to `selfhost/backups` and, nightly, to the checklist app's S3 bucket under `etude/`.

## First setup

Before you start: the checklist app's "other sites" change is deployed (it creates the shared `edge` network and the `docker/sites/` folder), the DNS A record for `etude.grantmwilson.com` points at the server, and the two healthchecks.io checks below exist.

1. Clone this repository on the server. It is public, so no deploy key is needed:

   ```bash
   git clone https://github.com/grantmwilson/etude.git ~/etude
   ```

2. Run the setup script and follow its questions:

   ```bash
   cd ~/etude && ./selfhost/setup.sh
   ```

   It shows the login password and Etude's token once: save both in 1Password. The first build takes a while on a 2 GB server.

3. Open `https://etude.grantmwilson.com/?token=TOKEN` once in each browser (phone, computer, work computer). The browser asks for the login name and password; Etude then keeps the token and removes it from the address bar.

4. Check it works: open a card with generated numbers, one with an image, and one with a drawing. If a card shows a blank frame, the browser's developer console names the address that was refused (status 401); tell Claude which.

5. Import your Anki collection from Etude's Import screen.

6. Do a restore test (below).

## healthchecks.io

Make two checks, each with **Schedule: Cron**, **Time zone: UTC** (the server's clock; `timedatectl` shows it):

| Name | Cron expression | Grace time | Goes in `selfhost/.env` as |
| --- | --- | --- | --- |
| Etude nightly backup | `45 3 * * *` | 1 hour | `HC_BACKUP_URL` |
| Etude weekly update | `30 7 * * 0` | 2 hours | `HC_UPDATE_URL` |

Paste each check's ping URL when `setup.sh` asks. To change one later, edit `selfhost/.env` on the server. Never commit the URLs. The scripts send `/start` when they begin and `/fail` with the log when something goes wrong, so healthchecks.io emails you on a failure, a run that never finishes, or a run that never starts.

## Updates

- **Automatic:** every Sunday at 07:30 UTC, `weekly-update.sh` backs up, checks out upstream's newest release, rebuilds with fresh base images (Node security fixes), restarts, and waits until Etude is healthy. If it isn't, the previous image and release are put back and the check fails.
- **Security fixes:** in GitHub, on `Zibhelina/etude`, choose **Watch → Custom → Releases** and **Security alerts**. When a fix is released, update the same day:

  ```bash
  cd ~/etude && ./selfhost/update.sh
  ```

- **Pin or go back:** `./selfhost/update.sh v3.8.13` runs that release. If a new release changed the database and you go back, restore the backup taken just before the update.
- **The server itself:** Ubuntu's automatic security updates cover the system. `setup.sh` offers automatic reboots at 08:30 UTC when an update needs one. Docker comes from Docker's own package source, which those updates skip, so run `sudo apt update && sudo apt upgrade` about monthly.
- **Don't** use the in-app Update button on the server; updates come from these scripts.
- **These scripts:** `cd ~/etude && git pull` picks up changes to this folder.

## Backups

Nightly at 03:45 UTC, `nightly-backup.sh` takes a database backup with Etude's online backup (checked with `etude db check` before it is kept), archives the media folder, keeps 14 days on the server, and copies them to the S3 bucket, where the bucket's 30-day rule expires them. API keys are never included. Every update backs up first too.

Back up now:

```bash
cd ~/etude && ./selfhost/backup.sh
```

Monthly, also export your decks as JSON packs from Etude (a copy that doesn't depend on its database) and keep them with your other files.

### Test a restore (at setup, then every 3 months)

```bash
cd ~/etude/selfhost && ls -t backups | head -4
./restore.sh --check backups/etude-XXXX.db.gz backups/etude-media-XXXX.tar.gz
```

It unpacks the backup to a scratch file, runs the integrity check and shows the card and review counts, without touching live data. To fetch one from S3 first: `rclone copy "checklist-backup:BUCKET/etude/etude-XXXX.db.gz" backups/`.

### Restore

```bash
cd ~/etude/selfhost && ./restore.sh backups/etude-XXXX.db.gz backups/etude-media-XXXX.tar.gz
```

It stops Etude, keeps the current database (under `data/backups/`) and media (`data/media.before-restore-…`), restores, and starts Etude again.

## AI

AI is optional: self-graded and script-graded cards, generated problems included, need none. To turn it on, in Etude choose **Settings → AI grading** and add a key:

- **Anthropic:** Etude talks to Anthropic's API directly (`ANTHROPIC_API_KEY`), images included. Use an API key from the Claude Console, which bills prepaid credits separately from a Claude Pro or Max subscription; the subscription itself can't be used here. Make a key just for Etude and set a monthly spending limit in the Console.
- **OpenRouter** (Etude's default) or **OpenAI** keys work the same way.

The key is saved in `data/.env` on the server, readable only by Etude, and left out of backups. Type it only into Etude's settings or on the server.

## AI apps (MCP)

Claude (and other apps that take a remote MCP server) can use Etude at `https://etude.grantmwilson.com/mcp`. The `etude-mcp` service runs `etude mcp`, which only speaks stdio, behind a small gateway (`mcp-gateway/server.mjs`, Node only, no packages) that answers MCP over HTTP and signs apps in with OAuth.

**Connect Claude:** in Claude, open Settings → Connectors, choose **Add custom connector**, name it Etude and enter the address above. Claude opens Etude's **Allow** page: the browser asks for the Etude login, then the page shows which app is asking and where it returns to. Reading the collection is always included; tick **Change your collection too** only if you want Claude to make and edit notes, cards and decks. To switch from one to the other later, remove the connector and add it again.

What a connected app can do:

- **Read access** runs `etude mcp --read-only`: only tools that read, and `etude_run` refuses commands that write. **Write access** runs `etude mcp`. Etude's own MCP rules hold either way (no `serve`, `update`, `db restore`, keys, sign-ins or plugin installs).
- It can't touch files on the server: the gateway refuses file paths in `etude_run` (`--out`, absolute or `..` paths, `etude db`), PDF notes from disk, and pictures that aren't web, `data:` or already in the collection. The container doesn't have the backups, and sees an empty file in place of `data/.env`, so API keys stay out of reach.
- Only Claude's own callback (`claude.ai`, `claude.com`) and this computer (Claude Code) can register. To allow another app, add its callback host to `GATEWAY_REDIRECT_HOSTS` in `compose.yml`.

**See and end access:**

```bash
cd ~/etude/selfhost
docker compose exec etude-mcp node /gateway/server.mjs list            # connected apps, with their access and last use
docker compose exec etude-mcp node /gateway/server.mjs revoke all      # or revoke ID for one
```

Removing the connector in Claude ends its access too. To take write access away from every app at once, add `ETUDE_MCP_WRITE=0` to `selfhost/.env` and run `docker compose up -d`.

**Updates and backups:** the gateway runs from the same image as Etude, so the weekly update rebuilds it, waits for both to be healthy, and puts both back if either isn't. Connected apps are kept in `selfhost/mcp-state/` as token hashes only. That folder isn't backed up on purpose: if it's ever lost, add the connector again. The gateway's log (`docker compose logs etude-mcp`) names each app and tool call, never their contents.

**Test it** (Node 24, from the repository root, after `npm ci`): `node --test selfhost/mcp-gateway/gateway.test.mjs` runs the sign-in and tools against a scratch collection.

## If upstream stops

Set `ETUDE_SOURCE` in `selfhost/.env` to another copy of the code (for example this fork, kept in step with GitHub's **Sync fork**) and `update.sh` builds from its release tags instead. `selfhost/app` on the server always holds the last release that ran.
