# Using openwebprint

[Back to the README](../README.md) · [Installation](installation.md) · [Self-hosting](self-hosting.md)

This guide describes the current `main` branch. For the current packaged release, see the [beta.4 release notes](releases/v0.1.0-beta.4.md).

## Setup and language

Choose **Try demo** to explore simulated devices, or **Start setup** to connect your own hardware. Demo printing never reaches CUPS, and demo scans are labeled sample documents. Hardware mode never falls back to simulation.

Use the compact **EN / DE / PT-BR** button during setup, sign-in, or normal use to switch between English, German, and Brazilian Portuguese. The preference is saved in this browser; dates, numbers, and plural forms follow the selected language. See the [translation convention](../CONTRIBUTING.md#translations) for detection and fallback rules.

Setup searches for compatible printers and scanners, lets you choose which to connect (or add one manually), then asks for a writable scan storage folder on the server. You can continue without devices and add them later under **Devices**. Setup progress survives restarts.

To leave the demo, click **Remove demo data** in the banner. This deletes demo devices, jobs, and scan files, waits for running demo operations to finish, and opens real device discovery. Accounts and any existing hardware records are preserved. Existing configured installations keep their current mode when upgrading.

## Editing a device

Under **Devices**, choose the pencil beside a printer or scanner to edit its name, location or address. New jobs use the updated name. Earlier jobs keep their recorded device name, and you can still append pages to scans made with that scanner.

An address change checks the new destination before saving. Wait for active operations to finish. If a print is marked **Unknown status**, check its outcome in CUPS or at the printer. Once verified, you can delete the unconfirmed job in **Jobs** to unblock the address change. Deleting a job also removes its retained document.

An open print dialog asks you to confirm a changed printer address before submitting. If the destination changes while a file is uploading, the upload is rejected so you can review the new address. An open scan dialog reloads the scanner settings when its address changes.

## Connection interruptions

Status reads stop waiting after 30 seconds, including when a response starts but never finishes. Overview, job history, and active scan polling show a connection message and resume automatically when a later read succeeds. Print and scan submissions are never automatically repeated.

## Printing

Review a PDF or image before printing, browse its pages, zoom in to inspect small text, and set printer, color, sides, paper size, and copies. Drag with a mouse, swipe, scroll or focus the preview and use arrow keys to move around an enlarged page. **Fit page** restores the full page; changing pages or documents resets zoom and position. Preview zoom does not change print settings. Open the retained document again from Jobs after submission. See the zoomed preview on [desktop](images/preview-zoom.png) and [mobile](images/preview-zoom-mobile.png).

Choose **Print** in a saved scan or retained document preview to select a printer and review its current options without downloading and uploading the PDF. Each confirmed submission creates an independent job; changing or deleting the source does not change that job. Files follow the instance retention policy (seven days by default). If the original print outcome is unknown, check Jobs and the printer first: reprinting may produce duplicate output. See [printing a saved scan](images/saved-document-print.png).

Print all pages by default, or choose **Custom range** (for example, `1-3, 7`) and optionally filter to odd or even original page numbers. The filter applies within the range; overlapping entries print once in document order. The summary lists the pages per copy before submission. Both the browser and server reject invalid, out-of-bounds, or empty selections. The preview shows the full source document; the retained print PDF contains only the submitted pages. Duplex pairs consecutive selected pages without gaps for skipped pages, leaving a blank back for an unpaired final page. Odd/even filtering is not a manual duplex workflow. See [page selection](images/print-page-selection.png).

**Scaling** defaults to **Fit to page**. Choose **Actual size (100%)** to request the PDF's original dimensions without fitting it to the selected stock. PNG and JPEG uploads need usable physical resolution metadata (DPI); if the image has none, use a PDF with the intended dimensions or choose Fit to page. Actual size is unavailable when the CUPS queue does not advertise it. Content outside the printable area may be clipped even if it fits on the sheet. The document preview does not show the final sheet layout or printer margins.

Jobs show the scaling used for that submission. When reprinting a retained document, scaling applies to the saved PDF, not the original upload. For example, a PNG first printed with Fit to page was already placed on an A4 PDF; upload the original image with Actual size to use its original dimensions.

Single-sided, long-edge duplex, and short-edge duplex are offered only when the printer advertises support. A4, A5, and Letter are available only when supported by its CUPS queue. If sides or paper capabilities cannot be retrieved, printing is blocked instead of guessing. See [printer setup](hardware.md#printers).

## Scanning and editing

Review, crop, rotate, reorder, or remove scanned pages, download or print the PDF, or scan another page. A scan must keep at least one page; delete the scan from Scans to remove the entire document. The sample document is clearly marked as simulated; hardware mode uses the actual scanner output. See the multi-page editor with bounded thumbnails on [desktop](images/scan-thumbnails.png) and [mobile](images/scan-thumbnails-mobile.png).

On a multi-page scan, choose **Check for blank pages**. The server checks the saved crop and rotation on this instance. You can cancel while it works. Higher **Sensitivity** suggests more pages. Open **Preview** to inspect a suggestion at full resolution, select the pages to remove, then confirm **Remove selected pages**. At least one page must stay. The suggestions clear after a page edit or append.

The check uses a reduced-size image. Very faint text or tiny marks can be missed, especially at high sensitivity. Paper texture, borders and scanner shadows can also keep an empty page from being suggested.

Use the **Download** button and its arrow to choose **PNG**, **JPEG**, or **PDF**. PNG and JPEG export one selected page with its saved crop and rotation at full resolution; choose the page in the dropdown for multi-page scans. PNG is lossless and preserves transparency. JPEG uses a white background and a fixed 90% quality. PDF downloads the entire document. Image filenames contain the scan ID and current page number. Exports leave the original scan and PDF unchanged and follow the same access and expiry rules. See the download choices on [desktop](images/scan-download.png) and [mobile](images/scan-download-mobile.png).

Collect up to 100 scanned pages in one PDF. **Scan another page** appends one page; select a scanner-advertised ADF or duplex ADF source and use **Scan multiple pages** to read a feeder batch. Rotate each page clockwise in 90° steps and reorder by dragging or with the arrow buttons; changes are saved automatically. Reopen the scan to add or edit pages. New scan PDFs preserve physical page dimensions, including crops and pages appended at different resolutions; see [legacy scan sizing](hardware.md#scanners). Failed follow-up scans keep the previously saved document.

Closing the scan dialog leaves acquisition running; choose **Cancel scan** to stop it. Cancellation discards the current operation's new pages and keeps previously saved pages. A single-page operation can run for up to 120 seconds, a feeder batch for 10 minutes. After a failed batch, **Scan incomplete** can offer fully acquired pages to keep or discard. See [scanner options, cropping, recovery, and legacy page sizing](hardware.md#scanners) for details and physical-hardware verification limits. OCR is not implemented.

If a scan submission cannot be confirmed (for example, the connection drops after the server accepts it), scanning may already have started. The dialog blocks further acquisitions and edits. Close it and check **Jobs** and the scanner before starting again or reopening the saved scan to add pages. Retrying can scan or append pages twice. Definite validation rejections still allow you to correct settings and submit again.

### Scan both sides with a single-sided feeder

1. Select the single-sided feeder under **Paper source** and enable **Manual two-sided scan**. Load the fronts according to the feeder marking and choose **Scan fronts**. The sheet limit shown reserves enough room for both sides within the 100-page document limit.
2. Turn the whole stack over and reload it so the feeder scans the backs. Choose **Scan backs**. You can close the dialog and reopen the draft from **Scans** or **Jobs**, including after a server restart. The draft expires at the date shown.
3. In **Review page pairs**, step through the sheets. The numbers next to each image show its position in that pass. Choose the back-side order and clockwise rotation to match the originals. If the counts differ, inspect the unpaired pages and explicitly choose to keep them, or discard the backs and scan that pass again.
4. Choose **Save page pairs** to create the PDF or append the reviewed pages to the existing scan. **Discard draft** removes both passes. If the back pass fails or is canceled, the front pass remains available. A failed pass can also offer complete pages acquired before the failure.

## Export selected scans

In **Scans**, use the small checkbox at the top-left of a preview to select saved PDFs. The export toolbar appears only once at least one scan is selected; choose **Download ZIP** to hand over those documents together. Clearing the last selection hides the toolbar again. Selection stays across history pages and Grid/List views; review or remove off-page selections before downloading. The limit is 50 PDFs totaling 100 MiB. Changed, expired or missing scans stop the export with an explanation rather than being silently skipped. Clear the selection to start over; leaving Scans or changing mode clears it too. Downloads can be canceled and expire after two minutes (or earlier when a source expires), so use smaller batches on slow connections. Source documents and their retention dates stay unchanged. This exports PDFs as separate ZIP entries; it is not an instance backup.

## History and previews

Jobs distinguish queued, processing, awaiting review, completed, canceled, failed, and unknown outcomes. Cancel active prints or scans; delete completed records and their files when no longer needed. Jobs submitted outside openwebprint are not imported. Removing a device leaves its CUPS queue intact.

- Scan gallery and editor thumbnails fit within **512 × 512 pixels**, without enlarging small pages. Editor images load on demand; cropping still uses original pixels and PDF exports retain their resolution and physical size. Thumbnails are cached on disk in private `DATA_DIR/files/<job-id>.thumbnails` folders, one current crop/rotation variant per requested page. Unchanged pages keep their cached images across reordering and appended scans; obsolete variants are removed after saved edits and at startup. Deletion, expiry, and demo removal also remove these caches. Image responses use `Cache-Control: no-store`, like other private API responses.

- Jobs show **50 records per page**; Scans show **30 scans per page** in either grid or list view. The browser remembers your scan view choice. **Search scans** finds titles across the complete scan history as you type (after a short pause), ignoring case and matching literal text, including punctuation. It searches metadata, not document contents/OCR. Changing or clearing the query returns to the first page; Previous/Next keeps the query. See the search on [desktop](images/scan-search.png) and [mobile](images/scan-search-mobile.png). The pagination shows your current range, the total matching records, and the current/total pages. Use Previous/Next to reach older records. Job status filters apply to the entire history; Scans has its own listing. New jobs appear on the first page without shifting the cursor for older pages. Overview shows recent activity. File expiry removes documents, not history records. History is local SQLite data; it is not an analytics service.

Files expire under the [instance retention policy](self-hosting.md#storage-backups-and-access-recovery), seven days by default. Expiry removes documents, not their history records. Download important documents before they expire.

### Document titles and history filters

Open a saved scan preview and choose **Rename scan** to enter a title of 1–120 characters. Titles are trimmed; empty titles and control characters are rejected. **Save title** changes the metadata only: page edits, PDF contents, document identity and the original expiry date stay the same. Titles remain searchable after a reload. If someone else changes a title first, reopen the preview before renaming again. Wait for active scan/edit operations to finish before renaming.

Both **Scans** and **Jobs** support live title search in a compact toolbar. Use the × in the search field to clear it; the grid/list icons switch the scan view. Choose **Filter history** to combine a device, an individual status and a creation-date range. Collapse the filter panel to give documents more room; active filters remain applied and the toolbar indicates them. Device choices include devices referenced by older jobs, even after removal from setup. Dates include the entire selected day in your browser's time zone; the end date is inclusive. Search and filters cover the complete history, with pagination and totals limited to matching records. Changing a criterion returns to the first page; clearing the search keeps the other filters, and **Clear filters** keeps the search. Switching job tabs resets the search and filters and applies that tab's status group.

Renaming or filtering never restores expired files or extends their retention. These controls use the existing shared-instance access rules; all authenticated users can rename scans.

![Compact history toolbar with active filters collapsed](images/history-compact.png)

![Combined history search and filters with a synthetic document](images/history-filters.png)

## Job notifications

In **Settings → General → Job notifications**, choose **Enable notifications** to request browser permission. HTTPS (or localhost) and a supporting browser are required. Blocked, unavailable and unsupported notifications fall back to in-app job updates. Some mobile browsers cannot display these system notifications; the app reports display failures. No external push service is used. See the [notification settings](images/job-notifications.png).

Keep the application open: each tab follows only print and scan operations started there, polling those jobs every five seconds even in a background tab when notifications are enabled and permission is granted. Browsers may delay background timers or suspend tabs. Reconnection reconciles tracked jobs once, without importing historical jobs. Demo messages are explicitly marked. Clicking a notification opens its job; messages omit document titles, device names and error details. Provider-reported print completion does not confirm physical output; unknown outcomes are reported as unconfirmed. Each operation produces at most one outcome notification; consult Jobs for subsequent status changes.

Preferences apply to this browser and current user/mode. Tabs own separate jobs, preventing duplicate notifications without a tab leader or takeover. Reloading/closing the originating tab ends tracking. Signing out, removing demo data or changing the preference clears pending updates and closes existing system notifications (also in other open tabs). Re-enabling starts fresh and never replays old outcomes. In-app updates retain the latest five outcomes until dismissed or tracking is reset. The browser’s notification permission remains under its site settings.

## Users and passwords

Create users under **Settings → Users** (`/settings/users`). Adding the first user enables login immediately, including for the creator. All users can manage the instance and access its devices/documents. Removing the last user disables login again. Signed-in users can change their own password under **Settings → Users** by entering their current password. The current browser receives a new session and stays signed in; all other sessions for that account are revoked. Passwords must not be empty. There are no length or character-composition requirements. Existing accounts are preserved when upgrading; legacy sessions expire once during the database migration.

## Pages and settings

Pages have shareable URLs and support refresh and browser back/forward navigation: `/overview`, `/devices`, `/jobs`, `/scans`, `/setup` (during onboarding), and `/login` (when login is enabled). `/` redirects to `/overview`.

Settings use a horizontal menu with their own URLs:

| Category   | URL                    | Contents                                                                                 |
| ---------- | ---------------------- | ---------------------------------------------------------------------------------------- |
| General    | `/settings/general`    | Operating mode, scan storage, document retention, job notifications, project information |
| Users      | `/settings/users`      | Manage users and passwords; enable or disable login by user count                        |
| Appearance | `/settings/appearance` | Light, dark, or system theme                                                             |
| Hardware   | `/settings/hardware`   | Prerequisites, diagnostics, compatibility, and driver guidance                           |

`/settings` redirects to General. Fastify serves the React entry point for page URLs; `/api/*` remains a separate API namespace.
