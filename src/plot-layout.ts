// Flex weights keep manual proportions when the window changes size. The
// stylesheet still enforces the minimum chart height and allows scrolling.
export function setupPlotDivider(pane: HTMLElement) {
    const panes = () => Array.from(pane.parentElement!.querySelectorAll<HTMLElement>(".plot-pane"));
    const siblings = panes().filter(other => other !== pane);
    if (siblings.length) {
        const total = siblings.reduce((sum, other) => sum + Number(other.style.flexGrow || 1), 0);
        pane.style.flexGrow = String(total / siblings.length);
    }

    const divider = pane.querySelector<HTMLElement>(".plot-divider")!;
    function describePosition() {
        const above = pane.previousElementSibling;
        if (!above) return;
        const total = above.clientHeight + pane.clientHeight;
        if (total) divider.setAttribute("aria-valuenow", String(Math.round(100 * above.clientHeight / total)));
    }

    function reset() {
        for (const other of panes()) other.style.removeProperty("flex-grow");
        describePosition();
    }

    function spareHeight(element: HTMLElement) {
        const wrap = element.querySelector<HTMLElement>(".pane-canvas-wrap")!;
        const minimum = parseFloat(element.ownerDocument.defaultView!.getComputedStyle(wrap).minHeight);
        return Math.max(0, wrap.getBoundingClientRect().height - minimum);
    }

    function beginResize() {
        const above = pane.previousElementSibling as HTMLElement;
        const heights = panes().map(element => ({ element, height: element.getBoundingClientRect().height }));
        const min = -spareHeight(above);
        const max = spareHeight(pane);
        return (delta: number) => {
            const shift = Math.max(min, Math.min(max, delta));
            // Start from actual sizes, including any panes constrained by wrapped headers.
            for (const { element, height } of heights) {
                element.style.flexGrow = String(height + (element === above ? shift : element === pane ? -shift : 0));
            }
            describePosition();
        };
    }

    let drag: { id: number; y: number; resize: (delta: number) => void } | undefined;
    divider.addEventListener("pointerdown", event => {
        if (event.button !== 0 || !event.isPrimary) return;
        event.preventDefault();
        divider.focus({ preventScroll: true });
        drag = { id: event.pointerId, y: event.clientY, resize: beginResize() };
        divider.setPointerCapture(event.pointerId);
    });
    divider.addEventListener("pointermove", event => {
        if (drag?.id === event.pointerId) drag.resize(event.clientY - drag.y);
    });
    divider.addEventListener("lostpointercapture", () => { drag = undefined; });
    divider.addEventListener("dblclick", reset);
    divider.addEventListener("focus", describePosition);
    divider.addEventListener("keydown", event => {
        if (event.key === "Enter") reset();
        else if (event.key === "ArrowUp" || event.key === "ArrowDown") beginResize()(event.key === "ArrowUp" ? -16 : 16);
        else return;
        event.preventDefault();
    });
}
