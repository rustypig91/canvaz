# Windows signing and release rehearsals

The [Release workflow](../.github/workflows/release.yml) uses the same builds,
Certum signatures, and verification for both kinds of tags.

| Tag | Application version | After verification |
| --- | --- | --- |
| `v-test-<name>`, for example `v-test-1` | `v` plus the current Cargo version | Upload the assembled Actions artifact and stop |
| Exact `v<major>.<minor>.<patch>` matching Cargo | The tag | Deploy Pages, publish the GitHub release, then request APT reconciliation |

Other `v*` tags fail validation. No version bump is needed for a rehearsal.
PRs, ordinary branch builds, and local builds have no signing credentials.
The [Store MSIX](store-packaging.md) stays unsigned for Partner Center.

## Rehearse a release

1. Push a fresh `v-test-<name>` tag on the reviewed commit. The tagged commit
   must contain the rehearsal workflow. Use a new name for each revision.
2. Open **Actions → Release**. Before approving **windows-signing**, confirm the
   tag's commit, workflow, signing scripts, and dependency changes. Both tag
   types use the real certificate and consume signatures.
3. After **assemble** succeeds, download **canvaz-release-assets-<run-id>**.
   The separate Windows payload and bundles artifacts are intermediate files.
   Confirm the Pages, release, and APT jobs were skipped.
4. On a disposable Windows machine, check the publisher in the installer's
   Digital Signatures tab and test an upgrade from the previous release.
   Test the EXE and MSI separately. A rehearsal has the same package version
   as the corresponding release, so avoid installing both over each other.

## Signing environment

Restrict the GitHub environment `windows-signing` to `v*` tags, protect creation
and updates of those tags, and require a maintainer's approval. Keep the
following settings in that environment only.

| Setting | Kind | Value |
| --- | --- | --- |
| `CERTUM_EMAIL` | Secret | SimplySign account email |
| `CERTUM_TOTP_SECRET` | Secret | Base32 seed for SimplySign one-time codes |
| `CERTUM_THUMBPRINT` | Variable | Full SHA-1 fingerprint of the signing certificate, 40 hexadecimal characters without separators |

The seed allows unattended account access. Keep it out of logs, artifacts,
caches, and repository files. Verify that your account permits this use.
When renewing, update the fingerprint and rehearse before publishing.

## What the workflow checks

The compiler uploads an unsigned `canvaz.exe`. A separate Windows runner uses
the locked Tauri CLI and a checksum-pinned [Jsign](https://ebourg.github.io/jsign/)
JAR. Only the bundling step receives the secrets. Tauri patches the app for
each installer before calling [the signing hook](../scripts/sign-windows.ps1).
It also calls the hook for the NSIS uninstaller and both installers. Third-party
installer DLLs retain their original signatures. File signatures use SHA-256
and Certum's RFC 3161 timestamp service.

On a clean Windows runner, [verification](../scripts/verify-windows-signatures.ps1)
checks both installers, extracts the MSI and installs NSIS for the current
user. It checks both packaged copies of `canvaz.exe` and `uninstall.exe`.
SignTool warnings, untrusted signatures, missing timestamps, unexpected
signers, or missing files block release assembly.

For authentication failures, check the environment settings and whether
another login consumed the current one-time code. For a transient service
failure, rerun failed jobs after the service recovers. Never bypass verification
or substitute an unsigned build. When upgrading Jsign, review its release and
update the URL and SHA-256 together.
