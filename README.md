# Rusty's Canvaz - CAN Analyzer

Rusty's Canvaz is the CAN analyzer in the Rusty's toolchain family, alongside Rusty's Pigtail - Serial Terminal. View, decode, plot, and simulate CAN bus traffic using DBC files.

Read the [privacy policy](docs/site/privacy/index.html). Maintainers can find
[publication instructions](docs/privacy-policy.md) for the public policy page.
Store builds use [separate settings and session data](docs/store-data.md).

## Features

- **Trace** — live frame table with frame format and flags, with filtering by channel, CAN ID, message name, byte length, direction, cycle time, and data bytes
- **Diagnostics → UDS** — monitor live ISO-TP conversations and test standard or OEM services without a DBC
- **Plot** — real-time signal plots with zoom, multi-signal panes, and drag-and-drop from the DBC browser
- **Transmit** — send raw or DBC frames manually, periodically or in response to a request, or send an ISO-TP payload
- **DBC browser** — load a DBC file per channel, browse messages and signals, see live decoded values (including value-table enums) and min/max
- **J1939** — PGN / priority / SA / DA in Trace, CAN transport reassembly, and live DM1 and DM2 diagnostics without a DBC
- **Project files** — save and restore your channel, plot, and simulator configuration (`.canvaz`)
- **Session restore** — last working state is restored automatically on startup
- **Offline channels** — missing interfaces appear red (disconnected), while DBC browsing, plots, and simulator configuration remain editable. Click *Start* to rescan and run available channels; channels that cannot start report an error without blocking the others. Use *Reload backends* to refresh their status.
- **Enable/disable channels** — use each channel’s switch or right-click menu to suspend its capture and transmissions without removing its settings or captured data. Other channels keep running. Periodic transmissions stay armed and resume when the channel is enabled again; use **Disarm** to cancel them. The enabled state is saved in the project. To remove a channel, select it and use **−** beside **+**, then confirm removal.
- **System resources** — built-in dialog showing the app's CPU and memory usage

## Recent projects

**Project → Open Recent** lists the last 10 distinct projects you opened or
saved, newest first. Hover over an entry to see its full path. With the
keyboard, press Right to enter the submenu, Up or Down to select a project,
and Enter to open it. Left returns to the Project menu.

Canvaz stores the list locally in `preferences.json`. **Clear Recent Projects**
clears the list and leaves your files and restored session intact.

## Appearance

Under **View > Theme**, choose **Light**, **Dark**, or **Use system theme**.
Theme and interface zoom are saved per user in `preferences.json` in the app
data directory. Each `.canvaz` project stores its CAN channels, DBC references,
plots, simulator settings, and trace configuration.

Linux and Windows use the same title bar with drag, resize, minimize,
maximize, and close controls. The workspace extends to the window edges,
with room to grab the resize targets and scrollbars at every interface zoom level.

## Keyboard controls

Use **View > Zoom In / Zoom Out**, **Ctrl++ / Ctrl+−**, or **Ctrl+mouse wheel**
to resize the entire interface, including text, controls, tables, and plots,
from 50% to 200%. **Ctrl+=** also zooms in, and **Ctrl+0** resets to 100%.
The zoom percentage briefly appears in the center of the window after a
change. Zoom works in dialogs and is remembered between launches,
independently of the current project.

Use Tab to reach channel selection, Edit, and Add channel buttons. In the DBC
browser, Up/Down and Home/End navigate visible items; Right expands groups and
Left collapses them or returns to the parent. Enter or Space toggles a group.
Enter or Space on a signal adds it to the active Plot or Transmit view.
Adding a simulation entry does not start transmission.

Use Left/Right or Home/End on the view tabs. Menu buttons open with Enter or
Space; Up/Down navigate actions and Escape closes the menu. Each trace column
has a focusable filter button; Escape returns focus from its filter popup.

The optional browser regression check exercises these workflows using keyboard
input and mocked Tauri IPC (no CAN hardware required):

```sh
npm install --no-save --package-lock=false playwright
npx playwright install chromium
npm run build
node tests/accessibility.browser.mjs
```

## Hardware support

