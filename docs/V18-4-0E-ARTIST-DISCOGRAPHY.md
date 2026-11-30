# WASP v18.4.0e — Complete artist discography hotfix

## What changed

- **All indexed releases on the artist overview:** The previous artist page silently limited the All, Albums, and Singles & EPs tabs to the first eight releases. Both Grid and List now show all matching indexed releases; the separate full-discography route remains supported.
- **Preserve edition-specific metadata:** A second, read-only list of the fetched catalogue's original track entries is retained for discography presentation. The music player continues deduplicating equivalent recordings for playback, but albums/singles that reference an equivalent recording on another local or peer catalogue are no longer dropped from the artist release list.
- **No duplicate entries for the same song on a single release:** Multiple local/peer sources of the same title, credited artist, and nearly identical duration collapse to one row *within that release*, preferring an online local recording. The same recording can still appear under two separate albums/singles.
- **Album link works for alternate editions:** Opening an album from the artist page can resolve a release that appears only in the original unmerged catalogue, and it can use that edition's more complete track listing when the deduplicated album page contains fewer tracks.
- **Correct counts:** The discography header displays the number of releases shown and total indexed releases. Sorting and type switches preserve the complete available set.
- **Fresh browser assets:** Bumps the app entry, style, and discography module cache versions to 18.4.0e.

## Scope and limitations

This is **a display/catalogue fix**, not a metadata discovery service. "All" means every release represented by tracks currently in WASP's local or connected peer catalogues, subject to the existing metadata grouping rules. It does **not** query Spotify/MusicBrainz for releases absent from the music library, import missing MP3 files, create missing songs, or remove existing delists. An artist or release unavailable from all local and peer catalogues still won't appear.

Audio files, track IDs, user accounts, playlists, database schema, primary peer preferences, and Tailscale/AWS bridge configuration are unchanged. No database migration or rescan is required. A catalogue refresh/reload can be needed if a peer's library changed recently.

## Upgrade

Apply the update-only ZIP over the **exact v18.4.0d** source in `KNDPZ/WASP`, or use the complete v18.4.0e source archive. Commit, check GitHub Actions, and rebuild/redeploy your ZimaOS Portainer stack. Keep all existing persistent Docker volumes, SSD binds and music mounts; do **not** use `docker compose down -v`.

To verify: visit an artist with more than eight releases, use the All, Albums and Singles & EPs filters in both Grid and List, and open an album that previously appeared in Search but not in Discography. Try playback. Both the overview and `/#artist/<artist>/discography` should now list every available release.

## Validation

- 237/237 Node tests passed, including seven new focused tests for 181 indexed releases, single/album filtering, the actual discography markup renderer, alternate-edition album navigation, and local-vs-peer duplicate handling.
- JavaScript syntax checks and ZIP integrity checks completed.
- Live ZimaOS deployment, real Powerwolf catalogue testing, and Chromium browser validation were **not** performed. Headless Chromium was blocked from loading the local test address by the execution environment. Runtime markup was verified with a Node VM test of the actual WASP rendering function.
