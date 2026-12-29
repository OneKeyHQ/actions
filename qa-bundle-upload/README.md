# QA Bundle Upload Action

Scan a directory for `*-bundle.zip` + `.info` metadata files, then upload each bundle to the Utility server via HMAC-signed multipart POST.

## Rollout order

Deploy the upload server before adding any `*-diff-bundle.zip` to a workflow.
Verify on a test commit that the server honors `bundleType` and `isDiff`, stores
the two ZIPs under different object keys, and retains both sets of hashes and
URLs after upload. Check that the full URL still serves the original full ZIP.

An older server may ignore the new fields and overwrite the full ZIP before
the action can reject its response. Until each destination is verified, keep
its upload directory full-only. Missing diffs produce warnings and do not
block full uploads.

## Quick Start

```yaml
- name: Upload QA Bundles
  id: upload
  uses: ./qa-bundle-upload
  with:
    server-url: ${{ secrets.UTILITY_SERVER_URL }}
    upload-secret: ${{ secrets.JS_BUNDLE_UPLOAD_SECRET }}
    bundle-dir: ./dist/bundles
    commit-hash: ${{ github.sha }}
    branch: ${{ github.ref_name }}
    pr-title: ${{ github.event.pull_request.title }}

- name: Print upload results
  run: echo '${{ steps.upload.outputs.results }}' | jq '.'
```

## Inputs

| Name | Required | Default | Description |
|------|----------|---------|-------------|
| `server-url` | Yes | — | Utility server URL, e.g. `https://utility.onekey.so` |
| `upload-secret` | Yes | — | HMAC-SHA256 signing secret (`JS_BUNDLE_UPLOAD_SECRET`) |
| `bundle-dir` | Yes | — | Directory containing `*-bundle.zip` and `.info` files |
| `commit-hash` | No | `${{ github.sha }}` | Git commit hash |
| `branch` | No | — | Git branch name |
| `pr-title` | No | — | Pull request title |
| `max-retries` | No | `5` | Maximum retry attempts (including first try) |

## Outputs

| Name | Description |
|------|-------------|
| `results` | JSON array of upload results |

```json
[
  {
    "platform": "android",
    "bundleVersion": "42",
    "downloadUrl": "https://utility.onekey.so/download/android-v42",
    "sha256": "506d55db...",
    "fileSize": "5242880"
  },
  {
    "platform": "android",
    "bundleType": "diff",
    "isDiff": true,
    "bundleVersion": "42",
    "diffDownloadUrl": "https://utility.onekey.so/download/android-diff-v42",
    "diffSha256": "91af4201...",
    "diffFileSize": "512000"
  }
]
```

> Legacy full-bundle result entries keep the exact `{ platform, bundleVersion, downloadUrl, sha256, fileSize }` schema. Diff-bundle entries include `bundleType: "diff"`, `isDiff: true`, `diffDownloadUrl`, `diffSha256`, and `diffFileSize`. Signed download URLs are omitted from action logs (`core.info`) and redacted from error logs.
> Even if some bundles fail, the `results` output still contains the successfully uploaded ones.

## Bundle Directory Structure

The action scans `bundle-dir` for ZIP files matching `<platform>-bundle.zip` (full) and optional `<platform>-diff-bundle.zip` (incremental diff) where `<platform>` is `android`, `ios`, or `electron`, and pairs each with a `.info` metadata file. Unrecognized `*-bundle.zip` names are rejected rather than defaulted to `full`.

```
dist/bundles/
├── android-bundle.zip             ← full ZIP file
├── android-bundle.zip.info        ← metadata (native convention)
├── android-diff-bundle.zip        ← optional incremental diff ZIP
├── android-diff-bundle.zip.info
├── ios-bundle.zip
├── ios-bundle.zip.info
├── electron-bundle.zip
├── electron-bundle.json.info      ← metadata (electron convention)
├── electron-diff-bundle.zip       ← optional incremental diff ZIP
└── electron-diff-bundle.json.info
```

### Naming Convention

For a ZIP named `<platform>-bundle.zip` (`full`) or `<platform>-diff-bundle.zip` (`diff`), the action looks for `.info` files in this priority order:

1. `{prefix}-bundle.zip.info` (used by native platforms)
2. `{prefix}-bundle.json.info` (used by electron)

Non-bundle sidecar files such as `<platform>.diff-manifest.json.info` are ignored.

### Missing Diff Bundle Compatibility

For each platform that has a full bundle (`<platform>-bundle.zip`) in `bundle-dir` without a matching `<platform>-diff-bundle.zip`, the action emits a single `core.warning` for that platform, uploads the full bundle as usual, and exits successfully. Platforms not present in `bundle-dir` are not warned about. When a diff bundle **is** present, it is uploaded and validated strictly — corrupted ZIPs, SHA256/metadata mismatches, upload failures, or invalid diff responses are never swallowed and fail the action.

### `.info` File Format

Each `.info` file is a JSON object with the following fields:

