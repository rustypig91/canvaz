import type { DbcSignal } from "./main";

// The parser includes every ancestor, in parent-first order. A generated
// switch can change on each transmission, so keep its possible branches editable.
export interface MuxCondition {
    switch: number;
    ranges: [number, number][];
}

export function muxActive(signal: DbcSignal, raw: (index: number) => number | undefined) {
    return signal.mux?.every(gate => {
        const value = raw(gate.switch);
        return value === undefined || gate.ranges.some(([lo, hi]) => lo <= value && value <= hi);
    }) ?? true;
}

export function muxDescription(signal: DbcSignal, signals: DbcSignal[]) {
    return signal.mux?.map(gate => {
        const ranges = gate.ranges.map(([lo, hi]) => lo === hi ? String(lo) : lo + "–" + hi);
        return signals[gate.switch].name + " = " + ranges.join(", ");
    }).join(" and ") ?? "";
}
