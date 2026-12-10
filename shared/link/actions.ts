/**
 * What the link asks of the client it runs in. The link imports nothing
 * from upstream (docs/specs/single-owner-sync/08-structure-and-tooling.md):
 * every call into upstream's stores is one of these actions, built by the
 * client's seam shims (`client-web/`, `client-desktop/`) and passed in.
 */
import type {
    ChangedType,
    ConfigType,
    NoticeType,
    ObservedType,
    ProtocolCloseReasonType,
    RowType
} from '../protocol/messages.ts';

export type LinkState = 'connecting' | 'connected' | 'reconnecting' | 'resyncing' | 'versionMismatch' | 'stopped';

export type ToastLevel = 'info' | 'success' | 'warning' | 'error';

export type LinkActions = {
    /** Hands a VRChat pipeline frame to upstream's socket (the stand-in). */
    applyVrcFrame: (raw: string) => void;
    applyConfig: (message: ConfigType) => void;
    applyObserved: (message: ObservedType) => void;
    /** Rows the server committed, for the row router (`row-router.ts`). */
    applyRow: (message: RowType) => void;
    /** A set to re-read; the row router ignores one this client caused. */
    applyChanged: (message: ChangedType) => void;
    /** A notification the server has handled; not sent until the server handles notifications itself. */
    applyNotification: (json: unknown) => void;
    /** Something the server did on the user's behalf; not sent until the server does such things. */
    applyNotice: (message: NoticeType) => void;
    /** Upstream's "pipeline connected" flag follows the link, since the stand-in never closes. */
    setPipelineConnected: (connected: boolean) => void;
    isSignedIn: () => boolean;
    onStateChange: (state: LinkState) => void;
    /** Catches up after a gap the channel could not replay: upstream's own refresh, once per gap. */
    interimCatchUp: () => void | Promise<void>;
    toast: (level: ToastLevel, text: string) => void;
    /** The server speaks another protocol; the reason says which side is newer, when the server gave one. */
    onProtocolMismatch: (reason: ProtocolCloseReasonType | null) => void;
    /** The client's session was signed out or expired. */
    onSessionEnded: () => void;
};
