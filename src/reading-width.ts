// Keep the reservation on the header or footer field, independent of the
// current rows. Reading inline style avoids measuring layout on every sample.
// Omit the reading to reset the reservation for a new capture.
export function reserveReadingWidth(target: HTMLElement, minimum: number, text?: string) {
    if (text !== undefined && text.length <= Number.parseInt(target.style.minWidth, 10)) return;
    const digits = text && text.length > minimum ? text.length + 2 : minimum;
    target.style.minWidth = `${digits}ch`;
}