| Backend | Platforms | Bus formats | Runtime requirement |
|---------|-----------|-------------|---------------------|
| Kvaser CANlib (`canlib32.dll` / `libcanlib.so.1`) | Windows, Linux | CAN and ISO CAN FD on compatible adapters | [Kvaser CANlib drivers](https://www.kvaser.com/download/) |
| PEAK PCAN-Basic (`PCANBasic.dll` / `libpcanbasic.so`) | Windows, Linux | CAN and ISO CAN FD on compatible adapters | [PCAN-Basic with the native CAN FD APIs](https://www.peak-system.com/products/software/development-packages/pcan-basic/) |
| SocketCAN | Linux | CAN and ISO CAN FD, including mixed traffic on `vcan` | Linux SocketCAN and `iproute2` |
| Socketcand (TCP) | Windows, Linux | CAN and ISO CAN FD on compatible servers and buses | Reachable Socketcand server. The server configures bus timing. [Socketcand protocol](https://github.com/linux-can/socketcand/blob/master/doc/protocol.md#can-fd-frames) |

Kvaser and PCAN drivers are loaded at runtime. The corresponding backend is
available when its driver is installed. SocketCAN is included by default on Linux.

**Advanced bit timing** is optional on Kvaser, PCAN, and physical SocketCAN
channels. Set the nominal sample point (%) or synchronization jump width (SJW,
in time quanta) when the bus calls for it. ISO CAN FD also supports separate
data-phase settings. Blank fields use automatic timing. Sample points may round
to the controller's available time quanta. Timing overrides are saved with the
project and restored with the session.

Use **Compare timing options** to pick from up to five exact-bitrate configurations
when the adapter exposes enough timing information. The table shows the actual
sample point, clock, time quantum, prescaler, segments, and SJW. For CAN FD,
switch the phase preview to inspect both halves of the same option. Clear the
selection to return to automatic timing or use your own sample point and SJW.

### Virtual CAN in debug builds

Start a debug build with `npm run tauri dev`. In **Project → Open Project**
select [virtual-can.canvaz](examples/debug/virtual-can.canvaz), keeping
[virtual-can.dbc](examples/debug/virtual-can.dbc) beside it. Press **Start**.
The project has two armed periodic messages on bus 1.

| Sender | Message | Format | Period | Receiver |
|---|---|---|---:|---|
| Controller (1A) | `0x100` DriveCommand | Classical CAN, 8 bytes | 100 ms | Drive (1B) |
| Drive (1B) | `0x200` DriveStatus | CAN FD with BRS, 16 bytes | 20 ms | Controller (1A) |

**Trace** shows a TX and an RX for each message. **Plot** shows the received
target speed, motor speed and torque. The two waveforms run independently.
Use **Transmit** to change the generators or stop a schedule. Disable one
channel to interrupt reception and enable it again to resume with a fresh queue.

To set up your own test, use **Add CAN Channel** twice and select
**Virtual CAN 1A** and **Virtual CAN 1B**. Each of the two buses has four
endpoints (A–D). Sending on one endpoint delivers one copy to each other
open endpoint on the same numbered bus in this Canvaz process. Choose CAN FD
to receive both formats. Classical channels skip FD frames. Listen-only
endpoints can receive but cannot send. Each receiver buffers up to 1,024
frames and reports dropped frames as overruns in the bus health tooltip.

Both example channels use **500 kbit/s nominal** and **2 Mbit/s data**.
Open **Statistics → Bus Statistics** to compare their load estimates. To
test the calculation, stop capture, edit just one endpoint to use 250 kbit/s
and 1 Mbit/s, then start again. With the same traffic, that endpoint should
show roughly twice the load. The data bitrate applies only to FD frames with BRS.

These settings affect the estimate only. Virtual endpoints exchange frames
even when their bitrates differ. The buses require no adapter or driver
and do not emulate wire timing, arbitration, ACKs or transceiver faults. They
are excluded from release and screenshot builds. Saved virtual channels
remain offline there and never automatically bind to hardware.

### Automatic responses on a test bus

1. In **Transmit → Frames**, configure a raw or DBC reply. Leave its
   periodic schedule off unless you also want independent periodic traffic.
   Right-click the frame and choose **Create response rule…**, or open
   **Response rules → + Response rule**.
2. Name the rule and choose the receiving channel, hexadecimal CAN ID,
   11- or 29-bit width and Classical CAN or CAN FD. Leave the payload blank
   for any data or enter a prefix such as `03 22 ?? 90`. Extra bytes are
   allowed. **Advanced matching** offers a byte grid and hexadecimal masks.
   A 1 bit must match. A 0 bit is ignored. For example, `F0` checks the high
   nibble. A missing byte fails if any of its bits are required.
3. Choose the reply and review its bytes and output channel. The rule uses
   the same encoding as **Send once**, with generators evaluated once when
   the rule becomes active. It repeats those bytes for every accepted
   request. Rules exclude ISO-TP entries and reconstructed messages.
4. Choose **Save rule**, then **Arm rule** before or during capture.
   While stopped, the rule shows **Armed** and **Waiting for capture to start**.
   On **Start**, Canvaz checks the channels, reply frame and DBC revision.
   If a check fails, Canvaz disarms the rule and shows why. A
   listen-only source can trigger a different, writable output. Canvaz
   rejects replies matching their own request on the same channel or known
   virtual bus. Check external wiring and other rules for feedback loops.
5. Expand the rule to see the live counters. Use **Trace** to inspect
   individual requests and replies.
   **TX accepted** means the driver accepted the write (a local TCP write
   for Socketcand). It does not confirm that an ECU received the reply.

The delay is a minimum from reception, subject to driver and OS scheduling.
Cooldown starts when a request schedules a reply. Further requests during
cooldown, above the rolling one-second rate or beyond the queue limit count
as throttled. Defaults are 0 ms delay, 100 ms cooldown, 10 replies/s and
8 pending. Limits are 60 seconds per timer, 1,000 replies/s and 64 pending
per rule, with up to 32 armed rules and 128 pending responses overall.

**Pause view** and Trace filters leave rules active. **Stop** cancels
pending replies and keeps armed rules waiting for capture. On **Start**,
they respond only to new requests. Use **Disarm** or **Disarm all rules**
to cancel queued replies and prevent automatic restart. You can disarm
while stopped. Writes already handed to a driver cannot be recalled.

Editing a rule or its frame requires disarming it. Disabling or losing
either channel or replacing the response DBC disarms affected rules.
A deleted frame leaves a disabled rule you can edit to choose a replacement.
Canvaz remembers which rules are armed in the autosaved session. Use **Save**
to store that selection in a project file. Opening a project leaves capture
stopped. On app restart, capture can start automatically and valid armed
rules can reply to new requests immediately. Disarm a rule before saving
if you want it to stay off when reopened.

Rules from older files without an armed flag start disarmed. Counters and
queued replies never carry over. A rule that fails validation stays disarmed
until you fix the problem and arm it again.

#### Try the response rules on Virtual CAN

Open [response-rules.canvaz](examples/debug/response-rules.canvaz) in a debug
build with [response-rules.dbc](examples/debug/response-rules.dbc) beside it.
In **Transmit → Response rules**, arm the rule you want to try and press
**Start**. Both endpoints stay silent until you use **Quick Send** on the
Controller.

| Arm this rule | Send once | Expected reply from Drive |
|---|---|---|
| Reply with drive status | Status request (`0x100 01 00`) | Raw frame `0x200 81 00` after 500 ms |
| Reply with motor temperature | Read motor temperature (`0x300 01`) | CAN FD with BRS `0x301 8A 02` after 100 ms. Trace decodes **65 °C**. |

For the raw rule, send **Version request** instead or disarm during the
delay. Neither should produce a reply.

For the DBC rule, the Controller encodes **TemperatureRequest** with
**Sensor** set to **Motor**. The rule matches the received Classical CAN
ID and byte `01`. The Drive encodes its reply from the **MotorTemperature**
message. Change **Sensor** to **Inverter** in **Transmit → Frames**
and send again. Byte `02` gets no reply. To change the returned temperature,
disarm the rule, edit **Motor temperature**, then arm it again.

### CAN FD setup

1. Add or edit a channel and set **Bus mode** to **CAN FD (ISO)**. Select the
   nominal and data bitrates to match the bus. The data bitrate defaults to
   2 Mbit/s or the nominal bitrate when that is higher. Choose a preset or
   select **Custom…** and enter a rate in bit/s. CAN FD mode receives and can
   send both frame formats, and **Listen-only** disables sending.
2. On Linux, Canvaz uses `ip link` to configure physical SocketCAN interfaces.
   To configure a physical interface beforehand, use a command such as
   `sudo ip link set can0 up type can bitrate 500000 dbitrate 2000000 fd on`.
   Canvaz reuses an active interface when its mode, rates, and any timing
   overrides match. Virtual SocketCAN interfaces use kernel-managed settings
   and need an MTU of at
   least 72 for CAN FD. A virtual interface configured for CAN XL also accepts CAN FD.
   For Socketcand, configure ISO CAN FD on the server's interface and use a
   daemon that implements RAW mode `fdframe` and `fdsend`. Select **CAN FD
   (ISO)** for that channel in Canvaz. RAW mode provides no capability query
   or transmission acknowledgement. Choose **CAN** for legacy servers.
3. In **Transmit**, choose the frame format independently of the identifier
   width. Choose a legal byte length for raw CAN FD frames and enable **BRS** to
   use the data-phase bitrate. DBC entries use their `VFrameFormat` when
   specified. For an ambiguous definition, select the transmit format in the
   simulator. CAN is the initial choice for definitions up to eight
   bytes. DBC-based CAN FD transmissions zero-fill up to the next legal wire length.
   Checksum generators calculate over the padded payload.
   Classical J1939 transport messages continue to be reassembled for decoding.

The Trace **Format** and **Bytes** columns show frame type, CAN FD flags, and byte
length. CAN and CAN FD frames with the same ID keep separate latest rows
and cycle times. Data filtering covers the first 64 bytes. Frame CSV exports
and live recordings append `frame_format`, `brs`, and `esi`. The existing
`dlc` column contains byte length. A value of `1` in `esi` marks a received CAN FD
frame whose transmitter had set the error state indicator. See
[Bus statistics](#bus-statistics) for how bit-rate switching affects estimated load.

ESI reporting depends on the adapter driver. PCAN-Basic 5.0.2.14 for Linux
drops the received ESI flag before exposing the frame to applications.

### Reading and filtering Trace

**Latest per ID** highlights changed bytes for one second. Use the **Data**
column filter to toggle **Highlight changed bytes**. In **Columns**, you
can choose **Comfortable rows** or enable **Count**
(hidden by default). Each row counts frames for its channel, identifier, ID
width, frame format and direction since capture started or you last clicked
**Clear**. Filtering and switching modes preserve counts. **Pause view** freezes
the display while capture and configured transmissions continue. **Resume view**
brings the displayed counts up to date.

Open the **CAN ID** filter, enter a hexadecimal ID and an optional mask,
then check the box beside the fields. Uncheck it to turn off the rule.
For example, ID `0x300` and mask `0x7F0` match standard IDs `0x300` through
`0x30F`. Only bits set in the mask are compared, including for extended IDs.
Leave the mask blank to match all 29 identifier bits. The rule combines with
the checked IDs and applies to live traffic and retained **All frames** history.

### Bus statistics

Open **Statistics → Bus Statistics** to compare open channels. The table and
footer share one sample per second. Each row shows estimated bus load, payload
throughput in bytes per second and frame rate in frames per second. RX and TX
are shown separately and as a combined total. The counters include payload
padding and exclude error frames and reassembled messages. Trace filters and
clearing Trace do not affect these rates.

Load estimates the fraction of time occupied by captured frames, including
frame overhead and intermission. Canvaz counts bit stuffing from the CAN FD
frame contents and uses a stuffing allowance for Classical CAN. Classical CAN
and CAN FD without BRS use the nominal bitrate. With BRS, Canvaz calculates
time separately at the nominal and data bitrates. Missed frames and bus errors
can affect accuracy. A dash means the bitrate is unknown,
as on Linux SocketCAN `vcan` and Socketcand channels. Their throughput and frame rates
are still available.

**Pause view** freezes the table while the footer stays live. **Stop** keeps
the last completed sample until a new capture starts. Reopening a channel
starts a fresh measurement interval.

### Error statistics

Open **Statistics → Error Statistics** to compare open CAN channels. **Error
frames** counts the errors captured since Start, even after clearing Trace.
**Bus state**, **RX error counter** (REC), **TX error counter** (TEC) and
**Overruns** show the latest readings from each adapter or driver. The
controller's error counters can decrease as it recovers.

A dash means the channel hasn't reported that reading. For example, debug
virtual channels report receive overruns but have no physical controller to
report a bus state or error counters. The table shares the footer's one-second
sample. **Pause view** freezes both statistics tables while the footer stays
live, and **Stop** keeps the last sample until the next capture.

### Timing statistics

Open **Statistics → Message Timing** to compare periodic traffic. To see it
alongside Trace, drag the Statistics tab to a workspace edge or right-click
it and choose **Detach tab**. Closing the window docks the tab again.

Each row represents a channel, CAN ID, identifier width, CAN or CAN FD format
and direction. Click a column heading to sort, or select a row to inspect its
interval histogram.
**DBC (ms)** shows the expected period from `GenMsgCycleTime` when available.

The table counts original data frames since **Start** or **Clear** in Trace,
including frames hidden by filters or evicted from Trace. Error and reassembled
rows are excluded.
**Pause view** freezes the display while statistics continue to accumulate.
**Stop** keeps the final results. Disabling and reopening a channel preserves
its totals and starts a new interval series without counting downtime.
The first 4,096 distinct groups per channel are tracked. A warning appears
if additional groups are omitted.

Message Timing and the Trace Cycle column use the same microsecond intervals.
The first frame after Clear, a reconnect, a receive clock rollback or a change
of clock source starts a new series and has no cycle time. Equal timestamps
count as a zero interval. **Jitter** is the population standard deviation of
intervals. **Hz** is 1,000 divided by the mean interval in milliseconds.
A dash means there is no measurement yet or the mean is zero for frequency.
For example, frames at 0, 10, 22 and 30 ms have a mean interval of 10 ms,
jitter of 1.633 ms and a frequency of 100 Hz.

The histogram combines adjacent bins as the range grows, up to 16 bins.
Each range includes its lower bound and excludes its upper bound. Choose
**Show longest gap** or **Show shortest gap** to open the two source frames
in **All frames**, even if filters hide them. The source panel reports how
many have expired from retained history.

Trace also shows cycles for error frames, reassembled messages and groups
beyond the statistics limit. It keeps the last 4,096 of these additional
frames per channel as timing references. A dash appears if the preceding
frame is no longer in that set.

### Trace timestamps

Trace uses one clock for both directions on each channel. Kvaser uses CANlib
receive timestamps and matching transmit acknowledgements. The TX worker
queues writes with `canWrite` and polls its own handle without blocking.
Only channel shutdown may wait up to 100 ms for queued writes to finish.

PCAN uses PCAN-Basic timestamps for received frames and matching TX echoes.
SocketCAN requests raw hardware timestamps from the Linux driver for RX and
TX. Some interfaces require hardware timestamping to be enabled separately.
Canvaz leaves that interface setting unchanged. Both backends preserve
microsecond timing for CAN and CAN FD. Listen-only channels only
need RX timestamp support.

Kvaser, PCAN and SocketCAN handle TX confirmations asynchronously. Subsequent writes
and diagnostic timers proceed as soon as the driver accepts a frame. Trace
and recording briefly buffer frames in capture order while timestamps arrive.
SocketCAN matches confirmations by kernel send ID and frame data. Kvaser
and PCAN match identical confirmations to outstanding writes in send order.

If either direction lacks timestamps, a confirmation is still missing after
25 ms, or the pending queue fills, both directions fall back to the host clock
until the channel is reopened. Stopping capture or changing recording state
publishes outstanding frames using the best timestamp available.
Frame and signal CSV exports and live recordings keep `timestamp_ms` in whole
milliseconds and preserve microseconds in `elapsed_s` with up to six decimal places.

Virtual SocketCAN interfaces and send-enabled Socketcand use host time from
the start. Host timestamps mark the start of a successful write and the read
that delivered a frame. Driver queues and network delays can affect these
times. Several Socketcand frames in one TCP read can share a timestamp.
Listen-only Socketcand preserves the server's microsecond intervals in Trace.
Plots and signal exports use the same microsecond timestamps, including
source timing for PCAN and Socketcand RX samples when Trace uses host time.
Trace shows timestamps as `HH:MM:SS.ffffff` and rounds cycle times to whole
milliseconds by default. In the **Cycle (ms)** filter menu, choose **Display
precision** to show up to three decimal places. Canvaz remembers this choice.
Filtering and sorting always use the full microsecond precision.

### Verification

Mixed CAN and CAN FD RX/TX passed on Linux SocketCAN with virtual
`vcan` devices using MTUs 72 and 2060, Linux kernel `7.0.0-1018-oem`, and
iproute2 `6.19.0`. The check
covers short and 64-byte CAN FD frames, a shared low-valued extended ID, BRS, and
received ESI. Rerun it on a Linux host with the `vcan` module available.

```sh
sudo ip link add dev vcan0 type vcan
sudo ip link set dev vcan0 mtu 72 up
CANVAZ_TEST_VCAN=vcan0 cargo test --locked --manifest-path src-tauri/Cargo.toml socketcan_vcan_mixed_classical_and_fd -- --ignored
# On kernels with vcan TX software timestamp support, verify the error queue
# and check that software timestamps are never used as hardware timestamps.
CANVAZ_TEST_VCAN=vcan0 cargo test --locked --manifest-path src-tauri/Cargo.toml socketcan_vcan_tx_queue -- --ignored
```

Mixed CAN and CAN FD RX/TX also passed on both virtual MTUs through
[Socketcand 0.6.1 development revision `343fad6`](https://github.com/linux-can/socketcand/commit/343fad6ff62fb3dd1275c4e33a08dc382c987020).
The localhost tests cover the legacy handshake and mixed periodic transmission.
Physical SocketCAN, Kvaser CANlib, and PCAN-Basic adapter testing remains pending.

## Send an ISO-TP payload

1. Choose **Transmit → + ISO-TP Frame** to add an editable entry to the list.
2. Select the channel and choose CAN or CAN FD. Enter the transmit CAN ID,
   the CAN ID the receiver uses for Flow Control, and 1–65,536 hexadecimal payload
   bytes. Both IDs support 11-bit or 29-bit addressing.
3. Start capture on a writable channel, then choose **Send once** in Transmit or **Quick Send**.
   Canvaz adds the ISO-TP headers, segments the payload when needed, and follows
   the receiver's Flow Control. Check the underlying CAN frames in **Trace**.
   ISO-TP entries are saved with the project.

For CAN FD, **TX_DL** sets the maximum outgoing frame size in bytes, including
the ISO-TP header. With TX_DL 64, a Single Frame carries up to 62 payload bytes.
A 63-byte message uses a First Frame with 62 payload bytes and a Consecutive
Frame with one. Canvaz derives **RX_DL** separately from the other sender's
First Frame. For example, a tester using TX_DL 12 can receive 64-byte frames.
Every Consecutive Frame except the last must match the First Frame's size.

For repeated transfers, set **Period** and select **Start** on the ISO-TP entry.
Canvaz skips a scheduled send when its channel is busy with an ISO-TP or UDS
transfer. **Stop** cancels the entry’s transfer and ends its schedule. Stopping
capture also ends the schedule. The period is saved with the project.

## J1939 fault reports without a DBC

Set the channel protocol to **SAE J1939**, start capture, and open **Diagnostics → J1939**.
**Active (DM1)** follows periodic reports. **Previously active (DM2)** shows
the latest history report received from each ECU, including replies seen while monitoring
another tester. Filter the table by ECU, channel, status or lamp. Select a filter above
the table to remove it. Expand a row to see lamp states, SPN, FMI, occurrence counts
and raw DTC bytes. **Show in Trace** opens
the retained source frame, including a reassembled transport message when applicable.

The footer action counts faults from fresh DM1 reports. It opens the active fault list and
flags gaps in coverage. A DM1 becomes stale five seconds after reception. Stale reports
stay visible as last reported. A valid empty report clears that ECU’s list, including
the legacy SAE all-ones empty encoding. Stopping capture keeps reports available for
inspection. Reopening a channel starts a new monitoring session.

To request a report, select the channel and choose or enter an ECU address in hexadecimal.
Switching report views does not transmit anything. The request button follows the selected
view. Click **Request DM1** or **Request DM2** to send one request. With **Tester NAME**
blank, Canvaz sends directly from the tester address, which defaults to `F9`.
Use an address available to your tester. Enter an assigned NAME in **Tester settings**
if the network requires address claiming. Restart capture to replace an already
claimed NAME with another assigned NAME. Listen-only channels can monitor reports.
A broadcast DM1 received after a request may be the ECU’s periodic update.

## UDS diagnostics without a DBC

1. Add your CAN channel, leave the DBC field empty, and start capture. Open
   **Diagnostics → UDS** next to Trace and select **Add target…**. Give the target a
   name and select its channel, link format, tester request ID, and ECU
   response ID. The tester sends on the request ID. The ECU sends on the
   response ID. Obtain the pair from your network configuration or existing tester.
   **Example only:** request `0x7E0`, response `0x7E8`, both 11-bit CAN.
2. Select **Save target**. The **…** button beside **Target** lets you add,
   edit or remove targets. To monitor an existing tester, run it while capture
   is active. The monitor observes new frames from multiple targets and channels, including listen-only
   channels. It supports point-to-point ISO-TP with the address entirely in
   the CAN ID, including configured 29-bit normal-fixed pairs. Select
   CAN or CAN FD for each target. CAN targets also work on
   CAN FD channels. The monitor sends zero requests and Flow Control.
   Adapter and channel listen-only settings determine physical bus silence
   and ACK behavior.

   In **Trace**, each completed multi-frame transfer for a configured UDS
   target adds an **ISO-TP** row alongside its original CAN or CAN FD frames.
   The highlighted CAN ID identifies the sender. **Bytes** gives the payload
   length. **Data** and CSV include the full payload without transport headers
   or padding. Hover over clipped data for a preview. **Latest per ID**
   keeps the last completed message separate from the latest wire frame.
   Use the **Format** filter to isolate or hide ISO-TP rows. Single frames
   and incomplete transfers keep only their original rows.

   For example, on Classical CAN, `10 0A 62 F1 90 41 42 43` announces a
   ten-byte message and carries its first six bytes. After Flow Control
   in the opposite direction, `21 44 45 46 47 CC CC CC` supplies the last
   four bytes. Trace shows `62 F1 90 41 42 43 44 45 46 47`. The length
   determines where padding starts, even if the payload ends in `CC`.
   A new First Frame on the same address starts a fresh message and leaves
   the interrupted message incomplete in UDS History.

   In **Trace → Columns**, enable **UDS frame type** to see Single frame,
   First frame, Consecutive frame, or Flow control. Hover over a type for
   message and header sizes, the sequence counter, or the receiver’s flow
   control instructions. A consecutive frame alone cannot tell you how many
   of its trailing bytes are padding. Open the column filter
   to choose which types to keep. **No frame type** matches rows with a dash.
   **Show types for** defaults to **UDS targets only**, matching the configured
   channel, request or response ID, ID width, and link format. Choose **All frames**
   in this menu to interpret the first byte of any CAN data frame as an ISO-TP
   header. Unrelated traffic can then receive a label. This setting does
   not enable reassembly for additional IDs. The project saves both
   settings. **Show in Trace** also uses the selected scope for UDS source frames.
3. In **History**, expand an **Exchanges** row to inspect the request, pending
   responses and final reply. Unmatched messages and uncertain pairings appear
   separately. Select **All messages** to inspect each message individually.
   Use the column filters for channel, target, service or result. A matching
   message keeps its entire exchange visible in **Exchanges**. Select an active
   filter above the table to remove it. A DID response with unknown boundaries
   keeps its original bytes. **Show in Trace** looks up each source frame by
   capture sequence, including frames hidden by the current display filters.
   For long transfers, up to 1280 source frames are linked.
   Expired frames are counted in the source panel. Trace display pause leaves
   the monitor and live CSV recording running. Targets and custom requests
   are saved with the project and restored by session autosave.
   History keeps the latest 256 messages for up to five minutes, including
   after you stop. The raw Trace retention window is configured separately.
4. To test a service, select a target on a live, writable CAN or
   CAN FD channel. **Read data identifier** takes a 16-bit DID and
   **Read DTCs by status mask** takes an 8-bit mask. These built-in services
   show decoded fields alongside the raw reply, including a valid empty
   DTC list.
5. For other standard services or OEM services, open **…** beside **Service**
   and choose **Add custom request…**.
   Name the request and enter the UDS payload starting with the service ID,
   or build it from fields and copy the bytes into the request. Canvaz adds
   the ISO-TP framing. **Standard UDS reply** matches the positive SID and
   known echoed fields. For example, save `3E 00` as a Tester Present request
   and look for `7E 00` in the reply. For an OEM service with a different
   response format, use **Match a hex prefix** and enter the expected reply
   bytes. **No reply expected** completes when transmission succeeds.
6. Select a built-in or saved request and choose **Send request**. Each channel
   can run one request at a time. Keep the ID pair exclusive while the
   request is active. UDS has no transaction ID, so another tester or a
   late identical reply can be mistaken for this reply. **Cancel request**
   drops queued sends. A send already handed to the driver may appear on the bus.

### UDS timing and padding

| Target setting | Default | What it controls |
|---|---:|---|
| P2 | 1 s | Time from successful request send to a matching response starting |
| P2* | 5 s | Time to a response after each matching Response pending (`0x78`) |
| N_Cr | 1 s | Time to the next Consecutive Frame after Flow Control or a valid fragment |
| Overall | 15 s | Fixed limit from acceptance, including queued TX and all reply fragments |

Set overrides between 1 and 120000 ms in **Advanced timing and transmit padding**.
Outgoing CAN frames are unpadded by default. Enter a hex byte to
pad requests and Flow Control to eight bytes with that value. Incoming ISO-TP
lengths delimit the UDS payload and exclude link padding. The final Consecutive
Frame must use the smallest CAN data length that fits the remaining bytes and
header, or eight bytes for a shorter padded frame. Active reads send Continue
To Send with block size 0 and STmin 0 for matching segmented replies. If the
announced length exceeds the 65,536-byte limit, they send Flow Control Overflow.
Flow Control has up to one second to transmit, subject to the overall deadline.

P2 and N_Cr use successful backend send boundaries. Kvaser uses CANlib
`canWrite` acceptance into the driver queue. SocketCAN uses
a successful raw socket write. PCAN uses `CAN_Write` or `CAN_WriteFD` acceptance
into the transmit path. Socketcand RAW uses successful local TCP send
acceptance. Remote bus transmission confirmation is unavailable in RAW mode.
[Kvaser CANlib reference](https://webhelp.kvaser.com/canlib/group___c_a_n.html),
[PCAN-Basic reference](https://www.peak-system.com/documentation/API/PCAN-Basic.Net/html/c78920a8-ccf9-a2c7-c93f-19a1ad93998b.htm),
[Socketcand RAW protocol](https://github.com/linux-can/socketcand/blob/master/doc/protocol.md).

If a target stays **Waiting for traffic**, check the channel, CAN IDs, widths,
and link format against Trace. For an incomplete message, use **Show in Trace**
to check for a missing First Frame, Flow Control, or gap in the Consecutive
Frame sequence. If an active read times out, check that the ECU is reachable,
the ID pair is available, and the DID or DTC status mask is supported. A
Socketcand read can time out after local send acceptance if the remote
server or bus does not deliver the request.

### UDS verification

Run the mocked browser workflow after installing Playwright and building the
frontend. On Linux, configure an isolated virtual CAN interface for the
optional SocketCAN round trip. The round trip uses independent tester and ECU
raw sockets, checks for zero passive transmissions, reads a segmented active
reply, and checks raw Trace and live CSV records.

```sh
node tests/uds.browser.mjs
sudo ip link add dev vcan0 type vcan
sudo ip link set dev vcan0 mtu 72 up
CANVAZ_TEST_VCAN=vcan0 cargo test --locked --manifest-path src-tauri/Cargo.toml uds_vcan_passive_and_active_round_trip -- --ignored
```

## Building

**Prerequisites:** [Rust](https://rustup.rs/), [Node.js](https://nodejs.org/), [Tauri prerequisites](https://tauri.app/start/prerequisites/)

```sh
npm install
npm run tauri dev      # development
npm run tauri build    # production
```

For Microsoft Store packages, use the dedicated
[Windows MSIX builder and workflow](docs/store-packaging.md#dedicated-windows-build).

### Linux startup from a Snap IDE

Canvaz removes inherited Snap GTK/GIO module paths before starting its native
WebKit runtime. This prevents the `libpthread.so.0: undefined symbol:
__libc_pthread_init, version GLIBC_PRIVATE` crash when launching from VS Code
installed through Snap. Host and AppImage library paths are preserved.

If you are running an older build, launch it from a terminal outside the Snap
IDE, or temporarily clear the affected variables for that command:

```sh
env -u GTK_PATH -u GTK_EXE_PREFIX -u GTK_IM_MODULE_FILE -u GIO_MODULE_DIR \
  -u GIO_EXTRA_MODULES -u GDK_PIXBUF_MODULE_FILE -u GDK_PIXBUF_MODULEDIR \
  -u GSETTINGS_SCHEMA_DIR npm run tauri dev
```

### Build Windows installers locally

Install Node.js, the Windows x64 MSVC Rust toolchain, and Visual Studio Build
Tools with **Desktop development with C++** and a Windows SDK. MSI packaging
also requires the Windows **VBSCRIPT** optional feature (see
[Tauri's Windows installer guide](https://v2.tauri.app/distribute/windows-installer/#building)). Tauri downloads its
NSIS and WiX packaging tools on the first build, so internet access is required.

From the repository root in PowerShell or Command Prompt:

```powershell
.\scripts\build-release.cmd
```

This installs the locked npm dependencies, builds the current frontend and Rust
code in release mode, and produces both unsigned Windows x64 installers:

- Setup EXE: `src-tauri/target/release/bundle/nsis/`
- MSI: `src-tauri/target/release/bundle/msi/`

For subsequent builds, reuse installed dependencies or select one installer:

```powershell
.\scripts\build-release.cmd -SkipDependencyInstall
.\scripts\build-release.cmd -Bundle nsis -SkipDependencyInstall
.\scripts\build-release.cmd -Bundle msi -SkipDependencyInstall
```

The `.cmd` launcher runs `build-release.ps1` with a process-only execution-policy
override, so unsigned-script restrictions do not require changing your PowerShell
settings. It prints the installer paths without starting an installation.

To test the installation UI, launch the setup EXE normally and then using
**Run as administrator**; **Only me (recommended)** should be the default in
both cases. The MSI is a separate managed-deployment installer.
Local builds retain the Git-derived app version; use **About > Check for Updates**
to check manually. End-to-end automatic updating requires a newer published
GitHub release with installer assets and SHA-256 digests.

### Build Linux packages locally

Use x86_64 Linux with Node.js and the native GNU Rust toolchain. On Ubuntu 22.04
or newer / Debian 12 or newer, install the build dependencies:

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

From the repository root:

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
manager. In-app updates apply to AppImage installations; DEB/RPM updates use the
package manager.

## Development

- Frontend: vanilla TypeScript + HTML/CSS, bundled with Vite
- Backend: Rust (Tauri v2)
- CAN decoding: custom DBC parser + signal codec, J1939 ID decoding and TP reassembly in `src-tauri/src/j1939.rs`

## Updates

The Microsoft Store edition receives updates through Microsoft Store. Its
**About → Microsoft Store updates…** action opens an explanation and a button
to open Microsoft Store. It does not use the GitHub updater described below.

For Windows, use the `-setup.exe` installer and choose **Only me (recommended)**,
even if you started setup as administrator. **All users** remains available for
shared installations. Automatic updates preserve the existing installation scope.
The MSI is available for managed deployments.

Release builds check GitHub for updates at startup. **About > Check for Updates**
checks manually, including versions you previously skipped. **Update and restart**
downloads the release, verifies its published SHA-256 checksum, saves the current
session, and installs it. Progress and retry are shown in the app.

Windows updates use the matching NSIS or MSI installer and reopen Canvaz when
installation finishes; Windows may request elevation. Linux AppImage updates
replace the AppImage in its existing folder (which must be writable) and restart.
Update `.deb` and `.rpm` installations through your package manager instead.
The downloads page remains available as a manual fallback.

The [release workflow](.github/workflows/release.yml) publishes the installers,
AppImage, Debian package, and screenshot on a tag matching `v<Cargo version>`
after the builds, Windows signature checks, and website deployment succeed.
The Windows app, setup EXE, uninstaller, and MSI carry timestamped Authenticode
signatures. A `v-test-<name>` tag runs the same builds and real signing checks
without publishing. See [Windows signing and release rehearsals](docs/windows-signing.md).
Every successful Store workflow run uploads `store-submission.zip` in the
`canvaz-store-submission-<run-id>` artifact. The release workflow attaches the
same ZIP, containing the unsigned MSIX, checksum, build metadata, Store listing
artwork, package icons, and submission instructions. It is for Partner Center
submission; use the EXE/MSI assets for direct Windows installation.
After the release succeeds, it requests an update of the shared Rusty APT repository.
Every pull request and push to `main` builds both Linux and Windows without
build labels. Feature-branch pushes build through the pull-request event, avoiding
duplicate builds. New PR commits cancel older runs for that PR; every `main` push,
version-tag build, and manual run builds independently. Manual branch builds upload
workflow artifacts without creating a release. Download the results from the
workflow run's artifacts.
Rerunning a failed platform retains successful platforms' artifacts from earlier
attempts of the same run.
Automatic installation requires GitHub's SHA-256 asset digest and a completed
upload; releases without a digest can still be downloaded manually.

### Continuous CAN recording

Choose **Data > Log to disk...** and select a CSV file to record all incoming and transmitted CAN frames across all channels, including error and reassembled J1939 and ISO-TP rows. Recording starts with new frames and is independent of display filters, pausing the trace, and the RAM data-retention window. The CSV uses the same format as trace export.

While recording, a compact status indicator shows the written frame count and file size; click it or choose **Data > Stop logging to disk** to finish. Closing the app also drains and flushes the recording. Recording stays active across a UI reload and is off on the next app launch. Disk errors or a writer that cannot keep up stop recording and report an error in the message log; such a file may be incomplete.

## Install through APT (Ubuntu)

Available after the shared [Rusty APT repository](https://github.com/rustypig91/rusty-apt)
is configured and the first package is published:

```bash
sudo mkdir -p /etc/apt/keyrings
curl -fsSL https://rustypig91.github.io/rusty-apt/rusty.asc | sudo tee /etc/apt/keyrings/rusty.asc >/dev/null
sudo chmod 644 /etc/apt/keyrings/rusty.asc
echo 'deb [signed-by=/etc/apt/keyrings/rusty.asc] https://rustypig91.github.io/rusty-apt stable main' | sudo tee /etc/apt/sources.list.d/rusty.list
sudo apt update
sudo apt install canvaz
```

Upgrade with `sudo apt update && sudo apt upgrade`; remove with
`sudo apt remove canvaz`. To remove the shared repository configuration:

```bash
sudo rm -f /etc/apt/sources.list.d/rusty.list /etc/apt/keyrings/rusty.asc
sudo apt update
```

Release maintainers: configure `APT_PUBLISH_TOKEN` with Actions write access
only to `rustypig91/rusty-apt`; see its README for signing and Pages setup.

### Screenshot demo

In VS Code, choose **Terminal > Run Build Task... > tauri:demo** to build and
launch the hardware-free demo on Linux, macOS, or Windows without
creating installers.

Build the demo with `npm run build:demo`. This uses a separate Cargo profile
with incremental compilation and keeps the executable in `src-tauri/target/demo`.
Run `src-tauri/target/demo/canvaz` to open a fixed Powertrain CAN trace with
`demo/powertrain.dbc` active, decoded enum labels, and expanded RPM and throttle
plots covering 30 seconds. Open **Diagnostics → UDS** for 20 exchanges from
two targets, including a segmented VIN, a pending reply and a rejected read.
**Diagnostics → J1939** shows active and previous fault reports from four ECUs,
including one stale DM1. Expand an exchange or ECU and use **Show in Trace**
to find the original frames. The demo is listen-only and report ages stay fixed
at the end of the trace. It uses a temporary data directory, skips hardware
discovery and session restore. **About → Check for Updates** previews a newer
version and runs through the update dialog before restarting the same demo build.

On Linux, install `xvfb xauth xdotool imagemagick`, then capture the native window:

```sh
bash scripts/capture-screenshot.sh src-tauri/target/demo/canvaz /tmp/canvaz-screenshot.png
```

The release workflow builds the demo after staging the normal packages, waits
for the scene to render, and includes the 1600×900 PNG in the Linux workflow
artifact and the release assets. The demo binary is never packaged.

### Socketcand connections

Choose **Add CAN Channel → Socketcand (TCP)** and enter
`can://127.0.0.1:29536/vcan0`. You can also paste the advertised label
`vcan0@SIL (can://127.0.0.1:29536)`. Add the channel, then start capture.
The connection is saved with the project. Stop capture and use **Edit** to
change the address while keeping the channel's plots and simulations. While
capture is running, Canvaz retries unavailable or unresponsive Socketcand
servers, including when the configured server is the only channel. During
connection setup, Canvaz retains up to the latest 1,024 frames and bus errors
accepted by the selected bus mode while waiting for the server to confirm RAW
mode.

Socketcand works over TCP on all platforms and carries standard and extended
identifiers, plus reported bus errors. **CAN** mode skips received CAN FD
frames so CAN capture continues on mixed buses. **CAN FD (ISO)**
mode sends and receives both frame formats with a compatible server and bus.
Sending uses the same connection as capture. See [Trace timestamps](#trace-timestamps)
for how Canvaz handles server time.
The server configures the bitrate, so the remote channel has no bitrate control
or bus load estimate. **Listen-only** blocks sending from this client and leaves
the server's physical listen-only and ACK settings alone. Socketcand channels
from older projects open in Listen-only mode. To enable sending, stop
capture, clear **Listen-only**, and restart.
If a reloaded DBC omits a simulated message, its settings and armed state are
retained and restored when that message definition becomes available again.
Values and generators for individual missing signals are also retained across
reconnects and project saves until their definitions return.

Protocol reference: [socketcand protocol](https://github.com/linux-can/socketcand/blob/master/doc/protocol.md).
