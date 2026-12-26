# ADR 0001: Cross-platform print and scan backends

- Status: milestone 1 implemented; engine choices for later milestones are **proposed** until the spikes below pass on real hardware.
- Update: the first Windows backends use the Windows PowerShell built into the OS (spooler and WIA automation) instead of the .NET sidecar below, so users install nothing extra. They are experimental and flatbed only; see the compatibility table in `docs/hardware.md`. NAPS2 remains the option for TWAIN, eSCL, feeders and duplex.
- Related: [upstream issue #14](https://github.com/Florian-Cullmann/openwebprint/issues/14) (Windows support). Its constraints apply: keep the `Provider` interface, no WSL, Docker, Electron or system Node.js, and no unnecessary administrator rights.

## Context

One `HardwareProvider` did CUPS printing, SANE scanning and discovery. It had no way to add a second engine, and on Windows it probed for tools that do not exist there. CUPS and SANE work well on Linux, macOS and Docker and are covered by tests, so they stay.

Hardware support is always relative to the **server**. A printer or scanner attached to a computer that only runs the browser is not reachable. A companion agent for client-side hardware is possible later and is out of scope.

## Architecture

```mermaid
flowchart TB
  UI[Browser] --> API[Fastify API] --> Service[Service: jobs, documents, limits]
  Service --> Provider[Provider interface]
  Provider --> Demo[DemoProvider: demo mode only]
  Provider --> Orch[HardwareOrchestrator]
  Orch --> PB[PrinterBackend registry]
  Orch --> SB[ScannerBackend registry]
  Orch --> DS[Discovery sources: mDNS, host snapshot]
  PB --> CUPS[CUPS - implemented]
  PB -.-> Spool[Windows spooler - planned]
  SB --> SANE[SANE - implemented]
  SB -.-> NAPS[NAPS2 - planned]
  Spool -.-> Side[.NET sidecar over stdio]
  NAPS -.-> Side
```

A new address goes to the first backend of that kind that accepts it. A saved device always uses the backend named by its persisted `provider` id. If that backend is unavailable the device reports `unknown`; there is no fallback to another engine or to demo.

## Backends by operating system

|                   | Linux / Docker                       | macOS                                               | Windows                                   |
| ----------------- | ------------------------------------ | --------------------------------------------------- | ----------------------------------------- |
| Printing          | CUPS (implemented)                   | CUPS (implemented)                                  | Existing Windows queues (planned)         |
| Scanning          | SANE with sane-airscan (implemented) | SANE (implemented); NAPS2 Apple and eSCL (proposed) | NAPS2 WIA and eSCL, then TWAIN (proposed) |
| Network discovery | mDNS, SANE's own                     | mDNS, SANE's own, host helper for Docker            | mDNS; OS queues and WIA (planned)         |

## Scanner engine

**Proposed: NAPS2.Sdk for Windows and macOS. Keep `scanimage` for Linux and Docker.**

Checked against the NAPS2 source (commit `db7a65f`):

- It has WIA, TWAIN, Apple, SANE and eSCL drivers behind one `ScanController`, and targets `net8`, `net10.0`, `net462` and `net10.0-macos`.
- Capabilities are modelled per paper source (flatbed, feeder, duplex) with resolution lists, bit depths and scan area. Mapping: sources, `DpiCaps.Values` to `resolutions`, bit depths to `Color`/`Gray`/`Lineart`, scan area to `acquisitionArea` in mm. A missing value stays unknown.
- `ScanOptionsValidator` silently fills in Letter and 100 dpi and does **not** check options against capabilities. Our sidecar must validate first and always pass explicit values. `SupportsCustomPageSize` defaults to true and must not be read as verified.
- Its eSCL client accepts **any TLS certificate** by default and may fall back from HTTPS to HTTP. For `https` devices set `ClientRequireHttps`; offer trusted-certificate enforcement as an option, since most scanners use self-signed certificates.

Alternatives rejected: replacing SANE on Linux (same underlying drivers, adds a .NET runtime, risks working behaviour); writing WIA/TWAIN bindings ourselves (large effort, driver quirks already handled by NAPS2); a hand-written eSCL client in Node (a partial protocol implementation that NAPS2 makes unnecessary).

Not yet verified: how complete each driver's capability report is, TWAIN sources that insist on showing their own window, ARM64 driver availability, and macOS permissions for a headless Apple backend. TWAIN stays opt-in, behind WIA.

## Printer engine

- **Linux and macOS: CUPS, unchanged.** IPP Everywhere through `lpadmin -m everywhere`; older printers through existing queues or Printer Applications; IPP-over-USB through `ipp-usb` where installed.
- **Windows: print to queues the OS already has**, whether they use the Microsoft IPP class driver or a vendor driver. No queue creation, driver download or elevation. Render PDF pages in the sidecar (compare PDFium with `Windows.Data.Pdf` in the spike) and print through GDI, whose `StartDoc` returns the spooler job id. Read capabilities from PrintCapabilities, which lists each duplex binding edge. Report `completed` only on an explicit spooler confirmation; a job that merely disappears is `unknown`.
- **Direct IPP from Node: not planned.** It would need PWG raster generation and duplicates the OS print stack. PDF is never sent raw to a device that has not advertised it.

Driver policy matters here: Microsoft's [servicing plan](https://learn.microsoft.com/en-us/windows-hardware/drivers/print/end-of-servicing-plan-for-third-party-printer-drivers-on-windows) stops new third-party v3/v4 drivers on Windows Update (January 2026), prefers the IPP class driver (July 2026) and limits later driver updates to security fixes (July 2027). Printing through existing queues covers both kinds.

## Sidecar

One .NET process per operation at first, started by Node from a fixed path inside the installation:

- request: one JSON object on stdin (`protocol`, `op`, `driver`, `deviceId`, `options`, `outputDir`, `pageLimit`); `cancel` can follow;
- replies: one JSON event per line on stdout (`device`, `capabilities`, `page`, `error` with a stable code, `done`);
- pages: `page-N.png` in the job's private directory, matching the current pipeline.

Standard pipes are private to parent and child, so there is **no listening socket to authenticate**. Named pipes and Unix sockets are unnecessary unless the process has to outlive the server. If start-up or discovery latency proves too high, keep the same protocol on a long-lived child.

## Device model

Milestone 1 changes neither the shared model nor the database. Later:

- widen `Device.provider` with `winspool` and `naps2`; addresses such as `winspool://<queue>` and `naps2://wia/<id>` (register these before SANE, which accepts any `name:value`);
- add an optional `compatibility: { level, reasons[] }` (discovered, reachable, probed, supported, partial, unsupported, unavailable). Discovery alone never exceeds `discovered`;
- devices are JSON rows, so no SQL migration is needed; bump the scan-capability cache version. Downgrading after adding new backends is not supported;
- paper sizes (A4, Letter, A5 only), trays and finishing need their own contract change.

## Discovery

Keep mDNS `_ipp`/`_ipps`. Add `_uscan`/`_uscans` only together with a backend that can configure those results. WSD comes from sane-airscan or from Windows itself. No address-range scanning. Manual entry stays. Every result is untrusted input.

## Security

Existing authentication and origin checks are unchanged. The sidecar adds: no shell, no device ids in process arguments, schema validation and size limits on its output, page names checked against `page-N.png`, timeouts and forced termination. It runs as the signed-in user, not as a Windows service.

**Windows-specific:** Node file modes and `umask` do not restrict access there. Before claiming private storage, data must live under the user's profile and its ACLs must be tested.

## Licensing

- NAPS2 SDK libraries are LGPL-2.1-or-later. Publish the sidecar **without** single-file bundling, trimming or NativeAOT so users can replace them, and ship the licence texts and a link to the exact source.
- The NAPS2 application and console are GPL-2.0-or-later: do not ship or invoke them.
- Listed dependencies are MIT or Apache-2.0 (NTwain, WIA, PdfSharp, SharpZipLib, ZXing.Net, SixLabors.Fonts, GrpcDotNetNamedPipes). Audit the full resolved package graph before the first release, and do not upgrade SixLabors packages without rechecking their terms.
- Do not bundle SANE backends (GPL) into macOS packages; keep using a system installation.

## Packaging

Linux and macOS archives and Docker are unchanged. Windows: per-user portable zip first, then an installer, each with private Node.js, Windows `sharp` binaries and a self-contained .NET publish per architecture, built and tested on Windows runners. The macOS Apple backend needs a macOS build with the .NET macOS workload. Unsigned builds must be labelled unsigned. ARM64 is supported only once tested.

## Risks

- Physical evidence is a single user report (Windows, Canon MG4200, printing and flatbed scanning).
- Vendor drivers can hang or show windows; process isolation limits but does not remove this.
- The sidecar makes packages larger and adds a second toolchain.
- Windows job completion will often stay unconfirmed.
- CUPS 3 [plans to drop PPD drivers](https://github.com/OpenPrinting/cups/wiki/Roadmap), which affects legacy printers on Linux.

## Milestones

Sizes are relative (S, M, L), not calendar estimates.

| #   | Milestone                                     | Size    | Done when                                                    |
| --- | --------------------------------------------- | ------- | ------------------------------------------------------------ |
| 1   | Backend registries, platform selection        | S       | Implemented                                                  |
| 2   | Sidecar protocol and NAPS2 spike (WIA, eSCL)  | M       | Contract tests pass; capabilities recorded from real devices |
| 3   | Windows scanning, then TWAIN                  | L       | Flatbed, ADF and duplex verified on hardware                 |
| 4   | Windows printing                              | L       | Real prints, cancel and honest status                        |
| 5   | Windows packaging and CI                      | M       | Install, update and uninstall tested on Windows              |
| 6   | macOS Apple backend                           | M       | Verified on Intel and Apple Silicon                          |
| 7   | Compatibility state and diagnostics in the UI | M       | Each device explains its level                               |
| 8   | Hardware validation registry                  | ongoing | Model, OS, backend, functions tested on real hardware        |
