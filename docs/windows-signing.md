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
   tag's commit, workflow, [login helper](../scripts/CertumLogin.java),
   signing scripts, installer hooks and dependency changes. Both tag
   types use the real certificate and consume signatures.
3. After **assemble** succeeds, download **canvaz-release-assets-<run-id>**.
   The separate Windows payload and bundles artifacts are intermediate files.
   Anyone signed in to GitHub can download these artifacts in a public
   repository, including signed rehearsal installers.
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

The release workflows pin their actions to commit hashes. Tagged releases and
rehearsals skip the shared npm and Rust caches. The compiler uploads an
unsigned `canvaz.exe` to a separate, ephemeral Windows signing runner.

One environment approval authorizes the signing job. Only the login step
receives the email and TOTP seed. It uses checksum-verified
[Jsign 7.7](https://ebourg.github.io/jsign/) to open a session before npm or
Tauri runs. The signing hook uses a public placeholder and cannot renew the
session. An expired or missing session fails the build.

Jsign caches a bearer token in `RUNNER_TEMP/canvaz-jsign`. Processes running
as the same runner user can access this token while it is valid. Only approve
trusted code. An unconditional cleanup step removes the cache before uploads
and on failure. Deleting the cache does not revoke a copied token. Never enable
Jsign debug logging, which can include authentication requests and responses.

Tauri patches the app for each installer before calling
[the signing hook](../scripts/sign-windows.ps1).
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
or substitute an unsigned build. When upgrading Jsign, review its release,
update the URL and SHA-256 in `scripts/install-jsign.ps1` together and check
the cache naming and expiration behavior against `scripts/tests/test-certum-session.ps1`.
