# Visual Mihomo

A single Windows CLI with a bundled local Web UI. No administrator rights, Bun installation, Windows service, WinHTTP change, or TUN support is needed at runtime. The first launch can download the supported core and Geo assets; later launches reuse the installed files.

```powershell
bun run build
# Place dist\visual-mihomo.exe in $HOME\.local\bin (on PATH).
visual-mihomo setup --config 'D:\path\to\profile.yaml'
visual-mihomo
```

Use `setup --core <path-to-mihomo.exe>` to import a trusted local core instead of downloading it. For offline setup, place `geoip.metadb` (or `geoip.dat` in DAT mode) and `geosite.dat` beside the source config first. `visual-mihomo setup --config <yaml> --no-system-proxy` disables automatic Windows proxy injection at startup. Running `visual-mihomo` with no arguments starts the service in the foreground and prints the panel address in the terminal; in compatible terminals you can Ctrl+click the link. A retained browser tab reconnects on the same address without a refresh.

First-time downloads report progress in the terminal. A connection that stops sending data for 30 seconds is canceled; a slow but active download may run for up to 20 minutes per file.

The service stays in the foreground. Closing the tab does not stop the core. Use `visual-mihomo stop` or Ctrl+C; `visual-mihomo recover` retries restoration and checks for an owned orphan after an unclean exit. A detached watchdog attempts the same recovery if the CLI is killed. If an external tool takes over the proxy, Visual Mihomo reports the conflict instead of replacing its settings or deleting the recovery record.

## Configuration and backup

Open **配置与备份** to validate a local UTF-8 `.yaml`/`.yml` file or a complete Clash/Mihomo profile from a public HTTPS subscription URL. The URL must use the default HTTPS port and resolve to a public IPv4 address; its text is not saved or logged, and imports are not refreshed automatically. After validation, choose **下次启动时启用** and stop/relaunch `visual-mihomo` when ready. Neither validating nor scheduling replaces the active runtime config. Imported YAML is stored locally and may contain credentials; handle it like the original file.

**创建备份** writes the installed GEO files and `geo-manifest.json` into a new subdirectory of the existing absolute local folder you provide. For **校验并安排恢复**, enter that subdirectory (not its parent). A valid backup is staged locally and restored before the next CLI launch starts Mihomo. The manifest and SHA-256 checks reject incomplete or modified backups. Only the listed GEO files are replaced; the proxy configuration and other local data are not part of the backup.

## Local files

`visual-mihomo paths` shows the selected data root (default `$HOME\.visual-mihomo`, override with an absolute `VISUAL_MIHOMO_DATA`). It holds `bin\mihomo.exe`, generated `runtime\config.yaml`, Geo data, logs, settings and proxy journals. The imported YAML is not edited. File-based providers need their referenced files beneath the managed runtime directory. Custom listeners or tunnels are not supported. Local configs, logs and recovery records can contain sensitive information; do not share or commit them.

Manual node choices made in the panel are saved in `selections.json` per source profile and applied again after reload or restart. The source YAML is not modified.

The web UI is `http://127.0.0.1:8910`. The core API is bound to `127.0.0.1:9090` without a secret, so other local processes can still access it. On healthy startup the user proxy points to the configured local HTTP or mixed port. An independent 30-second health check retries the control API before restarting an unhealthy core. Bounded startup failures trigger proxy recovery.

```powershell
bun test
bun run build
```

For a manual Windows acceptance test, record the initial Internet Options settings, enable the proxy, then use Stop or kill the CLI and check restoration (including PAC, bypass and automatic detection). Begin with `setup --no-system-proxy` together with the config on machines where proxy settings are managed by policy.
