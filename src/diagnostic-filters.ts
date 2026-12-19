import { viewElement } from "./tabs";

// Bind listeners to the current document each time, including in detached Diagnostics tabs.
export function bindMenu(trigger: HTMLButtonElement, menu: HTMLElement, prepare?: () => void) {
    trigger.addEventListener("click", () => {
        if (!menu.hidden) return;
        const doc = trigger.ownerDocument;
        const win = doc.defaultView!;
        const events = new AbortController();
        const signal = events.signal;
        function close(restoreFocus: boolean) {
            events.abort();
            menu.hidden = true;
            trigger.setAttribute("aria-expanded", "false");
            if (restoreFocus) trigger.focus();
        }
        function outside(event: Event) {
            const target = event.target as Node;
            if (!menu.contains(target) && !trigger.contains(target)) close(false);
        }
        prepare?.();
        menu.hidden = false;
        trigger.setAttribute("aria-expanded", "true");
        const rect = trigger.getBoundingClientRect();
        menu.style.left = Math.max(0, Math.min(rect.left, win.innerWidth - menu.offsetWidth)) + "px";
        const top = rect.bottom + menu.offsetHeight > win.innerHeight ? rect.top - menu.offsetHeight : rect.bottom;
        menu.style.top = Math.max(0, top) + "px";
        menu.querySelector<HTMLElement>("button:enabled, label:not([hidden]) select")?.focus();
        doc.addEventListener("pointerdown", outside, { signal, capture: true });
        doc.addEventListener("focusin", outside, { signal });
        doc.addEventListener("keydown", event => {
            if (event.key === "Escape") { event.preventDefault(); close(true); }
        }, { signal });
        win.addEventListener("resize", () => close(false), { signal });
        win.addEventListener("pagehide", () => close(false), { signal });
        doc.addEventListener("scroll", event => {
            if ((event.target as Node).contains(trigger)) close(false);
        }, { signal, capture: true });
        trigger.addEventListener("click", () => close(true), { signal });
        menu.addEventListener("click", event => {
            if ((event.target as HTMLElement).closest("button")) close(true);
        }, { signal, capture: true });
        menu.addEventListener("change", () => close(true), { signal });
    });
}

export function setupColumnFilters(prefix: "uds" | "j1939", table: HTMLTableElement, render: () => void) {
    const filterMenu = viewElement(`${prefix}-filter-menu`)!;
    const filters = Array.from(table.querySelectorAll<HTMLElement>("th[data-filter]"), header => {
        const name = header.dataset.filter!;
        const label = header.textContent!;
        const select = viewElement(`${prefix}-filter-${name}`) as HTMLSelectElement;
        const trigger = document.createElement("button");
        trigger.type = "button";
        trigger.className = "trace-filter-button";
        trigger.title = `Filter by ${name === "ecu" ? "ECU" : name}`;
        trigger.setAttribute("aria-label", trigger.title);
        trigger.setAttribute("aria-expanded", "false");
        trigger.setAttribute("aria-controls", filterMenu.id);
        trigger.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 3h12L9 9v4l-2-1V9z"/></svg>';
        header.append(trigger);
        bindMenu(trigger, filterMenu, () => {
            filterMenu.querySelectorAll("label").forEach(field => { field.hidden = !field.contains(select); });
        });
        select.addEventListener("change", render);
        const chip = document.createElement("button");
        chip.type = "button";
        chip.addEventListener("click", () => {
            select.value = "";
            render();
            trigger.focus();
        });
        chip.className = "btn btn-sm active";
        viewElement(`${prefix}-active-filters`)!.append(chip);
        return { name, label, header, select, chip };
    });

    function renderFilters() {
        for (const { header, select, chip, label } of filters) {
            header.classList.toggle("th-filtered", !!select.value);
            chip.hidden = !select.value;
            const text = `${label} · ${select.selectedOptions[0]?.textContent} ×`;
            if (!chip.hidden && chip.textContent !== text) {
                chip.textContent = text;
                chip.title = `Remove ${label.toLowerCase()} filter`;
            }
        }
    }

    return { filters, renderFilters };
}
