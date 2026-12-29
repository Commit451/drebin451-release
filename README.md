# Drebin451 Release

Publish one build per GitHub Actions step: an Android APK, macOS DMG, Windows installer, ZIP, or any other regular file up to 1 GiB. The default is to **append** a build without retiring any previous versions.

Create a Drebin451 API key for the account that should own the builds. In your repository, add it as an Actions secret named `DREBIN_API_KEY` under **Settings → Secrets and variables → Actions**. Build the file before the publish step. Use a trusted action ref containing the features you need; the examples use `@v1`.

## Publish a DMG

Paste this step after your macOS build. Adjust `file-path` and choose a stable, case-sensitive `project-id` so files with different names go to the same project.

```yaml
- name: Publish macOS build to Drebin451
  id: drebin451
  uses: Commit451/drebin451-release@v1
  with:
    api-key: ${{ secrets.DREBIN_API_KEY }}
    file-path: dist/MyApp.dmg
    project-id: MyApp-macOS
    project-name: My App for macOS
    version-name: "Build ${{ github.run_number }}"
    note: "Commit ${{ github.sha }}"
```

Without `project-id`, the server generates one from a slug of the filename stem. A versioned filename can therefore create a new project each run. Without `version-name`, the version is named after the file, including its extension. ZIPs are uploaded as-is, never unpacked or inspected.

## Publish an APK

Existing `apk-path` workflows still work. Alternatively, specify **only** `file-path` with an APK. The `.apk` suffix is case-insensitive. Drebin451 parses the Android application ID, version name, version code, label and icon from the APK. Do not set `project-id`, `project-name`, or `version-name` for APKs. An explicit `icon-path` can override the launcher icon.

```yaml
- name: Publish APK to Drebin451
  id: drebin451
  uses: Commit451/drebin451-release@v1
  with:
    api-key: ${{ secrets.DREBIN_API_KEY }}
    apk-path: app/androidApp/build/outputs/apk/release/androidApp-release.apk
    note: ${{ github.event.head_commit.message }}
```

## Retention and replacement

Both modes are opt-in and work with APKs or other files. **Choose at most one.** For non-APKs, both require an explicit `project-id`. For APKs the manifest identifies the project. The server applies the policy to this API key owner's project only, after a successful upload. The action never issues a `DELETE`.

**Keep only a rolling build:** `keep-latest: true` retires **all** previous versions in the project, including any manually uploaded builds. Use a separate project for nightlies if you want to preserve other releases.

```yaml
- name: Replace all previous macOS nightly builds
  uses: Commit451/drebin451-release@v1
  with:
    api-key: ${{ secrets.DREBIN_API_KEY }}
    file-path: dist/MyApp.dmg
    project-id: MyApp-macOS-nightly
    version-name: "Nightly ${{ github.run_number }}"
    keep-latest: true
```

**Replace one build:** set `replace-version-id` to an existing version UUID, not an app ID, filename or version name. The server returns a new `version-id`, or HTTP 404 if the target is not in this owner's project. Other builds are untouched. For example, store the target UUID in the Actions variable `DREBIN_VERSION_ID`:

```yaml
- name: Replace one macOS build
  uses: Commit451/drebin451-release@v1
  with:
    api-key: ${{ secrets.DREBIN_API_KEY }}
    file-path: dist/MyApp.dmg
    project-id: MyApp-macOS
    replace-version-id: ${{ vars.DREBIN_VERSION_ID }}
```

A missing or wrong `X-Upload-Policy` acknowledgement on a successful HTTP response fails the step. **Check Drebin451 before retrying:** an older server may already have appended the build without applying the requested policy. The action never retries automatically.

## Inputs

