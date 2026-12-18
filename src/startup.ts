export interface NativeStartup {
    elapsed_ms: number;
    window_ms: number;
    window_visible: boolean;
    phases: [string, number][];
}

// A fast session can finish restoring before the browser publishes its first
// paint. Only the log waits for that entry, and a hidden window may never paint.
async function firstContentTime(): Promise<number | undefined> {
    const name = "first-contentful-paint";
    const paint = performance.getEntriesByName(name, "paint")[0];
    if (paint) return paint.startTime;
    if (!window.PerformanceObserver?.supportedEntryTypes?.includes("paint")) return undefined;

    return new Promise(resolve => {
        const observer = new PerformanceObserver(entries => {
            const entry = entries.getEntriesByName(name)[0];
            if (entry) finish(entry.startTime);
        });
        const timeout = setTimeout(() => finish(undefined), 5000);
        function finish(time: number | undefined) {
            clearTimeout(timeout);
            observer.disconnect();
            resolve(time);
        }
        observer.observe({ type: "paint", buffered: true });
    });
}

// Only include the page's own linked assets. Background requests (including
// the update check) and resources loaded by detached views are unrelated.
function lastResponse(urls: string[]): number {
    const entries = urls.flatMap(url => performance.getEntriesByName(url, "resource")) as PerformanceResourceTiming[];
    return Math.max(0, ...entries.map(entry => entry.responseEnd));
}

// Keep native and webview clocks monotonic. Anchor the launch time when the
// native sample arrives, so overlapping native and page loads aren't added up.
export class StartupTimings {
    private readonly domReady = performance.now();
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
        const [launch, paint] = await Promise.all([this.launch, firstContentTime()]);
        const start = launch?.start ?? 0;
        const ms = (value: number) => `${Math.round(value)} ms`;
        const lines = [`${launch ? "Startup" : "Page load"} completed in ${ms(Math.max(end, paint ?? 0) - start)}`];
        if (launch) {
            const { window_visible, window_ms } = launch.native;
            lines.push(`Window ${window_visible ? "visible" : "created"}: ${ms(window_ms)}`);
        }
        lines.push(`UI ready: ${ms(uiReady - start)}`);
        lines.push(captureRunning ? `Capture ready: ${ms(end - start)}` : "Capture not started");

        const [navigation] = performance.getEntriesByType("navigation") as PerformanceNavigationTiming[];
        const css = lastResponse(Array.from(document.head.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]'), link => link.href));
        const js = lastResponse(Array.from(document.head.querySelectorAll<HTMLScriptElement>("script[src]"), script => script.src));
        lines.push("", launch ? "Page timings from launch" : "Page timings from navigation");
        if (launch) lines.push(`Navigation started: ${ms(-start)}`);
        if (navigation?.responseEnd) lines.push(`HTML received: ${ms(navigation.responseEnd - start)}`);
        if (css) lines.push(`CSS received: ${ms(css - start)}`);
        if (js) lines.push(`JavaScript received: ${ms(js - start)}`);
        lines.push(`DOM ready: ${ms(this.domReady - start)}`);
        lines.push(`First content: ${paint === undefined ? "unavailable" : ms(paint - start)}`);
        if (launch?.native.window_visible && paint !== undefined) {
            lines.push(`Window to first content: ${ms(Math.max(0, paint - start - launch.native.window_ms))}`);
        }

        lines.push("", "Phase durations");
        for (const [label, duration] of [...(launch?.native.phases ?? []), ...this.phases]) {
            lines.push(`${label}: ${ms(duration)}`);
        }
        return lines.join("\n");
    }
}
