# Changelog

## 1.2.0

Changes since the Firefox Add-ons release 1.0.1.

### Added

- VTM2 for finding and managing open tabs, with pinned-tab sections and previews on hover.
- Area capture with a configurable keyboard shortcut.
- Local JSON backup and restore of snapshots, domain rules, selectors and settings.
- A thumbnail-only archive mode that reveals details and actions on hover or keyboard focus.

### Changed

- VTM2, the archive and settings share one manager. Updated the toolbar menu and added a three-way theme selector.
- Preview images load when needed. Archive metadata and images are stored separately, and a hidden manager view releases preview images.
- Domain rules and selectors are saved locally. On first access after an update, VTM copies the previous configuration from Firefox Sync.
- Archive retention runs while the manager is closed. Capture checks the originating tab and page before saving a preview.

## 1.0.1

Published on [Firefox Add-ons](https://addons.mozilla.org/firefox/addon/vtm/versions/) on 20 April 2026. Included page-element capture, per-site rules and a searchable local preview archive.

## 1.0.0

Initial Firefox extension source in the GitHub repository.
