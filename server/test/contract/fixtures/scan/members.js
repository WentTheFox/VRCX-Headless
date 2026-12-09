// Native calls in the forms the member-call helper follows, and one it must not.
export function direct() {
    AppApi.OpenLink('https://example.test');
    window.AppApi.FocusWindow();
    globalThis.AppApi['GetZoom']();
}

export function aliased() {
    const api = window.AppApi;
    api.ShowDevTools();
}

export function outOfScope(api) {
    // `api` here is a parameter, not the alias above.
    api.NotAnAppApiCall();
    LogWatcher.GetLogLines();
}
