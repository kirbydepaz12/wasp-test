# WASP v18.4.0d — Playable local-first playlists and track locations

## Summary

- **Recreate Spotify playlists with local tracks first.** A locally indexed recording is selected ahead of a matching peer track only if its folder file is currently available through the Docker gateway or its WASP-managed audio object exists. If not, a matching peer can be used. This also covers the administrator's album/playlist recreation matching interface.
- **Recover Spotify import drafts.** Refreshing an in-progress Spotify import may replace its automatically selected peer slot with an available local recording. The original order is preserved. Finished imports and manually modified playlist slots are not rewritten.
- **Inspect a track's location.** The Admin → Collection → Songs table has a **Location** action for each song. It shows the Docker container path (for indexed music-folder tracks), WASP-managed object identifier (for uploads), live availability, and other catalogue records with the same saved SHA-256, if any.
- **Repair identical-copy references safely.** If a folder track's file is missing but another saved SHA-256-identical folder track is playable, the admin may confirm a repair of playlist track links. The backend re-hashes the surviving file's current bytes before changing references. This action does not delete audio or erase the old track row, play count, metadata, or reactions.
- **Prevent misleading folder-track deletion.** Regular Admin → Collection → Songs → Delete now refuses folder-indexed records. Deleting such database rows left files on disk but could break playback and unchanged-file rescans.
- **Recover existing music-folder records.** Admin → Collection → Music Folders → Refresh now reindexes **unchanged** tracks within the selected folder. Automatic five-minute incremental scans still avoid unnecessary unchanged-file processing.
- **Make private playlists lighter.** Private playlist listing queries select only the signed-in user's playlist links; opening an individual user playlist loads only its specific tracks and peer references, rather than reading every playlist first. Independent account and import requests on the private playlist page run concurrently.

## Diagnosis after previous duplicate cleanups

1. In Admin → Collection → Songs, search for the affected track and click **Location**.
2. If its file exists on the mounted music disk but no longer appears in Songs, open Admin → Collection → Music Folders, find the correct registered container folder, and press **Refresh**. Refresh restores missing indexed rows without modifying music files. If the folder is not registered or not mounted, fix the Docker bind mount and register the container directory first.
3. If the old track still appears but shows **missing**, open Location and inspect its SHA-256-matched copies. If an identical indexed copy is **available** and the old track has playlist references, use **Repair playlist links using surviving copy** only after verifying the titles and paths. This action cannot repair unrelated songs or files whose saved fingerprints were not retained.
4. If there is no saved matching fingerprint or no verified survivor, manually choose a playable track in the playlist instead. Do not delete remaining copies while investigating.

## Security and constraints

- **Admin-only:** Neither physical paths nor exact-copy details are exposed in the public track catalogue. The Docker inspection and full-file verification endpoints require the scanner secret and accept only IDs from the trusted live scanner catalogue, never arbitrary input paths.
- **Read-only:** Folder availability checks and SHA-256 survivor validation do not rewrite or rename music. Music-folder refresh updates the database index, not the files.
- **Conservative repair:** Repairs fail closed on missing or untrusted gateway responses; only SHA-256-identical **folder** copies can be automatically substituted. The old record remains and no listening statistics are transferred or erased.
- **Stored fingerprint limits:** A path is live-checked, but duplicate equivalence comes from a prior fingerprint scan and is reverified by reading the current survivor bytes before repair. A folder file's path may no longer be resolvable if its catalogue record and fingerprint have already been purged.
- **Upload restrictions:** Managed uploads referenced by playlists cannot be deleted using the generic track-delete action. The dedicated duplicate-management controls retain their own deletion rules.
- **Not an external filesystem browser:** Admin locations refer to paths **inside the WASP Docker container**, not necessarily the original ZimaOS host paths. See the Portainer bind mounts to map one to the other.

## Upgrade

Apply the v18.4.0d changes-only ZIP over **exactly WASP v18.4.0c** in the `KNDPZ/WASP` repository, or replace with the full-source ZIP. Run your normal GitHub Actions image build and Portainer redeploy. Keep the existing persistent database and all Docker music/download mounts. No destructive database migration or music rewrite is required. The manual root refresh may re-index all unchanged songs from that selected folder and therefore take longer than a routine incremental cycle.

## Test coverage

Includes existing WASP Node regression tests and new integration tests covering local-first Spotify draft re-evaluation, owner-scoped playlist endpoints, administrative location access, SHA-256-verified repair, failure/authorization paths, folder-track deletion protection, safe filesystem inspection and admin recreation's local-first precedence. Live ZimaOS application builds and end-to-end audio stream verification require an actual deployment.
