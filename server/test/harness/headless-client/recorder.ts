/**
 * What the headless client would have shown its user: every dialog, toast,
 * greeting and UI action, in order. The stubs append; the parent reads the
 * list over IPC (`getRecords`).
 */
export type ClientRecord = {
    kind: 'confirm' | 'alert' | 'prompt' | 'otpPrompt' | 'toast' | 'noty' | 'action';
    /** The toast level, the noty type or the action name. */
    variant?: string;
    title?: string;
    text?: string;
    at: number;
};

export const records: ClientRecord[] = [];

export function record(entry: Omit<ClientRecord, 'at'>) {
    records.push({ ...entry, at: Date.now() });
}

/** A message argument as text: toasts take strings, components or objects. */
export function asText(value: unknown): string | undefined {
    if (value === undefined || value === null) {
        return undefined;
    }
    return typeof value === 'string' ? value : JSON.stringify(value);
}
