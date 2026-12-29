# Drebin451 Release

Publish one or more files together as **one release of one app**. A release can contain a macOS disk image, an Android package, an iOS build and other files side by side. Download a single file or get the whole release as a ZIP. By default, each successful publish creates a release and keeps earlier releases.

**Version 2 is a breaking change.** The examples show `@v2` (release pending). Until that tag is published, pin a reviewed commit containing this action. Use a server with the multi-file releases API.

Create an API key for the account that should own the app and store it as the Actions secret `DREBIN_API_KEY`. Choose one stable, case-sensitive `project-id` for the app and reuse it for every platform and release. The key's owner and that literal ID determine the app, not the files, package names or version strings.

## Rolling macOS, Android and iOS builds

Build or collect all three files on the publishing runner first. If different jobs produce the files, transfer them as workflow artifacts to one publishing job. List exact paths under `files:`; order and basenames are preserved.

```yaml
- name: Publish the nightly release
  id: nightly
  uses: Commit451/drebin451-release@v2
  with:
    api-key: ${{ secrets.DREBIN_API_KEY }}
    project-id: my-app-nightly
    project-name: My App Nightly
    version-name: "Nightly ${{ github.run_number }}"
    note: "Commit ${{ github.sha }}"
    files: |
      out/mac/My App.dmg
      out/android/MyApp.apk
      out/ios/MyApp.ipa
    keep-latest: true
```

`keep-latest: true` retires **all earlier releases of this app**, including manual uploads, only after the entire new release succeeds. Use a separate project ID for nightlies if you also keep stable releases. Do not run one rolling publish per platform: each would retire the preceding release.

## Publish one file

A single exact path uses the same input and upload protocol. This example keeps every release.

```yaml
- name: Publish a release
  id: publish
  uses: Commit451/drebin451-release@v2
  with:
    api-key: ${{ secrets.DREBIN_API_KEY }}
    project-id: my-app
    version-name: "Build ${{ github.run_number }}"
    files: out/MyApp.zip
```

## Append files to an existing release

Pass the `release-id` of the release to update, plus the **same** `project-id`. For example, after the single-file step above:

```yaml
- name: Add checksums and symbols
  id: update
  uses: Commit451/drebin451-release@v2
  with:
    api-key: ${{ secrets.DREBIN_API_KEY }}
    project-id: my-app
    add-to-release-id: ${{ steps.publish.outputs.release-id }}
    files: |
      out/checksums.txt
      out/symbols.zip
```

To **replace one file** instead, send just the replacement and specify its target file UUID as well. The example uses the first file of the single-file release above:

```yaml
- name: Replace the archive
  uses: Commit451/drebin451-release@v2
  with:
    api-key: ${{ secrets.DREBIN_API_KEY }}
    project-id: my-app
    add-to-release-id: ${{ steps.publish.outputs.release-id }}
    replace-file-id: ${{ fromJSON(steps.publish.outputs.files-json)[0].id }}
    files: fixed/MyApp.zip
```

Both updates keep the release ID and return the complete file list. Omit `project-name`, `version-name` and `note` on updates. Each step is a separate transaction: to publish multiple files together or not at all, put them in the **same** step.

To **replace an entire release**, use `replace-release-id` with the existing release UUID instead of `add-to-release-id`. This creates a new release ID and retires only the specified release after success. Other releases stay available.

## Inputs

| Input | Description |
| --- | --- |
| `api-key` | **Required.** API key from an Actions secret. |
| `files` | **Required.** One path or a multiline list of 1–32 exact paths, one per line. Each file must be non-empty and at most 1 GiB. |
| `project-id` | **Required.** Stable, case-sensitive ID matching `[A-Za-z0-9][A-Za-z0-9._-]{0,99}`. Do not include the owner. |
| `project-name` | Optional app display name. Up to 128 characters, no control characters. |
| `version-name` | Optional release display name. Same limits as `project-name`. Use this to specify the version; no platform metadata is used to infer it. |
| `note` | Optional UTF-8 release note, up to 2,000 characters. May span multiple lines. |
| `icon-path` | Optional app icon. PNG or JPEG, up to 2 MiB and 2048 × 2048 pixels. |
| `keep-latest` | `true` retires all earlier releases of this app. Default `false`. |
| `replace-release-id` | UUID of one release to retire after creating a new release. |
| `add-to-release-id` | UUID of an existing release to update rather than creating a release. |
| `replace-file-id` | UUID of a file in the target release. Requires `add-to-release-id` and exactly one incoming file. |
| `api-url` | Final trusted HTTP/2 API base, default `https://api.drebin451.com/v1`. No credentials, query string or fragment. |
| `timeout-seconds` | Whole seconds per request, including connection setup. Default `3600`, range `1`–`2147483`. |

