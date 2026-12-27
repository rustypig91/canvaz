import { invoke } from "@tauri-apps/api/core";
import { viewElement } from "./tabs";
import "./response-rules.css";

type Format = "classical" | "fd";
export interface ResponseRule {
    id: string; name: string; channel: string;
    can_id: number; id_mask: number; is_extended: boolean; format: Format;
    value: number[]; mask: number[]; entry_id: string;
    delay_ms: number; cooldown_ms: number; max_rate: number; max_pending: number;
}
export interface ResponseFrame {
    entryId: string; label: string; error: string;
    output: number; revision?: number; id: number; extended: boolean; format: Format | null; brs: boolean;
    target: object; bytes(): Promise<number[]>; focus(): void;
}
interface Snapshot {
    id: string; armed: boolean; reason: string;
    matched: number; accepted: number; throttled: number; failed: number; pending: number;
    events: {sequence: number; source: number; can_id: number; data: number[]; result: string}[];
}
interface Context {
    channels(): {id: string; handle: number; name: string; selected: boolean; enabled: boolean; open: boolean; fd: boolean}[];
    entries(): ResponseFrame[];
    capture(): number | null;
    canArm(): boolean;
    createFrame(): string;
    confirm(message: string): Promise<boolean>;
    source(channel: number, sequence: number): Promise<void>;
    save(): void;
    error(message: string): void;
}

const el = (id: string) => viewElement(id)!;
const button = (id: string) => el(id) as HTMLButtonElement;
const hex = (n: number, digits = 2) => n.toString(16).toUpperCase().padStart(digits, "0");
const bytes = (data: number[]) => data.map(n => hex(n)).join(" ") || "No data";
const fullMask = (extended: boolean) => extended ? 0x1fffffff : 0x7ff;
const formatName = (format: Format) => format === "fd" ? "CAN FD" : "Classical CAN";
const escape = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;");

function pattern(rule: ResponseRule) {
    return rule.value.map((v, i) => rule.mask[i] === 0 ? "??" : hex(v)).join(" ");
}

function validate(r: ResponseRule): string {
    if (!r.name.trim()) return "Name this rule.";
    if (!r.channel) return "Choose a source channel.";
    if (!r.entry_id) return "Choose a response frame.";
    if (![r.can_id, r.id_mask].every(n => Number.isInteger(n) && n >= 0 && n <= fullMask(r.is_extended))) {
        return "Enter a hexadecimal CAN ID and mask within the selected width.";
    }
    if (r.value.length !== r.mask.length || ![...r.value, ...r.mask].every(n => Number.isInteger(n) && n >= 0 && n <= 255))
        return "Enter one mask per byte. Use two hex digits or ?? for any byte.";
    if (r.value.length > (r.format === "fd" ? 64 : 8)) return "Too many bytes for this frame format.";
    if (![r.delay_ms, r.cooldown_ms].every(n => Number.isInteger(n) && n >= 0 && n <= 60000))
        return "Delay and cooldown must be whole milliseconds from 0 to 60000.";
    if (!Number.isInteger(r.max_rate) || r.max_rate < 1 || r.max_rate > 1000) return "Use 1–1000 replies per second.";
    if (!Number.isInteger(r.max_pending) || r.max_pending < 1 || r.max_pending > 64) return "Use 1–64 pending replies.";
    return "";
}

function parseHex(token: string) {
    return /^(?:0x)?[0-9a-f]{1,8}$/i.test(token) ? parseInt(token, 16) : NaN;
}

