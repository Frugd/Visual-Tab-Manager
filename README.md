# Visual Tab Manager

Visual Tab Manager is a Firefox extension for finding open tabs and reopening pages from a local archive of previews. It can capture a page element chosen for a site or an area you select by hand.

[Install from Firefox Add-ons](https://addons.mozilla.org/firefox/addon/vtm/) · [Privacy policy](docs/privacy-policy.md) · [Changelog](CHANGELOG.md)

![VTM archive with saved page previews](docs/images/manager-overview.png)

## What you can do

- Search open tabs in VTM2, switch to one and see its saved previews.
- Browse, search and restore saved thumbnails in the archive.
- Configure a shortcut to capture an area and use rules to choose when to capture page elements.
- Export thumbnails, rules and settings to JSON and import them in another Firefox profile.
- Open VTM2, the archive and settings from a common header. The interface is available in English and Russian.

[VTM2 screenshot](docs/images/vtm2-overview.png) · [Settings screenshot](docs/images/settings-overview.png)

## Development

VTM targets desktop Firefox 142 or later. The HTML, CSS and JavaScript in `src/` run directly in Firefox.

1. Open `about:debugging#/runtime/this-firefox`.
2. Select **Load Temporary Add-on** and open `src/manifest.json`.
3. Open the VTM menu from the Firefox toolbar.

Run `npm test` for regression checks and `npm run lint:firefox` for Mozilla's manifest and code checks. The checks use Node.js 22 or later. Packaging requires PowerShell 7.

```powershell
pwsh -NoProfile -File scripts/package-firefox.ps1
```

The script writes `dist/visual-tab-manager-1.2.0.zip`. GitHub Actions runs the same checks and attaches the ZIP as a workflow artifact. See the [release instructions](release/amo/README.md) for updating the existing AMO listing.

## References and license

[OneTab](https://addons.mozilla.org/firefox/addon/onetab/) and [Tab Session Manager](https://github.com/sienori/Tab-Session-Manager) were studied as examples of tab management. Their distribution packages are kept outside this repository.

VTM is distributed under the [Mozilla Public License 2.0](LICENSE).
