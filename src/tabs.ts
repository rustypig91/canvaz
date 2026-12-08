import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import "./tabs.css";

type Tab = { id: string; button: HTMLButtonElement; panel: HTMLElement };
type Group = { element: HTMLElement; bar: HTMLElement };
type Detached = { popup: Window; group: Group; index: number };
type Edge = "left" | "right" | "top" | "bottom";
type Drop = { group: Group; edge?: Edge; before?: Element };

const detachedDocuments = new Set<Document>();
const tabsById = new Map<string, Tab>();

export function viewElement(id: string): HTMLElement | null {
    const mainElement = document.getElementById(id);
    if (mainElement || detachedDocuments.size === 0) return mainElement;
    for (const doc of detachedDocuments) {
        const element = doc.getElementById(id);
        if (element) return element;
    }
    return null;
}

export function viewElements<T extends Element>(selector: string): T[] {
    return [document, ...detachedDocuments].flatMap(doc => Array.from(doc.querySelectorAll<T>(selector)));
}

export function viewQuery<T extends Element>(selector: string): T | null {
    const mainElement = document.querySelector<T>(selector);
    if (mainElement || detachedDocuments.size === 0) return mainElement;
    for (const doc of detachedDocuments) {
        const element = doc.querySelector<T>(selector);
        if (element) return element;
    }
    return null;
}

export function viewDocument(tab: string): Document {
    return tabsById.get(tab)?.panel.ownerDocument ?? document;
}

