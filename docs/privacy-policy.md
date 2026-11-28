# Visual Tab Manager privacy policy

Visual Tab Manager 1.2.0 stores data in your Firefox profile. It has no analytics and sends no data to a VTM server.

## What VTM stores

- **IndexedDB** holds your preview images and the associated page address, title, capture time and information used to restore the tab.
- **Local extension storage** holds domain selectors, capture rules, appearance, keyboard and other preferences. When upgrading from an earlier version, VTM reads its existing Firefox Sync configuration once and saves a local copy. VTM 1.2.0 writes domain configuration locally. Earlier values may still exist in Firefox Sync.
- **JSON backup** is a file you create and save yourself. It contains snapshot images, tab addresses, rules and settings. Anyone you give the file to can read its contents.

New previews are blocked in private browsing. Older snapshots may contain data saved by earlier releases. You can remove saved previews in the archive or clear the archive in settings.

## Firefox permissions

- `tabs` gives VTM access to the tab list and the information it needs to display, switch or restore tabs.
- `activeTab` and `scripting` let VTM interact with the current tab when you request a capture and run the selection interface.
- `storage` saves rules, preferences and other extension data.
- `alarms` enables archive retention checks when the manager is closed.
- Optional site access enables automatic capture and page-level shortcuts on eligible pages. VTM asks when you enable a feature that needs this access.
- Optional `cookies` access lets Firefox open a restored tab in its original container when available. VTM uses the permission for the container ID.

You can revoke optional permissions in Firefox's Add-ons Manager. For support, see the [VTM repository](https://github.com/Frugd/Visual-Tab-Manager).
