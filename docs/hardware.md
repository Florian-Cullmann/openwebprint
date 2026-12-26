# Hardware guide

openwebprint talks to **CUPS** for printing and **SANE** for scanning. The application does not contain proprietary device SDKs. Hardware support depends on the model, firmware, enabled protocols, host drivers, and network.

## Supported protocols

Devices from different manufacturers use the same CUPS/SANE integration. Compatibility depends on the capabilities exposed by each model:

| Device capability                  | Print path                                | Scan path              |
| ---------------------------------- | ----------------------------------------- | ---------------------- |
| IPP Everywhere / AirPrint + eSCL   | CUPS `everywhere`                         | sane-airscan eSCL      |
| IPP Everywhere / AirPrint + WSD    | CUPS `everywhere`                         | sane-airscan WSD       |
| Older CUPS/SANE-compatible model   | Existing queue with an appropriate driver | Installed SANE backend |
| Unsupported proprietary-only model | No automatic fallback                     | No simulated success   |

Check the [sane-airscan compatibility list](https://github.com/alexpevzner/sane-airscan#compatibility) and your device's manual. Enable AirPrint/IPP, eSCL, or WSD scan in the device's web interface where supported. Wi-Fi Direct, guest Wi-Fi isolation, VPNs, and different VLANs can prevent discovery.

## Brother-specific notes

For example, the upstream sane-airscan compatibility list includes Brother MFC-L2750DW with eSCL and WSD, MFC-L2700DW with WSD, and ADS-2700W with WSD. These are **upstream reports**, not certifications from openwebprint. The Brother pair in demo mode is a simulation, not evidence of a hardware test.

The Docker image includes the open-source `printer-driver-brlaser` package for some older monochrome Brother models. It is **not** automatically selected: automatic creation uses the CUPS `everywhere` model. For legacy devices, configure a queue with an installed suitable driver outside the app, then import it. Vendor Brother `brscan` packages are not bundled; install them on a native host only if your particular model needs them and you accept their licensing. Driverless devices need none of these packages.

## Compatibility

| System                 | Printing         | Scanning          | Evidence                                                                                                                                |
| ---------------------- | ---------------- | ----------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Linux                  | CUPS             | SANE              | Automated tests and virtual devices; see the validation notes below                                                                     |
| macOS                  | CUPS             | SANE              | No new hardware check since the backend split                                                                                           |
| Windows (experimental) | Installed queues | WIA, flatbed only | One user report: Canon MG4200 series over the network, printing and flatbed scan working. Windows version and architecture not recorded |

One working device does not establish compatibility with others. Android and iOS are browser clients only.

## Hardware validation

Brother DCP-L2620DW: real Bonjour discovery and printing were confirmed during development, including a user-observed printed page. SANE successfully queried its eSCL scan options over both HTTP and HTTPS. Physical page scanning has not yet been confirmed for this model. These observations do not certify other models or firmware versions.

## Printers

1. Choose **Start setup** on a fresh installation, or **Remove demo data** in the demo banner. Select discovered devices, or add their addresses manually. The Docker hardware profile provides Linux host networking; it does not bypass the browser setup choice.
2. Open **Devices → Add device → Discover devices**.
3. Discovery lists existing CUPS queues and `_ipp._tcp` / `_ipps._tcp` mDNS advertisements. SANE scanners appear separately.
4. Add a device. New IPP devices are probed/configured with `lpadmin -m everywhere`. A failure is returned as an error and does not become a pretend device.
5. Alternatively enter an address manually:

```text
ipp://192.168.1.50:631/ipp/print
ipps://printer.example.lan:631/ipp/print
cups://Brother_Office
```

The precise path comes from the printer's manual or its mDNS `rp` record; `/ipp/print` is common but not universal. Only `ipp://` and `ipps://` URIs without embedded credentials, query strings, or fragments are accepted for new queues. Existing local queue names must contain only letters, digits, `_`, `.`, or `-`, and cannot start with `-`.

On a native host, verify CUPS first:

```sh
lpstat -h localhost:631 -r
lpstat -h localhost:631 -v
lpoptions -h localhost:631 -p YOUR_QUEUE -l
```

If queue creation requires administrator authentication, create the queue using your operating system's printer settings, and import `cups://YOUR_QUEUE`. openwebprint does not store CUPS admin passwords. Remote CUPS authentication, Unix socket targets, raw port 9100, and LPD URLs are not accepted directly by the MVP. They can be configured behind an existing local CUPS queue where appropriate.

CUPS must report at least one supported A4/A5/Letter media size and an application-supported sides option for printing to be enabled. Color and each duplex binding edge are checked from IPP capabilities: only advertised single-sided, long-edge, or short-edge options are offered. Missing sides information is shown as unavailable and blocks submission until capabilities can be retrieved. A paused queue appears offline/held; a ready queue is the scheduler's report, not a physical device probe. This prevents inventing consumable levels or network reachability.

Editing a printer to use an existing `cups://QUEUE` checks the queue and reads its attributes. Changing to an IPP/IPPS address provisions a fresh driverless queue. Before switching, the new queue must report at least one supported color mode, sides option, and paper size. The former queue stays available to other applications. Editing a scanner address probes the new SANE ID and refreshes the saved source settings.

Removing a device does not delete CUPS configuration or external jobs. This also applies to `owp_…` queues that openwebprint originally created. Reimport an existing queue from discovery rather than creating duplicates for the same physical printer. Separate printer and scanner entries are intentional for multifunction devices.

## Scanners

SANE uses backend-specific device identifiers, not generic printer IPP addresses.

```sh
scanimage -L
scanimage --formatted-device-list='%d\t%v %m%n'
scanimage --device-name 'airscan:e0:Brother MFC-L2750DW' --all-options
```

Copy the exact identifier from your own system into the manual scanner form. Do not copy an example identifier and assume it matches your machine.

- `sane-airscan` discovers eSCL and WSD devices. Some Brother scanners expose WSD only.
- Manually configured airscan devices belong in `/etc/sane.d/airscan.conf`; consult the [upstream documentation](https://github.com/alexpevzner/sane-airscan).
- Native backend packages may use different names such as `brother4:…`.
- Scanner status is **Not checked** until a scan actually accesses the backend. Discovery does not prove the scanner is currently reachable.
- Paper sources, resolution choices (including ranges and step sizes), and exact color mode names are read from `scanimage --all-options`. The app saves settings per scanner and paper source during setup, including across restarts. Opening the dialog or switching sources uses those saved values and replaces unsupported selections with supported defaults. Missing or unknown settings are discovered on demand. Use **Refresh scanner settings** after a driver/device change or to retry discovery; a failed refresh shows the unknown fallback instead of retaining stale values. Ranges accept a DPI value within the displayed limits and step size; the application supports 1–9600 dpi. Before acquisition, the server rechecks the selected source and rejects unsupported settings; the job reports the failure without producing a document. If capabilities cannot be determined, the dialog explicitly labels the unverified fallback (150/300/600 dpi and Color/Grayscale for the unknown settings). The scanner may still reject those values. An empty discovered list means no selectable settings, so scanning is disabled. Demo mode always advertises 150/300/600 dpi and Color/Grayscale.
- Scan originals are limited to **80 megapixels per page**, before cropping or rotation. When SANE reports a writable current scan width and height in millimetres, the dialog shows that area and its expected pixel count. Combinations above the limit (for example A4 at 1200 dpi, about 139.2 megapixels) disable scanning and are rejected before acquisition. Lower the resolution (A4 at 600 dpi fits), or configure a smaller scan area on the scanner and refresh settings. Small areas can still use 1200 dpi. The server reapplies the checked width/height when scanning; placing a small original on a full-size flatbed or cropping afterward does not reduce acquisition size. Unknown, automatic, read-only, pixel-unit or incomplete geometry is explicitly labeled unknown; advertised resolutions remain available, but the actual image is still checked against the same budget. Unexpected oversized output produces a size/resolution error, is excluded from recovery, and preserves any previously saved pages on append.
- The resolution slider snaps to advertised discrete values or range steps, labels representative anchors, and shows the selected dpi. Two color modes use a labeled toggle; additional modes remain available in a selector. The scanner mode `Lineart` is labeled **Black and white (1-bit)** to distinguish it from grayscale; the original mode value is sent to the scanner. A single resolution or color mode is displayed as a fixed value. The native slider and color toggle support keyboard arrows as well as mouse and touch input.
- Source capabilities are queried again with `scanimage --source <advertised-name> --all-options`; default-source values are never treated as evidence for a different source. Select a source explicitly for batch scanning.
- Choose an advertised flatbed, ADF, or duplex ADF source. If the driver exposes a separate `--duplex` switch, **Scan both sides** is available for feeder sources. Drivers that use other option names may need configuration outside the app. Unsupported settings fail explicitly.
- **Scan another page** appends one page to the current PDF. **Scan multiple pages** uses SANE batch mode with the selected feeder until it is empty or the document reaches 100 pages. Page order follows the backend's front/back output order. The app never substitutes a flatbed scan when a feeder is unavailable.
- Each PDF page preserves its physical size using the pixel dimensions and acquisition DPI recorded for that page, without added borders or fitting it into A4. Appending at another resolution does not rescale earlier pages. Legacy pages use valid image DPI metadata when available; pages with unknown DPI keep the previous fit-within-A4 scale when regenerated. Previously exported PDFs are regenerated only on an edit or append. The scan dialog shows all saved pages, with clockwise 90° rotation, drag and drop, and arrow buttons for keyboard/touch reordering. An insertion line marks the drop position while the other pages move gently to preview the order. Reduced-motion preferences disable the animation. Changes update the PDF and first-page preview after dropping. **Crop page** opens the original in its current rotation: drag corners to resize, drag inside to move, or drag outside to select a new rectangle. Labeled pixel fields provide keyboard control; coordinates refer to the original before rotation. **Apply crop** publishes the selection, **Cancel crop** discards the draft, and **Reset crop** restores the full original while keeping rotation. Crops persist when reopening a scan and shrink the exported page dimensions without adding empty borders. Edits always start from retained original images, which expire or are deleted with the document. A failed batch or append preserves previously saved pages; fully acquired, valid new PNGs are offered under **Scan incomplete**, with their batch page numbers in acquisition order. Choose **Keep … pages** to append them to the saved PDF, or **Discard**. Missing, truncated and undecodable images are excluded. The acquisition error remains visible after keeping pages because the batch was incomplete. A failed recovery leaves the previous PDF and the recovery available for retry. Pending recovery blocks further appends and edits to that document. Closing/reopening the scan or restarting the server preserves the choice. Recovery expires with the scan’s creation-based retention deadline, and discarding, deleting the scan, expiry, or removing demo data cleans up the private images. An acquisition interrupted by server restart before recovery was prepared discards unpublished output and reports the interruption. Empty feeders produce an explicit error.
- To validate manual two-sided scanning on a physical feeder, mark two sheets “1 front”, “1 back”, “2 front”, and “2 back”, with an arrow pointing up on each face. Use the single-sided feeder source and follow the two-pass instructions. Check the preview and the downloaded PDF for sheet order and upright arrows. Record the scanner model, driver, source, stack orientation and whether reversing or rotating the backs was needed. Reload orientation depends on the paper path.
- These batch and duplex paths are covered with stubbed command/provider tests and demo browser tests; they have not been verified with physical ADF/DADF hardware.
- Only one scan per configured scanner ID runs at once. Single-page scans time out after 120 seconds and batches after 10 minutes. **Cancel scan** stops the current operation, discards all new pages from that operation (including completed feeder pages), and keeps previously saved pages, their PDF and preview. A canceled first scan has no document; a canceled append returns to the saved document, which can be extended again. Closing the dialog or choosing **Continue in background** keeps scanning; reopen the job to cancel it. If the new document was already published, completion wins and those pages remain saved. The app waits for the scanner process to exit before removing temporary files and releasing its device lock. Cancellation may leave paper in the feeder; check the device before restarting. Cancellation is covered by controlled provider/process tests and browser fixtures, not physical scanner validation. Reaching the 100-page limit may leave paper in the feeder; start a new document for the remainder.

For USB devices, the host must expose them through a working CUPS/SANE installation. Docker Compose deliberately does not mount `/dev` wholesale or use `privileged: true`.

## Docker networking

Supported deployment hosts are Linux and macOS. Windows printing and flatbed scanning are **experimental**, from a source checkout only, with one user report on real hardware (see [compatibility](#compatibility)). Windows installers, Docker Desktop, document feeders and duplex scanning are unsupported. Follow [#14](https://github.com/Florian-Cullmann/openwebprint/issues/14).

On **macOS**, first enable **Docker** under **System Settings → Privacy & Security → Local Network**. Without this permission, Docker Desktop cannot connect to LAN printers even if the Mac itself can reach them. See [Docker's troubleshooting guide](https://docs.docker.com/desktop/troubleshoot-and-support/troubleshoot/topics/#containers-cant-reach-devices-on-my-local-network). The permission takes effect without restarting Docker.

This permission allows direct device connections; it does not guarantee multicast discovery through Docker's bridge. If discovery remains empty, use the macOS helper below for automatic printer discovery, or **Add manually** with the printer's IPP address (for example, `ipp://192.168.1.50:631/ipp/print`; confirm the path/port in the device's manual or network advertisement), or use a native installation / Linux host networking. A printer already installed in macOS is not automatically installed in the container's separate CUPS scheduler.

The hardware Compose profile targets **Linux** and uses host networking so link-local multicast can work. The application itself binds to `127.0.0.1:3001`, CUPS to `127.0.0.1:631`. A local reverse proxy can expose the web app with TLS. Never expose the container's CUPS policy on a public interface: it intentionally trusts local clients inside this dedicated scheduler boundary.

The container starts its own private D-Bus and Avahi processes without mounting the host's D-Bus socket. An existing host mDNS daemon or CUPS scheduler can conflict. If port 631 is in use, prefer a native application installation using the host's existing scheduler. You can also run the image in bridge networking and manually add reachable printer IPs, but automatic discovery may be incomplete. Docker Desktop host networking differs from native Linux networking; eSCL/WSD and mDNS may require a real Linux host.

### Automatic device discovery with Docker Desktop on macOS

Use the optional host helper when the container cannot receive Bonjour multicast. It uses Apple's **Network.framework** (`NWBrowser`, TXT records, and service resolution) to discover actual IPP/IPPS and eSCL advertisements on the Mac. It does not import your installed printer list. A TCP connection resolves each advertised printer or scanner service to an IPv4 address usable inside Docker; no print data is sent. IPP/IPPS advertisements with the same device UUID appear once, preferring IPPS.

Requires Node 24/26 and Xcode Command Line Tools on the Mac (`xcode-select --install` if missing). From the repository root, keep this command running in a terminal:

```sh
npm run discovery:macos
```

In another terminal, start the bridge profile with the macOS override:

```sh
docker compose -f compose.yaml -f compose.macos.yaml --profile demo up --build -d
```

Open **Search again** in setup or Devices. A successful host search is labeled **Network discovery via macOS Bonjour.** Devices are candidates for you to select; finding them does not configure a CUPS queue, print or scan a document. Existing instance data and CUPS volumes are retained.

The helper must keep running alongside Docker. It atomically refreshes `.local/discovery/devices.json` every 10 seconds; Docker mounts only that folder, read-only. No extra HTTP port, API key, host D-Bus socket, or Docker socket is used. The inventory contains device names, addresses, and locations and is readable by local users so the container's unprivileged user can consume it. Do not put credentials or documents there. Results expire after 30 seconds if the helper stops; a clean Ctrl+C removes its snapshot immediately. The API rejects oversized, malformed, expired, future-dated, or unsafe snapshots. No addresses from your development network belong in the repository.

The bridge also browses `_uscan._tcp` / `_uscans._tcp`. Discovered scanners use sane-airscan’s direct `airscan:escl:NAME:URL` format so the container can probe and scan them without receiving the host’s multicast. Add a scanner separately under Devices, or use **Find and add a scanner** in the Scan dialog. The backend probes its actual options before accepting it. WSD-only scanners still need SANE discovery or explicit configuration; the Bonjour helper does not implement WS-Discovery. IPv6-only services are not currently exported because link-local interface scopes do not carry across the Docker boundary. For a Linux server, use the existing host-network profile without this helper.

To stop using the helper, stop it with Ctrl+C and recreate the service with the base Compose file only. Keep using both `-f` arguments when restarting the bridged setup. Rebooting the Mac requires restarting the helper; it does not install a login item or system daemon.

Named volumes retain `/etc/cups` and the CUPS spool. To supply custom SANE configuration, mount a specific trusted configuration file read-only. Back up volumes before changing them. Do not mount a user's whole home directory or the host Docker socket.

## Troubleshooting

Choose **Run diagnostics** in hardware setup or **Settings → Hardware** to check printing tools, CUPS connectivity, configured printer queues and scanner discovery. Checks run only when requested, share an in-progress run across clients and never run during snapshot polling. The view shows the completion time; a failed retry labels retained results as the previous check. Demo mode disables hardware diagnostics in both the UI and API (409), and contacts no real hardware. `/api/health` remains application liveness only.

With the official installer after beta.2, the report also shows a local `openwebprint hardware` command for the consent-based dependency setup. See [guided installation](installation.md#hardware-on-linux-and-macos). Native installations receive OS-specific recovery guidance; container prerequisites must be repaired in the container/host configuration. Checks distinguish missing software, service/backend failures, permissions, timeouts and empty searches. They never print, acquire a scan, change queues or install software. Each command has a timeout (2 seconds for the scheduler, 35 seconds for scanner discovery, 10 seconds for other probes) and bounded output. Only curated states and guidance leave the server; device names, addresses and raw command output are excluded. Successful discovery does not establish compatibility, and an empty scanner search is different from a failed search. The printer check lists configured CUPS queues, not all network printers. The POST endpoint `/api/hardware/prerequisites` uses the normal authentication and mutation-origin protections, including open access until an account is configured.

Run repairs on the server running openwebprint. Browser-computer tools and host-installed tools/queues outside a container do not satisfy container dependencies. Linux needs CUPS client/server, filters and SANE utilities, with sane-airscan/Avahi for supported network discovery. macOS supplies CUPS; existing Homebrew can install `sane-backends`. Vendor scanner drivers alone do not provide SANE support.

| Symptom                                   | Check                                                                                                    |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Device never appears                      | Same subnet, multicast enabled, guest-network isolation, VPN, Avahi, device protocol settings            |
| Mac can reach a printer but Docker cannot | Enable Docker's macOS Local Network permission; check VPN/firewall rules for Docker Desktop              |
| Printer is found but cannot be added      | Exact IPP path, IPP Everywhere support, CUPS queue-creation rights                                       |
| No selectable paper size                  | IPP capabilities unavailable or missing standard A4/A5/Letter media; inspect CUPS queue configuration    |
| Queue is ready but no page comes out      | Physical network/device state, paper, CUPS backend errors; queue readiness is not a ping                 |
| Print status is unknown                   | CUPS unavailable, response lost, or history purged; check queue before resubmitting to avoid duplicates  |
| Scanner is found but fails                | `scanimage --all-options`, supported mode/resolution, device permissions, firewall and eSCL/WSD settings |
| `lp` / `scanimage` is missing             | Install CUPS client tools / sane-utils on the server; demo mode does not need them                       |
| Browser write gets 403                    | `APP_ORIGIN` must exactly match the browser origin; proxy must preserve `Origin`                         |
| Login cookie is not stored                | `COOKIE_SECURE=true` requires HTTPS; align configuration and browser URL                                 |

Child process errors returned by the API omit raw stderr to avoid exposing local paths/addresses. Inspect CUPS logs (`journalctl -u cups` on many Linux systems) or run the relevant diagnostic commands yourself. Do not post scans, passwords, session cookies, or unredacted network details in public issues.

## Report a tested device

Please open a device compatibility issue with model, firmware, OS, CUPS/SANE versions, protocols, whether printing/scanning worked, and any tested options. State whether a result came from real hardware or demo. Include redacted diagnostics only. Successful hardware reports and failed-device reports are both useful.

References: [CUPS lp](https://openprinting.github.io/cups/doc/man-lp.html), [CUPS lpadmin](https://openprinting.github.io/cups/doc/man-lpadmin.html), [SANE scanimage](https://sane-project.gitlab.io/website/man/scanimage.1.html), [sane-airscan](https://github.com/alexpevzner/sane-airscan).
