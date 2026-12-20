# Changelog

## 2.4.2

- The environment variable rows keep their actions (Copy, Show or Hide, Save, Remove) in a kebab menu. Enter in a value field still saves

## 2.4.1

- Each environment variable that is set has a Copy button. A secret's value is fetched only for the copy and stays hidden

## 2.4.0

- A manifest's `settings` entries take an optional `group`: the server's page lists consecutive entries under that heading
- The server page's Settings tab is now called Environment variables, and messages say "environment variables". The manifest key, API routes and the `needs-settings` status id are unchanged

## 2.3.1

- Answer a 404 to every request that arrives through Cloudflare for a hostname no server claims. The host's own /health, which lists the servers and their hostnames, stays local

## 2.3.0

- Add a postgres database provider: a manifest's `database` key gets a database and an owner role on a Postgres cluster the host runs on 127.0.0.1, started only when a server asks for it. Home Assistant backups get a dump of it, and a missing cluster is rebuilt from the dump
- Add servers from a repo that ships several bundles as `owner/repo#bundle`

## 2.2.0

- Run on Node 24. Server releases built for Node 22 do not start on this version; each server runs again once the host installs its Node 24 release

## 2.1.0

- Add a token-authenticated admin API on the router port (`admin_hostname` and `admin_token` on the Host page) that serves the panel's JSON API: add servers, write settings including secrets (names only on reads), start, stop, restart, update, roll back and remove

## 2.0.5

- Check for new server releases every 2 minutes instead of every 10

## 2.0.4

- Show panel times in Home Assistant's time zone

## 2.0.3

- Remove the one-time import from the old add-ons now that the move is done

## 2.0.2

- Show each server page's sections as tabs
- Document the manifest fields and adding and removing a server
- Add MIT license and use generic examples

## 2.0.1

- Run tests by file glob so Node 22 finds them

## 2.0.0

- HA Server Host replaces MCP Host. It installs each server from its repo's latest GitHub release (a prebuilt bundle with an `ha-server.json` manifest) instead of cloning and building on the HA machine.
- Add a server by giving its GitHub repo; remove it with the choice to keep its settings and data.
- One page per server: status, Start, Stop, Restart, Update, Roll back, public hostnames, settings, logs and incidents.
- One public port (8110) for every server, routed by hostname. Point Cloudflare Tunnel at it.
- Restarts a server after repeated failed heartbeats; alerts without restarting when only its health check fails. Alerts are Home Assistant notifications.
- An update that fails its health check is reverted to the previous release automatically, with an alert.
- One-time import of settings and data exported by the MCP Host and Financial Advisor add-ons.
- Claude auto-patching, git clones and on-device builds are gone, and the image no longer carries git, pnpm or compilers.
