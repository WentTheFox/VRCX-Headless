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

/** A resync's form: `desktop` on a desktop whose game is running, `full` everywhere else. */
export type ResyncForm = 'full' | 'desktop';

/** The tables a resync re-reads through the reload that writes no setting. */
export type ReloadedTable = 'feed' | 'gameLog';

export type LinkActions = {
    /** Hands a VRChat pipeline frame to upstream's socket (the stand-in). */
    applyVrcFrame: (raw: string) => void;
    applyConfig: (message: ConfigType) => void;
    applyObserved: (message: ObservedType) => void;
    /** Rows the server committed, for the row router (`row-router.ts`). */
    applyRow: (message: RowType) => void;
    /** A set to re-read; the row router ignores one this client caused. */
    applyChanged: (message: ChangedType) => void;
    /** A pipeline notification the server has handled, automatic replies included; shown, never answered. */
    applyNotification: (json: unknown) => void;
    /** Something the server did on the user's behalf, shown as it would have been had it happened here. */
    applyNotice: (message: NoticeType) => void;
    /** Upstream's "pipeline connected" flag follows the link, since the stand-in never closes. */
    setPipelineConnected: (connected: boolean) => void;
    isSignedIn: () => boolean;
    onStateChange: (state: LinkState) => void;
    // The resync (`resync.ts`), in the order it calls them.
    /**
     * Resolves once no sign-in is in progress: signed out, or signed in with the friends list loaded. Rejects, and
     * stops watching, when `signal` aborts.
     */
    untilSignInSettled: (signal: AbortSignal) => Promise<void>;
    /** Mutes alerts and request-error toasts while set. */
    setResyncing: (resyncing: boolean) => void;
    /** Waits for this device's outbox to reach the server; at once until devices have one. */
    waitForOutbox: () => Promise<void>;
    /**
     * Takes the settings snapshot again and applies each difference, as a `config` message would.
     *
     * @param epoch The sync hub's epoch: a new one means the server restarted, perhaps on another database
     */
    rereadConfig: (epoch: string | null) => Promise<void>;
    /** Whether this is a desktop whose game is running, when the resync starts. */
    isGameRunning: () => Promise<boolean>;
    isFriendsLoaded: () => boolean;
    reloadCurrentUser: () => Promise<void>;
    /** Full form: upstream's friends-list flow, with its logout branch off for the call. */
    runInitFriendsListFlow: () => Promise<void>;
    /** Desktop form: reloads the friends, leaving "friends loaded" set. */
    refreshFriends: () => Promise<void>;
    /** Desktop form: what the friends-list flow does after loading the friends. */
    runFriendsListLaterSteps: () => Promise<void>;
    /** The login-time loaders the resync calls, for the form (`client-web/shims/resync-loaders.ts`). */
    runLoginLoaders: (form: ResyncForm) => Promise<void>;
    /** The user's group instances, which only the server's polling loop fetches otherwise. */
    loadGroupInstances: () => Promise<void>;
    reloadTable: (table: ReloadedTable) => Promise<void>;
    initFriendLogHistoryTable: () => Promise<void>;
    /** The notifications, without the game-log backfill, which the resync flag skips. */
    initNotifications: () => Promise<void>;
    toast: (level: ToastLevel, text: string) => void;
    /** The server speaks another protocol; the reason says which side is newer, when the server gave one. */
    onProtocolMismatch: (reason: ProtocolCloseReasonType | null) => void;
    /** The client's session was signed out or expired. */
    onSessionEnded: () => void;
};

const noop = () => {};
const resolved = async () => {};

/** Actions that do nothing, for a link used only for its RPC and never started. */
export function inertLinkActions(): LinkActions {
    return {
        applyVrcFrame: noop,
        applyConfig: noop,
        applyObserved: noop,
        applyRow: noop,
        applyChanged: noop,
        applyNotification: noop,
        applyNotice: noop,
        setPipelineConnected: noop,
        isSignedIn: () => false,
        onStateChange: noop,
        untilSignInSettled: resolved,
        setResyncing: noop,
        waitForOutbox: resolved,
        rereadConfig: resolved,
        isGameRunning: async () => false,
        isFriendsLoaded: () => false,
        reloadCurrentUser: resolved,
        runInitFriendsListFlow: resolved,
        refreshFriends: resolved,
        runFriendsListLaterSteps: resolved,
        runLoginLoaders: resolved,
        loadGroupInstances: resolved,
        reloadTable: resolved,
        initFriendLogHistoryTable: resolved,
        initNotifications: resolved,
        toast: noop,
        onProtocolMismatch: noop,
        onSessionEnded: noop
    };
}
