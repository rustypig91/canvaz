# Canvaz user guide

- [Projects and controls](#projects-and-controls)
- [Hardware and connections](#hardware-and-connections)
- [Trace and recording](#trace-and-recording)
- [Plot](#plot)
- [Statistics](#statistics)
- [Transmit](#transmit)
- [Diagnostics](#diagnostics)
- [Installation and updates](#installation-and-updates)

## Projects and controls

### Features

- **Trace** — live frame table with frame format and flags, with filtering by channel, CAN ID, message name, byte length, direction, cycle time, and data bytes
- **Diagnostics → UDS** — monitor live ISO-TP conversations and test standard or OEM services without a DBC
- **Plot** — real-time signal plots with zoom, multi-signal panes, and drag-and-drop from the DBC browser
- **Transmit** — send raw or DBC frames manually, periodically or in response to a request, or send an ISO-TP payload
- **DBC browser** — load a DBC file per channel, browse messages and signals, see live decoded values (including value-table enums) and min/max
- **J1939** — PGN / priority / SA / DA in Trace, CAN transport reassembly, and live DM1 and DM2 diagnostics without a DBC
- **Project files** — save and restore your channel, plot, and simulator configuration (`.canvaz`)
- **Session restore** — last working state is restored automatically on startup
- **Offline channels** — missing interfaces appear red (disconnected), while DBC browsing, plots, and simulator configuration remain editable. Click *Start* to rescan and run available channels. Channels that cannot start report an error without blocking the others. Use *Reload backends* to refresh their status.
- **Enable/disable channels** — use each channel’s switch or right-click menu to suspend its capture and transmissions without removing its settings or captured data. Other channels keep running. Periodic transmissions stay armed and resume when the channel is enabled again. Use **Disarm** to cancel them. The enabled state is saved in the project. To remove a channel, select it and use **−** beside **+**, then confirm removal.
- **System resources** — built-in dialog showing the app's CPU and memory usage

### Recent projects

**Project → Open Recent** lists the last 10 distinct projects you opened or
saved, newest first. Hover over an entry to see its full path. With the
keyboard, press Right to enter the submenu, Up or Down to select a project,
and Enter to open it. Left returns to the Project menu.

Canvaz stores the list locally in `preferences.json`. **Clear Recent Projects**
clears the list and leaves your files and restored session intact.
If Canvaz can't find a project you select, it asks whether to keep the entry or
remove it from **Open Recent**.

### Appearance

Under **View > Theme**, choose **Light**, **Dark**, or **Use system theme**.
Theme and interface zoom are saved per user in `preferences.json` in the app
data directory. Each `.canvaz` project stores its CAN channels, DBC references,
plots, simulator settings, and trace configuration.

Linux and Windows use the same title bar with drag, resize, minimize,
maximize, and close controls. The workspace extends to the window edges,
with room to grab the resize targets and scrollbars at every interface zoom level.

### Keyboard controls

Use **View > Zoom In / Zoom Out**, **Ctrl++ / Ctrl+−**, or **Ctrl+mouse wheel**
to resize the entire interface, including text, controls, tables, and plots,
from 50% to 200%. **Ctrl+=** also zooms in, and **Ctrl+0** resets to 100%.
The zoom percentage briefly appears in the center of the window after a
change. Zoom works in dialogs and is remembered between launches,
independently of the current project.

Use Tab to reach channel selection, Edit, and Add channel buttons. In the DBC
browser, Up/Down and Home/End navigate visible items. Right expands groups and
Left collapses them or returns to the parent. Enter or Space toggles a group.
Enter or Space on a signal adds it to the active Plot or Transmit view.
Adding a simulation entry does not start transmission.

Use Left/Right or Home/End on the view tabs. Menu buttons open with Enter or
Space. Up/Down navigate actions and Escape closes the menu. Each trace column
has a focusable filter button. Escape returns focus from its filter popup.

### Inspecting a DBC

Select **ⓘ** beside the **DBC Signals** heading for an overview of the loaded
database. Expand **Network nodes** to see which messages each ECU sends and
receives. The overview also lists attribute definitions, named value tables,
signal groups and environment variables when present.

Select the **ⓘ** button beside a message or signal in **DBC Signals** to
open the **DBC Inspector** tab. Each selection updates the same tab, even
when you dock it beside another view or detach it into a window.
You can browse definitions offline. During capture,
**Latest sample** follows the sidebar, including **View paused**. To inspect
one frame instead, expand it in **Trace** and select **ⓘ** beside a decoded
signal. **Selected frame** keeps that reading even as more frames arrive.

Use the selector at the top to switch between the message and its signals.
**Observed range** shows the recorded minimum and maximum. **Declared range**
comes from the DBC. The raw value table highlights the matching label.

Under **DBC details**, use **Expand all** or **Collapse all** to open or close
every section in the current database, message or signal view, including
nested definitions.
Expand **Attributes** to compare assigned values with defaults. Select an
attribute to see its type, scope, range or enum choices, and source statements.
**DBC source** shows the loaded file in the overview and relevant excerpts
when inspecting a message, signal or attribute. Use **Copy source** to copy
the displayed definition or file. The inspector uses the version loaded for
the selected frame, even if the file on disk has since changed.

To try this, open [virtual-can.dbc](../examples/debug/virtual-can.dbc) and
inspect **DriveStatus**. Its **GenMsgCycleTime** is 20 ms. **MotorRPM**
inherits the **DisplayPrecision** default of 1, while **Temperature**
explicitly sets it to 0. This example attribute describes a display preference
and does not change how Canvaz formats captured values. In
[example.dbc](../example.dbc), look for the **EngineModes** value table,
the **EngineReadings** group and the **DisplayBrightness** environment variable.

In **Payload layout**, each row is one byte, with bit 7 on the left. The
numbers in the cells are absolute DBC bit positions. Select a colored bit
or a signal in the legend to see its definition. A dot marks an unused bit.
Click a bit with a dashed underline repeatedly to cycle through overlapping
signals. For multiplexed messages, choose a switch value to inspect a group.
Each page shows up to 64 bytes. Scroll within the grid to see more rows.
For messages longer than 64 bytes, use the byte range selector to change pages.

Click **×** on the tab, press Delete with the tab focused, or press Escape
inside the inspector to close it. The inspector stays closed on startup.

### Multiplexed messages

Start the [virtual CAN project](#virtual-can-in-debug-builds). In **Trace**,
expand the **Bank** RX frame (`0x300`) on **Controller**. Every 200 ms,
**Drive** increments the four-bit **Mode** counter. Raw values **1–3** and
**7** select **Page** and **Status**. With **Page** set to **2**, byte 2
holds the voltage **Reading**. Other modes use that byte for **Check**,
an XOR checksum. The third **Plot** pane shows the voltage with gaps when
it is inactive. The signal CSV includes only active readings.

To try the switches manually, open **Transmit** and find **Multiplexed
drive feedback**. Change the **Mode** generator from **count** to **const**.
Set **Mode** to raw **1** (physical **12**), then change **Page** from **2**
to **4**. Only **Reading** disappears. Set **Mode** to raw **4** to hide
**Page** and **Status** and activate **Check**. Restore **Page** to **2**
with **Mode** at raw **1**, then select **count** to resume cycling.

In **DBC Inspector**, **Active when** lists all required switches. The
payload selectors let you preview range boundaries without transmitting.
Ranges for the same switch are alternatives. Conditions on different
switches must all match, including conditions on parent switches.
`SG_MUL_VAL_` overrides the signal's `mN` hint. A plain `mN` needs one
unambiguous top-level `M` switch.

Switches need a nonzero scale factor. Range endpoints must fit the raw
integer field and be between 0 and 2⁵³ − 1. Canvaz rejects missing or
ambiguous switches, cycles and contradictory ranges at load time.
To bound memory use, the loader processes up to 65,536 inherited ranges
per message without expanding ranges into individual values.

With a counter or waveform on a switch, the editor keeps possible branches
available for configuration. Each transmission uses the generated switch
value. Counters advance only on active frames. Checksums run after branch
selection and cannot drive a switch.

## Hardware and connections

### Supported adapters and servers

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

### Virtual CAN in debug builds

Start a debug build with `npm run tauri dev`. In **Project → Open Project**
select [virtual-can.canvaz](../examples/debug/virtual-can.canvaz), keeping
[virtual-can.dbc](../examples/debug/virtual-can.dbc) beside it. Press **Start**.
The project has three armed periodic messages on bus 1.

| Sender | Message | Format | Period | Receiver |
|---|---|---|---:|---|
| Controller (1A) | `0x100` DriveCommand | Classical CAN, 8 bytes | 100 ms | Drive (1B) |
| Drive (1B) | `0x200` DriveStatus | CAN FD with BRS, 16 bytes | 20 ms | Controller (1A) |
| Drive (1B) | `0x300` Bank | Classical CAN, 4 bytes | 200 ms | Controller (1A) |

**Trace** shows a TX and an RX for each message. **Plot** shows the received
target speed, motor speed, torque and [multiplexed voltage](#multiplexed-messages).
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

## Trace and recording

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

### Continuous CAN recording

Choose **Data > Log to disk...** and select a CSV file to record all incoming and transmitted CAN frames across all channels, including error and reassembled J1939 and ISO-TP rows. Recording starts with new frames and is independent of display filters, pausing the trace, and the RAM data-retention window. The CSV uses the same format as trace export.

While recording, a compact status indicator shows the written frame count and file size. Click it or choose **Data > Stop logging to disk** to finish. Closing the app also drains and flushes the recording. Recording stays active across a UI reload and is off on the next app launch. Disk errors or a writer that cannot keep up stop recording and report an error in the message log. Such a file may be incomplete.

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

## Plot

Drag a signal or message from **DBC Signals** onto a plot to add it there,
or drop it below the plots to create a new one. In **Trace**, right-click
an expanded signal and choose **Add to Plot** to open it in a new pane.
Drag a signal label in the plot header to move it between plots. Click the
label to remove the signal.

Hover over a chart to see each signal's nearest sample in time. The tooltip
stays beside the pointer and shows the unit from the DBC when one is defined.
When comparing several signals, each row shows its own sample time.

Plots share the available height. Drag a divider to give one plot more room,
or focus it with Tab and press Up or Down. Double-click any divider or press
Enter on it to restore equal heights. The layout scrolls when the charts
reach their minimum height. Reopening the project restores equal heights.

Hover over **?** in a plot header for a reminder of the controls, or click it
to keep the instructions visible.

| Action | Mouse or trackpad |
|---|---|
| Zoom in on time | Drag across a chart with the primary button. |
| Pan | Hold **Shift** and drag, or drag with the right or middle button. |
| Zoom the Y axis | Scroll with two fingers or the mouse wheel over the value you want to keep in place. |
| Reset | Double-click or double-tap the chart to reset time and undo Y-axis gestures on that plot. |

Horizontal panning and time zoom affect all plots, including ones you add
later. Starting a pan or time zoom pauses the view while capture continues.
**Reset zoom** restores the previous time window. Use **Resume view** to
return to live data.

Vertical panning and scrolling lock the Y axis of the selected plot.
Double-clicking restores the Y range you had before those gestures, including
any manually entered limits. Select the active **Y** button to return to
automatic scaling.

Select **Measurement cursors** (⌖) on any plot to show A and B on every
plot. Drag either line to snap it to the nearest visible sample on that chart.
Each plot shows the time difference, its reciprocal in Hz, and the nearest
sample values for each signal at those two times. **Δ** is B minus A.
When a cursor falls behind the live capture window, its value and **Δ**
show a dash. Zooming in preserves measurements outside the visible range.
Select the control again to hide both cursors. Starting a new capture
clears the cursors.

## Statistics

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

## Transmit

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

Open [response-rules.canvaz](../examples/debug/response-rules.canvaz) in a debug
build with [response-rules.dbc](../examples/debug/response-rules.dbc) beside it.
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

### Send an ISO-TP payload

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

## Diagnostics

### J1939 fault reports without a DBC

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

### UDS diagnostics without a DBC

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

#### UDS timing and padding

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

## Installation and updates

Download an installer or AppImage from [GitHub Releases](https://github.com/rustypig91/canvaz/releases).
The Microsoft Store edition uses [separate settings and session data](store-data.md).

### Updates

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
installation finishes. Windows may request elevation. Linux AppImage updates
replace the AppImage in its existing folder (which must be writable) and restart.
Update `.deb` and `.rpm` installations through your package manager instead.
The downloads page remains available as a manual fallback.

Automatic installation requires GitHub's SHA-256 asset digest and a completed
upload. Releases without a digest can still be downloaded manually.

### Install through APT (Ubuntu)

Available after the shared [Rusty APT repository](https://github.com/rustypig91/rusty-apt)
is configured and the first package is published.

```bash
sudo mkdir -p /etc/apt/keyrings
curl -fsSL https://rustypig91.github.io/rusty-apt/rusty.asc | sudo tee /etc/apt/keyrings/rusty.asc >/dev/null
sudo chmod 644 /etc/apt/keyrings/rusty.asc
echo 'deb [signed-by=/etc/apt/keyrings/rusty.asc] https://rustypig91.github.io/rusty-apt stable main' | sudo tee /etc/apt/sources.list.d/rusty.list
sudo apt update
sudo apt install canvaz
```

Upgrade with `sudo apt update && sudo apt upgrade`. Remove with
`sudo apt remove canvaz`. Use the following commands to remove the shared repository configuration.

```bash
sudo rm -f /etc/apt/sources.list.d/rusty.list /etc/apt/keyrings/rusty.asc
sudo apt update
```
