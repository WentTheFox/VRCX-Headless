/** Minimal `vue-sonner` stand-in: the state host prints to its own log instead of a page. */
function report(variant: string, message: unknown, options?: { description?: unknown }) {
    const text = typeof message === 'string' ? message : JSON.stringify(message);
    const description = options?.description === undefined ? '' : ` (${JSON.stringify(options.description)})`;
    console.log(`[state-host] toast.${variant}: ${text}${description}`);
    return variant;
}

function level(variant: string) {
    return (message: unknown, options?: { description?: unknown }) => report(variant, message, options);
}

export const toast = Object.assign(level('default'), {
    success: level('success'),
    info: level('info'),
    message: level('message'),
    warning: level('warning'),
    error: level('error'),
    loading: level('loading'),
    custom: level('custom'),
    dismiss: () => {},
    promise: (promise: unknown) => promise
});

export const Toaster = { name: 'Toaster', render: () => null };
export function useVueSonner() {
    return { activeToasts: [] };
}
export default { install() {} };