export function setupTabs(onChange: () => void, onMove: (id: string, previousDocument: Document) => void,
    onDetachError: (message: string) => void) {
    const workspace = document.getElementById("content")!;
    const initialBar = document.getElementById("tab-bar")!;
    const createGroup = (bar = document.createElement("nav")): Group => {
        bar.classList.add("workspace-tabs");
        bar.setAttribute("role", "tablist");
        bar.setAttribute("aria-label", "Views");
        const element = document.createElement("section");
        element.className = "tab-group";
        element.append(bar);
        const empty = document.createElement("div");
        empty.className = "tabs-empty";
        empty.textContent = "All tabs are detached.";
        element.append(empty);
        return { element, bar };
    };
    const home = createGroup(initialBar);
    workspace.prepend(home.element);
    const groups = new Map([[home.element, home]]);
    const detached = new Map<string, Detached>();
    const opening = new Map<string, Window>();
    let activeTab = "trace";

    for (const button of initialBar.querySelectorAll<HTMLButtonElement>(".tab-btn")) {
        const id = button.dataset.tab!;
        const panel = document.getElementById(`tab-${id}`)!;
        home.element.append(panel);
        tabsById.set(id, { id, button, panel });
    }

    const groupFor = (tab: Tab) => groups.get(tab.button.closest<HTMLElement>(".tab-group")!);
    const groupButtons = (group: Group) => Array.from(group.bar.querySelectorAll<HTMLButtonElement>(".tab-btn"));

    function select(group: Group, selected?: Tab) {
        for (const button of groupButtons(group)) {
            const active = selected?.button === button;
            button.classList.toggle("active", active);
            button.setAttribute("aria-selected", String(active));
            button.tabIndex = active ? 0 : -1;
            tabsById.get(button.dataset.tab!)!.panel.classList.toggle("active", active);
        }
    }

    function activate(tab: Tab) {
        activeTab = tab.id;
        const group = groupFor(tab);
        if (group) select(group, tab);
        else detached.get(tab.id)?.popup.focus();
        onChange();
    }

    function removeFromGroup(group: Group, tab: Tab) {
        const buttons = groupButtons(group);
        const index = buttons.indexOf(tab.button);
        const replacement = buttons[index + 1] ?? buttons[index - 1];
        if (tab.button.classList.contains("active")) select(group, replacement && tabsById.get(replacement.dataset.tab!));
        tab.button.remove();
        if (group.bar.childElementCount === 0 && groups.size > 1) {
            const split = group.element.parentElement!;
            const sibling = group.element.previousElementSibling ?? group.element.nextElementSibling!;
            split.replaceWith(sibling);
            groups.delete(group.element);
        }
        return index;
    }

    function dock(tab: Tab, drop: Drop) {
        const source = groupFor(tab)!;
        if (drop.group === source && !drop.edge) {
            if (drop.before !== tab.button) source.bar.insertBefore(tab.button, drop.before ?? null);
            activate(tab);
            return;
        }
        if (drop.group === source && groupButtons(source).length === 1) return;

        let destination = drop.group;
        if (drop.edge) {
            const split = document.createElement("div");
            split.className = `tab-split tab-split-${drop.edge === "left" || drop.edge === "right" ? "horizontal" : "vertical"}`;
            destination = createGroup();
            groups.set(destination.element, destination);
            drop.group.element.replaceWith(split);
            if (drop.edge === "left" || drop.edge === "top") split.append(destination.element, drop.group.element);
            else split.append(drop.group.element, destination.element);
        }
        removeFromGroup(source, tab);
        destination.bar.insertBefore(tab.button, drop.before ?? null);
        destination.element.append(tab.panel);
        activate(tab);
    }

    function placeInWindow(tab: Tab, popup: Window, group: Group) {
        const child = popup.document;
        const previousDocument = tab.panel.ownerDocument;
        child.title = `${tab.button.textContent!.trim()} — Canvaz`;
        child.documentElement.lang = document.documentElement.lang;
        child.documentElement.dataset.theme = document.documentElement.dataset.theme;
        child.head.append(...Array.from(document.querySelectorAll<HTMLLinkElement | HTMLStyleElement>('link[rel="stylesheet"], style'), style => {
            const copy = style.cloneNode(true) as HTMLLinkElement | HTMLStyleElement;
            if (copy instanceof HTMLLinkElement) copy.href = (style as HTMLLinkElement).href;
            return copy;
        }));
        const dockButton = document.createElement("button");
        dockButton.type = "button";
        dockButton.className = "btn dock-tab";
        dockButton.textContent = "Dock tab";
        dockButton.addEventListener("click", () => void closeWindow(tab.id, popup));
        const bar = document.createElement("div");
        bar.className = "workspace-tabs detached-tab-bar";
        const tablist = document.createElement("nav");
        tablist.setAttribute("role", "tablist");
        tablist.setAttribute("aria-label", "Views");
        const index = removeFromGroup(group, tab);
        tab.button.classList.add("active");
        tab.button.setAttribute("aria-selected", "true");
        tab.button.tabIndex = 0;
        tablist.append(tab.button);
        bar.append(tablist, dockButton);
        tab.panel.classList.add("active");
        child.body.classList.add("detached-tab-window");
        child.body.append(bar, tab.panel);
        detachedDocuments.add(child);
        detached.set(tab.id, { popup, group, index });
        popup.addEventListener("pagehide", () => restore(tab.id), { once: true });
        onMove(tab.id, previousDocument);
        activate(tab);
    }

    function restore(id: string) {
        const entry = detached.get(id);
        const tab = tabsById.get(id);
        if (!entry || !tab) return;
        detached.delete(id);
        const previousDocument = tab.panel.ownerDocument;
        detachedDocuments.delete(previousDocument);
        const group = groups.has(entry.group.element) ? entry.group : groups.values().next().value!;
        group.bar.insertBefore(tab.button, group.bar.children[entry.index] ?? null);
        group.element.append(tab.panel);
        onMove(id, previousDocument);
        activate(tab);
    }

    async function closeWindow(id: string, popup: Window) {
        try {
            // WebKit's window.close() can remove the webview and leave its native
            // window open. Close through Tauri when the host still exists.
            const window = await WebviewWindow.getByLabel(`detached-tab-${id}`);
            if (window) await window.destroy();
            else popup.close();
            restore(id);
        } catch (error) {
            onDetachError(`Could not close the ${tabsById.get(id)!.button.textContent!.trim()} window. ${error}`);
        }
    }

    function detach(tab: Tab) {
        const group = groupFor(tab);
        if (!group || detached.has(tab.id) || opening.has(tab.id)) return;
        const hash = `#canvaz-tab-${tab.id}`;
        const popup = window.open(`about:blank${hash}`, "_blank", "popup,width=900,height=620");
        if (!popup) {
            onDetachError(`Could not open the ${tab.button.textContent!.trim()} window.`);
            return;
        }
        opening.set(tab.id, popup);
        const deadline = performance.now() + 3000;
        const wait = window.setInterval(() => {
            if (opening.get(tab.id) !== popup) {
                window.clearInterval(wait);
                return;
            }
            let ready = false;
            try {
                ready = !popup.closed && popup.location.hash === hash && Boolean(popup.document.body);
            } catch {
                // The native webview can exist briefly before its blank document
                // inherits the opener's origin.
            }
            if (ready) {
                window.clearInterval(wait);
                opening.delete(tab.id);
                placeInWindow(tab, popup, groupFor(tab) ?? group);
            } else if (popup.closed || performance.now() >= deadline) {
                window.clearInterval(wait);
                opening.delete(tab.id);
                if (!popup.closed) void closeWindow(tab.id, popup);
                onDetachError(`The ${tab.button.textContent!.trim()} window did not finish opening.`);
            }
        }, 20);
    }

    const marker = document.createElement("div");
    marker.className = "tab-drop-marker";
    marker.hidden = true;
    document.body.append(marker);
    function findDrop(event: PointerEvent, tab: Tab): Drop | undefined {
        const element = document.elementFromPoint(event.clientX, event.clientY);
        const group = groups.get(element?.closest<HTMLElement>(".tab-group")!);
        if (!group) return;
        if (group.bar.contains(element)) {
            const target = element?.closest<HTMLButtonElement>(".tab-btn");
            const rect = target?.getBoundingClientRect();
            const before = target && rect && event.clientX > rect.left + rect.width / 2 ? target.nextElementSibling : target;
            return { group, before: before ?? undefined };
        }
        if (group === groupFor(tab) && groupButtons(group).length === 1) return;
        const rect = group.element.getBoundingClientRect();
        const x = (event.clientX - rect.left) / rect.width;
        const y = (event.clientY - rect.top) / rect.height;
        if (x < 0.22) return { group, edge: "left" };
        if (x > 0.78) return { group, edge: "right" };
        if (y < 0.25) return { group, edge: "top" };
        if (y > 0.75) return { group, edge: "bottom" };
        return group === groupFor(tab) ? undefined : { group };
    }

    function preview(drop: Drop | undefined) {
        marker.hidden = !drop;
        if (!drop) return;
        const { group, edge, before } = drop;
        const rect = (edge ? group.element : before ?? group.bar.lastElementChild ?? group.bar).getBoundingClientRect();
        const start = before || !group.bar.lastElementChild ? rect.left : rect.right - 3;
        marker.style.left = `${edge === "right" ? rect.left + rect.width / 2 : edge ? rect.left : start}px`;
        marker.style.top = `${edge === "bottom" ? rect.top + rect.height / 2 : rect.top}px`;
        marker.style.width = `${edge === "left" || edge === "right" ? rect.width / 2 : edge ? rect.width : 3}px`;
        marker.style.height = `${edge === "top" || edge === "bottom" ? rect.height / 2 : rect.height}px`;
        marker.classList.toggle("split-preview", Boolean(edge));
    }

    for (const tab of tabsById.values()) {
        const { button } = tab;
        let start: { id: number; x: number; y: number } | undefined;
        let suppressClick = false;
        const moved = (event: PointerEvent) => start && Math.hypot(event.clientX - start.x, event.clientY - start.y) >= 6;
        button.addEventListener("click", event => {
            if (!suppressClick || event.detail === 0) activate(tab);
        });
        button.addEventListener("keydown", event => {
            const group = groupFor(tab);
            if (!group) return;
            const buttons = groupButtons(group);
            const index = buttons.indexOf(button);
            const next = event.key === "Home" ? buttons[0] : event.key === "End" ? buttons[buttons.length - 1]
                : event.key === "ArrowRight" ? buttons[(index + 1) % buttons.length]
                : event.key === "ArrowLeft" ? buttons[(index + buttons.length - 1) % buttons.length] : undefined;
            if (!next) return;
            event.preventDefault();
            next.click();
            next.focus();
        });
        button.addEventListener("pointerdown", event => {
            if (event.button !== 0 || !event.isPrimary || !groupFor(tab)) return;
            start = { id: event.pointerId, x: event.clientX, y: event.clientY };
            button.setPointerCapture(event.pointerId);
        });
        button.addEventListener("pointermove", event => {
            if (event.pointerId !== start?.id) return;
            const dragged = moved(event);
            if (dragged) button.classList.add("tab-dragging");
            preview(dragged ? findDrop(event, tab) : undefined);
        });
        button.addEventListener("pointerup", event => {
            if (event.pointerId !== start?.id) return;
            const dragged = moved(event);
            start = undefined;
            button.classList.remove("tab-dragging");
            preview(undefined);
            if (!dragged) return;
            suppressClick = true;
            window.setTimeout(() => { suppressClick = false; }, 0);
            const { clientX: x, clientY: y } = event;
            if (x < 0 || x >= window.innerWidth || y < 0 || y >= window.innerHeight) detach(tab);
            else {
                const drop = findDrop(event, tab);
                if (drop) dock(tab, drop);
            }
        });
        button.addEventListener("lostpointercapture", () => {
            start = undefined;
            button.classList.remove("tab-dragging");
            preview(undefined);
        });
    }

    return {
        restore,
        async closeAll() {
            const pending = Array.from(opening);
            opening.clear();
            await Promise.all([
                ...pending.map(([id, popup]) => closeWindow(id, popup)),
                ...Array.from(detached, ([id, { popup }]) => closeWindow(id, popup)),
            ]);
        },
        get activeTab() { return activeTab; },
    };
}

export function applyDetachedTheme(theme: string) {
    for (const doc of detachedDocuments) doc.documentElement.dataset.theme = theme;
}
