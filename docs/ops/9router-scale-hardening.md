# 9router Scale Hardening and Deploy Runbook

## Production layout

- The service account is `nine-router`.
- The key-manager and `gocinema-assistant-bot` run from `/srv/9router/9router-key-manager-migrated`.
- The key-manager listens on `127.0.0.1:13002`.
- Caddy reads `/etc/caddy/9router-migration.caddy`. It serves `9router.flowgiare.com` for `/v1/*` and `admin.flowgiare.com` for the admin application.
- The key-manager proxies requests to 9router at `127.0.0.1:20128`.

Keep service ports private. Caddy is the public entry point. Set `TRUST_PROXY=127.0.0.1` in the key-manager service environment so forwarded client IPs are trusted only from the loopback proxy. Keep `SHUTDOWN_GRACE_MS=60000` to allow active requests and streams up to 60 seconds to finish during shutdown.

## Low-downtime deploy

Prepare the Caddy retry window before restarting the service. Add the retry directives to the `127.0.0.1:13002` reverse proxy in `/etc/caddy/9router-migration.caddy`, keeping the existing host and path matchers:

```caddyfile
reverse_proxy 127.0.0.1:13002 {
	lb_try_duration 15s
	lb_try_interval 250ms
}
```

Validate and reload Caddy before deploying the new application release:

```bash
sudo caddy validate --config /etc/caddy/9router-migration.caddy
sudo systemctl reload caddy
```

Prepare a separate release directory as `nine-router`. Run install, tests, lint, type-check, and build before changing the live directory. Keep the current release available for rollback.

```bash
cd /srv/9router/9router-key-manager-next
npm ci
npm test
npx tsc --noEmit
npm run lint
npm run build
```

Back up the live manager database while the service remains online. Set `KEY_MANAGER_DB` to the exact database path configured for the service. The backup script uses SQLite's online backup API and verifies the resulting database.

```bash
cd /srv/9router/9router-key-manager-next
KEY_MANAGER_DB=/path/from/service/config node backups/backup-manager-db.cjs /srv/9router/backups/manager-before-deploy.sqlite
```

Set `TRUST_PROXY=127.0.0.1` in the key-manager service environment. Then switch the prepared release into the configured code directory and restart both services:

```bash
cd /srv/9router
mv 9router-key-manager-migrated 9router-key-manager-previous
mv 9router-key-manager-next 9router-key-manager-migrated
sudo systemctl restart 9router-key-manager.service gocinema-assistant-bot.service
```

Check unit state, the local health endpoint, and both public hosts. Set `SMOKE_API_KEY` to an available test key in the shell before the authenticated `/v1/models` request.

```bash
sudo systemctl show 9router-key-manager.service gocinema-assistant-bot.service --property=ActiveState,SubState,NRestarts,ExecMainStatus,Result
curl --fail http://127.0.0.1:13002/api/health
curl --fail https://admin.flowgiare.com/api/health
curl --fail -H "Authorization: Bearer ${SMOKE_API_KEY}" https://9router.flowgiare.com/v1/models
```

If smoke checks fail, move the failed directory aside, restore the previous directory name, and restart both services:

```bash
cd /srv/9router
mv 9router-key-manager-migrated 9router-key-manager-failed
mv 9router-key-manager-previous 9router-key-manager-migrated
sudo systemctl restart 9router-key-manager.service gocinema-assistant-bot.service
```

After a successful deploy, inspect the skip-audit prune count, then apply the batched cleanup. Each delete transaction handles at most 5,000 rows and apply ends with `wal_checkpoint(TRUNCATE)`.

```bash
cd /srv/9router/9router-key-manager-migrated
npm run ops:maintain-key-manager-storage -- --prune-auto-enable-skips
npm run ops:maintain-key-manager-storage -- --prune-auto-enable-skips --apply
```

## Storage and runtime checks

The watcher aggregates usage in SQLite, imports 9router usage history in batches, and runs `wal_checkpoint(PASSIVE)` on each tick. The database schema configures a 64 MiB journal size limit. `openDb` waits up to five seconds for SQLite locks.

The regular storage maintenance command keeps its existing dry-run default. It can deduplicate imported usage rows and perform a vacuum on apply. Run the dedicated `--prune-auto-enable-skips` option for live audit cleanup because it deletes in short transactions and does not invoke the full-table maintenance path.

Check service health and recent restart counts after maintenance:

```bash
sudo systemctl show 9router-key-manager.service gocinema-assistant-bot.service --property=ActiveState,SubState,NRestarts,ExecMainStatus,Result
curl --fail http://127.0.0.1:13002/api/health
```