function readForm(form: HTMLFormElement, id: string): ResponseRule {
    const field = (name: string) => (form.elements.namedItem(name) as HTMLInputElement).value.trim();
    const number = (name: string) => field(name) ? Number(field(name)) : NaN;
    const tokens = (name: string) => field(name) ? field(name).split(/\s+/) : [];
    const byte = (value: string) => /^[0-9a-f]{2}$/i.test(value) ? parseHex(value) : NaN;
    const data = tokens("value"), masks = tokens("mask");
    const is_extended = field("width") === "29";
    return {
        id, name: field("name"), channel: field("channel"), entry_id: field("entry"),
        is_extended, format: field("format") as Format, can_id: parseHex(field("can_id")),
        id_mask: field("id_mask") ? parseHex(field("id_mask")) : fullMask(is_extended),
        value: data.map(v => v === "??" ? 0 : byte(v)),
        mask: masks.length ? masks.map((v,i) => data[i] === "??" && byte(v) !== 0 ? NaN : byte(v))
            : data.map(v => v === "??" ? 0 : 255),
        delay_ms: number("delay"), cooldown_ms: number("cooldown"), max_rate: number("rate"), max_pending: number("pending"),
    };
}

function matcher(r: ResponseRule) {
    const id = "0x" + hex(r.can_id, r.is_extended ? 8 : 3);
    const mask = r.id_mask === fullMask(r.is_extended) ? "" : ` / mask 0x${hex(r.id_mask)}`;
    const bits = r.mask.some(n => n !== 255 && n !== 0) ? ` / mask ${bytes(r.mask)}` : "";
    const data = r.mask.some(Boolean) ? `Data ${pattern(r)}${bits}` : "Any payload";
    return `${id}${mask} · ${r.is_extended ? 29 : 11}-bit · ${formatName(r.format)} · ${data}`;
}

export class ResponseRules {
    private rules: ResponseRule[] = [];
    private status = new Map<string, Snapshot>();
    // Session only. The backend cancels every ticket and drops its runs on restart.
    private waiting = new Map<string, { output: number; revision?: number }>();
    private connecting = new Set<number>();
    private busy = new Set<string>();
    private errors = new Map<string, string>();
    private pollTimer?: number;
    private generation = 0;
    private expanded = new Set<string>();
    private editor?: { refresh: (preferred?: string) => void };

    constructor(private ctx: Context) {
        button("show-frames").onclick = () => this.frames();
        button("show-responses").onclick = () => this.show(true);
        button("add-response").onclick = () => this.create();
        button("response-stop").onclick = button("disarm-responses").onclick = () => {
            void this.disarm().catch(e => ctx.error(String(e)));
        };
        this.frames();
    }

    definitions() { return this.rules.map(rule => ({ ...rule })); }

    restore(saved: ResponseRule[] = [], renamed = new Map<string, string>()) {
        this.generation++;
        window.clearTimeout(this.pollTimer);
        this.status.clear();
        this.waiting.clear();
        this.connecting.clear();
        this.busy.clear();
        this.errors.clear();
        this.expanded.clear();
        this.endEdit();
        this.rules = saved.map(r => ({ ...r, channel: renamed.get(r.channel) ?? r.channel }));
        if (this.rules.length) this.expanded.add(this.rules[0].id);
        this.frames();
        this.indicators();
    }

    remap(ids: Map<string, string>) {
        const channels = this.ctx.channels();
        for (const [from, to] of ids) {
            if (from === to) continue;
            const channel = channels.find(c => c.id === to);
            if (channel) this.channelDisabled(channel.handle, from);
        }
        for (const r of this.rules) r.channel = ids.get(r.channel) ?? r.channel;
        this.refresh();
    }

    channelDisabled(handle: number, source = this.ctx.channels().find(c => c.handle === handle)?.id) {
        if (!this.waiting.size) return;
        for (const r of this.rules) {
            const binding = this.waiting.get(r.id);
            if (binding && (r.channel === source || binding.output === handle)) this.waiting.delete(r.id);
        }
        this.indicators();
        this.updateActivity();
    }

    private armed(id: string) {
        return this.waiting.has(id) || !!this.status.get(id)?.armed;
    }

