export const maxPayload = 65_536;

export function parseHex(input: string, maximum: number, label: string) {
    const text = input.trim();
    const parsed = Number.parseInt(text.replace(/^0x/i, ""), 16);
    if (!/^(?:0x)?[0-9a-f]+$/i.test(text) || !Number.isInteger(parsed) || parsed > maximum) {
        throw new Error(`${label} must be a hexadecimal value from 0 to ${maximum.toString(16).toUpperCase().padStart(2, "0")}.`);
    }
    return parsed;
}

function inspectBytes(input: string, label: string, allowEmpty: boolean) {
    const groups = input.trim().split(/[\s,]+/).filter(Boolean).map(group => group.replace(/^0x/i, ""));
    if ((!allowEmpty && !groups.length) || groups.some(group => !/^(?:[0-9a-f]{2})+$/i.test(group))) {
        throw new Error(`${label} must contain complete hexadecimal bytes.`);
    }
    const count = groups.reduce((sum, group) => sum + group.length / 2, 0);
    return { groups, count };
}

export function countBytes(input: string, label: string) {
    return inspectBytes(input, label, true).count;
}

export function parseBytes(input: string, label: string, allowEmpty = false) {
    const { groups, count } = inspectBytes(input, label, allowEmpty);
    if (count > maxPayload) throw new Error(`${label} exceeds ${maxPayload.toLocaleString()} bytes.`);
    return groups.flatMap(group => group.match(/../g)!.map(byte => Number.parseInt(byte, 16)));
}
