# WASP v18.4 — HIVE telemetry recovery, safe duplicate cleanup, scan progress and DMX push

## Duplicate cleanup (`/admin#duplicates`)

Each identical SHA-256 group now presents a delete control per entry. The control is disabled for read-only mounts and for entries with plays or references. A **confirmation phrase** is always required; deletion is never automatic. The last independently available copy is protected on the server, not just in the browser.

- Default `/music` remains read-only and is never eligible for deletion.
- WASP-managed uploads retain the existing checks for live copies, reactions, plays and playlist references.
- Docker folder files are eligible only if the administrator explicitly configures `WASP_DUPLICATE_WRITABLE_ROOTS` with a restricted list of writable **container mount names** and uses writable bind mounts. Never make `/music` writable for this purpose.
- Folder deletion re-hashes the file and verifies at least one surviving SHA-256-identical file (or a live managed R2 upload) immediately before removing anything. Symbolic links are refused. The gateway accepts cleanup only from the internal Worker via the scanner secret.
- A folder-file deletion is permanent on the underlying volume. Make an independent backup before enabling this feature. If no other verified copy exists, deletion fails closed.

## Folder scanning progress (`/admin#collection/music-folders`)

The Docker gateway makes a discovery pass for each mount, then parses files while updating processed/total counts and a per-folder percentage. The percentage covers the folder inventory/tag-reading pass; backend write acknowledgement may follow. Counting and unmounted folders show explicit states. No audio files are modified by scanning.

## Complete, resumable telemetry recovery (`/admin#network/telemetry`)

Earlier manual pulls imported only one batch of up to 200 confirmed-play events per peer. v18.4 continues fetching each peer's pages until it reaches the end, using per-peer D1/SQLite cursors saved **atomically** with imported events. A page failure or closed browser does not erase imported data: use Pull telemetry again to resume. Origin and event IDs remain deduplicated.

The progress bar uses the source's cursor upper bound when available. Older peers do not supply this total, so progress is indeterminate during import and becomes complete only when a short/empty page is returned. A 500-page safety limit protects servers from one uncontrolled session; re-run to continue beyond it.

**AWS retirement checklist:** Enable telemetry sharing on the source; connect that source as an **administrator-connected peer** on the destination; select it; start recovery; leave the page open until the final success message; rerun just before AWS shutdown to collect any new confirmed plays. Confirm the source is reachable, note the destination's HIVE count, and make a backup of both databases. Only events retained in the source telemetry ledger are recoverable; older history that was never recorded cannot be reconstructed by syncing.

## DMX request delivery (`/admin#requests/dmx`)

WASP Docker instances can store one approved *private IP* DMX-WASP address on port 6595 or 6596, enable automatic push, and manually push pending song/artist/album requests. The gateway only sends fixed-path `POST /api/wasp/requests/push` with redacted request metadata. Delivery is idempotent by origin ID and request ID. No music, user IP, account credentials or secret tokens are transmitted. Delivery acknowledgements are saved in a new additive table.

**Receiver protocol (for a later DMX-WASP update):** Request body `{protocol:1,source:"WASP",requests:[{origin_id,request_id,kind,title,artist,album,url,created_at,status}]}`. The receiver must respond with `{ok:true,accepted:["<origin_id>:<request_id>",...]}` for only items it persisted or queued. The current DMX-WASP receiver may not support the endpoint; WASP shows the failure and retains unsent requests. This release **does not modify Deemix** and does not imply a successful download.

## Upgrade and safety

All migrations are additive. Keep your database, uploaded objects, Docker persistent volumes and existing mount definitions. Do not run `docker compose down -v`. Changes to personal local bind mounts belong in the deployment-specific Compose configuration, not in the public release documentation. Apply to a test instance and verify each protected-delete scenario before production.