    async captureStopped(stopped: Promise<string[]>) {
        this.connecting.clear();
        if (!this.rules.length) {
            await stopped;
            return;
        }
        // A rule waiting for an initial remote connection has no backend run yet.
        const connecting = new Set(this.waiting.keys());
        // Take candidates before awaiting IPC so Disarm during Stop still wins.
        const frames = this.ctx.entries();
        for (const r of this.rules) {
            if (!this.status.get(r.id)?.armed && !this.busy.has(r.id)) continue;
            const frame = this.findFrame(r.entry_id, frames);
            if (frame) this.waiting.set(r.id, {output: frame.output, revision: frame.revision});
        }
        const armed = new Set(await stopped);
        for (const id of this.waiting.keys()) if (!armed.has(id) && !connecting.has(id)) this.waiting.delete(id);
        if (this.status.size || this.waiting.size) await this.poll();
        this.indicators();
    }

    captureFailed() {
        for (const id of this.waiting.keys()) this.errors.set(id, "Capture could not start. Check the channels and arm again.");
        this.waiting.clear();
        this.indicators();
        this.updateActivity();
    }

    async captureStarted(remoteChannels: number[]) {
        this.generation++;
        window.clearTimeout(this.pollTimer);
        this.status.clear();
        this.errors.clear();
        this.connecting = new Set(remoteChannels);
        await this.activateWaiting();
    }

    // Socketcand opens asynchronously. Only the initial connection attempt
    // can activate a waiting rule. Later reconnects require manual arming.
    async channelStarted(handle: number, capture: number) {
        if (this.ctx.capture() !== capture || !this.connecting.delete(handle)) return;
        if (!this.ctx.channels().some(c => c.handle === handle && c.open)) this.channelDisabled(handle);
        if (this.waiting.size) await this.activateWaiting();
    }

    private async activateWaiting() {
        const channels = this.ctx.channels();
        const resume = this.rules.filter(r => {
            const binding = this.waiting.get(r.id);
            if (!binding || this.connecting.has(binding.output)) return false;
            const source = channels.find(c => c.id === r.channel);
            return !source || !this.connecting.has(source.handle);
        });
        await Promise.all(resume.map(r => {
            const binding = this.waiting.get(r.id)!;
            this.waiting.delete(r.id);
            const frame = this.findFrame(r.entry_id);
            if (frame && (frame.output !== binding.output || frame.revision !== binding.revision)) {
                this.errors.set(r.id, "Channel or DBC changed. Review the response.");
                return;
            }
            return this.arm(r, true);
        }));
        this.indicators();
        this.updateActivity();
        if (resume.length) await this.poll();
    }

    frames() { this.show(false); }

    private show(rules: boolean) {
        for (const id of ["btn-add-raw-frame", "btn-add-isotp-frame", "drop-zone-sim", "sim-entries"]) el(id).hidden = rules;
        el("responses").hidden = !rules;
        el("add-response").hidden = !rules || !!this.editor;
        for (const id of ["show-frames", "show-responses"]) {
            const active = (id === "show-responses") === rules;
            el(id).classList.toggle("active", active);
            el(id).setAttribute("aria-pressed", String(active));
        }
        if (rules) this.refresh();
        else el("disarm-responses").hidden = true;
    }

    bindFrame(row: HTMLElement, entryId: string) {
        row.dataset.responseEntry = entryId;
        const link = row.ownerDocument.createElement("button");
        link.className = "btn btn-sm response-link";
        link.hidden = true;
        row.querySelector(".sim-group-header")!.insertBefore(link, row.querySelector(".sim-actions"));
        link.onclick = async () => {
            if (row.classList.contains("response-locked")) {
                try { await this.disarmFrame(entryId); } catch (e) { this.ctx.error(String(e)); }
                return;
            }
            const rule = this.rules.find(r => r.entry_id === entryId);
            if (!rule) return;
            this.expanded.add(rule.id);
            this.show(true);
            el("response-list").children[this.rules.indexOf(rule)]?.scrollIntoView({block:"nearest"});
        };
        this.markFrame(row);
    }

