import { invoke } from "@tauri-apps/api/core";
import { countBytes, maxPayload, parseBytes, parseHex } from "./can-hex";
import { viewElement } from "./tabs";
import "./isotp.css";

type Channel = { id: string; handle: number; name: string; open: boolean; listenOnly: boolean; fd: boolean; enabled: boolean };
type Send = { channel: number; id: number };
type Result = { status: "sending" | "waiting_flow_control" | "sent" | "failed" | "cancelled"; done: boolean; detail: string | null };
type PeriodicResult = { current: Result | null; last: Result | null };
type Feedback = { status: Result["status"] | "cancelling" | "cancel_failed" | "periodic" | "periodic_stopped"; detail?: string | null };
type MenuItem = { label: string; action: () => void; danger?: boolean; disabledReason?: string };
export type IsoTpSettings = {
    name?: string;
    channel: string;
    tx_id: string;
    tx_width: string;
    rx_id: string;
    rx_width: string;
    format: string;
    brs: boolean;
    tx_dl?: number;
    padding: string;
    timeout_ms: number;
    period_ms?: number;
    payload: string;
};

export type IsoTpQuickSendEntry = {
    key: string;
    title: string;
    detail: string;
    search: string;
    reason: string;
    feedback: string;
    failed: boolean;
    send: () => void;
};

const labels = {
    sending: "Sending…",
    waiting_flow_control: "Waiting for Flow Control…",
    sent: "Sent",
    failed: "Transfer failed",
    cancelled: "Transfer cancelled",
    cancelling: "Cancelling…",
    cancel_failed: "Could not cancel transfer",
    periodic: "Transmitting",
    periodic_stopped: "Periodic transfer stopped",
};

const defaultPeriodMs = 100;

export function setupTxDlSelect(select: HTMLSelectElement) {
    const fdOptions = Array.from(select.options);
    let fd = true;
    let fdValue = select.value;
    return (useFd: boolean, configured?: number) => {
        if (fd === useFd && configured === undefined) return;
        if (fd) fdValue = select.value;
        if (configured !== undefined) fdValue = String(configured);
        if (fd !== useFd) select.replaceChildren(...(useFd ? fdOptions : fdOptions.slice(0, 1)));
        select.value = useFd ? fdValue : "8";
        fd = useFd;
    };
}

export function setupBrsCheckbox(checkbox: HTMLInputElement) {
    let fdBrs = checkbox.checked;
    checkbox.addEventListener("input", () => { fdBrs = checkbox.checked; });
    return (fd: boolean, locked: boolean, configured?: boolean) => {
        if (configured !== undefined) fdBrs = configured;
        checkbox.checked = fd && fdBrs;
        checkbox.disabled = !fd || locked;
    };
}

function feedbackText(feedback?: Feedback) {
    if (!feedback) return "";
    return feedback.detail ? `${labels[feedback.status]} · ${feedback.detail}` : labels[feedback.status];
}

function isFailure(feedback?: Feedback) {
    return feedback?.status === "failed" || feedback?.status === "cancel_failed";
}

function bindPayloadResize(control: HTMLElement, grip: HTMLButtonElement) {
    let drag: { pointerId: number; y: number; height: number } | undefined;
    const resize = (height: number) => { control.style.blockSize = `${Math.max(0, height)}px`; };

    grip.addEventListener("pointerdown", event => {
        if (event.button !== 0 || !event.isPrimary) return;
        event.preventDefault();
        drag = { pointerId: event.pointerId, y: event.clientY, height: control.offsetHeight };
        grip.setPointerCapture(event.pointerId);
    });
    grip.addEventListener("pointermove", event => {
        if (drag?.pointerId === event.pointerId) resize(drag.height + event.clientY - drag.y);
    });
    grip.addEventListener("lostpointercapture", () => { drag = undefined; });
    grip.addEventListener("keydown", event => {
        if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
        event.preventDefault();
        resize(control.offsetHeight + (event.key === "ArrowDown" ? 16 : -16));
    });
    grip.addEventListener("click", event => {
        if (event.detail === 0) control.style.blockSize = "";
    });
}

