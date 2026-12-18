export interface NativeStartup {
    elapsed_ms: number;
    window_ms: number;
    window_visible: boolean;
    phases: [string, number][];
}

// Keep native and webview clocks monotonic. Anchor the launch time when the
// native sample arrives, so overlapping native and page loads aren't added up.
export class StartupTimings {
    private readonly phases: [string, number][] = [];
    private readonly launch: Promise<{ native: NativeStartup; start: number } | null>;

    constructor(sample: Promise<NativeStartup | null>) {
        this.launch = sample.then(native => native && ({
            // Launch cannot be later than navigation, even if delivery of
            // the sample was delayed by a busy webview.
            native, start: Math.min(0, performance.now() - native.elapsed_ms),
        })).catch(() => null);
    }

    begin(label: string) {
        const phase: [string, number] = [label, 0];
        this.phases.push(phase);
        const start = performance.now();
        return () => { phase[1] = performance.now() - start; };
    }

    async summary(uiReady: number, captureRunning: boolean) {
        const end = performance.now();
        const launch = await this.launch;
        const start = launch?.start ?? 0;
        const ms = (value: number) => `${Math.round(value)} ms`;
        const lines = [`${launch ? "Startup" : "Page load"} completed in ${ms(end - start)}`];
        if (launch) {
            const { window_visible, window_ms } = launch.native;
            lines.push(`Window ${window_visible ? "visible" : "created"}: ${ms(window_ms)}`);
        }
        lines.push(`UI ready: ${ms(uiReady - start)}`);
        lines.push(captureRunning ? `Capture ready: ${ms(end - start)}` : "Capture not started");
        lines.push("", "Phase durations");
        for (const [label, duration] of [...(launch?.native.phases ?? []), ...this.phases]) {
            lines.push(`${label}: ${ms(duration)}`);
        }
        return lines.join("\n");
    }
}