    private markFrame(row: HTMLElement) {
        const used = this.rules.filter(r => r.entry_id === row.dataset.responseEntry);
        const locked = used.some(r => this.armed(r.id) || this.busy.has(r.id));
        const link = row.querySelector<HTMLButtonElement>(".response-link")!;
        link.hidden = !used.length;
        link.textContent = locked ? "Disarm to edit" : `Used by ${used.length} rule${used.length === 1 ? "" : "s"}`;
        link.title = used.map(r => r.name).join(", ");
        row.classList.toggle("response-locked", locked);
        for (const part of row.querySelectorAll<HTMLElement>(".sim-group-body, .sim-channel-sel, .sim-period")) part.inert = locked;
    }

    private indicators() {
        const armed = this.rules.filter(r => this.armed(r.id)).length;
        const stop = button("response-stop");
        stop.hidden = !armed;
        stop.textContent = `${armed} rule${armed === 1 ? "" : "s"} armed · Disarm all rules`;
        el("disarm-responses").hidden = !armed || el("responses").hidden;
        for (const row of el("sim-entries").querySelectorAll<HTMLElement>("[data-response-entry]")) this.markFrame(row);
    }

    async disarmFrame(id: string) {
        const linked = this.rules.filter(r => r.entry_id === id);
        if (linked.some(r => this.busy.has(r.id))) throw Error("Wait for the rule update to finish");
        for (const r of linked) if (this.armed(r.id)) await this.disarm(r.id);
    }

    private async disarm(id?: string) {
        if (id) this.waiting.delete(id); else this.waiting.clear();
        await invoke("disarm_response", {id: id ?? null});
        for (const s of this.status.values()) if (!id || id === s.id) s.armed = false;
        this.indicators();
        await this.poll();
    }

    private async poll() {
        const token = ++this.generation;
        window.clearTimeout(this.pollTimer);
        try {
            const snapshots = await invoke<Snapshot[]>("response_snapshot");
            if (token !== this.generation) return;
            // Editing a definition clears the previous run's history in this view.
            const snapshot = snapshots.filter(s => s.armed || this.waiting.has(s.id) || this.status.has(s.id));
            const changed = snapshot.some(s => s.armed !== this.status.get(s.id)?.armed)
                || snapshot.length !== this.status.size;
            this.status = new Map(snapshot.map(s => [s.id, s]));
            if (changed) this.indicators();
            this.updateActivity();
        } catch (e) {
            if (token === this.generation) this.ctx.error(String(e));
        }
        if (token === this.generation && [...this.status.values()].some(s => s.armed)) {
            this.pollTimer = window.setTimeout(() => void this.poll(), 250);
        }
    }

    private reason(r: ResponseRule, frame?: ResponseFrame) {
        const channel = this.ctx.channels().find(c => c.id === r.channel);
        return validate(r) || (!frame ? "Response frame missing. Edit the rule to select another frame."
            : !channel ? "Source channel missing" : !channel.enabled ? "Source channel disabled" : frame.error ? frame.error
            : r.format === "fd" && !channel.fd ? "Enable CAN FD on the source channel"
            : this.ctx.capture() !== null && !channel.open ? "Source channel disconnected"
            : this.ctx.capture() === null && !this.waiting.has(r.id) && this.waiting.size >= 32 ? "At most 32 rules can be armed" : "");
    }

    private async arm(r: ResponseRule, resuming = false) {
        if (!resuming && !this.ctx.canArm()) return;
        const frame = this.findFrame(r.entry_id);
        const source = this.ctx.channels().find(c => c.id === r.channel);
        if (!frame || !source || this.reason(r, frame) || this.busy.has(r.id)) return;
        this.errors.delete(r.id);
        const capture = this.ctx.capture();
        if (capture === null) {
            if (resuming) return;
            this.waiting.set(r.id, {output: frame.output, revision: frame.revision});
            this.expanded.add(r.id);
            this.indicators();
            this.updateActivity();
            return;
        }
        this.busy.add(r.id);
        this.indicators();
        this.updateActivity();
        try {
            const {entryId, output, format, brs, target} = frame;
            await invoke("arm_response", {cmd:{rule:r, capture_id:capture, source:source.handle,
                entry_id:entryId, output, format, brs, target}});
            if (!this.rules.includes(r)) return;
            // Keep Disarm available even if a subsequent status read fails.
            this.status.set(r.id, {id:r.id, armed:true, reason:"", matched:0, accepted:0, failed:0, throttled:0, pending:0, events:[]});
            if (!resuming) this.expanded.add(r.id);
        } catch (e) { this.errors.set(r.id, String(e)); }
        finally {
            this.busy.delete(r.id);
            this.indicators();
            this.updateActivity();
            if (!resuming) await this.poll();
        }
    }

