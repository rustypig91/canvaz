// These tests run selected frontend functions in a VM with a single fake document.
export function mockViewLookups(context) {
    context.traceMetadata ??= new WeakMap();
    context.signalLastPayload ??= new Map();
    context.inspector ??= { close() {}, refresh() {}, updateChannel() {}, checkSidebar() {} };
    context.responses ??= { definitions: () => [], refresh() {}, bindFrame() {}, remap() {}, restore() {}, restoreArming() {}, frames() {},
        captureStarted() {}, captureStopped: stopped => stopped, captureFailed() {}, channelDisabled() {}, channelStarted() {}, responseFrameChanged() {},
        checkOutputDbc() {}, updateActivity() {}, disarmFrame: async () => {} };
    context.crypto ??= globalThis.crypto;
    context.viewElement = id => context.document.getElementById(id);
    context.viewQuery = selector => context.document.querySelector(selector);
    context.viewElements = selector => Array.from(context.document.querySelectorAll(selector));
    context.viewDocument = () => context.document?.defaultView ? context.document : {
        ...context.document,
        defaultView: context.window ?? { requestAnimationFrame: context.requestAnimationFrame },
    };
}
