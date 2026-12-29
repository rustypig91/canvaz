# Building and packaging Canvaz

Use [the quick start](../README.md#build-and-run) for the standard development
build. The scripts below build installers from the repository root.

- [Windows installers](#build-windows-installers-locally)
- [Linux packages](#build-linux-packages-locally)
- [Microsoft Store packages](store-packaging.md#dedicated-windows-build)
- [Linux startup from a Snap IDE](#linux-startup-from-a-snap-ide)
- [Browser tests](#browser-tests)
- [Virtual CAN tests on Linux](#virtual-can-tests-on-linux)
- [Release workflow](#release-workflow)

## Build Windows installers locally

Install Node.js, the Windows x64 MSVC Rust toolchain, and Visual Studio Build
Tools with **Desktop development with C++** and a Windows SDK. MSI packaging
also requires the Windows **VBSCRIPT** optional feature (see
[Tauri's Windows installer guide](https://v2.tauri.app/distribute/windows-installer/#building)). Tauri downloads its
NSIS and WiX packaging tools on the first build, so internet access is required.

Run the installer script from PowerShell or Command Prompt.

```powershell
.\scripts\build-release.cmd
```

This installs the locked npm dependencies, builds the current frontend and Rust
code in release mode, and produces both unsigned Windows x64 installers.

- Setup EXE in `src-tauri/target/release/bundle/nsis/`
- MSI in `src-tauri/target/release/bundle/msi/`

For subsequent builds, reuse installed dependencies or select one installer.

```powershell
.\scripts\build-release.cmd -SkipDependencyInstall
.\scripts\build-release.cmd -Bundle nsis -SkipDependencyInstall
.\scripts\build-release.cmd -Bundle msi -SkipDependencyInstall
```

The `.cmd` launcher runs `build-release.ps1` with a process-only execution-policy
override, so unsigned-script restrictions do not require changing your PowerShell
settings. It prints the installer paths without starting an installation.

To test the installation UI, launch the setup EXE normally and then using
**Run as administrator**. **Only me (recommended)** should be the default in
both cases. The MSI is a separate managed-deployment installer.
Local builds retain the Git-derived app version. Use **About > Check for Updates**
to check manually. End-to-end automatic updating requires a newer published
GitHub release with installer assets and SHA-256 digests.

## Build Linux packages locally

Use x86_64 Linux with Node.js and the native GNU Rust toolchain. On Ubuntu 22.04
or newer / Debian 12 or newer, install the following build dependencies.

```sh
sudo apt update
sudo apt install build-essential pkg-config curl wget file \
  libwebkit2gtk-4.1-dev libssl-dev libxdo-dev libudev-dev \
  libayatana-appindicator3-dev librsvg2-dev patchelf
```

For other distributions, follow the [Tauri Linux prerequisites](https://v2.tauri.app/start/prerequisites/#linux)
and add the libudev development package and `patchelf`. Build on the oldest Linux
distribution you intend to support, since packages depend on the build system's
library versions. Internet access is needed for dependencies and packaging tools.

Run the packaging script from the repository root.

```sh
bash scripts/build-release.sh
# Reuse installed npm dependencies:
bash scripts/build-release.sh --skip-dependency-install
# Build just one format (appimage, deb, or rpm):
bash scripts/build-release.sh --bundle appimage --skip-dependency-install
```

The script builds current frontend and Rust sources in release mode, then prints
the new packages under `src-tauri/target/release/bundle/appimage/`, `deb/`, and
`rpm/`. It does not install or launch them. The first build should run without
`--skip-dependency-install`, especially when switching from a Windows checkout.

To test an AppImage, make it executable with `chmod +x path/to/Canvaz.AppImage`
and run it. If FUSE is unavailable, run it with `--appimage-extract-and-run`.
For DEB or RPM, install the generated package using your distribution's package
manager. In-app updates apply to AppImage installations. DEB/RPM updates use the
package manager.

## Linux startup from a Snap IDE

Canvaz removes inherited Snap GTK/GIO module paths before starting its native
WebKit runtime. This prevents the `libpthread.so.0: undefined symbol:
__libc_pthread_init, version GLIBC_PRIVATE` crash when launching from VS Code
installed through Snap. Host and AppImage library paths are preserved.

If you are running an older build, launch it from a terminal outside the Snap
IDE, or temporarily clear the affected variables for that command.

```sh
env -u GTK_PATH -u GTK_EXE_PREFIX -u GTK_IM_MODULE_FILE -u GIO_MODULE_DIR \
  -u GIO_EXTRA_MODULES -u GDK_PIXBUF_MODULE_FILE -u GDK_PIXBUF_MODULEDIR \
  -u GSETTINGS_SCHEMA_DIR npm run tauri dev
```

## Browser tests

Playwright is included in `npm ci`. These scripts run against the built
frontend with mocked Tauri calls and require no CAN hardware. Rebuild after
changing the frontend, then run the scripts relevant to your change.

```sh
npm run build
npx playwright install chromium
node tests/trace.browser.mjs
node tests/accessibility.browser.mjs
node tests/recording.browser.mjs
node tests/uds.browser.mjs
node tests/j1939.browser.mjs
```

## Virtual CAN tests on Linux

The three tests skipped by default on Linux use an isolated SocketCAN
interface. They are separate from the [in-app virtual CAN example](user-guide.md#virtual-can-in-debug-builds).
Use a free interface name and substitute it throughout if `vcan0` is taken.
The last test checks that passive UDS monitoring sends nothing, then reads a
segmented reply and verifies Trace and CSV output.

```sh
sudo ip link add dev vcan0 type vcan
sudo ip link set dev vcan0 mtu 72 up
CANVAZ_TEST_VCAN=vcan0 cargo test --locked --manifest-path src-tauri/Cargo.toml socketcan_vcan_mixed_classical_and_fd -- --ignored
# On kernels with vcan TX software timestamp support, verify the error queue
# and check that software timestamps are never used as hardware timestamps.
CANVAZ_TEST_VCAN=vcan0 cargo test --locked --manifest-path src-tauri/Cargo.toml socketcan_vcan_tx_queue -- --ignored
CANVAZ_TEST_VCAN=vcan0 cargo test --locked --manifest-path src-tauri/Cargo.toml uds_vcan_passive_and_active_round_trip -- --ignored
```

The mixed-traffic test covers short and 64-byte CAN FD frames, a shared
low-valued extended ID, BRS and received ESI. It passed on virtual devices
with MTUs 72 and 2060, Linux kernel `7.0.0-1018-oem` and iproute2 `6.19.0`.

Mixed CAN and CAN FD RX/TX also passed on both virtual MTUs through
[Socketcand 0.6.1 development revision `343fad6`](https://github.com/linux-can/socketcand/commit/343fad6ff62fb3dd1275c4e33a08dc382c987020).
The localhost tests cover the legacy handshake and mixed periodic transmission.
Physical SocketCAN, Kvaser CANlib, and PCAN-Basic adapter testing remains pending.

## Release workflow

Every pull request and push to `main` builds both Linux and Windows without
build labels. Feature-branch pushes build through the pull-request event, avoiding
duplicate builds. New PR commits cancel older runs for that PR. Every `main` push,
version-tag build, and manual run builds independently. Manual branch builds upload
workflow artifacts without creating a release. Download the results from the
workflow run's artifacts.
Rerunning a failed platform retains successful platforms' artifacts from earlier
attempts of the same run.

The [release workflow](../.github/workflows/release.yml) publishes the installers,
AppImage, Debian package, and screenshot on a tag matching `v<Cargo version>`
after the builds, Windows signature checks, and website deployment succeed.
The Windows app, setup EXE, uninstaller, and MSI carry timestamped Authenticode
signatures. A `v-test-<name>` tag runs the same builds and real signing checks
without publishing. See [Windows signing and release rehearsals](windows-signing.md).

Every successful Store workflow run uploads `store-submission.zip` in the
`canvaz-store-submission-<run-id>` artifact. The release workflow attaches the
same ZIP, containing the unsigned MSIX, checksum, build metadata, Store listing
artwork, package icons, and submission instructions. It is for Partner Center
submission. Use the EXE/MSI assets for direct Windows installation.
After the release succeeds, it requests an update of the shared Rusty APT repository.

For APT publication, grant `APT_PUBLISH_TOKEN` Actions write access only to
[rustypig91/rusty-apt](https://github.com/rustypig91/rusty-apt). See that
repository for signing and Pages setup. The [privacy policy publication guide](privacy-policy.md)
covers the website deployment.