    private findFrame(id: string, frames = this.ctx.entries()) {
        const matches = frames.filter(f => f.entryId === id);
        return matches.length === 1 ? matches[0] : undefined;
    }

    refresh() {
        if (el("responses").hidden) return;
        this.editor?.refresh();
        const list = el("response-list");
        list.replaceChildren();
        if (!this.rules.length && !this.editor) {
            list.innerHTML = `<div class="response-empty"><strong>Respond to an incoming CAN frame</strong>
                <p>Choose a request and a frame to send once for each match. Saved rules stay disarmed until you arm them.</p></div>`;
        }
        const frames = this.ctx.entries();
        for (const r of this.rules) {
            const row = list.ownerDocument.createElement("article");
            row.className = "response-rule";
            row.innerHTML = `<div class="toolbar">
                <button class="btn response-expand"></button><span class="response-state" role="status"></span>
                <div class="sim-actions"><button class="btn response-edit">Edit</button><button class="btn response-toggle"></button>
                <button class="btn btn-danger response-remove" aria-label="Remove rule">✕</button></div></div>
                <div class="response-summary"></div><div class="response-reason"></div>
                <div class="response-detail"><div class="response-preview"></div><div class="response-counts"></div>
                <div class="response-events"></div></div>`;
            const frame = this.findFrame(r.entry_id, frames);
            const source = this.ctx.channels().find(c => c.id === r.channel)?.name ?? r.channel;
            row.querySelector(".response-summary")!.textContent = `${source} · ${matcher(r)} → ${frame?.label ?? "Missing frame"}`;
            row.querySelector<HTMLButtonElement>(".response-expand")!.onclick = () => {
                if (this.expanded.has(r.id)) this.expanded.delete(r.id); else this.expanded.add(r.id);
                this.updateActivity();
            };
            row.querySelector<HTMLButtonElement>(".response-toggle")!.onclick = () => {
                if (this.armed(r.id)) void this.disarm(r.id).catch(e => this.ctx.error(String(e)));
                else void this.arm(r);
            };
            row.querySelector<HTMLButtonElement>(".response-edit")!.onclick = async () => {
                try {
                    if (this.armed(r.id)) await this.disarm(r.id);
                    if (this.rules.includes(r)) this.edit(r);
                } catch (e) { this.ctx.error(String(e)); }
            };
            row.querySelector<HTMLButtonElement>(".response-remove")!.onclick = async () => {
                if (!await this.ctx.confirm(`Remove response rule “${r.name}”?`) || !this.rules.includes(r)) return;
                try {
                    await this.disarm(r.id);
                    this.rules = this.rules.filter(other => other !== r);
                    this.ctx.save();
                    this.indicators();
                    this.refresh();
                } catch (e) { this.ctx.error(String(e)); }
            };
            list.append(row);
            this.preview(row.querySelector(".response-preview")!, r, frame);
        }
        this.updateActivity();
        this.indicators();
    }