Choose at most one of `keep-latest: true`, `replace-release-id` and `add-to-release-id`. A file replacement is a modifier of `add-to-release-id` only.

Use regular files, not directories, symlinks or globs. Basenames must be unique ignoring case, including across directories. Use at most 255 UTF-8 bytes per basename. Avoid quotes, control characters, bidirectional formatting controls, path separators, `:`, `*`, `?`, `<`, `>`, `|`, leading or trailing whitespace, a trailing dot and reserved Windows device names such as `CON` or `NUL.txt`. Do not quote individual paths inside a multiline block; spaces inside names are literal.

The action checks the optional icon locally before publishing, then sends its original bytes in a separate request. When the app has no icon, the server may extract one from an APK. This never determines app identity or version. If the separate icon upload fails, the step fails **after** publication; the release, its policy and its outputs are already in effect.

## Outputs and downloads

| Output | Description |
| --- | --- |
| `release-id` | UUID of the new or updated release. |
| `app-id` | Owner-qualified app ID, `<owner>:<projectId>`. |
| `project-id` | Stable project ID. |
| `version-name` | Release name returned by the server. |
| `files-json` | Complete JSON array of files, each with `id`, `fileName` and `fileSizeBytes`. Includes retained files on updates. |
| `response-json` | Full release response JSON, not the icon response. |
| `download-url` | Authenticated API URL for the ZIP containing all files. |
| `file-download-urls-json` | JSON object mapping each file UUID to its authenticated API download URL. |

Download URLs are **not public links**. They contain no credentials. Send `X-API-Key` on an authenticated `GET` to the trusted API; never put the key in a URL. Pass outputs to shell steps via `env` rather than inserting server-provided values into commands.

```yaml
- name: Show the release ID and its files
  env:
    RELEASE: ${{ steps.publish.outputs.release-id }}
    FILES: ${{ steps.publish.outputs.files-json }}
  run: printf 'Release %s\n%s\n' "$RELEASE" "$FILES"
```

## HTTP/2 contract

The action opens every file before sending one streamed `POST {api-url}/releases` with `X-API-Key` and an exact `Content-Length`. The `multipart/form-data` body has UTF-8 text fields `projectId`, `projectName`, `versionName` and `note` (omitting unset fields), followed by repeated `files` parts. Each file has `Content-Type: application/octet-stream` and a raw UTF-8 basename in `filename="…"`. Files are not unpacked, inspected or buffered in full.

| Operation | Query | Required response `X-Upload-Policy` |
| --- | --- | --- |
| Create and keep previous releases | None | `append` |
| Keep only this new release | `?keepLatest=true` | `keep-latest` |
| Replace a release | `?replaceReleaseId=<uuid>` | `replace` |
| Add files | `?addToReleaseId=<uuid>` | `add-files` |
| Replace one file | `?addToReleaseId=<uuid>&replaceFileId=<uuid>` | `replace-file` |

The action requires a matching acknowledgement and a valid release response containing the uploaded files. It does not issue deletes, follow redirects, retry automatically or fall back to HTTP/1. **Check the release before retrying** after a timeout, connection loss or unexpected response: the server may have committed it already. Use HTTPS. Cleartext HTTP/2 is accepted only for loopback testing.

Other endpoints relative to `api-url`:

- `POST /apps/{appId}/icon` — optional raw icon bytes, only after release success.
- `GET /apps/{appId}/releases/{releaseId}/files/{fileId}/download` — one file.
- `GET /apps/{appId}/releases/{releaseId}/download` — all files as a ZIP.

## Development

Use Node.js 24. The published action uses only Node built-ins at runtime. Consumers do not need to install packages.

```bash
npm ci
npm run check
npm run build
npm run test
git diff --check
```

Tests use temporary files and loopback HTTP/2 servers, including subprocesses running `dist/index.js`. Rebuild before testing and include all generated `dist/` files with the source.

## License

MIT
