# Firefox Policy Generator

A small, single-file program for Windows, macOS and Linux that helps administrators build Firefox enterprise policy files with tickboxes instead of hand-written JSON.

It reads Mozilla's official policy reference ([firefox-admin-docs.mozilla.org](https://firefox-admin-docs.mozilla.org/reference/policies/), source: [mozilla/enterprise-admin-reference](https://github.com/mozilla/enterprise-admin-reference)) every time it starts, so new policies show up without updating the program. A copy of the reference is built in, so it also works offline.

The output is ready for **UniconOS / Unicon eLux** (`/setup/firefox/policies/`) or as a standard Firefox `policies.json`.

## Download

Go to the [latest release](https://github.com/mathiastornblom/firefox-policy-generator/releases/latest) and download the file for your system:

| System | File |
| --- | --- |
| Windows (most PCs) | `firefox-policy-generator-<version>-windows-amd64.exe` |
| Windows on ARM | `firefox-policy-generator-<version>-windows-arm64.exe` |
| macOS, Apple silicon (M1 and later) | `firefox-policy-generator-<version>-darwin-arm64` |
| macOS, Intel | `firefox-policy-generator-<version>-darwin-amd64` |
| Linux, x86-64 | `firefox-policy-generator-<version>-linux-amd64` |
| Linux, ARM64 | `firefox-policy-generator-<version>-linux-arm64` |

`SHA256SUMS.txt` in each release lists the checksums.

There is nothing to install. The program is one file.

## Start it

**Windows:** double-click the `.exe`. If SmartScreen warns about an unknown publisher, choose *More info* → *Run anyway* (the binaries are not code-signed).

**macOS:** in Terminal:

```bash
chmod +x firefox-policy-generator-*-darwin-*
xattr -d com.apple.quarantine firefox-policy-generator-*-darwin-*
./firefox-policy-generator-*-darwin-*
```

The `xattr` line is needed once, because the binary is not signed by Apple.

**Linux:**

```bash
chmod +x firefox-policy-generator-*-linux-*
./firefox-policy-generator-*-linux-*
```

### Download status and firewalls

While the program downloads Mozilla's policy reference, a bar at the top shows the progress. If the download fails, for example because a firewall or proxy blocks `raw.githubusercontent.com`, the bar explains the likely cause in plain language (blocked connection, DNS failure, HTTPS inspection, proxy login, time-out), shows the technical error under *Details and how to fix it*, and has a **Retry** button. The program then keeps working with its built-in copy of the reference.

Behind a proxy, set `HTTPS_PROXY` before starting, for example:

```bash
HTTPS_PROXY=http://proxy.example:8080 ./firefox-policy-generator-*-darwin-*
```

The program starts a small web server on your own computer (`http://127.0.0.1:8765`) and opens it in your browser. Nothing is sent anywhere; the only downloads are Mozilla's policy reference, the template lists and the list of [new versions](#new-versions), all from GitHub. Close the window or press **Ctrl+C** to quit.

## Build a policy file

The screen works like a policy editor in a management console: two steps on the left, **Select Settings** and **Summary**.

### 1. Select Settings

- **Target version:** use the two drop-downs in the toolbar to choose the *channel* (Firefox, Firefox ESR or Firefox Enterprise) and the *version* your devices run, or *Latest*. Only settings and options that exist in that version are listed and exported.
- **Find settings:** pick a category under *View by category*, or type in *Search* (press `/` to jump there, `Esc` to clear). Click *Setting* in the table header to sort A–Z or Z–A.
- **Read about a setting:** click `›` on a row to expand its description, which versions it applies to, and a link to Mozilla's documentation.
- **Select settings:**
  - tick the box on a row to include it with its default value;
  - **Enable** / **Disable** and **Edit** show only on ticked rows. On on/off settings the quick button flips the value in one click: it reads **Disable** while the setting is enabled and **Enable** while it is disabled. Unticking returns the row to *Not configured*;
  - click **Edit** (or double-click the name) to open **Edit Setting**. It has *Enabled / Disabled* for on/off settings, a form for settings with options, or a JSON box prefilled with Mozilla's example for complex settings like `ExtensionSettings` and `Preferences`. *Edit as JSON* switches any setting to raw JSON. *Use default value* leaves the setting out. **Save** keeps your changes and **Cancel** throws them away.
- **Conflicting settings:** some settings have no effect while another setting is selected, for example *Bookmarks* when *ManagedBookmarks* is set, *AppAutoUpdate* or *AppUpdateURL* when *DisableAppUpdate* is Enabled, or *DisableFirefoxAccounts* when *DisableAccounts* is set. Such a row is greyed out with a padlock and can't be ticked. Hover over it to see which setting blocks it and why. A setting you had already selected stays selected but greyed, so you can untick it or change the other setting, and the Summary warns about every selected setting Firefox would ignore.
- **Review:** the toolbar shows how many settings are selected, and each category shows its count. Tick **View selected only** to see just your selection, and untick it to see everything again.
- **Next** goes to the summary. **Clear all** removes the whole selection.

### 2. Summary

Lists every selected setting with its value, with **Edit** and **Remove** on each row. On the right, choose the *Format* and *File name* and check the file preview, then click **Download** (or **Copy**). Errors such as invalid JSON are shown above the preview.

### Start from a template

Click **Templates** at the top right to start from a ready-made set of settings, such as *Kiosk: one web app*, *Shared PC: nothing left behind*, *Privacy: send less data*, *Security baseline* or *Thin client baseline*. **Add to selection** merges a template into your selection; **Replace selection** starts from the template alone. **Show settings** lists what a template sets, and marks values that would replace ones you already chose. A setting is added or replaced as a whole: a template with `Preferences` or `Permissions` replaces yours instead of merging the entries.

Templates come from the community repository [mathiastornblom/browser-policy-templates](https://github.com/mathiastornblom/browser-policy-templates) (the `firefox/` folder, shared with the Chromium and Edge generators). The program downloads the newest list when it starts and keeps a built-in copy for when it is offline or GitHub is blocked; the panel says which one you see, and **Refresh** downloads again.

Every value is checked against Mozilla's policy reference when you load a template. Settings that don't exist or have the wrong type of value are skipped, and settings the chosen version doesn't have are left out of the file; a bar at the top lists them. Firefox has no recommended level, so a template's `recommended` settings are skipped too. Some templates hold example values, such as an intranet address: those settings are marked **check value** in the table and the summary until you edit them.

**Template sources** (at the bottom of the panel) lists where the templates come from: the community repository, the template repositories it lists in its `sources.json`, and any repository you add yourself. Type `owner/name` or paste a GitHub link and click **Add source** to read your team's own template repository; it must be public and have the same layout (`firefox/index.json`). Templates from other sources say where they come from, and nobody reviews the ones you add yourself. Sources you add are saved in the browser, like your selection.

To make your own, select the settings and open **Save your selection as a template** at the bottom of the Templates panel. It downloads a template file that you can load again with **Import…**, or share by adding it to the community repository with a pull request (see its CONTRIBUTING page).

### Help and guided tour

The **?** button at the top right (or the `?` key) opens a help panel with a quick start and short explanations of every part of the program, and a button to take the guided tour. The tour starts by itself the first time you open the program, and points out the toolbar, categories, search, a setting row, Templates, Import and the summary.

### Import an earlier file

Click **Import…** at the top right, or drag a `.json` file onto the page. Both formats are accepted (with or without the `"policies"` wrapper). The settings and their values are loaded and the list switches to *View selected only*. This replaces your current selection. Anything not in Mozilla's reference, or with a value that doesn't fit, is skipped, and settings the selected version doesn't have are left out of the file; a bar at the top lists them. Template files work too.

Your current selection is also saved in the browser and comes back the next time you start the program.

### Output formats

- **UniconOS** (default): the policies without a wrapper, as Unicon's documentation requires:

  ```json
  {
    "DisableTelemetry": true
  }
  ```

- **Standard `policies.json`**: the format Firefox reads from its `distribution` folder on Windows, macOS and Linux:

  ```json
  {
    "policies": {
      "DisableTelemetry": true
    }
  }
  ```

## Deploy to UniconOS (Unicon eLux)

From [Unicon's documentation](https://docs.citrix.com/us/en/unicon-elux-scout/2609/admin_guides/introduction/app_definition/browser/browser_config_firefox.html):

1. In the Scout Console, open **Advanced device configuration → Files** for the devices.
2. Add the downloaded `.json` file as the source, with destination `/setup/firefox/policies/<name>.json`, for example `/setup/firefox/policies/custom_A.json`.
3. Restart the devices. The file is transferred and applied at startup.

You can deploy several files to `/setup/firefox/policies/`. They are merged in alphabetical order, and for the same policy the file whose name sorts later wins (`B` overrides `A`).

### Settings eLux sets itself

eLux doesn't hand your files to Firefox as they are. Each time Firefox starts, it builds one policy file from three parts, in this order:

1. eLux's defaults in `/usr/share/firefox/policies/unicon.json`, for example `BlockAboutConfig`, `DisablePrivateBrowsing`, `DisableDeveloperTools`, `DisableAppUpdate` and `OfferToSaveLogins` false.
2. Settings from the device and Scout: `Proxy` and `Homepage` of the Firefox application, `RequestedLocales` (the desktop language), `Certificates` (from `/setup/cacerts/browser/` and `/setup/cacerts/firefox/`), `SecurityDevices` (the smart card module), `Authentication` (proxy credential passthrough), and `Handlers` and `AutoLaunchProtocolsFromOrigins` for Citrix links (SuppressPrompts).
3. Your files in `/setup/firefox/policies/`, in alphabetical order.

So **your file always wins over eLux, whatever its name**. The name only matters between your own files. A policy in your file replaces eLux's as a whole, for every Firefox application on the device; only `Handlers` and `Preferences` are merged entry by entry. eLux skips a file that isn't one valid JSON object. The result is written to `/setup/firefox/distribution/policies.json` at every start, so look there to see what Firefox gets, but don't edit it or put your own file there.

In the UniconOS format, the app marks these settings with an **eLux** tag (expand the row to see what eLux sets and when). The summary marks each one as **overrides eLux**, **same as eLux** or **added to eLux's**, lists what your file replaces, and has a **Keep eLux's** button that removes those settings from your file. A setting that one of eLux's defaults switches off, such as `AppUpdateURL` with eLux's `DisableAppUpdate`, is marked **no effect on eLux**.

The list is in [`web/elux.json`](web/elux.json); a test checks that every name and value in it fits Mozilla's reference. It was taken from eLux's Firefox package in December 2026, and other eLux versions may differ.

### How conflicts are found

The conflict rules are worked out each time the policy reference is loaded, from a live download or the built-in copy, so a newer reference brings its own rules. The program reads the description and notes of every policy and its fields, looking for sentences such as "Use 'X' instead", "This policy has no effect if X is set to false", "X takes precedence and this policy is ignored" and "This policy supersedes X". A few conflicts that Mozilla documents on its policy pages but not in the reference (for example the update policies under *DisableAppUpdate*) are kept in a short list in `conflicts.go`, and each is used only when both policies exist in the loaded reference. Rules that only apply to some extensions, fields or sites are left out, so a lock always means the whole setting is ignored.

## New versions

When the program starts, it asks GitHub (`api.github.com`) once whether a newer release is out. If there is one, a banner at the top names the new version and links to its download page. **What's new** opens the release notes of every release since the one you run, so you can see which features and fixes you would get. **✕** hides the banner until an even newer version comes out. The check is skipped with `-offline` or `-no-update-check`, and if GitHub can't be reached the program says nothing and works as usual.

## Command-line options

```
-addr string     address to listen on (default "127.0.0.1:8765"; port 0 picks a free port)
-no-browser      do not open a web browser automatically
-schema-url      where to download policies-schema.json from (for a local mirror)
-community-url   where to download the community templates from (default: the firefox/index.json of browser-policy-templates), for example a fork
-sources-url     where to read the list of other template repositories from (default: the sources.json of browser-policy-templates)
-offline         use the built-in copies of the policy reference and community templates instead of downloading them
-no-update-check do not ask GitHub whether a newer version of this program is out
-releases-url    where to ask for the list of releases (default: this repository's GitHub releases API)
-version         print the version and exit
```

If port 8765 is taken, the program picks a free port and prints the address.

## Build from source

Needs [Go](https://go.dev/dl/) 1.24 or newer.

```bash
go build -o firefox-policy-generator .
```

Cross-compile for another system, for example Windows:

```bash
GOOS=windows GOARCH=amd64 go build -o firefox-policy-generator.exe .
```

To refresh the built-in offline copy of the reference:

```bash
curl -fsSL -o schema/policies-schema.json https://raw.githubusercontent.com/mozilla/enterprise-admin-reference/main/schema/policies-schema.json
```

To refresh the built-in copy of the community templates:

```bash
curl -fsSL -o community/firefox.json https://raw.githubusercontent.com/mathiastornblom/browser-policy-templates/main/firefox/index.json
```

`go test ./...` then checks every setting in it: it must exist in the reference, have a value that fits, work on Linux, not be deprecated, and not be switched off by another setting in the same template.

## Releases

Releases are built by GitHub Actions (`.github/workflows/release.yml`). Pushing a tag that starts with `v` builds binaries for Windows, macOS and Linux (amd64 and arm64), bundles the newest policy reference and community templates as the offline copies, and publishes them on the Releases page:

```bash
git tag v1.0.0
git push origin v1.0.0
```

## License

MIT, see [LICENSE](LICENSE). The bundled `schema/policies-schema.json` comes from Mozilla's enterprise-admin-reference and keeps its own license (MPL 2.0).