    updateActivity() {
        if (el("responses").hidden) return;
        const frames = this.ctx.entries();
        this.rules.forEach((r, index) => {
            const row = el("response-list").children[index];
            if (!row) return;
            const s = this.status.get(r.id), armed = this.armed(r.id), expanded = this.expanded.has(r.id);
            const busy = this.busy.has(r.id);
            const btn = (name: string) => row.querySelector<HTMLButtonElement>(".response-" + name)!;
            btn("expand").textContent = (expanded ? "▾ " : "▸ ") + r.name;
            btn("expand").setAttribute("aria-expanded", String(expanded));
            btn("edit").textContent = armed ? "Disarm & edit" : "Edit";
            btn("edit").disabled = btn("remove").disabled = busy || !!this.editor;
            const reason = this.reason(r, this.findFrame(r.entry_id, frames));
            const state = row.querySelector<HTMLElement>(".response-state")!;
            const label = busy ? "Arming…" : armed ? "● Armed" : reason ? "Disabled" : "Disarmed";
            if (state.textContent !== label) state.textContent = label;
            state.classList.toggle("armed", armed);
            btn("toggle").textContent = armed ? "Disarm" : "Arm rule";
            btn("toggle").className = "btn response-toggle " + (armed ? "btn-danger" : "btn-primary");
            btn("toggle").disabled = busy || !armed && (!!reason || !!this.editor || !this.ctx.canArm());
            btn("toggle").title = !armed && this.ctx.capture() === null ? "Check and activate this rule when capture starts" : "";
            const detail = row.querySelector(".response-reason")!;
            detail.classList.toggle("waiting", this.waiting.has(r.id));
            const lastReason = this.ctx.capture() !== null ? s?.reason : "";
            detail.textContent = this.waiting.has(r.id)
                ? (this.ctx.capture() === null ? "Waiting for capture to start" : "Waiting for channel connection")
                : this.errors.get(r.id) || (!armed && (reason || lastReason)) || "";
            row.querySelector<HTMLElement>(".response-detail")!.hidden = !expanded;
            row.querySelector<HTMLElement>(".response-summary")!.hidden = expanded;
            if (!expanded) return;
            row.querySelector(".response-counts")!.textContent = `Matched ${s?.matched ?? 0}    TX accepted ${s?.accepted ?? 0}    Throttled ${s?.throttled ?? 0}    Failed ${s?.failed ?? 0}    Pending ${s?.pending ?? 0}`;
            const events = row.querySelector<HTMLElement>(".response-events")!;
            const signature = JSON.stringify(s?.events ?? []);
            if (events.dataset.rendered === signature) return;
            events.dataset.rendered = signature;
            events.replaceChildren();
            for (const e of s?.events ?? []) {
                const line = events.ownerDocument.createElement("div");
                const link = events.ownerDocument.createElement("button");
                link.className = "btn btn-sm"; link.textContent = `RX #${e.sequence}`;
                link.title = "Inspect this request in Trace";
                link.onclick = () => void this.ctx.source(e.source, e.sequence);
                const data = events.ownerDocument.createElement("code");
                data.textContent = `0x${hex(e.can_id,3)} · ${bytes(e.data)}`;
                line.append(link, data, e.result);
                events.append(line);
            }
        });
    }

    private preview(host: HTMLElement, r: ResponseRule, frame?: ResponseFrame) {
        const source = this.ctx.channels().find(c => c.id === r.channel)?.name ?? r.channel;
        host.innerHTML = `<div class="response-flow"><div><b>When received</b><strong></strong><span></span></div>
            <div class="response-delay">After ${r.delay_ms} ms →</div>
            <div><b>Send once</b><strong></strong><code></code></div></div>
            <div class="response-limits">Cooldown ${r.cooldown_ms} ms · Up to ${r.max_rate} replies/s · ${r.max_pending} pending max</div>`;
        const names = host.querySelectorAll("strong");
        names[0].textContent = source;
        names[1].textContent = frame?.label ?? "Missing frame";
        host.querySelector("span")!.textContent = matcher(r);
        const data = host.querySelector("code")!;
        if (!frame) return;
        const format = frame.format ? formatName(frame.format) + (frame.brs ? " + BRS" : "") : "Select format";
        data.textContent = format;
        void frame.bytes().then(payload => {
            data.textContent = `${frame.extended ? 29 : 11}-bit · ${format} · ${bytes(payload)}`;
        }).catch(e => { data.textContent = String(e); });
    }