```json
{
  "fileName": "android-bundle.zip",
  "appVersion": "6.1.0",
  "appType": "android",
  "sha256": "506d55db48f8140ef0e9e6217fdce6147e59f6a3ebfd85d7251af9be1c31fc08",
  "size": 5242880,
  "buildNumber": "2026030235",
  "bundleVersion": "2"
}
```

**Required fields:**

| Field | Validation | Example |
|-------|-----------|---------|
| `fileName` | Non-empty string | `"android-bundle.zip"` |
| `appVersion` | Semver format `x.y.z` | `"6.1.0"` |
| `appType` | `android` \| `ios` \| `electron` | `"android"` |
| `sha256` | 64 hex characters (case-insensitive) | `"506d55db..."` |

Optional fields: `size`, `buildNumber`, `bundleVersion`, `generatedAt`.

### ZIP Validation

- The file must start with ZIP magic bytes (`PK\x03\x04`).
- The computed SHA256 of the ZIP file must match the `sha256` value in the `.info` file (comparison is case-insensitive).

## Upload Protocol

The action uploads each bundle via `POST /v1/app-update/bundles/upload` with HMAC authentication.

### HMAC Signature

```
timestamp = floor(Date.now() / 1000)
signature = HMAC-SHA256("${timestamp}:${sha256_of_zip}", secret).hex()
```

### HTTP Request

```http
POST /v1/app-update/bundles/upload HTTP/1.1
Host: {server-url}
X-Bundle-Timestamp: {timestamp}
X-Bundle-Signature: {signature}
Content-Type: multipart/form-data

file:        (binary ZIP)
appVersion:  "6.1.0"
platform:    "android"
bundleType:  "full" | "diff"
isDiff:      "false" | "true"
commitHash:  "abc123..."
branch:      "feat/update"
prTitle:     "Add new features"
```

### Expected Server Response

The server wraps responses in `{ "code": 0, "data": { ... } }`:

- **Full bundle (`bundleType: "full"`, `isDiff: "false"`)**:

```json
{
  "bundleVersion": "42",
  "platform": "android",
  "downloadUrl": "https://...",
  "sha256": "506d55db...",
  "fileSize": 5242880
}
```

- **Diff bundle (`bundleType: "diff"`, `isDiff: "true"`)**:

```json
{
  "bundleVersion": "42",
  "platform": "android",
  "isDiff": true,
  "diffDownloadUrl": "https://...",
  "diffSha256": "91af4201...",
  "diffFileSize": 512000
}
```

The server must return the platform, SHA-256 and byte count for each upload.
The action checks those fields against the uploaded ZIP and accepts byte counts
as numbers or decimal strings. Missing or mismatched fields fail the action
and exclude that receipt from `results`. Check the server before retrying,
since the file may already have been stored.

### Retry Behavior

The utility server wraps every application error in an HTTP 200 body (`{ code, message }`), so non-2xx statuses come from the edge (Cloudflare / gateway) in front of it.

| Condition | Retries? |
|-----------|----------|
| Network error / client timeout (2 min) | Yes |
| HTTP 408 (gateway stopped waiting for the request body) | Yes |
| HTTP 5xx, including Cloudflare 52x | Yes |
| Other HTTP 4xx | No |
| HTTP 200 with body `code: 40000` (server uncaught error) | Yes |
| HTTP 200 with any other non-zero body `code` (e.g. 401, 409, 429) | No |

Retrying is safe because the server keys bundles by commit hash and overwrites the same storage object.

Retry delay uses exponential backoff with jitter: ~2s → 4s → 8s → 16s, capped at 30s. Each failed attempt logs the elapsed time, the response body and edge trace headers (`cf-ray`, `x-request-id`, `server`) when present, so the request can be found in Cloudflare / gateway logs.

## Error Handling

The action fails (`core.setFailed`) if:

- `bundle-dir` does not exist or is not a directory
- No `*-bundle.zip` files found in the directory
- Any ZIP is missing its corresponding `.info` file
- Any bundle fails to upload after all retries

A single bundle's `.info` parse failure or SHA256 mismatch will skip that bundle and continue processing the rest — the action still fails at the end if any bundle was skipped.

## Server Integration Checklist

If you're implementing the server-side endpoint:

- [ ] Accept `POST /utility/v1/app-update/bundles/upload` with `multipart/form-data`
- [ ] Validate HMAC signature: `HMAC-SHA256("${X-Bundle-Timestamp}:${sha256_of_uploaded_file}", secret)`
- [ ] Accept form fields: `file`, `appVersion`, `platform`, `bundleType` (`full` | `diff`), `isDiff` (`false` | `true`), `commitHash` (optional), `branch` (optional), `prTitle` (optional)
- [ ] Return JSON with `bundleVersion` and `downloadUrl` for full bundles, or `bundleVersion`, `isDiff: true`, `diffDownloadUrl`, and `diffSha256` for diff bundles
- [ ] Return 4xx for client errors (bad request, validation failure)
- [ ] Return 5xx for retriable server errors
