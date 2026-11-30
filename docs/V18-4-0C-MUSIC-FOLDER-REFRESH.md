# WASP v18.4.0c — Music Folder Refresh Hotfix

**Admin → Music collection → Music Folders** now provides **Refresh** for each registered music root, including the default `/music` mount. Refresh starts an immediate, incremental scan of the selected folder without restarting the Docker container or rescanning all other roots. The progress bar tracks discovery and indexing, and overlapping scans are refused. A new full rescan token may still require all roots to be reindexed.

The administrator-only refresh API forwards requests through the existing Worker-to-loopback gateway using the installation's scanner secret. The gateway validates that the selected root is registered and is an actual Docker mount; it never creates a host path or deletes music. Existing track and playlist records and other roots' cached index entries are preserved.

**Important:** A Refresh button can scan *only folders listed in the Music Folders panel*. If the DMX-WASP downloader saves music to a different host directory, bind-mount that actual directory read-only into the WASP container, register its container path under Music Folders (unless WASP auto-detects `/dmx-wasp-downloads`), then refresh it. An example is `/dmx-auto` when mapped from a private SSD. Keep personal host paths in deployment-specific configuration, not public source or documentation.

Upgrade from v18.4.0b without deleting named volumes or your music. No database migrations. Verify one completed song appears after a folder refresh and a reload of **Songs**. The source-level tests do not establish that a local ZimaOS/Portainer mount is currently configured or accessible.