    create(entryId?: string) {
        this.show(true);
        if (this.editor) { this.editor.refresh(entryId); return; }
        const channels = this.ctx.channels();
        const channel = channels.find(c => c.selected) ?? channels[0];
        this.edit({ id: crypto.randomUUID(), name: "", channel: channel?.id ?? "", can_id: 0x100, id_mask: 0x7ff,
            is_extended: false, format: "classical", value: [], mask: [], entry_id: entryId ?? "",
            delay_ms: 0, cooldown_ms: 100, max_rate: 10, max_pending: 8 });
    }

    private endEdit() {
        this.editor = undefined;
        el("response-editor").replaceChildren();
        el("add-response").hidden = el("responses").hidden;
    }

    private edit(r: ResponseRule) {
        const host = el("response-editor");
        const form = host.ownerDocument.createElement("form");
        const advanced = r.id_mask !== fullMask(r.is_extended) || r.mask.some(n => n !== 0 && n !== 255);
        form.innerHTML = `<div class="toolbar"><strong>${this.rules.includes(r) ? "Edit response rule" : "New response rule"}</strong>
            <span class="label-muted">Disarmed</span>
            <div class="sim-actions"><button class="btn" type="button" id="response-cancel">Cancel</button>
            <button type="submit" class="btn btn-primary">Save rule</button></div></div>
            <div class="response-fields">
            <label>Rule name<input class="control" name="name" maxlength="100" placeholder="Drive status" required></label>
            <fieldset><legend>When received</legend>
            <div class="response-grid">
            <label>Source channel<select class="control" name="channel" required></select></label>
            <label>CAN ID (hex)<input class="control" name="can_id" value="${hex(r.can_id,3)}" spellcheck="false" required></label>
            <label>Identifier width<select class="control" name="width"><option value="11">11-bit standard</option><option value="29">29-bit extended</option></select></label>
            <label>Frame format<select class="control" name="format"><option value="classical">Classical CAN</option><option value="fd">CAN FD</option></select></label>
            </div>
            <label title="Match from byte 0. Use ?? for any byte. Leave blank for any payload.">Payload prefix (hex) · ?? matches any byte
            <input class="control" name="value" value="${pattern(r)}" placeholder="Any payload, e.g. 03 22 ?? 90" spellcheck="false"></label>
            <details ${advanced ? "open" : ""}><summary>Advanced matching</summary>
            <div class="response-bytes"></div><div class="response-grid">
            <label title="A set bit must match. Blank matches the exact identifier.">ID mask (hex)<input class="control" name="id_mask" placeholder="Exact ID" value="${r.id_mask === fullMask(r.is_extended) ? "" : hex(r.id_mask)}"></label>
            <label title="Use FF for an exact byte, 00 to ignore it, or a bit mask such as F0.">Payload mask (hex)<input class="control" name="mask" placeholder="One mask per byte" value="${advanced && r.mask.length ? bytes(r.mask) : ""}"></label>
            </div></details></fieldset>
            <fieldset><legend>Send once</legend>
            <div class="response-grid">
            <label>Find frame<input type="search" class="control" name="filter" placeholder="Name, ID or channel"></label>
            <label>Response frame<select class="control" name="entry" required></select></label>
            </div><div class="toolbar-group"><button class="btn" type="button" id="response-create-frame">+ Raw Frame</button>
            <button type="button" class="btn" id="response-open-frame">Edit frame</button></div></fieldset>
            <fieldset><legend>Timing and limits</legend><div class="response-grid">
            <label title="Minimum time from reception until the reply can be sent.">Delay (ms)<input class="control" name="delay" type="number" min="0" max="60000" value="${r.delay_ms}" required></label>
            <label title="Ignore further matches during this interval after scheduling a reply.">Cooldown (ms)<input class="control" name="cooldown" type="number" min="0" max="60000" value="${r.cooldown_ms}" required></label>
            <label title="Maximum replies in a rolling second.">Max replies/s<input class="control" name="rate" type="number" min="1" max="1000" value="${r.max_rate}" required></label>
            <label title="Further matches are throttled when the queue is full.">Max pending<input class="control" name="pending" type="number" min="1" max="64" value="${r.max_pending}" required></label>
            </div></fieldset></div>
            <div class="response-preview"></div><div role="alert" class="response-reason"></div>`;
        host.replaceChildren(form);
        el("add-response").hidden = true;
        const field = (name: string) => form.elements.namedItem(name) as HTMLInputElement;
        field("name").value = r.name;
        field("width").value = r.is_extended ? "29" : "11";
        field("format").value = r.format;
        const preview = form.querySelector<HTMLElement>(".response-preview")!;
        const reason = form.querySelector(".response-reason")!;
        // The byte grid and paste-friendly prefix are two views of the same draft.
        const grid = form.querySelector<HTMLElement>(".response-bytes")!;
        const syncGrid = () => {
            const count = field("format").value === "fd" ? 64 : 8;
            const values = field("value").value.trim().split(/\s+/);
            if (grid.childElementCount !== count) {
                grid.innerHTML = Array.from({length: count}, (_, i) =>
                    `<label>${i}<input class="control" maxlength="2" placeholder="??" aria-label="Match byte ${i} in hexadecimal" spellcheck="false"></label>`).join("");
            }
            grid.querySelectorAll("input").forEach((input,i) => { input.value = values[i] ?? ""; });
        };
        const update = () => {
            const rule = readForm(form, r.id);
            const frame = this.findFrame(rule.entry_id);
            const error = validate(rule);
            button("response-open-frame").disabled = !frame;
            preview.replaceChildren();
            if (!error || error === "Name this rule.") this.preview(preview,rule,frame);
            reason.textContent = error === "Name this rule." ? "" : error || frame?.error || "";
        };
        const options = (key: string, values: [string,string][], selected: string, placeholder: string) => {
            field(key).innerHTML = `<option value="">${placeholder}</option>` + values.map(([id,label]) =>
                `<option value="${escape(id)}">${escape(label)}</option>`).join("");
            field(key).value = selected;
        };
        const refresh = (preferred?: string) => {
            const query = field("filter").value.trim().toLowerCase();
            const frames = this.ctx.entries().filter(f => f.label.toLowerCase().includes(query));
            options("entry", frames.map(f => [f.entryId, f.label]), preferred ?? field("entry").value, "Choose a frame…");
            options("channel", this.ctx.channels().map(c => [c.id,c.name]), field("channel").value, "Choose a channel…");
            syncGrid();
            update();
        };
        form.oninput = e => {
            if (e.target === field("filter")) return refresh();
            if (grid.contains(e.target as Node)) {
                const values = Array.from(grid.querySelectorAll("input"), input => input.value.toUpperCase() || "??");
                while (values[values.length - 1] === "??") values.pop();
                field("value").value = values.join(" ");
            } else if (e.target === field("value") || e.target === field("format")) syncGrid();
            update();
        };
        button("response-create-frame").onclick = () => {
            field("filter").value = "";
            const id = this.ctx.createFrame();
            refresh(id);
            this.frames();
            this.findFrame(id)?.focus();
        };
        button("response-open-frame").onclick = () => {
            this.frames();
            this.findFrame(field("entry").value)?.focus();
        };
        button("response-cancel").onclick = () => { this.endEdit(); this.refresh(); button("add-response").focus(); };
        form.onsubmit = e => {
            e.preventDefault();
            const rule = readForm(form, r.id);
            const error = validate(rule);
            if (error) { reason.textContent = error; reason.scrollIntoView({block:"nearest"}); return; }
            this.status.delete(r.id);
            const index = this.rules.indexOf(r);
            if (index < 0) this.rules.push(rule); else this.rules[index] = rule;
            this.errors.delete(r.id);
            this.expanded.add(r.id);
            this.endEdit();
            this.ctx.save();
            this.refresh();
            const row = el("response-list").children[this.rules.indexOf(rule)];
            row.querySelector<HTMLButtonElement>(".response-expand")?.focus();
        };
        this.editor = { refresh };
        this.refresh();
        refresh(r.entry_id);
        field("channel").value = r.channel;
        update();
        field("name").focus();
        el("responses").scrollTop = 0;
    }
}
