# Self-hosting this fork

Etude runs on the same server as the checklist app, behind its Caddy, at `https://etude.grantmwilson.com`. Everything for that lives in this folder, so Etude's own releases never conflict with it.

- **Login:** Caddy asks for a login name and password before anything loads. Two kinds of request pass without them: Etude's public code (`/runtime/`, `/type-assets/`) and media named by content hash (`/media/files/`), which card frames load without the login, and requests that carry Etude's token, which the web app sends with every API call in place of the login. Etude checks the token too.
- **Code:** the app is built from upstream's newest release tag, checked out in `selfhost/app` (not committed), plus this fork's own fixes in `selfhost/patches` (see "Our own fixes" below). Apart from those, this folder holds only the Dockerfile, Compose file and scripts.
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
- **A branch instead of a release:** see "Running a branch" below.
- **This folder:** changes to it on `main` reach the server by themselves (next section). The weekly update doesn't pull them, and a deploy never changes the Etude release.

## Our own fixes

`patches/*.patch` are this fork's changes to Etude itself. `update.sh` adds them to every release it builds, so they survive the weekly update and every deploy.

- **`undo-ctrl-z.patch`:** in Study, Ctrl+Z (⌘Z) undoes the last rating and U no longer does. In an answer box, Ctrl+Z undoes the last rating only until something is typed on that card; after that it takes back typing.

**If a patch stops fitting a release**, the update stops before it builds anything, the release you have keeps running, and the weekly check fails so healthchecks.io emails you. Fix the patch or delete it in a pull request, and run `./selfhost/update.sh` once that is deployed. To drop a fix, delete its patch the same way.

The **Self-host** workflow adds the patches to upstream's newest release and runs its tests and the ones in `patches/tests/`.

## Automatic deploys

When a push to `main` changes this folder, the **Self-host** workflow (`.github/workflows/selfhost.yml`) checks the scripts, the Compose file and the MCP gateway's tests. If they pass, it connects to the server over SSH with a key that can only run `selfhost/deploy.sh`, so the key can't open a shell, forward ports or run anything else. It passes the commit it tested, and the script deploys only that commit, and only if it is on `main`.

`deploy.sh` fast-forwards `~/etude` to that commit, checks Etude's new Caddy site inside the Caddy container, rebuilds and restarts the release that's already running (backing up first, as every update does), waits until Etude and the MCP gateway are healthy, then puts the new site live with a Caddy reload. If any step fails, it puts the previous commit back and deploys that again, and the workflow run fails, so GitHub emails you. Caddy also serves the checklist app, which is why a site file Caddy won't take never stays in place. A deploy and the weekly update never run at the same time; one waits for the other. Pushes that only change Etude's own code (outside this folder) don't deploy, because the server builds upstream's releases, not this fork's copy of the code.

The forced command runs the copy of `deploy.sh` in the checkout, so a change to that script takes effect from the deploy after the one that brings it in. If the checkout on the server has local changes, deploys stop with an error until you undo them (`git -C ~/etude status`).

### Set it up once

1. On GitHub, open this fork's **Actions** tab and enable workflows. Then switch off the ones that came from upstream, which are for its website and desktop releases: open each of **AUR**, **CI**, **Desktop app**, **macOS app (Swift, retired)** and **Website**, open the **⋯** menu and choose **Disable workflow**. Leave **Self-host** on.

2. On the server, bring in the deploy script and try it by hand. It rebuilds and restarts Etude, which takes a few minutes:

   ```bash
   cd ~/etude && git pull && ./selfhost/deploy.sh
   ```

3. Make a key for GitHub Actions and allow it to run only the deploy script. It's separate from the checklist app's deploy key, so neither can run the other's deploy:

   ```bash
   ssh-keygen -t ed25519 -f ~/.ssh/etude_actions_deploy -N "" -C etude-actions-deploy
   ```

   ```bash
   echo "command=\"$HOME/etude/selfhost/deploy.sh\",restrict $(cat ~/.ssh/etude_actions_deploy.pub)" >> ~/.ssh/authorized_keys
   ```

4. Print the server's host key line, which lets GitHub check that it is talking to this server:

   ```bash
   echo "etude.grantmwilson.com $(cut -d' ' -f1,2 /etc/ssh/ssh_host_ed25519_key.pub)"
   ```

5. In GitHub, open this fork's **Settings → Environments**, create an environment called `etude`, and under **Deployment branches and tags** allow only `main`. Add these environment secrets:

   | Secret | Value |
   | --- | --- |
   | `ETUDE_SSH_HOST` | `etude.grantmwilson.com` |
   | `ETUDE_SSH_KEY` | the whole output of `cat ~/.ssh/etude_actions_deploy`, including the `BEGIN` and `END` lines |
   | `ETUDE_SSH_KNOWN_HOSTS` | the line printed in step 4 |

   The SSH user defaults to `ubuntu`; set an environment *variable* `ETUDE_SSH_USER` to change it.

6. Delete the private key from the server; GitHub now holds the only copy:

   ```bash
   rm ~/.ssh/etude_actions_deploy
   ```

7. Test it: in **Actions**, open **Self-host**, choose **Run workflow** on `main`, and check that the `deploy` job ends with "Deployed".

The server's firewall must allow SSH (port 22) from GitHub's runners, as the checklist app's deploys already need. To stop automatic deploys, remove the `etude-actions-deploy` line from `~/.ssh/authorized_keys` on the server; to pause them, delete the `ETUDE_SSH_KEY` secret. Until the secrets exist, the deploy job is skipped with a notice. Since `main` deploys straight to the server, keep two-factor sign-in on your GitHub account.

## Running a branch

To try work that isn't released yet, add `selfhost/pin.env` on `main` with the repository and branch to run:

```
ETUDE_PIN_SOURCE=https://github.com/grantmwilson/etude.git
ETUDE_PIN_BRANCH=tests
```

The deploy that brings the file in backs up, builds that branch's newest commit, and restarts, with the usual health check and rollback. After that, the weekly update rebuilds the branch's newest commit instead of a release. New commits on the branch don't deploy by themselves: run the **Self-host** workflow from the Actions tab (Run workflow on `main`) to build them now. While the file is there, `update.sh vX.Y.Z` refuses, so a release can't replace the branch by accident.

To go back, delete `selfhost/pin.env` on `main`. That deploy builds the newest release again. If the branch added data that releases don't know about, clear it out first (for the `tests` branch: delete each test on the Tests page, or its questions show up as an ordinary deck). If the branch changed the database in a way releases can't read, restore the backup taken just before the first branch deploy (see Backups).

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
