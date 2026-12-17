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

The program starts a small web server on your own computer (`http://127.0.0.1:8765`) and opens it in your browser. Nothing is sent anywhere except the download of Mozilla's policy reference from GitHub. Close the window or press **Ctrl+C** to quit.

## Build a policy file

The screen works like a policy editor in a management console: two steps on the left, **Select Settings** and **Summary**.

### 1. Select Settings

- **Target version:** use the two drop-downs in the toolbar to choose the *channel* (Firefox, Firefox ESR or Firefox Enterprise) and the *version* your devices run, or *Latest*. Only settings and options that exist in that version are listed and exported.
- **Find settings:** pick a category under *View by category*, or type in *Search* (press `/` to jump there, `Esc` to clear). Click *Setting* in the table header to sort A–Z or Z–A.
- **Read about a setting:** click `›` on a row to expand its description, which versions it applies to, and a link to Mozilla's documentation.
- **Select settings:**
  - tick the box on a row to include it with its default value;
  - on on/off settings, click **Enable** or **Disable** for a one-click choice;
  - click **Edit** (or double-click the name) to open **Edit Setting**. It has *Enabled / Disabled* for on/off settings, a form for settings with options, or a JSON box prefilled with Mozilla's example for complex settings like `ExtensionSettings` and `Preferences`. *Edit as JSON* switches any setting to raw JSON. *Use default value* leaves the setting out. **Save** keeps your changes and **Cancel** throws them away.
- **Conflicting settings:** some settings have no effect while another setting is selected, for example *Bookmarks* when *ManagedBookmarks* is set, *AppAutoUpdate* or *AppUpdateURL* when *DisableAppUpdate* is Enabled, or *DisableFirefoxAccounts* when *DisableAccounts* is set. Such a row is greyed out with a padlock and can't be ticked. Hover over it to see which setting blocks it and why. A setting you had already selected stays selected but greyed, so you can untick it or change the other setting, and the Summary warns about every selected setting Firefox would ignore.
- **Review:** the toolbar shows how many settings are selected, and each category shows its count. Tick **View selected only** to see just your selection, and untick it to see everything again.
- **Next** goes to the summary. **Clear all** removes the whole selection.

### 2. Summary

Lists every selected setting with its value, with **Edit** and **Remove** on each row. On the right, choose the *Format* and *File name* and check the file preview, then click **Download** (or **Copy**). Errors such as invalid JSON are shown above the preview.

### Import an earlier file

Click **Import…** at the top right, or drag a `.json` file onto the page. Both formats are accepted (with or without the `"policies"` wrapper). The settings and their values are loaded and the list switches to *View selected only*. Anything not in Mozilla's reference, or not available in the selected version, is reported.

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

### How conflicts are found

The conflict rules are worked out each time the policy reference is loaded, from a live download or the built-in copy, so a newer reference brings its own rules. The program reads the description and notes of every policy and its fields, looking for sentences such as "Use 'X' instead", "This policy has no effect if X is set to false", "X takes precedence and this policy is ignored" and "This policy supersedes X". A few conflicts that Mozilla documents on its policy pages but not in the reference (for example the update policies under *DisableAppUpdate*) are kept in a short list in `conflicts.go`, and each is used only when both policies exist in the loaded reference. Rules that only apply to some extensions, fields or sites are left out, so a lock always means the whole setting is ignored.

## Command-line options

```
-addr string     address to listen on (default "127.0.0.1:8765"; port 0 picks a free port)
-no-browser      do not open a web browser automatically
-schema-url      where to download policies-schema.json from (for a local mirror)
-offline         use the built-in copy of the policy reference instead of downloading it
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

## Releases

Releases are built by GitHub Actions (`.github/workflows/release.yml`). Pushing a tag that starts with `v` builds binaries for Windows, macOS and Linux (amd64 and arm64), bundles the newest policy reference as the offline copy, and publishes them on the Releases page:

```bash
git tag v1.0.0
git push origin v1.0.0
```

## License

MIT, see [LICENSE](LICENSE). The bundled `schema/policies-schema.json` comes from Mozilla's enterprise-admin-reference and keeps its own license (MPL 2.0).
