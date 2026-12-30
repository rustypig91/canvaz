# Rusty's Canvaz

Canvaz is a desktop app for analyzing CAN and CAN FD networks on Windows and
Linux. Use it to inspect live traffic, decode and plot signals with DBC files,
simulate devices, and diagnose faults with UDS and J1939.

The app uses Tauri 2 with a TypeScript frontend in `src/` and a Rust backend
in `src-tauri/`.

## Build and run

Install [Node.js LTS](https://nodejs.org/), [stable Rust](https://rustup.rs/),
and the [Tauri prerequisites](https://v2.tauri.app/start/prerequisites/) for
your platform. See the [Windows and Linux setup guide](docs/building.md) for
native dependencies and packaging options.

From the repository root, install dependencies and start the desktop app.

```sh
npm ci
npm run tauri dev
```

To try it without hardware, open [virtual-can.canvaz](examples/debug/virtual-can.canvaz)
in the debug build and press **Start**. Check **Trace** for frames and **Plot**
for motor speed, torque and the multiplexed voltage reading from `Bank` (0x300).

Canvaz also supports DBC multiplexing with inclusive `SG_MUL_VAL_` ranges
and nested switches. In **Transmit**, change a switch's raw value to select a
branch. **Trace** and signal CSV include only active readings, and **Plot**
leaves gaps. Switches must be integers and range endpoints must be nonnegative
and below 2⁵³. See [the multiplexing example](docs/user-guide.md#multiplexed-messages)
for a hardware-free walkthrough and generator limitations.

Run `npm run tauri build` to create release packages in
`src-tauri/target/release/bundle/`.

## Test

```sh
npm test
cargo test --locked --manifest-path src-tauri/Cargo.toml
```

To run the Trace browser tests, build the frontend and install Chromium.

```sh
npm run build
npx playwright install chromium
node tests/trace.browser.mjs
```

The build guide covers [other browser tests](docs/building.md#browser-tests)
and [Linux virtual CAN tests](docs/building.md#virtual-can-tests-on-linux).

[User guide](docs/user-guide.md) · [Releases](https://github.com/rustypig91/canvaz/releases) · [Privacy](docs/site/privacy/index.html) · [Apache 2.0](LICENSE)
