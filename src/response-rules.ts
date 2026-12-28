import { invoke } from "@tauri-apps/api/core";
import { viewElement } from "./tabs";
import "./response-rules.css";

type Format = "classical" | "fd";
export interface ResponseRule {
    id: string; name: string; channel: string;
    armed?: boolean;
    can_id: number; id_mask: number; is_extended: boolean; format: Format;
    value: number[]; mask: number[]; entry_id: string;
    delay_ms: number; cooldown_ms: number; max_rate: number; max_pending: number;
}
export interface ResponseFrame {
    entryId: string; label: string; error: string;
    output: number; revision?: number; id: number; extended: boolean; format: Format | null; brs: boolean;
    target: object; bytes(): Promise<number[]>;
}
interface Snapshot {
    id: string; armed: boolean; reason: string;
    matched: number; accepted: number; throttled: number; failed: number; pending: number;
}
interface Context {
    channels(): {id: string; handle: number; name: string; selected: boolean; enabled: boolean; open: boolean; fd: boolean}[];
    entries(): ResponseFrame[];
    capture(): number | null;
    canArm(): boolean;
    confirm(message: string): Promise<boolean>;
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

function validate(r: ResponseRule, preview = false): string {
    if (!preview && !r.name.trim()) return "Name this rule.";
    if (!r.channel) return "Choose a source channel.";
    if (!preview && !r.entry_id) return "Choose a response frame.";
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
    // Bindings are local to this session. Only the armed flag survives a reload.
    private waiting = new Map<string, { output: number; revision?: number }>();
    private connecting = new Set<number>();
    private arming = new Map<string, Promise<void>>();
    private disarming = new Map<string, symbol>();
    private errors = new Map<string, string>();
    private pollTimer?: number;
    private generation = 0;
    private expanded = new Set<string>();
    private editor?: { refresh: () => void };
    private dialog = el("response-editor") as HTMLDialogElement;

    constructor(private ctx: Context) {
        button("show-frames").onclick = () => this.frames();
        button("show-responses").onclick = () => this.show(true);
        button("add-response").onclick = () => this.create();
        this.dialog.oncancel = e => {
            e.preventDefault();
            this.endEdit();
        };
        const disarmAll = () => {
            void this.disarm().catch(e => ctx.error(String(e)));
        };
        for (const id of ["response-stop", "disarm-responses", "response-editor-disarm"]) button(id).onclick = disarmAll;
        this.frames();
    }

    definitions() { return this.rules.map(rule => ({ ...rule })); }

    responseFrameChanged(entryId: string) {
        for (const r of this.rules) {
            if (r.armed && r.entry_id === entryId) this.errors.set(r.id, "DBC frame changed. Review the response.");
        }
    }

    // Waiting rules have no Rust run to cancel. Invalidate their saved intent
    // before an autosave can pair it with the replacement DBC.
    checkOutputDbc(handle: number, revision?: number) {
        let changed = false;
        for (const [id, binding] of this.waiting) {
            if (binding.output !== handle || binding.revision === undefined || binding.revision === revision) continue;
            this.waiting.delete(id);
            this.errors.set(id, "Channel or DBC changed. Review the response.");
            changed = true;
        }
        if (changed) {
            this.syncArming();
            this.updateActivity();
        }
    }

    restore(saved: ResponseRule[] = [], renamed = new Map<string, string>()) {
        this.generation++;
        window.clearTimeout(this.pollTimer);
        this.status.clear();
        this.waiting.clear();
        this.connecting.clear();
        this.arming.clear();
        this.disarming.clear();
        this.errors.clear();
        this.expanded.clear();
        this.endEdit();
        this.rules = saved.map(r => {
            const channel = renamed.get(r.channel) ?? r.channel;
            if (r.armed && channel !== r.channel) this.errors.set(r.id, "Source channel changed. Review the rule.");
            return { ...r, channel };
        });
        if (this.rules.length) this.expanded.add(this.rules[0].id);
        this.frames();
        this.renderIndicators();
    }

    // Run after the frames and DBCs are loaded and session autosave is enabled.
    // Opening a project only prepares bindings. Capture startup registers them.
    restoreArming() {
        const frames = this.ctx.entries();
        for (const r of this.rules) {
            if (!r.armed || this.errors.has(r.id)) continue;
            const frame = this.findFrame(r.entry_id, frames);
            const error = this.reason(r, frame);
            if (error || !frame) {
                this.errors.set(r.id, error);
                continue;
            }
            this.waiting.set(r.id, {output: frame.output, revision: frame.revision});
        }
        this.syncArming();
        this.updateActivity();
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
            if (binding && (r.channel === source || binding.output === handle)) {
                this.waiting.delete(r.id);
                this.errors.set(r.id, "Channel disconnected, disabled or reassigned. Review the rule.");
            }
        }
        this.syncArming();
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
            if (this.disarming.has(r.id) || (!this.status.get(r.id)?.armed && !this.arming.has(r.id))) continue;
            const frame = this.findFrame(r.entry_id, frames);
            if (frame) this.waiting.set(r.id, {output: frame.output, revision: frame.revision});
        }
        // Stop's Rust snapshot settles which registrations took effect. Their
        // acknowledgements may arrive after the next capture has started.
        this.arming.clear();
        const armed = new Set(await stopped);
        for (const id of this.waiting.keys()) if (!armed.has(id) && !connecting.has(id)) this.waiting.delete(id);
        if (this.status.size || this.waiting.size) await this.poll();
        this.syncArming();
    }

    captureFailed() {
        for (const id of this.waiting.keys()) this.errors.set(id, "Capture could not start. Check the channels and arm again.");
        this.waiting.clear();
        this.syncArming();
        this.updateActivity();
    }

    async captureStarted(remoteChannels: number[]) {
        this.generation++;
        window.clearTimeout(this.pollTimer);
        this.status.clear();
        this.connecting = new Set(remoteChannels);
        // A slow remote peer must not hide an already failed local open.
        for (const channel of this.ctx.channels()) {
            if (!channel.open && !this.connecting.has(channel.handle)) this.channelDisabled(channel.handle, channel.id);
        }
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
        this.syncArming();
        this.updateActivity();
        if (resume.length) await this.poll();
    }

    frames() { if (!this.editor) this.show(false); }

    private show(rules: boolean) {
        for (const id of ["btn-add-raw-frame", "btn-add-isotp-frame", "drop-zone-sim", "sim-entries"]) el(id).hidden = rules;
        el("responses").hidden = !rules;
        el("add-response").hidden = !rules;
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
        const locked = used.some(r => this.armed(r.id) || this.arming.has(r.id) || this.disarming.has(r.id));
        const link = row.querySelector<HTMLButtonElement>(".response-link")!;
        link.hidden = !used.length;
        link.textContent = locked ? "Disarm to edit" : `Used by ${used.length} rule${used.length === 1 ? "" : "s"}`;
        link.title = used.map(r => r.name).join(", ");
        row.classList.toggle("response-locked", locked);
        for (const part of row.querySelectorAll<HTMLElement>(".sim-group-body, .sim-channel-sel, .sim-period")) part.inert = locked;
    }

    private syncArming() {
        let changed = false;
        for (const rule of this.rules) {
            // Keep a waiting rule's saved intent while Rust validates it.
            const disarming = this.disarming.has(rule.id);
            if (this.arming.has(rule.id) && !disarming) continue;
            const armed = !disarming && this.armed(rule.id);
            if (!!rule.armed === armed) continue;
            rule.armed = armed || undefined;
            changed = true;
        }
        if (changed) this.ctx.save();
        this.renderIndicators();
    }

    private renderIndicators() {
        const armed = this.rules.filter(r => this.armed(r.id)).length;
        const canDisarm = this.rules.some(r => !this.disarming.has(r.id) && (this.armed(r.id) || this.arming.has(r.id)));
        const stop = button("response-stop");
        stop.hidden = !canDisarm;
        stop.textContent = armed ? `${armed} rule${armed === 1 ? "" : "s"} armed · Disarm all rules` : "Disarm all rules";
        el("disarm-responses").hidden = !canDisarm || el("responses").hidden;
        el("response-editor-disarm").hidden = !canDisarm;
        for (const row of el("sim-entries").querySelectorAll<HTMLElement>("[data-response-entry]")) this.markFrame(row);
    }

    async disarmFrame(id: string) {
        const linked = this.rules.filter(r => r.entry_id === id);
        if (linked.some(r => this.arming.has(r.id) || this.disarming.has(r.id))) throw Error("Wait for the rule update to finish");
        for (const r of linked) if (this.armed(r.id)) await this.disarm(r.id);
    }

    private async disarm(id?: string) {
        const ids = new Set(this.rules.filter(rule => id === undefined ? this.armed(rule.id) || this.arming.has(rule.id) : rule.id === id)
            .map(rule => rule.id));
        for (const key of this.disarming.keys()) ids.delete(key);
        if (!ids.size) return;
        const operation = Symbol();
        const capture = this.ctx.capture();
        const registrations = [...ids].flatMap(key => {
            this.waiting.delete(key);
            this.disarming.set(key, operation);
            const registration = this.arming.get(key);
            return registration ? [{key, registration}] : [];
        });
        this.syncArming();
        this.updateActivity();
        try {
            const args = {id: id ?? null};
            await invoke("disarm_response", args);
            // Cancel active runs immediately and cover registrations still in flight.
            await Promise.all(registrations.map(async ({key, registration}) => {
                await registration.catch(() => {});
                if (this.disarming.get(key) === operation && this.ctx.capture() === capture) {
                    await invoke("disarm_response", {id: key});
                }
            }));
            for (const key of ids) {
                if (this.disarming.get(key) !== operation) continue;
                const snapshot = this.status.get(key);
                if (snapshot) snapshot.armed = false;
            }
        } finally {
            for (const key of ids) {
                if (this.disarming.get(key) === operation) this.disarming.delete(key);
            }
            this.syncArming();
            this.updateActivity();
            await this.poll();
        }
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
            if (changed) this.syncArming();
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
        return validate(r) || (this.rules.some(other => other !== r && other.id === r.id) ? "Duplicate rule ID. Review the project."
            : !frame ? "Response frame missing. Edit the rule to select another frame."
            : !channel ? "Source channel missing" : !channel.enabled ? "Source channel disabled" : frame.error ? frame.error
            : r.format === "fd" && !channel.fd ? "Enable CAN FD on the source channel"
            : this.ctx.capture() !== null && !channel.open ? "Source channel disconnected"
            : this.ctx.capture() === null && !this.waiting.has(r.id) && this.waiting.size >= 32 ? "At most 32 rules can be armed" : "");
    }

    private async arm(r: ResponseRule, resuming = false) {
        if (!resuming && !this.ctx.canArm()) return;
        const frame = this.findFrame(r.entry_id);
        const source = this.ctx.channels().find(c => c.id === r.channel);
        if (!frame || !source || this.reason(r, frame) || this.arming.has(r.id) || this.disarming.has(r.id)) return;
        this.errors.delete(r.id);
        const capture = this.ctx.capture();
        if (capture === null) {
            if (resuming) return;
            this.waiting.set(r.id, {output: frame.output, revision: frame.revision});
            this.expanded.add(r.id);
            this.syncArming();
            this.updateActivity();
            return;
        }
        const {entryId, output, format, brs, target} = frame;
        const { armed: _, ...rule } = r;
        const registration = invoke<void>("arm_response", {cmd:{rule, capture_id:capture, source:source.handle,
            entry_id:entryId, output, format, brs, target}});
        this.arming.set(r.id, registration);
        this.renderIndicators();
        this.updateActivity();
        try {
            await registration;
            if (this.arming.get(r.id) !== registration || this.disarming.has(r.id)) return;
            // Keep Disarm available even if a subsequent status read fails.
            this.status.set(r.id, {id:r.id, armed:true, reason:"", matched:0, accepted:0, failed:0, throttled:0, pending:0});
            if (!resuming) this.expanded.add(r.id);
        } catch (e) {
            if (this.arming.get(r.id) === registration && !this.disarming.has(r.id)) this.errors.set(r.id, String(e));
        }
        finally {
            if (this.arming.get(r.id) === registration) {
                this.arming.delete(r.id);
                this.syncArming();
                this.updateActivity();
                if (!resuming && !this.disarming.has(r.id)) await this.poll();
            }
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
        if (!this.rules.length) {
            list.innerHTML = `<div class="response-empty"><strong>Respond to an incoming CAN frame</strong>
                <p>Choose a request and a frame to send once for each match. New rules stay disarmed until you arm them.</p></div>`;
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
                <div class="response-detail"><div class="response-preview"></div><div class="response-counts"></div></div>`;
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
                    this.refresh();
                } catch (e) { this.ctx.error(String(e)); }
            };
            list.append(row);
            this.preview(row.querySelector(".response-preview")!, r, frame);
        }
        this.updateActivity();
        this.renderIndicators();
    }

    updateActivity() {
        if (el("responses").hidden) return;
        const frames = this.ctx.entries();
        this.rules.forEach((r, index) => {
            const row = el("response-list").children[index];
            if (!row) return;
            const s = this.status.get(r.id), armed = this.armed(r.id), expanded = this.expanded.has(r.id);
            const arming = this.arming.has(r.id), disarming = this.disarming.has(r.id);
            const busy = arming || disarming;
            const btn = (name: string) => row.querySelector<HTMLButtonElement>(".response-" + name)!;
            btn("expand").textContent = (expanded ? "▾ " : "▸ ") + r.name;
            btn("expand").setAttribute("aria-expanded", String(expanded));
            btn("edit").textContent = armed ? "Disarm & edit" : "Edit";
            btn("edit").disabled = btn("remove").disabled = busy;
            const reason = this.reason(r, this.findFrame(r.entry_id, frames));
            const state = row.querySelector<HTMLElement>(".response-state")!;
            const label = disarming ? "Disarming…" : arming ? "Arming…" : armed ? "● Armed" : reason ? "Disabled" : "Disarmed";
            if (state.textContent !== label) state.textContent = label;
            state.classList.toggle("armed", armed);
            btn("toggle").textContent = armed ? "Disarm" : "Arm rule";
            btn("toggle").className = "btn response-toggle " + (armed ? "btn-danger" : "btn-primary");
            btn("toggle").disabled = busy || !armed && (!!reason || !this.ctx.canArm());
            btn("toggle").title = armed ? "Disarm this rule and cancel queued replies"
                : "Enable replies during capture. Canvaz remembers this choice across restarts and in saved projects.";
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
        });
    }

    private preview(host: HTMLElement, r: ResponseRule, frame?: ResponseFrame) {
        const source = this.ctx.channels().find(c => c.id === r.channel)?.name ?? r.channel;
        host.innerHTML = `<div class="response-flow"><div><b>When received</b><strong></strong><span></span></div>
            <div class="response-delay">${r.delay_ms ? `After ${r.delay_ms} ms` : "No delay"} →</div>
            <div><b>Send once</b><strong></strong><code></code></div></div>
            <div class="response-limits">Cooldown ${r.cooldown_ms} ms · Up to ${r.max_rate} replies/s · ${r.max_pending} pending max</div>`;
        const names = host.querySelectorAll("strong");
        names[0].textContent = source;
        names[1].textContent = frame?.label ?? (r.entry_id ? "Missing frame" : "Choose a response frame");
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
        if (el("responses").hidden) this.show(true);
        const channels = this.ctx.channels();
        const channel = channels.find(c => c.selected) ?? channels[0];
        this.edit({ id: crypto.randomUUID(), name: "", channel: channel?.id ?? "", can_id: 0x100, id_mask: 0x7ff,
            is_extended: false, format: "classical", value: [], mask: [], entry_id: entryId ?? "",
            delay_ms: 0, cooldown_ms: 100, max_rate: 10, max_pending: 8 });
    }

    private endEdit() {
        this.editor = undefined;
        this.dialog.close();
        this.dialog.querySelector("form")?.remove();
    }

    restoreEditor() {
        // Moving the Transmit panel between documents takes the dialog out of the top layer.
        if (!this.editor) return;
        this.dialog.close();
        this.dialog.showModal();
    }

    private edit(r: ResponseRule) {
        if (this.editor) return;
        const form = this.dialog.ownerDocument.createElement("form");
        const advanced = r.id_mask !== fullMask(r.is_extended) || r.mask.some(n => n !== 0 && n !== 255);
        el("response-heading").textContent = this.rules.includes(r) ? "Edit response rule" : "New response rule";
        form.innerHTML = `<div class="response-fields">
            <label>Rule name<input class="control" name="name" maxlength="100" placeholder="e.g. Reply with drive status" required autofocus></label>
            <fieldset><legend>When received</legend>
            <div class="response-grid response-trigger">
            <label title="Listen for incoming frames on this channel.">Source channel<select class="control" name="channel" required></select></label>
            <label>CAN ID (hex)<input class="control" name="can_id" value="${hex(r.can_id,3)}" spellcheck="false" required></label>
            <label>Identifier width<select class="control" name="width"><option value="11">11-bit standard</option><option value="29">29-bit extended</option></select></label>
            <label>Frame format<select class="control" name="format"><option value="classical">Classical CAN</option><option value="fd">CAN FD</option></select></label>
            </div>
            <label title="Match from byte 0. Additional bytes are allowed.">Payload prefix (hex)
            <input class="control" name="value" value="${pattern(r)}" placeholder="e.g. 03 22 ?? 90" spellcheck="false" aria-describedby="response-prefix-help"></label>
            <p id="response-prefix-help">Leave blank for any payload. Use <code>??</code> to match any byte.</p>
            <details ${advanced ? "open" : ""}><summary>Advanced matching</summary>
            <div class="response-bytes"></div><div class="response-grid">
            <label title="A set bit must match. Blank matches the exact identifier.">ID mask (hex)<input class="control" name="id_mask" placeholder="Exact ID" value="${r.id_mask === fullMask(r.is_extended) ? "" : hex(r.id_mask)}"></label>
            <label title="Use FF for an exact byte, 00 to ignore it, or a bit mask such as F0.">Payload mask (hex)<input class="control" name="mask" placeholder="One mask per byte" value="${advanced && r.mask.length ? bytes(r.mask) : ""}"></label>
            </div></details></fieldset>
            <fieldset><legend>Send once</legend>
            <div class="response-grid response-choice">
            <label title="Filter the list of response frames.">Find frame<input type="search" class="control" name="filter" placeholder="Name, ID or channel"></label>
            <label>Response frame<select class="control" name="entry" required></select></label>
            </div><p id="response-frame-help" hidden>Create a raw or DBC frame in Frames before adding a response rule.</p></fieldset>
            <fieldset><legend>Timing and limits</legend><div class="response-grid response-timing">
            <label title="Minimum time from reception until the reply can be sent.">Delay (ms)<input class="control" name="delay" type="number" min="0" max="60000" value="${r.delay_ms}" required></label>
            <label title="Ignore further matches during this interval after scheduling a reply.">Cooldown (ms)<input class="control" name="cooldown" type="number" min="0" max="60000" value="${r.cooldown_ms}" required></label>
            <label title="Maximum replies in a rolling second.">Max replies/s<input class="control" name="rate" type="number" min="1" max="1000" value="${r.max_rate}" required></label>
            <label title="Further matches are throttled when the queue is full.">Max pending<input class="control" name="pending" type="number" min="1" max="64" value="${r.max_pending}" required></label>
            </div></fieldset>
            <div class="response-review">
            <div class="response-preview" aria-label="Rule preview" role="group"></div>
            <div role="alert" class="response-reason"></div></div></div>
            <footer>
            <p>This rule stays disarmed until you choose <strong>Arm rule</strong>.</p>
            <div class="dialog-actions">
            <button type="button" class="btn" id="response-cancel">Cancel</button>
            <button type="submit" class="btn btn-primary">Save rule</button></div></footer>`;
        this.dialog.append(form);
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
            const error = validate(rule, true);
            preview.replaceChildren();
            if (!error) this.preview(preview,rule,frame);
            reason.textContent = error || frame?.error || "";
        };
        const options = (key: string, values: [string,string][], selected: string, placeholder: string) => {
            field(key).innerHTML = `<option value="">${placeholder}</option>` + values.map(([id,label]) =>
                `<option value="${escape(id)}">${escape(label)}</option>`).join("");
            field(key).value = values.some(([id]) => id === selected) ? selected : "";
        };
        const refresh = (selected = field("entry").value, channel = field("channel").value) => {
            const query = field("filter").value.trim().toLowerCase();
            const entries = this.ctx.entries();
            const frames = entries.filter(f => f.label.toLowerCase().includes(query));
            options("entry", frames.map(f => [f.entryId, f.label]), selected,
                !entries.length ? "No frames available" : !frames.length ? "No matching frames" : "Choose a frame…");
            options("channel", this.ctx.channels().map(c => [c.id,c.name]), channel, "Choose a channel…");
            el("response-frame-help").hidden = !!entries.length;
            field("filter").disabled = !entries.length;
            field("entry").disabled = !frames.length;
            form.querySelector<HTMLButtonElement>("[type=submit]")!.disabled = !frames.length;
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
        button("response-cancel").onclick = () => this.endEdit();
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
        refresh(r.entry_id, r.channel);
        this.dialog.showModal();
        field("name").focus();
    }
}