| Input | Description |
| --- | --- |
| `api-key` | Required. Use `${{ secrets.DREBIN_API_KEY }}`. |
| `file-path` | Path to one non-empty build file, at most 1 GiB. Supply exactly one of `file-path` or `apk-path`, not a glob or directory. |
| `apk-path` | Legacy alternative for `.apk` files. |
| `project-id` | Non-APK only. Must match `[A-Za-z0-9][A-Za-z0-9._-]{0,99}`. Do not include `project:`. Required for either destructive mode. |
| `project-name` | Optional non-APK project display name. Up to 128 characters, no control characters. |
| `version-name` | Optional non-APK build name. Same limits as `project-name`. Defaults to the filename. |
| `icon-path` | Optional project icon, e.g. `assets/icon.png`. PNG or JPEG, at most 2 MiB and 2048 × 2048 pixels. |
| `keep-latest` | `true` retires all previous versions in this project. Default `false`. |
| `replace-version-id` | Existing version UUID to replace. Mutually exclusive with `keep-latest: true`. |
| `note` | Optional release note, trimmed and limited to 2,000 characters. |
| `upload-url` | Trusted HTTP/2 upload endpoint, default `https://api.drebin451.com/v1/apps`. Do not put `keepLatest` or `replaceVersionId` in the URL. |
| `timeout-seconds` | Positive whole seconds per request, default `3600`. |

An icon is checked locally before publishing and then uploaded in a separate request using the returned `app-id`. If this update fails, the step fails **but the build and its policy have already been applied**. The build's outputs remain available; do not blindly rerun the publish step.

## Outputs

Use the publish step's `id` to read outputs. Pass server-provided values through `env` rather than interpolating them directly into shell code.

```yaml
- name: Print uploaded version
  env:
    APPLICATION: ${{ steps.drebin451.outputs.application-id }}
    VERSION: ${{ steps.drebin451.outputs.version-name }}
    VERSION_ID: ${{ steps.drebin451.outputs.version-id }}
  run: printf 'Uploaded %s %s (%s)\n' "$APPLICATION" "$VERSION" "$VERSION_ID"
```

| Output | Description |
| --- | --- |
| `response-json` | Raw AppVersion JSON from the build upload, not the icon response. |
| `version-id` | Newly created version ID, including after replacement. |
| `app-id` | Drebin451's internal app ID. |
| `application-id` | Android application ID or `project:<id>` for a non-APK project. |
| `version-name` | Android versionName or the non-APK build name. |
| `version-code` | Android versionCode; `0` for non-APKs even if omitted in JSON. |
| `file-name` | Stored filename. |
| `file-size-bytes` | Uploaded file size in bytes. |

## HTTP/2 contract and self-hosting

For a self-hosted instance, set `upload-url: https://api.example.com/v1/apps` to the **final trusted endpoint**. The API key is sent in `X-API-Key` to that endpoint. Redirects are not followed. Use HTTPS; cleartext HTTP/2 (`http://`, h2c) is supported for trusted local testing only. There is no HTTP/1 fallback, to avoid Cloud Run's 32 MiB HTTP/1 limit.

The action streams one raw `POST /v1/apps` with `Content-Length`, `X-API-Key`, and `X-Upload-Note-Base64`. No multipart wrapping. All `-Base64` headers use UTF-8 bytes encoded as standard base64; filename headers contain only the basename.

| Build | `Content-Type` | Additional headers |
| --- | --- | --- |
| APK | `application/vnd.android.package-archive` | `X-Apk-File-Name-Base64` |
| Other | `application/octet-stream` | `X-File-Name-Base64`; optional plain `X-Project-Id`, `X-Project-Name-Base64`, `X-Version-Name-Base64` |

`?keepLatest=true` requires `X-Upload-Policy: keep-latest` in the response. `?replaceVersionId=<UUID>` requires `X-Upload-Policy: replace`. Neither is sent by default. An optional icon uses `POST /v1/apps/{appId}/icon` with raw `application/octet-stream` bytes and no upload policy. Its App JSON is not used as version output.

## Development

The action uses Node built-ins at runtime. TypeScript compiles the action into `dist/`, with `dist/index.js` as the entrypoint. Workflows do not need to install dependencies.

```bash
npm ci
npm run check
npm run build
npm test
```

Tests use local HTTP/2 servers and temporary files, including a subprocess running the compiled action. Rebuild before testing changes and include all generated `dist/` files with the source.

## License

MIT