export let getIsoTpSettings: () => IsoTpSettings[] = () => [];
export let getIsoTpQuickSend: () => IsoTpQuickSendEntry[] = () => [];
export let getIsoTpPeriodicSummaries: () => string[] = () => [];
export let applyIsoTpSettings = (_settings?: IsoTpSettings[], _renamedChannels?: ReadonlyMap<string, string>) => {};
export let remapIsoTpChannel = (_renamedChannels: ReadonlyMap<string, string>) => {};
export let pauseIsoTpChannel = async (_handle: number) => {};
export let resumeIsoTpChannel = async (_handle: number) => {};
export let disarmIsoTpSchedules = () => {};

export function setupIsoTp(
    channels: () => Channel[], captureRunning: () => boolean, settingsChanged: () => void,
    showMenu: (x: number, y: number, items: MenuItem[], doc: Document, trigger: HTMLElement) => void,
    transmitStateChanged: () => void,
) {
    const template = viewElement("isotp-entry-template") as HTMLTemplateElement;
    const container = viewElement("sim-entries")!;
    const rows = new Map<HTMLFormElement, {
        settings: IsoTpSettings;
        refresh: () => void;
        quickSend: (channel: Channel | undefined) => IsoTpQuickSendEntry;
        periodicActive: () => boolean;
        pause: () => Promise<void>;
        resume: () => Promise<void>;
        disarm: () => void;
    }>();
    let nextKey = 0;

    function configurationChanged() {
        settingsChanged();
        transmitStateChanged();
    }

    function addEntry(settings: IsoTpSettings) {
        const key = `isotp::${++nextKey}`;
        const row = template.content.firstElementChild!.cloneNode(true) as HTMLFormElement;
        const field = <T extends HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement = HTMLInputElement>(name: string) =>
            row.elements.namedItem(name) as T;
        const picker = field<HTMLSelectElement>("channel");
        const name = field("name");
        const brs = field("brs");
        const txDl = field<HTMLSelectElement>("tx_dl");
        const syncTxDl = setupTxDlSelect(txDl);
        const timeout = field("timeout_ms");
        const period = field("period_ms");
        const payload = field<HTMLTextAreaElement>("payload");
        const payloadSize = row.querySelector<HTMLOutputElement>(".isotp-payload-size")!;
        const action = row.querySelector<HTMLButtonElement>(".isotp-action")!;
        const periodicToggle = row.querySelector<HTMLButtonElement>(".isotp-periodic")!;
        const remove = row.querySelector<HTMLButtonElement>(".isotp-remove")!;
        const status = row.querySelector<HTMLElement>(".sim-state")!;
        const textFields = ["tx_id", "tx_width", "rx_id", "rx_width", "format", "padding", "payload"] as const;
        const transferFields = [picker, ...textFields.map(key => field(key)), timeout, txDl];
        const periodicFields = [...transferFields, period];
        let active: Send | undefined;
        let cancelling = false;
        let pending = false;
        let periodicId: number | undefined;
        let updatingPeriodic = false;
        let resumePeriodic = false;
        let periodicOperation: Promise<void> | undefined;
        let periodicGeneration = 0;
        let outcome: Feedback | undefined;
        let optionsSignature = "";

        name.value = settings.name ?? "";
        for (const key of textFields) field(key).value = settings[key];
        brs.checked = settings.brs;
        const syncBrs = setupBrsCheckbox(brs);
        syncTxDl(settings.format === "fd", settings.tx_dl);
        timeout.value = String(settings.timeout_ms);
        period.value = String(settings.period_ms ?? defaultPeriodMs);
        payload.id = `${key}-payload`;
        row.querySelector<HTMLLabelElement>(".isotp-payload > label")!.htmlFor = payload.id;
        payloadSize.id = `${key}-payload-size`;
        payload.setAttribute("aria-describedby", payloadSize.id);
        const limit = maxPayload.toLocaleString();
        function updatePayloadSize() {
            try {
                const count = countBytes(payload.value, "Payload");
                payloadSize.value = `${count.toLocaleString()} / ${limit} bytes`;
                payloadSize.toggleAttribute("data-over-limit", count > maxPayload);
                payloadSize.title = count > maxPayload ? `Maximum payload is ${limit} bytes.` : "";
            } catch (error) {
                payloadSize.value = `— / ${limit} bytes`;
                payloadSize.removeAttribute("data-over-limit");
                payloadSize.title = String(error);
            }
        }
        payload.addEventListener("input", updatePayloadSize);
        updatePayloadSize();
        bindPayloadResize(
            row.querySelector<HTMLElement>(".isotp-payload-control")!,
            row.querySelector<HTMLButtonElement>(".isotp-payload-grip")!,
        );

        function blockedReason(channel: Channel | undefined) {
            if (!channel) return "Choose a CAN channel.";
            if (!channel.enabled) return "Channel disabled.";
            if (!captureRunning() || !channel.open) return "Start capture on the selected channel.";
            if (channel.listenOnly) return "This channel is listen-only.";
            if (settings.format === "fd" && !channel.fd) return "Choose a CAN FD channel or select Classical CAN.";
            return "";
        }

        function render() {
            const blocked = blockedReason(channels().find(item => item.id === settings.channel));
            const running = periodicId !== undefined;
            const locked = running || resumePeriodic || updatingPeriodic;
            const fd = settings.format === "fd";
            for (const input of periodicFields) input.disabled = locked;
            syncBrs(fd, locked);
            settings.brs = brs.checked;
            txDl.disabled ||= !fd;
            action.toggleAttribute("data-cancel-action", !!active);
            action.title = active ? "Cancel the current ISO-TP transfer" : blocked || "Send one ISO-TP message";
            action.disabled = locked || (!pending && !!blocked);
            if (pending && (!active || cancelling)) action.setAttribute("aria-disabled", "true");
            else action.removeAttribute("aria-disabled");
            periodicToggle.textContent = running ? "Stop" : resumePeriodic ? "Disarm" : "Start";
            periodicToggle.classList.toggle("running", running);
            periodicToggle.classList.toggle("btn-primary", !running);
            periodicToggle.disabled = updatingPeriodic || (!running && !resumePeriodic && (pending || !!blocked));
            periodicToggle.title = running ? "Stop periodic ISO-TP transfers" : resumePeriodic ? "Cancel armed periodic ISO-TP transfers" : blocked || "Start periodic ISO-TP transfers";
            remove.disabled = pending || updatingPeriodic;
            if (isFailure(outcome)) status.dataset.state = "error";
            else if (running) status.dataset.state = "transmitting";
            else delete status.dataset.state;
            const message = resumePeriodic ? `${blocked || "Waiting to resume periodic transfers."} · armed` : feedbackText(outcome) || blocked;
            if (status.textContent !== message) status.textContent = message;
        }

        function renderTransfer() {
            render();
            transmitStateChanged();
        }

        function quickSend(channel: Channel | undefined): IsoTpQuickSendEntry {
            const formatId = (text: string) => {
                const hex = text.trim().replace(/^0x/i, "").toUpperCase();
                return hex ? `0x${hex.padStart(3, "0")}` : "";
            };
            const id = formatId(settings.tx_id);
            const title = settings.name || id || "ISO-TP frame";
            const blocked = blockedReason(channel);
            const failed = isFailure(outcome);
            return {
                key, title,
                detail: ["ISO-TP", title === id ? "" : id, channel?.name || settings.channel || "Unassigned"].filter(Boolean).join(" · "),
                search: formatId(settings.rx_id),
                reason: blocked || (periodicId !== undefined ? "Periodic transfer active"
                    : pending || updatingPeriodic ? "Transfer in progress" : ""),
                feedback: failed || !blocked ? feedbackText(outcome) : "",
                failed,
                send: () => void sendOnce(),
            };
        }

        function refresh() {
            const options = [["", "Choose a CAN channel"], ...channels().map(channel => [channel.id, channel.name])];
            if (settings.channel && !options.some(([id]) => id === settings.channel)) {
                options.push([settings.channel, `${settings.channel} (unavailable)`]);
            }
            const signature = JSON.stringify(options);
            if (optionsSignature !== signature) {
                optionsSignature = signature;
                picker.replaceChildren(...options.map(([id, label]) => new Option(label, id)));
            }
            picker.value = settings.channel;
            render();
        }

        async function watch(transfer: Send) {
            while (rows.has(row)) {
                const result = await invoke<Result | null>("isotp_result", transfer);
                if (!rows.has(row)) return;
                if (!result) {
                    outcome = { status: "failed", detail: "Transfer is no longer available." };
                    return;
                }
                if (result.done) {
                    outcome = result;
                    return;
                }
                if (!cancelling && outcome?.status !== "cancel_failed"
                    && (outcome?.status !== result.status || outcome.detail !== result.detail)) {
                    outcome = result;
                    renderTransfer();
                }
                await new Promise(resolve => setTimeout(resolve, 100));
            }
        }

        row.addEventListener("input", () => {
            settings.channel = picker.value;
            settings.name = name.value.trim() || undefined;
            for (const key of textFields) settings[key] = field(key).value;
            const fd = settings.format === "fd";
            syncTxDl(fd);
            settings.tx_dl = fd ? Number(txDl.value) : undefined;
            if (timeout.validity.valid) settings.timeout_ms = timeout.valueAsNumber;
            if (period.validity.valid && Number.isSafeInteger(period.valueAsNumber)) settings.period_ms = period.valueAsNumber;
            if (!pending && periodicId === undefined && !updatingPeriodic && !isFailure(outcome)) outcome = undefined;
            render();
            configurationChanged();
        });
        timeout.addEventListener("invalid", () => { timeout.closest("details")!.open = true; });
        row.addEventListener("submit", event => event.preventDefault());
        function transferRequest(channel: Channel) {
            if (!timeout.validity.valid) throw new Error("Set a transfer timeout between 1 and 120000 ms.");
            const endpoint = (id: string, width: string, label: string) => {
                const extended = width === "29";
                return { id: parseHex(id, extended ? 0x1FFFFFFF : 0x7FF, label), extended };
            };
            return {
                channel: channel.handle,
                tx: endpoint(settings.tx_id, settings.tx_width, "Transmit CAN ID"),
                rx: endpoint(settings.rx_id, settings.rx_width, "Flow Control CAN ID"),
                format: settings.format, brs: settings.format === "fd" && settings.brs,
                tx_dl: Number(txDl.value),
                padding: settings.padding.trim() ? parseHex(settings.padding, 255, "Padding byte") : null,
                timeout_ms: settings.timeout_ms, payload: parseBytes(settings.payload, "Payload"),
            };
        }

        async function sendOnce(reportValidity = false) {
            const channel = channels().find(item => item.id === settings.channel);
            if (pending || periodicId !== undefined || updatingPeriodic || !channel || blockedReason(channel)) return;
            if (reportValidity && !transferFields.every(input => input.reportValidity())) return;
            pending = true;
            outcome = { status: "sending" };
            renderTransfer();
            try {
                const id = await invoke<number>("isotp_send", { request: transferRequest(channel) });
                if (!rows.has(row)) return;
                active = { channel: channel.handle, id };
                renderTransfer();
                await watch(active);
            } catch (error) {
                outcome = { status: "failed", detail: error instanceof Error ? error.message : String(error) };
            } finally {
                active = undefined;
                pending = false;
                cancelling = false;
                if (rows.has(row)) renderTransfer();
            }
        }
        async function cancelTransfer(transfer: Send) {
            cancelling = true;
            outcome = { status: "cancelling" };
            renderTransfer();
            try {
                await invoke("isotp_cancel", transfer);
            } catch (error) {
                if (!rows.has(row) || active !== transfer) return;
                cancelling = false;
                outcome = { status: "cancel_failed", detail: String(error) };
                renderTransfer();
            }
        }
        action.addEventListener("click", event => {
            if (event.detail > 1 || cancelling) return;
            if (active) void cancelTransfer(active);
            else void sendOnce(true);
        });
        action.addEventListener("keydown", event => {
            if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault();
        });

        async function watchPeriodic(id: number) {
            while (rows.has(row) && periodicId === id) {
                let next: Feedback;
                try {
                    const result = await invoke<PeriodicResult | null>("isotp_periodic_result", { id });
                    if (!rows.has(row) || periodicId !== id) return;
                    if (!result) {
                        periodicId = undefined;
                        outcome = { status: "periodic_stopped" };
                        renderTransfer();
                        return;
                    }
                    next = result.last?.status === "failed" ? result.last
                        : result.current?.status === "waiting_flow_control" ? result.current : { status: "periodic" };
                } catch (error) {
                    next = { status: "failed", detail: `Could not read periodic status · ${error}` };
                }
                if (!rows.has(row) || periodicId !== id) return;
                if (!updatingPeriodic && feedbackText(next) !== feedbackText(outcome)) {
                    outcome = next;
                    renderTransfer();
                }
                await new Promise(resolve => setTimeout(resolve, 100));
            }
        }

        async function doStartPeriodic() {
            const channel = channels().find(item => item.id === settings.channel);
            if (pending || periodicId !== undefined || updatingPeriodic || !channel || blockedReason(channel)) return;
            if (!period.reportValidity() || !transferFields.every(input => input.reportValidity())) return;
            const generation = periodicGeneration;
            updatingPeriodic = true;
            outcome = { status: "sending" };
            renderTransfer();
            try {
                const periodMs = period.valueAsNumber;
                if (!Number.isSafeInteger(periodMs)) throw new Error("Enter a valid period of at least 10 ms.");
                const id = await invoke<number>("isotp_start_periodic", { request: transferRequest(channel), periodMs });
                if (!rows.has(row) || generation !== periodicGeneration) {
                    await invoke("isotp_stop_periodic", { id });
                    return;
                }
                periodicId = id;
                resumePeriodic = false;
                outcome = { status: "periodic" };
                void watchPeriodic(id);
            } catch (error) {
                if (generation === periodicGeneration) {
                    outcome = { status: "failed", detail: error instanceof Error ? error.message : String(error) };
                }
            } finally {
                updatingPeriodic = false;
                if (rows.has(row)) renderTransfer();
            }
        }

        function startPeriodic() {
            return periodicOperation = doStartPeriodic();
        }

        async function doStopPeriodic(preserveArmed = false) {
            if (!preserveArmed) resumePeriodic = false;
            const id = periodicId;
            if (id === undefined || updatingPeriodic) { renderTransfer(); return; }
            updatingPeriodic = true;
            renderTransfer();
            try {
                await invoke("isotp_stop_periodic", { id });
                if (periodicId === id) {
                    periodicId = undefined;
                    outcome = undefined;
                }
            } catch (error) {
                if (periodicId === id) outcome = { status: "failed", detail: `Could not stop periodic transfer · ${error}` };
            } finally {
                updatingPeriodic = false;
                if (rows.has(row)) renderTransfer();
            }
        }

        function stopPeriodic(preserveArmed = false) {
            return periodicOperation = doStopPeriodic(preserveArmed);
        }

        async function pause() {
            await periodicOperation;
            if (periodicId === undefined) return;
            resumePeriodic = captureRunning();
            await stopPeriodic(true);
            if (periodicId !== undefined) throw new Error("Could not suspend periodic ISO-TP transfers");
        }

        async function resume() {
            if (periodicId !== undefined) { resumePeriodic = false; renderTransfer(); }
            else if (resumePeriodic) await startPeriodic();
        }

        function disarm() {
            ++periodicGeneration;
            if (!resumePeriodic && periodicId === undefined && !updatingPeriodic) return;
            resumePeriodic = false;
            periodicId = undefined;
            outcome = { status: "periodic_stopped" };
            renderTransfer();
        }

        periodicToggle.addEventListener("click", () => {
            if (resumePeriodic) void stopPeriodic();
            else if (periodicId === undefined) void startPeriodic();
            else void stopPeriodic();
        });

        const removeEntry = async () => {
            if (pending || updatingPeriodic || !rows.has(row)) return;
            if (periodicId !== undefined) await stopPeriodic();
            if (periodicId !== undefined || !rows.delete(row)) return;
            row.remove();
            configurationChanged();
        };
        remove.addEventListener("click", removeEntry);
        const openMenu = (x: number, y: number, trigger: HTMLElement) => showMenu(x, y, [
            {
                label: "Duplicate",
                action: () => {
                    if (!rows.has(row)) return;
                    const copy = addEntry({ ...settings, name: `${settings.name || settings.tx_id || "ISO-TP"} (copy)` });
                    const copyName = copy.elements.namedItem("name") as HTMLInputElement;
                    copyName.focus();
                    copyName.select();
                    configurationChanged();
                },
            },
            { label: "Remove", danger: true, action: removeEntry, disabledReason: pending || updatingPeriodic ? "Transfer in progress" : undefined },
        ], row.ownerDocument, trigger);
        row.addEventListener("contextmenu", event => {
            event.preventDefault();
            openMenu(event.clientX, event.clientY, row);
        });
        row.addEventListener("keydown", event => {
            if (event.key !== "ContextMenu" && !(event.key === "F10" && event.shiftKey)) return;
            event.preventDefault();
            const trigger = event.target as HTMLElement;
            const rect = (trigger === row ? row.querySelector(".sim-group-header")! : trigger).getBoundingClientRect();
            openMenu(rect.left, rect.bottom, trigger);
        });

        rows.set(row, { settings, refresh, quickSend, periodicActive: () => periodicId !== undefined, pause, resume, disarm });
        container.appendChild(row);
        refresh();
        return row;
    }

    getIsoTpSettings = () => Array.from(rows.values(), ({ settings }) => ({ ...settings }));
    const channelRows = (handle: number) => {
        const id = channels().find(channel => channel.handle === handle)?.id;
        return Array.from(rows.values()).filter(row => row.settings.channel === id);
    };
    pauseIsoTpChannel = async handle => { await Promise.all(channelRows(handle).map(row => row.pause())); };
    resumeIsoTpChannel = async handle => { await Promise.all(channelRows(handle).map(row => row.resume())); };
    disarmIsoTpSchedules = () => { for (const row of rows.values()) row.disarm(); };
    getIsoTpQuickSend = () => {
        const available = new Map(channels().map(channel => [channel.id, channel]));
        return Array.from(rows.values(), ({ settings, quickSend }) => quickSend(available.get(settings.channel)));
    };
    getIsoTpPeriodicSummaries = () => {
        const available = new Map(channels().map(channel => [channel.id, channel.name]));
        return Array.from(rows.values()).filter(({ periodicActive }) => periodicActive()).map(({ settings }) => {
            const name = settings.name || `0x${settings.tx_id.replace(/^0x/i, "").toUpperCase()}`;
            return `ISO-TP ${name} @ ${settings.period_ms ?? defaultPeriodMs} ms → ${available.get(settings.channel) ?? settings.channel}`;
        });
    };
    applyIsoTpSettings = (settings, renamed) => {
        for (const row of rows.keys()) row.remove();
        rows.clear();
        for (const entry of settings ?? []) addEntry({ ...entry, channel: renamed?.get(entry.channel) ?? entry.channel });
        transmitStateChanged();
    };
    remapIsoTpChannel = renamed => {
        let changed = false;
        for (const { settings, refresh } of rows.values()) {
            const id = renamed.get(settings.channel);
            if (!id || id === settings.channel) continue;
            settings.channel = id;
            refresh();
            changed = true;
        }
        if (changed) configurationChanged();
    };
    viewElement("btn-add-isotp-frame")!.addEventListener("click", () => {
        const row = addEntry({
            channel: channels()[0]?.id ?? "", tx_id: "", tx_width: "11", rx_id: "", rx_width: "11",
            format: "classical", brs: false, padding: "", timeout_ms: 15_000, payload: "",
        });
        (row.elements.namedItem("tx_id") as HTMLInputElement).focus();
        configurationChanged();
    });
    const changes = new MutationObserver(() => {
        for (const { refresh } of rows.values()) refresh();
        if (rows.size) transmitStateChanged();
    });
    changes.observe(document.getElementById("channel-list")!, { childList: true });
    changes.observe(document.getElementById("btn-app-run")!, { attributes: true, childList: true });
}
