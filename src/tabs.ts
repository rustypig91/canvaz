import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import "./tabs.css";

type Tab = { id: string; button: HTMLButtonElement; item: HTMLElement; panel: HTMLElement };
type Group = { element: HTMLElement; bar: HTMLElement; previous?: HTMLButtonElement };
type Detached = { popup: Window; slot: Comment };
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

export function viewTabButton(id: string): HTMLButtonElement {
    return tabsById.get(id)!.button;
}

export function setupTabs(onChange: () => void, onMove: (id: string, previousDocument: Document) => void,
    onDetachError: (message: string) => void,
    showDetachMenu: (button: HTMLButtonElement, x: number, y: number, action: () => void) => void) {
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
    const defaultTab = initialBar.querySelector<HTMLButtonElement>(".tab-btn.active")!.dataset.tab!;
    let activeTab = defaultTab;
    let resetting = false;

    for (const button of initialBar.querySelectorAll<HTMLButtonElement>(".tab-btn")) {
        const id = button.dataset.tab!;
        const panel = document.getElementById(`tab-${id}`)!;
        home.element.append(panel);
        tabsById.set(id, { id, button, item: button, panel });
    }

    const groupFor = (tab: Tab) => groups.get(tab.button.closest<HTMLElement>(".tab-group")!);
    const groupButtons = (group: Group) => Array.from(group.bar.querySelectorAll<HTMLButtonElement>(".tab-btn"));

    function select(group: Group, selected?: Tab) {
        for (const button of groupButtons(group)) {
            const active = selected?.button === button;
            if (!active && button.classList.contains("active")) group.previous = button;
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

    function splitGroup(group: Group, destination: Group, edge: Edge) {
        const horizontal = edge === "left" || edge === "right";
        const split = document.createElement("div");
        split.className = `tab-split tab-split-${horizontal ? "horizontal" : "vertical"}`;
        const divider = document.createElement("div");
        divider.className = "tab-divider";
        divider.tabIndex = 0;
        divider.setAttribute("role", "separator");
        divider.setAttribute("aria-label", "Resize tab groups");
        divider.setAttribute("aria-orientation", horizontal ? "vertical" : "horizontal");
        divider.setAttribute("aria-valuemin", "15");
        divider.setAttribute("aria-valuemax", "85");
        let percent = 50;
        divider.setAttribute("aria-valuenow", String(percent));

        function resize(value: number) {
            percent = Math.max(15, Math.min(85, Math.round(value)));
            split.style.setProperty("--tab-split-first", `${percent}fr`);
            split.style.setProperty("--tab-split-second", `${100 - percent}fr`);
            divider.setAttribute("aria-valuenow", String(percent));
        }

        const coordinate = (event: PointerEvent) => horizontal ? event.clientX : event.clientY;
        let drag: { pointerId: number; coordinate: number; percent: number; available: number } | undefined;
        divider.addEventListener("pointerdown", event => {
            if (event.button !== 0 || !event.isPrimary) return;
            const available = horizontal ? split.clientWidth - divider.offsetWidth : split.clientHeight - divider.offsetHeight;
            if (available <= 0) return;
            event.preventDefault(); // Keep the resize drag from starting a text selection.
            divider.focus({ preventScroll: true });
            drag = { pointerId: event.pointerId, coordinate: coordinate(event), percent, available };
            divider.setPointerCapture(event.pointerId);
        });
        divider.addEventListener("pointermove", event => {
            if (!drag || drag.pointerId !== event.pointerId) return;
            resize(drag.percent + 100 * (coordinate(event) - drag.coordinate) / drag.available);
        });
        divider.addEventListener("lostpointercapture", () => { drag = undefined; });
        divider.addEventListener("keydown", event => {
            const decrease = horizontal ? "ArrowLeft" : "ArrowUp";
            const increase = horizontal ? "ArrowRight" : "ArrowDown";
            const value = event.key === decrease ? percent - 5 : event.key === increase ? percent + 5
                : event.key === "Home" ? 15 : event.key === "End" ? 85 : undefined;
            if (value === undefined) return;
            event.preventDefault();
            resize(value);
        });

        group.element.replaceWith(split);
        if (edge === "left" || edge === "top") split.append(destination.element, divider, group.element);
        else split.append(group.element, divider, destination.element);
    }

    function removeFromGroup(group: Group, tab: Tab) {
        const buttons = groupButtons(group);
        const index = buttons.indexOf(tab.button);
        // Moving or closing a temporary tab should reveal the view it replaced.
        const previous = tab.item !== tab.button && group.previous && buttons.includes(group.previous)
            && group.previous !== tab.button ? group.previous : undefined;
        const replacement = previous ?? buttons[index + 1] ?? buttons[index - 1];
        if (tab.button.classList.contains("active")) select(group, replacement && tabsById.get(replacement.dataset.tab!));
        tab.item.remove();
        if (group.bar.childElementCount === 0 && groups.size > 1) {
            const split = group.element.parentElement!;
            const groupIsFirst = split.firstElementChild === group.element;
            const sibling = groupIsFirst ? split.lastElementChild! : split.firstElementChild!;
            // Keep detached tabs in layout order when their group collapses.
            const bars = sibling.querySelectorAll<HTMLElement>(".workspace-tabs");
            const slots = Array.from(group.bar.childNodes);
            if (groupIsFirst) bars[0].prepend(...slots);
            else bars[bars.length - 1].append(...slots);
            split.replaceWith(sibling);
            groups.delete(group.element);
        }
    }

    function dock(tab: Tab, drop: Drop) {
        const source = groupFor(tab)!;
        if (drop.group === source && !drop.edge) {
            const before = drop.before ?? null;
            if (before !== tab.item && before !== tab.item.nextElementSibling) source.bar.insertBefore(tab.item, before);
            activate(tab);
            return;
        }
        if (drop.group === source && groupButtons(source).length === 1) return;

        let destination = drop.group;
        if (drop.edge) {
            destination = createGroup();
            groups.set(destination.element, destination);
            splitGroup(drop.group, destination, drop.edge);
        }
        removeFromGroup(source, tab);
        destination.bar.insertBefore(tab.item, drop.before ?? null);
        destination.element.append(tab.panel);
        activate(tab);
    }

    function placeInWindow(tab: Tab, popup: Window, group: Group) {
        const child = popup.document;
        const previousDocument = tab.panel.ownerDocument;
        const title = tab.button.textContent!.trim();
        child.title = `${title} — Canvaz`;
        child.documentElement.lang = document.documentElement.lang;
        child.documentElement.dataset.theme = document.documentElement.dataset.theme;
        child.head.append(...Array.from(document.querySelectorAll<HTMLLinkElement | HTMLStyleElement>('link[rel="stylesheet"], style'), style => {
            const copy = style.cloneNode(true) as HTMLLinkElement | HTMLStyleElement;
            if (copy instanceof HTMLLinkElement) copy.href = (style as HTMLLinkElement).href;
            return copy;
        }));
        // Keep the tab's place among the buttons and other detached tabs.
        const slot = document.createComment(`Detached ${tab.id} tab`);
        tab.item.before(slot);
        removeFromGroup(group, tab);
        tab.panel.classList.add("active");
        tab.panel.setAttribute("role", "main");
        tab.panel.setAttribute("aria-label", title);
        tab.panel.removeAttribute("aria-labelledby");
        tab.panel.tabIndex = -1;
        child.body.classList.add("detached-tab-window");
        child.body.append(tab.panel);
        detachedDocuments.add(child);
        detached.set(tab.id, { popup, slot });
        popup.addEventListener("pagehide", () => restore(tab.id), { once: true });
        onMove(tab.id, previousDocument);
        activate(tab);
        tab.panel.focus({ preventScroll: true });
    }

    function restore(id: string, closing = false) {
        const entry = detached.get(id);
        const tab = tabsById.get(id);
        if (!entry || !tab) return;
        detached.delete(id);
        const previousDocument = tab.panel.ownerDocument;
        detachedDocuments.delete(previousDocument);
        tab.panel.setAttribute("role", "tabpanel");
        tab.panel.setAttribute("aria-labelledby", tab.button.id);
        tab.panel.removeAttribute("aria-label");
        tab.panel.removeAttribute("tabindex");
        entry.slot.replaceWith(tab.item);
        groupFor(tab)!.element.append(tab.panel);
        onMove(id, previousDocument);
        if (closing) return;
        activate(tab);
        if (!resetting && document.activeElement === document.body) {
            tab.button.focus({ preventScroll: true });
        }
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
        if (resetting || !group || detached.has(tab.id) || opening.has(tab.id)) return;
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
    const dragPreview = document.createElement("div");
    dragPreview.className = "tab-drag-preview";
    dragPreview.hidden = true;
    dragPreview.setAttribute("aria-hidden", "true");
    const dragName = document.createElement("strong");
    const dragHint = document.createElement("span");
    dragPreview.append(dragName, dragHint);
    document.body.append(marker, dragPreview);

    function outsideWindow({ clientX: x, clientY: y }: PointerEvent) {
        return x < 0 || x >= window.innerWidth || y < 0 || y >= window.innerHeight;
    }

    function updateDragPreview(tab: Tab, event: PointerEvent) {
        const outside = outsideWindow(event);
        preview(outside ? undefined : findDrop(event, tab));
        const name = tab.button.textContent!.trim();
        const hint = outside ? "Release to detach" : "Drag outside the window to detach";
        if (dragName.textContent !== name) dragName.textContent = name;
        if (dragHint.textContent !== hint) dragHint.textContent = hint;
        dragPreview.hidden = false;
        dragPreview.classList.toggle("tab-drag-preview-outside", outside);
        // Keep the preview visible even when pointer capture reports coordinates
        // past the edge of the webview.
        const { width, height } = dragPreview.getBoundingClientRect();
        dragPreview.style.left = `${Math.max(8, Math.min(event.clientX + 16, window.innerWidth - width - 8))}px`;
        dragPreview.style.top = `${Math.max(8, Math.min(event.clientY + 16, window.innerHeight - height - 8))}px`;
    }

    function hideDragPreview() {
        dragPreview.hidden = true;
        preview(undefined);
    }

    function findDrop(event: PointerEvent, tab: Tab): Drop | undefined {
        const element = document.elementFromPoint(event.clientX, event.clientY);
        const group = groups.get(element?.closest<HTMLElement>(".tab-group")!);
        if (!group) return;
        if (group.bar.contains(element)) {
            const target = element?.closest<HTMLElement>(".workspace-tabs > .tab-btn, .tab-item");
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

    function bindTab(tab: Tab) {
        const { button, panel } = tab;
        // Several panels can be visible at once. Sidebar actions follow the
        // panel the user last worked in, even if they did not click its tab.
        const rememberPanel = () => { activeTab = tab.id; };
        panel.addEventListener("pointerdown", rememberPanel, true);
        panel.addEventListener("focusin", rememberPanel);
        button.title = "Drag to move. Drag outside the window to detach.";
        button.setAttribute("aria-haspopup", "menu");
        let start: { id: number; x: number; y: number } | undefined;
        let suppressClick = false;
        const moved = (event: PointerEvent) => start && Math.hypot(event.clientX - start.x, event.clientY - start.y) >= 6;
        button.addEventListener("click", event => {
            if (!suppressClick || event.detail === 0) activate(tab);
        });
        button.addEventListener("contextmenu", event => {
            if (!groupFor(tab)) return;
            event.preventDefault();
            showDetachMenu(button, event.clientX, event.clientY, () => detach(tab));
        });
        button.addEventListener("keydown", event => {
            const group = groupFor(tab);
            if (!group) return;
            if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
                event.preventDefault();
                const { left, bottom } = button.getBoundingClientRect();
                showDetachMenu(button, left, bottom, () => detach(tab));
                return;
            }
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
            if (moved(event)) {
                button.classList.add("tab-dragging");
                updateDragPreview(tab, event);
            } else hideDragPreview();
        });
        button.addEventListener("pointerup", event => {
            if (event.pointerId !== start?.id) return;
            const dragged = moved(event);
            start = undefined;
            button.classList.remove("tab-dragging");
            hideDragPreview();
            if (!dragged) return;
            suppressClick = true;
            window.setTimeout(() => { suppressClick = false; }, 0);
            if (outsideWindow(event)) detach(tab);
            else {
                const drop = findDrop(event, tab);
                if (drop) dock(tab, drop);
            }
        });
        button.addEventListener("lostpointercapture", () => {
            start = undefined;
            button.classList.remove("tab-dragging");
            hideDragPreview();
        });
    }

    for (const tab of tabsById.values()) bindTab(tab);

    // Optional views keep their panel and listeners between uses, but have no
    // place in the workspace until explicitly opened.
    function registerClosable(id: string, title: string, panel: HTMLElement, onClose: (restoreFocus: boolean) => void) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "tab-btn";
        button.id = "view-" + id;
        button.dataset.tab = id;
        button.textContent = title;
        button.setAttribute("role", "tab");
        button.setAttribute("aria-controls", panel.id);
        panel.setAttribute("role", "tabpanel");
        panel.setAttribute("aria-labelledby", button.id);
        panel.remove();
        const dismiss = document.createElement("button");
        dismiss.type = "button";
        dismiss.className = "tab-close";
        dismiss.title = "Close " + title;
        dismiss.setAttribute("aria-label", dismiss.title);
        dismiss.textContent = "×";
        const item = document.createElement("span");
        item.className = "tab-item";
        item.append(button, dismiss);
        const tab = { id, button, item, panel };
        tabsById.set(id, tab);
        bindTab(tab);

        function open() {
            if (!groupFor(tab) && !detached.has(id)) {
                const group = groupFor(tabsById.get(activeTab)!) ?? groups.values().next().value!;
                group.bar.append(item);
                group.element.append(panel);
            }
            activate(tab);
        }

        function close(restoreFocus = true) {
            const detachedTab = detached.get(id);
            const selected = detachedTab !== undefined || button.classList.contains("active");
            const popup = opening.get(id) ?? detachedTab?.popup;
            if (popup) {
                opening.delete(id);
                restore(id, true);
                void closeWindow(id, popup);
            }
            const group = groupFor(tab);
            if (!group) return;
            removeFromGroup(group, tab);
            panel.remove();
            panel.classList.remove("active");
            button.classList.remove("active");
            const next = group.bar.querySelector<HTMLButtonElement>(".tab-btn.active")
                ?? workspace.querySelector<HTMLButtonElement>(".tab-btn.active");
            if (activeTab === id) activeTab = next?.dataset.tab ?? defaultTab;
            onChange();
            if (restoreFocus) next?.focus({ preventScroll: true });
            onClose(restoreFocus && selected);
        }
        dismiss.onclick = () => close();
        button.addEventListener("keydown", event => {
            if (event.key === "Delete") {
                event.preventDefault();
                close();
            }
        });
        return { open, close };
    }

    async function closeAll() {
        const pending = Array.from(opening);
        opening.clear();
        await Promise.all([
            ...pending.map(([id, popup]) => closeWindow(id, popup)),
            ...Array.from(detached, ([id, { popup }]) => closeWindow(id, popup)),
        ]);
    }

    async function setDetachedZoom(factor: number, tabId?: string) {
        await Promise.all(Array.from(detached, async ([id, entry]) => {
            if (tabId !== undefined && tabId !== id) return;
            try {
                const window = await WebviewWindow.getByLabel(`detached-tab-${id}`);
                if (detached.get(id) === entry) await window?.setZoom(factor);
            } catch (error) {
                if (detached.get(id) === entry) {
                    onDetachError(`Could not change interface zoom for the ${tabsById.get(id)!.button.textContent!.trim()} window. ${error}`);
                }
            }
        }));
    }

    async function resetLayout() {
        if (resetting) return;
        resetting = true;
        try {
            await closeAll();
            if (detached.size) return;
            // Move the existing views in their startup order to preserve their state.
            for (const tab of tabsById.values()) {
                if (!groupFor(tab)) continue;
                home.bar.append(tab.item);
                home.element.append(tab.panel);
            }
            workspace.replaceChildren(home.element);
            groups.clear();
            groups.set(home.element, home);
            activate(tabsById.get(defaultTab)!);
        } finally {
            resetting = false;
        }
    }

    return {
        registerClosable,
        restore,
        closeAll,
        setDetachedZoom,
        resetLayout,
        get activeTab() { return activeTab; },
    };
}

export function applyDetachedTheme(theme: string) {
    for (const doc of detachedDocuments) doc.documentElement.dataset.theme = theme;
}
