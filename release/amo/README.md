# Firefox Add-ons update 1.2.0

The existing listing is [VTM - Visual Tab Manager](https://addons.mozilla.org/firefox/addon/vtm/). The add-on ID is `visual-tab-manager@extension`.

Build with `pwsh -NoProfile -File scripts/package-firefox.ps1` at the repository root. Submit `dist/visual-tab-manager-1.2.0.zip` from **My Add-ons → VTM → Upload New Version**. The ZIP contains the same readable HTML, CSS and JavaScript as `src/`. The build copies these files as-is and includes the MPL-2.0 license. There is no transpilation or minification. If reviewers request a source archive, provide the matching source revision and this build command. Release notes and bilingual listing copy are in [listing.md](listing.md).

## Reviewer notes to include

- Open a normal HTTP(S) page. Choose **Select element** from the VTM toolbar menu, pick an element, and verify that the snapshot appears in **Manager**. **Capture area** uses a drag selection on the active page.
- Open **VTM2** to switch tabs. Once a preview exists for an open tab, hover its row to view it. The options for showing or cycling previews are in **Settings**.
- In **Settings → Backup**, export a JSON backup and import it. Reimporting the same file skips existing snapshot IDs.
- Automatic capture and page-level shortcuts are optional. They use site access granted by the user. Restoring a snapshot to its original Firefox container uses the optional `cookies` permission to select the recorded cookie store.
- Previews and domain configuration are stored locally. On update, legacy selectors and rules are read once from this add-on's Firefox Sync storage and copied to local storage. New preview capture is disabled in private browsing. No account or network service is needed for review.
