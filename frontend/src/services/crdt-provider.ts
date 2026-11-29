import * as Y from "yjs";
import {
  Awareness,
  encodeAwarenessUpdate,
  applyAwarenessUpdate,
} from "y-protocols/awareness";
import type {
  DocumentReplacementNoticePayload,
  ClientInstanceId,
  ModeTransitionRequest,
  ModeTransitionResult,
} from "../types/shared";
import { DocPath } from "../types/shared";
import {
  WS_CLOSE_AUTH_REQUIRED,
  WS_CLOSE_AUTH_FAILED,
  WS_CLOSE_DOCUMENT_REPLACED,
  WS_CLOSE_DOCUMENT_DELETED,
  WS_CLOSE_ADMIN_REBUILD,
  WS_CLOSE_SYSTEM_LOCKDOWN,
  WS_CLOSE_SUPERSEDED,
  WS_CLOSE_INVALID_URL,
  WS_CLOSE_YDOC_INIT_FAILED,
} from "./crdt-close-codes";
import { apiClient } from "./api-client";
import { LIVE_SECTION_SERVER_APPLY_ORIGIN, isSectionFragmentShareEntry } from "./live-section-replica";
import { encodeDocPathForWs } from "../utils/path-encoding";
import { randomUuid } from "../utils/random-uuid";
import { recallDocSessionId } from "./doc-session-memory";
import {
  EDIT_DELIVERY_STALLED_AFTER_MS,
  UNCONFIRMED_EDITS_VISIBLE_AFTER_MS,
  type AbandonedUnconfirmedEdits,
  type EditDeliveryStatus,
  type UnconfirmedEditsAbandonReason,
} from "./edit-delivery-status";
import {
  ensurePageWsLifecycleInstalled,
  isPageWsSuspended,
  subscribePageWsWake,
} from "./page-ws-lifecycle";

// ─── Protocol constants (must match backend/src/ws/crdt-ws-frames.ts) ───

const MSG_SYNC_STEP_1 = 0;
const MSG_SYNC_STEP_2 = 1;
const MSG_YJS_UPDATE = 2;
const MSG_AWARENESS = 3;
const MSG_UPDATE_ACK = 4;
const MSG_DOCUMENT_REPLACEMENT_NOTICE = 0x0B;
const MSG_MODE_TRANSITION_REQUEST = 0x0C;
const MSG_MODE_TRANSITION_RESULT = 0x0D;
const MSG_DOC_PUBLISH_PAUSE_START = 0x10;
const MSG_DOC_PUBLISH_READY = 0x11;
const MSG_DOC_PUBLISH_PAUSE_END = 0x12;
const MSG_LIVE_SECTIONS_BOOTSTRAP = 0x14;
const MSG_LIVE_SECTIONS_UPDATE = 0x15;

// ─── Connection states ─────────────────────────────────────────────

export type CrdtConnectionState =
  | "disconnected"
  | "connecting"
  | "connected"
  | "reconnecting"
  | "error";

const EDIT_DELIVERY_TICK_MS = 1000;
const EDIT_DELIVERY_TIMER_GAP_MEANS_PAGE_SLEPT_MS = 5000;

interface UnconfirmedUpdate {
  seq: number;
  update: Uint8Array;
  fragmentKeys: string[];
  queuedAtMs: number;
  indexOnThisSocket: number | null;
  transmissions: number;
}

/**
 * Callback the editor registry sets so the provider can drive the publish
 * pause quiescence barrier. The provider calls `freeze()` on
 * `doc_publish_pause_start`, then awaits the returned promise (which resolves
 * once every mounted + future-mounted editor has stopped producing Yjs
 * transactions) before sending `doc_publish_ready`. `unfreeze()` is called on
 * `doc_publish_pause_end`.
 */
export interface PublishPauseBarrier {
  /** Freeze all mounted + future-mounted editors. Resolves once the client has
   *  stopped producing local Yjs transactions for the whole document. */
  freeze: () => Promise<void>;
  /** Unfreeze editors — called only on doc_publish_pause_end. */
  unfreeze: () => void;
}

export interface CrdtProviderEvents {
  onStateChange?: (state: CrdtConnectionState) => void;
  onBootstrapApplied?: () => void;
  onError?: (reason: string) => void;
  /** Fired when a local Y.Doc update is sent to the server (user keystroke).
   *  Receives the set of fragment keys (shared type names) that were modified. */
  onLocalUpdate?: (modifiedFragmentKeys: string[]) => void;
  /** Receipt watermark changed (Guarantee A). `allReceived` is true when every
   *  local edit has been acknowledged by the server; `pendingFragmentKeys` lists
   *  sections whose latest local edit is not yet acknowledged. Fired on each
   *  local update (sent), each `MSG_UPDATE_ACK` (received), and on (re)connect. */
  onReceiptChange?: (summary: EditDeliveryStatus) => void;
  onUnconfirmedEditsAbandoned?: (abandoned: AbandonedUnconfirmedEdits) => void;
  onResentEditsConfirmed?: (count: number) => void;
  /** Fired when the server closes this socket with code 4022 (document replaced).
   *  The provider does NOT reconnect: its Y.Doc holds the replaced session's
   *  history, so the consumer must replace the whole live pipeline (fresh
   *  Y.Doc + socket) instead. `reason` is the server 4022 close reason
   *  (`document_replaced` for normal replacement, `stale_doc_session` for a
   *  stale-session rejection) and selects the safe rejoin mode. */
  onSessionReinit?: (reason: string) => void;
  /** Fired when the server closes this socket with the admin force-rebuild code
   *  (4024). Behaves like 4022: no reconnect; the consumer replaces the
   *  live pipeline. */
  onForceRebuild?: () => void;
  /** Fired when the server closes this socket with 4026 (document deleted).
   *  TERMINAL: the document no longer exists, so this provider never reconnects
   *  and never reseeds. The consumer must navigate away, not rebuild. */
  onDocumentDeleted?: () => void;
  /** Fired when the server closes this editor socket with 4023 because the same
   *  writer opened a newer editor tab that took over. This is an intentional
   *  editor-session handoff, not a transport failure: the provider will not
   *  reconnect and will not surface `onError`. The consumer should drop this
   *  session back to read/observer mode. */
  onSuperseded?: () => void;
  /** Fired once on the post-replacement reconnection, after the live-sections
   *  bootstrap has applied (never before the doc is filled), with the notice. */
  onDocumentReplacementNotice?: (payload: DocumentReplacementNoticePayload) => void;
  /** Server-authoritative result for this tab's requested CRDT mode transition. */
  onModeTransitionResult?: (result: ModeTransitionResult) => void;
  /** Server began a DocSession publish attempt — freeze all editors. */
  onPublishPauseStart?: () => void;
  /** Server ended the publish attempt (commit or abort) — editors may unfreeze. */
  onPublishPauseEnd?: () => void;
  /** Raw authoritative live-section frame (opcode + payload) — routed into a
   *  `LiveSectionReplica` via `routeLiveSectionFrame`. */
  onLiveSectionFrame?: (opcode: number, payload: Uint8Array) => void;
}

// ─── Provider ──────────────────────────────────────────────────────

export class CrdtProvider {
  private _doc: Y.Doc;
  private _awareness: Awareness;

  /** The Y.Doc this socket syncs. Replaced on a disjoint DocSession bootstrap
   *  (`retarget`) — the socket itself stays up. */
  get doc(): Y.Doc { return this._doc; }
  get awareness(): Awareness { return this._awareness; }

  private ws: WebSocket | null = null;
  private _state: CrdtConnectionState = "disconnected";
  private readonly url: string;
  private readonly events: CrdtProviderEvents;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly reconnectDelayMs = 1000;
  private readonly maxReconnectDelayMs = 15000;
  private reconnectAttempts = 0;
  private destroyed = false;
  /** Set by a 4026 close. The document is gone; every reconnect route is dead. */
  private documentDeleted = false;
  private bootstrapApplied = false;
  private unconfirmedUpdates: UnconfirmedUpdate[] = [];
  private nextUpdateSeq = 1;
  private updatesSentOnThisSocket = 0;
  private resendThroughSeq = 0;
  private resendBatchSize = 0;
  private deliveryClockStartMs = 0;
  private lastInboundFrameMs = 0;
  private lastDeliveryTickMs = 0;
  private deliveryTimer: ReturnType<typeof setInterval> | null = null;
  private socketKeptOpenUntilReplacementJoins: WebSocket | null = null;
  private updateHandler: ((update: Uint8Array, origin: unknown) => void) | null = null;
  private awarenessUpdateHandler: ((changes: { added: number[]; updated: number[]; removed: number[] }, origin: unknown) => void) | null = null;
  private lastTouchedFragments = new Set<string>();
  private readonly localEditObserverByFragmentKey = new Map<string, (events: Y.YEvent<any>[], txn: Y.Transaction) => void>();
  private shareSizeAtLastNewKeyScan = -1;
  private pendingDocumentReplacementNotice: DocumentReplacementNoticePayload | null = null;
  private readonly clientInstanceId: ClientInstanceId;
  private readonly docPath: DocPath;
  private initialTransitionRequest: ModeTransitionRequest | null = null;
  /** One-shot resolvers awaiting the NEXT SYNC_STEP_2 (the live-move ordering barrier). */
  private syncRoundtripResolvers: Array<() => void> = [];
  /** Socket was closed while the tab was frozen/BFCached/hidden — reopen on wake
   *  without entering the user-visible `reconnecting` / `error` states. */
  private wakeReconnectPending = false;
  private readonly cancelPageWake: () => void;

  // Publish-pause quiescence barrier state. The provider is the single owner.
  private publishPaused = false;
  private publishReadySent = false;
  private barrier: PublishPauseBarrier | null = null;

  /** True when this provider created its own awareness (destroy owns its lifetime).
   *  A replica-owned awareness passed in must outlive the provider. */
  private readonly ownsAwareness: boolean;

  constructor(
    doc: Y.Doc,
    docPath: DocPath,
    events: CrdtProviderEvents = {},
    opts?: { clientInstanceId?: ClientInstanceId; initialTransitionRequest?: ModeTransitionRequest; awareness?: Awareness },
  ) {
    this._doc = doc;
    this._awareness = opts?.awareness ?? new Awareness(doc);
    this.ownsAwareness = opts?.awareness === undefined;
    this.events = events;
    this.docPath = docPath;
    this.clientInstanceId = opts?.clientInstanceId ?? randomUuid();
    this.initialTransitionRequest = opts?.initialTransitionRequest ?? null;

    // Build WebSocket URL — per-document, no heading_path param.
    const protocol = window.location.protocol === "https:" ? "wss:" : "ws:";
    const encodedPath = encodeDocPathForWs(docPath);
    this.url = `${protocol}//${window.location.host}/ws/crdt/${encodedPath}?clientInstanceId=${encodeURIComponent(this.clientInstanceId)}`;

    ensurePageWsLifecycleInstalled();
    this.cancelPageWake = subscribePageWsWake(() => this.onPageWake());

    // Listen for local Y.Doc changes to broadcast.
    this.updateHandler = (update: Uint8Array, origin: unknown) => {
      if (origin === this || origin === LIVE_SECTION_SERVER_APPLY_ORIGIN) return;
      const touched = [...this.lastTouchedFragments];
      this.lastTouchedFragments.clear();
      this.unconfirmedUpdates.push({
        seq: this.nextUpdateSeq,
        update,
        fragmentKeys: touched,
        queuedAtMs: Date.now(),
        indexOnThisSocket: null,
        transmissions: 0,
      });
      this.nextUpdateSeq += 1;
      this.transmitUnconfirmedUpdates();
      this.startDeliveryTimer();
      this.emitReceiptChange();
      this.events.onLocalUpdate?.(touched);
    };

    // Listen for local awareness changes to broadcast.
    this.awarenessUpdateHandler = (changes, origin) => {
      if (origin === "remote") return;
      const changedClients = [
        ...changes.added,
        ...changes.updated,
        ...changes.removed,
      ];
      const encoded = encodeAwarenessUpdate(this.awareness, changedClients);
      this.sendRaw(MSG_AWARENESS, encoded);
    };
    this.attachDocListeners();
    this.attachAwarenessListener();
  }

  /** Point this open socket at a fresh DocSession Y.Doc. The caller owns both
   *  the previous doc and the new one; this does not destroy either, and it
   *  does not close the socket. */
  retarget(doc: Y.Doc, awareness: Awareness): void {
    if (this.destroyed) return;
    if (doc === this._doc && awareness === this._awareness) return;
    if (doc !== this._doc) this.abandonUnconfirmedUpdates("sessionRestarted");
    this.detachDocListeners();
    this.detachAwarenessListener();
    this._doc = doc;
    this._awareness = awareness;
    this.lastTouchedFragments.clear();
    this.attachDocListeners();
    this.attachAwarenessListener();
  }

  get state(): CrdtConnectionState {
    return this._state;
  }

  /** Start connecting. */
  connect(): void {
    if (this.destroyed) return;
    this.setState(this.reconnectAttempts > 0 ? "reconnecting" : "connecting");
    this.openWebSocket();
  }

  reconnectNow(): void {
    if (this.destroyed || this.documentDeleted) return;
    this.clearReconnectTimer();
    this.wakeReconnectPending = false;
    this.closeSocketKeptOpenUntilReplacementJoins();
    if (this.ws) {
      this.ws.onopen = null;
      this.ws.onmessage = null;
      this.ws.onclose = null;
      this.ws.onerror = null;
      this.socketKeptOpenUntilReplacementJoins = this.ws;
      this.ws = null;
    }
    this.bootstrapApplied = false;
    this.reconnectAttempts = 0;
    this.setState("reconnecting");
    this.openWebSocket();
  }

  private closeSocketKeptOpenUntilReplacementJoins(): void {
    const socket = this.socketKeptOpenUntilReplacementJoins;
    if (!socket) return;
    this.socketKeptOpenUntilReplacementJoins = null;
    socket.close();
  }

  /** Disconnect and stop reconnecting. */
  disconnect(): void {
    this.wakeReconnectPending = false;
    this.clearReconnectTimer();
    this.closeSocketKeptOpenUntilReplacementJoins();
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.close();
      this.ws = null;
    }
    this.setState("disconnected");
  }

  /** Permanently destroy — disconnect and remove all listeners. */
  destroy(): void {
    this.destroyed = true;
    this.cancelPageWake();
    this.abandonUnconfirmedUpdates("editingStopped");
    this.stopDeliveryTimer();
    this.disconnect();
    this.barrier = null;
    this.detachDocListeners();
    this.detachAwarenessListener();
    this.updateHandler = null;
    this.awarenessUpdateHandler = null;
    // Only tear down awareness we created; a replica-owned awareness outlives us.
    if (this.ownsAwareness) {
      // Mute awareness events during destruction.
      // eslint-disable-next-line @typescript-eslint/no-empty-function
      this._awareness.emit = () => {};
      this._awareness.destroy();
    }
  }

  private onAfterTransaction = (): void => {
    const doc = this._doc;
    if (doc.share.size === this.shareSizeAtLastNewKeyScan) return;
    for (const fragmentKey of doc.share.keys()) {
      if (this.localEditObserverByFragmentKey.has(fragmentKey)) continue;
      if (!isSectionFragmentShareEntry(doc, fragmentKey)) continue;
      const recordThisKeyAsLocallyTouched = (_events: Y.YEvent<any>[], txn: Y.Transaction): void => {
        if (txn.origin === this || txn.origin === LIVE_SECTION_SERVER_APPLY_ORIGIN) return;
        this.lastTouchedFragments.add(fragmentKey);
      };
      doc.getXmlFragment(fragmentKey).observeDeep(recordThisKeyAsLocallyTouched);
      this.localEditObserverByFragmentKey.set(fragmentKey, recordThisKeyAsLocallyTouched);
    }
    this.shareSizeAtLastNewKeyScan = doc.share.size;
  };

  private attachDocListeners(): void {
    this.shareSizeAtLastNewKeyScan = -1;
    this.onAfterTransaction();
    this._doc.on("afterTransaction", this.onAfterTransaction);
    if (this.updateHandler) this._doc.on("update", this.updateHandler);
  }

  private detachDocListeners(): void {
    this._doc.off("afterTransaction", this.onAfterTransaction);
    for (const [fragmentKey, observer] of this.localEditObserverByFragmentKey) {
      this._doc.getXmlFragment(fragmentKey).unobserveDeep(observer);
    }
    this.localEditObserverByFragmentKey.clear();
    if (this.updateHandler) this._doc.off("update", this.updateHandler);
  }

  private attachAwarenessListener(): void {
    if (!this.awarenessUpdateHandler) return;
    this._awareness.on("update", this.awarenessUpdateHandler);
  }

  private detachAwarenessListener(): void {
    if (!this.awarenessUpdateHandler) return;
    this._awareness.off("update", this.awarenessUpdateHandler);
  }

  // ─── Publish-pause quiescence barrier ──────────────────────────

  /**
   * Register the editor-freeze barrier. The editor registry calls this once it
   * is mounted so the provider can freeze editors during a publish pause and
   * confirm quiescence before sending `doc_publish_ready`. Idempotent.
   */
  setPublishPauseBarrier(barrier: PublishPauseBarrier | null): void {
    this.barrier = barrier;
  }

  /** True while a DocSession publish pause is active for this document. */
  get isPublishPaused(): boolean {
    return this.publishPaused;
  }

  // ─── Live cross-section move ordering barrier (claim-review 03 / Option E) ──

  /** The document path this provider is bound to (for the REST live-move call). */
  get documentPath(): DocPath {
    return this.docPath;
  }

  /**
   * Ordering barrier for the REST live cross-section move: flush in-flight local
   * edits to the server and resolve once they are MATERIALIZED, so the subsequent
   * REST move (which re-seeds every live fragment from the proposal layout) cannot
   * clobber the requester's just-typed keystrokes.
   *
   * Local Y.Doc updates are sent synchronously on every edit, so by drag time they
   * are already on the wire (the drag is a deliberate post-typing gesture). This
   * issues a SYNC_STEP_1 and awaits the resulting SYNC_STEP_2: the server's
   * per-socket message chain awaits each earlier YJS_UPDATE's materialization
   * before handling this later SYNC_STEP_1, so SYNC_STEP_2 confirms our edits are
   * materialized. Resolves (does not reject) on timeout / disconnect — the move
   * then proceeds best-effort rather than blocking the user.
   */
  flushAndAwaitSync(timeoutMs = 3000): Promise<void> {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(done, timeoutMs);
      this.syncRoundtripResolvers.push(done);
      this.sendSyncStep1();
    });
  }

  // ─── Internal ─────────────────────────────────────────

  private setState(state: CrdtConnectionState): void {
    if (this._state === state) return;
    this._state = state;
    this.events.onStateChange?.(state);
    this.emitReceiptChange();
  }

  private openWebSocket(): void {
    if (this.destroyed || this.documentDeleted) return;
    try {
      this.ws = new WebSocket(this.url);
      this.ws.binaryType = "arraybuffer";
    } catch (err) {
      this.setState("error");
      this.events.onError?.(err instanceof Error ? err.message : String(err));
      return;
    }

    this.ws.onopen = () => {
      // Reset bootstrap-applied state and pending notification on every new connection.
      this.bootstrapApplied = false;
      this.updatesSentOnThisSocket = 0;
      for (const entry of this.unconfirmedUpdates) entry.indexOnThisSocket = null;
      const openedAtMs = Date.now();
      this.deliveryClockStartMs = openedAtMs;
      this.lastInboundFrameMs = openedAtMs;
      this.emitReceiptChange();
      this.pendingDocumentReplacementNotice = null;
      this.reconnectAttempts = 0;
      this.setState("connected");
      this.sendModeTransitionRequest();
      const encoded = encodeAwarenessUpdate(this.awareness, [
        this.doc.clientID,
      ]);
      this.sendRaw(MSG_AWARENESS, encoded);
    };

    this.ws.onmessage = (event: MessageEvent) => {
      this.lastInboundFrameMs = Date.now();
      const data = new Uint8Array(event.data as ArrayBuffer);
      this.handleMessage(data);
    };

    this.ws.onclose = (event: CloseEvent) => {
      this.ws = null;
      this.bootstrapApplied = false;
      this.closeSocketKeptOpenUntilReplacementJoins();

      if (event.code === WS_CLOSE_DOCUMENT_REPLACED) {
        // Document replaced (restore) — do NOT reconnect this provider. Its
        // Y.Doc holds the replaced session's history; reconnecting it would
        // open a window where local keystrokes send old-history-anchored
        // updates before the replacement bootstrap lands. The consumer
        // (useLiveSectionReplica) tears this pipeline down and rejoins with a
        // fresh Y.Doc on this event.
        this.clearReconnectTimer();
        this.reconnectAttempts = 0;
        this.abandonUnconfirmedUpdates("documentReplaced");
        this.events.onSessionReinit?.(event.reason);
        this.setState("disconnected");
        return;
      }

      if (event.code === WS_CLOSE_DOCUMENT_DELETED) {
        // 4026 document_deleted — TERMINAL. Unlike 4022 there is nothing to
        // reseed from: the document's canonical content is gone. Never
        // reconnect (including on page wake) and never rebuild the pipeline;
        // the consumer navigates away from the deleted document.
        this.documentDeleted = true;
        this.wakeReconnectPending = false;
        this.clearReconnectTimer();
        this.reconnectAttempts = 0;
        this.abandonUnconfirmedUpdates("documentDeleted");
        this.events.onDocumentDeleted?.();
        this.setState("disconnected");
        return;
      }

      if (event.code === WS_CLOSE_ADMIN_REBUILD) {
        // Admin force-rebuild — behaves like 4022: no reconnect of this
        // provider; the consumer replaces the whole live pipeline.
        // (Spec 05 §4 > Close codes.)
        this.clearReconnectTimer();
        this.reconnectAttempts = 0;
        this.abandonUnconfirmedUpdates("adminRebuild");
        this.events.onForceRebuild?.();
        this.setState("disconnected");
        return;
      }

      if (event.code === WS_CLOSE_SUPERSEDED) {
        // 4023 superseded_by_new_tab: the same writer opened a newer editor
        // socket for this document which took over as the DocSession editor.
        // Do NOT reconnect — reconnecting would fight the new editor tab and
        // ping-pong the DocSession editor role. Do NOT surface a generic error;
        // this is a normal editor-session handoff. The consumer moves this
        // session to a non-editing state so the document page can drop back to
        // read/observer mode.
        this.clearReconnectTimer();
        this.reconnectAttempts = 0;
        this.abandonUnconfirmedUpdates("takenOverByAnotherTab");
        this.events.onSuperseded?.();
        this.setState("disconnected");
        return;
      }

      if (event.code === WS_CLOSE_SYSTEM_LOCKDOWN) {
        // Backup / restore lockdown reads as "temporary server unavailable" —
        // the connection-state indicator during reconnect is the whole UI cue,
        // matching the way we handle other short server-side unavailability.
        // Document pages currently render connection state, not error prose.
        this.scheduleReconnect();
        return;
      }

      if (event.code === WS_CLOSE_AUTH_REQUIRED || event.code === WS_CLOSE_AUTH_FAILED) {
        // Auth expired/invalid — attempt one browser silent refresh then reconnect
        apiClient.refreshAuthSession().then((refreshed) => {
          if (refreshed) {
            this.reconnectAttempts = 0;
            this.openWebSocket();
          } else {
            this.setState("disconnected");
            this.events.onError?.("Authentication expired");
          }
        });
        return;
      }
      // (4020 idle_timeout removed — there is no idle timer in this architecture.)
      if (event.code >= WS_CLOSE_INVALID_URL && event.code <= WS_CLOSE_YDOC_INIT_FAILED) {
        this.setState("error");
        this.events.onError?.(event.reason || "Server rejected connection");
        return;
      }

      // Tab freeze / BFCache closes page-owned sockets. Stay quiet and reopen
      // on wake — the error/reconnect path below would flash the page banner
      // for what is a sleep-induced close, not a network failure.
      if (isPageWsSuspended()) {
        this.wakeReconnectPending = true;
        this.clearReconnectTimer();
        return;
      }

      // Connection failure — surface the error, then attempt reconnect.
      this.setState("error");
      const detail = event.reason
        || (event.code === 1006
          ? `WebSocket connection to ${this.url} failed (server unreachable)`
          : `WebSocket closed unexpectedly (code ${event.code})`);
      this.events.onError?.(detail);
      this.scheduleReconnect();
    };

    this.ws.onerror = () => {
      // onerror is always followed by onclose, so just let onclose handle it.
    };
  }

  private handleMessage(data: Uint8Array): void {
    if (data.length === 0) return;
    const msgType = data[0];
    const payload = data.subarray(1);

    switch (msgType) {
      case MSG_SYNC_STEP_2: {
        Y.applyUpdate(this.doc, payload, this);
        if (this.syncRoundtripResolvers.length > 0) {
          const resolvers = this.syncRoundtripResolvers;
          this.syncRoundtripResolvers = [];
          for (const r of resolvers) r();
        }
        break;
      }
      case MSG_UPDATE_ACK: {
        if (payload.length >= 4) {
          const count = ((payload[0] << 24) | (payload[1] << 16) | (payload[2] << 8) | payload[3]) >>> 0;
          this.confirmUpdatesSentOnThisSocket(count);
        }
        break;
      }
      case MSG_AWARENESS: {
        applyAwarenessUpdate(this.awareness, payload, "remote");
        break;
      }
      case MSG_DOCUMENT_REPLACEMENT_NOTICE: {
        const json = new TextDecoder().decode(payload);
        try {
          this.pendingDocumentReplacementNotice = JSON.parse(json) as DocumentReplacementNoticePayload;
        } catch (err) {
          this.closeWithProtocolError(`Malformed MSG_DOCUMENT_REPLACEMENT_NOTICE payload: ${err instanceof Error ? err.message : String(err)}`);
          return;
        }
        break;
      }
      case MSG_MODE_TRANSITION_RESULT: {
        const json = new TextDecoder().decode(payload);
        let result: ModeTransitionResult;
        try {
          result = JSON.parse(json) as ModeTransitionResult;
        } catch (err) {
          this.closeWithProtocolError(`Malformed MSG_MODE_TRANSITION_RESULT payload: ${err instanceof Error ? err.message : String(err)}`);
          return;
        }
        this.events.onModeTransitionResult?.(result);
        break;
      }
      case MSG_DOC_PUBLISH_PAUSE_START: {
        this.handlePublishPauseStart();
        break;
      }
      case MSG_DOC_PUBLISH_PAUSE_END: {
        this.handlePublishPauseEnd();
        break;
      }
      case MSG_LIVE_SECTIONS_BOOTSTRAP: {
        this.events.onLiveSectionFrame?.(msgType, payload);
        if (this.destroyed) break;
        if (!this.bootstrapApplied) {
          this.bootstrapApplied = true;
          this.closeSocketKeptOpenUntilReplacementJoins();
          this.deliveryClockStartMs = Date.now();
          this.transmitUnconfirmedUpdates();
          this.emitReceiptChange();
          this.events.onBootstrapApplied?.();
        }
        if (this.pendingDocumentReplacementNotice) {
          const n = this.pendingDocumentReplacementNotice;
          this.pendingDocumentReplacementNotice = null;
          this.events.onDocumentReplacementNotice?.(n);
        }
        break;
      }
      case MSG_LIVE_SECTIONS_UPDATE: {
        this.events.onLiveSectionFrame?.(msgType, payload);
        break;
      }
      default: {
        this.closeWithProtocolError(
          `Unexpected CRDT opcode 0x${msgType.toString(16)}`,
        );
        return;
      }
    }
  }

  /**
   * doc_publish_pause_start: freeze editors and, once local Yjs transaction
   * production has quiesced for all mounted + future-mounted editors, send
   * `doc_publish_ready` exactly once. The provider is the single owner of
   * this barrier (no premature ready). Editors stay frozen until pause_end.
   */
  private handlePublishPauseStart(): void {
    if (this.publishPaused) return; // already paused — ignore duplicate start
    this.publishPaused = true;
    this.publishReadySent = false;
    this.events.onPublishPauseStart?.();

    const send = () => {
      // Guard against late resolution after a pause_end / disconnect.
      if (!this.publishPaused || this.publishReadySent || this.destroyed) return;
      this.publishReadySent = true;
      this.sendRaw(MSG_DOC_PUBLISH_READY, new Uint8Array(0));
    };

    if (this.barrier) {
      this.barrier.freeze().then(send, send);
    } else {
      // No editor barrier registered — nothing local is producing transactions,
      // so the client is trivially quiescent.
      send();
    }
  }

  /**
   * doc_publish_pause_end: unfreeze editors. Always notifies — a mid-pause
   * joiner never saw pause_start (its freeze came from the bootstrap join
   * mirror), yet the server broadcasts pause_end to every socket, and that
   * notification is the only way the UI can clear a mirror-only freeze.
   * No doc_publish_ready is ever sent from here.
   */
  private handlePublishPauseEnd(): void {
    this.publishPaused = false;
    this.publishReadySent = false;
    this.deliveryClockStartMs = Date.now();
    this.barrier?.unfreeze();
    this.events.onPublishPauseEnd?.();
  }

  private transmitUnconfirmedUpdates(): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN || !this.bootstrapApplied) return;
    const untransmitted = this.unconfirmedUpdates.filter((entry) => entry.indexOnThisSocket === null);
    if (untransmitted.length === 0) return;
    const sentOnAnEarlierSocket = untransmitted.filter((entry) => entry.transmissions > 0);
    if (sentOnAnEarlierSocket.length > 0) {
      this.sendRaw(MSG_YJS_UPDATE, Y.encodeStateAsUpdate(this._doc));
      this.updatesSentOnThisSocket += 1;
      for (const entry of untransmitted) {
        entry.indexOnThisSocket = this.updatesSentOnThisSocket;
        entry.transmissions += 1;
      }
      this.resendBatchSize = sentOnAnEarlierSocket.length;
      this.resendThroughSeq = untransmitted[untransmitted.length - 1].seq;
      return;
    }
    for (const entry of untransmitted) {
      this.sendRaw(MSG_YJS_UPDATE, entry.update);
      this.updatesSentOnThisSocket += 1;
      entry.indexOnThisSocket = this.updatesSentOnThisSocket;
      entry.transmissions += 1;
    }
  }

  private confirmUpdatesSentOnThisSocket(serverReceivedCount: number): void {
    const stillUnconfirmed = this.unconfirmedUpdates.filter(
      (entry) => entry.indexOnThisSocket === null || entry.indexOnThisSocket > serverReceivedCount,
    );
    if (stillUnconfirmed.length === this.unconfirmedUpdates.length) return;
    this.unconfirmedUpdates = stillUnconfirmed;
    const resendStillUnconfirmed = stillUnconfirmed.some((entry) => entry.seq <= this.resendThroughSeq);
    const resentAndNowConfirmed = this.resendBatchSize > 0 && !resendStillUnconfirmed ? this.resendBatchSize : 0;
    if (resentAndNowConfirmed > 0) {
      this.resendBatchSize = 0;
      this.resendThroughSeq = 0;
    }
    if (stillUnconfirmed.length === 0) this.stopDeliveryTimer();
    this.emitReceiptChange();
    if (resentAndNowConfirmed > 0) this.events.onResentEditsConfirmed?.(resentAndNowConfirmed);
  }

  private abandonUnconfirmedUpdates(reason: UnconfirmedEditsAbandonReason): void {
    if (this.unconfirmedUpdates.length === 0) return;
    const count = this.unconfirmedUpdates.length;
    const fragmentKeys = this.unconfirmedFragmentKeys();
    this.unconfirmedUpdates = [];
    this.resendBatchSize = 0;
    this.resendThroughSeq = 0;
    this.stopDeliveryTimer();
    this.emitReceiptChange();
    this.events.onUnconfirmedEditsAbandoned?.({ count, fragmentKeys, reason });
  }

  private unconfirmedFragmentKeys(): string[] {
    const keys = new Set<string>();
    for (const entry of this.unconfirmedUpdates) {
      for (const key of entry.fragmentKeys) keys.add(key);
    }
    return [...keys];
  }

  private startDeliveryTimer(): void {
    if (this.deliveryTimer !== null) return;
    this.lastDeliveryTickMs = Date.now();
    this.deliveryTimer = setInterval(() => this.onDeliveryTick(), EDIT_DELIVERY_TICK_MS);
  }

  private stopDeliveryTimer(): void {
    if (this.deliveryTimer === null) return;
    clearInterval(this.deliveryTimer);
    this.deliveryTimer = null;
  }

  private onDeliveryTick(): void {
    const now = Date.now();
    const pageSleptSinceLastTick = now - this.lastDeliveryTickMs > EDIT_DELIVERY_TIMER_GAP_MEANS_PAGE_SLEPT_MS;
    if (pageSleptSinceLastTick || isPageWsSuspended()) this.deliveryClockStartMs = now;
    this.lastDeliveryTickMs = now;
    this.emitReceiptChange();
  }

  private waitingForServerMs(now: number): number {
    if (this.unconfirmedUpdates.length === 0) return 0;
    if (this._state !== "connected" || this.publishPaused) return 0;
    const waited = now - Math.max(this.unconfirmedUpdates[0].queuedAtMs, this.deliveryClockStartMs);
    return waited >= UNCONFIRMED_EDITS_VISIBLE_AFTER_MS ? waited : 0;
  }

  private emitReceiptChange(): void {
    if (!this.events.onReceiptChange) return;
    const now = Date.now();
    const waitingForServerMs = this.waitingForServerMs(now);
    this.events.onReceiptChange({
      allReceived: this.unconfirmedUpdates.length === 0,
      pendingFragmentKeys: this.unconfirmedFragmentKeys(),
      unconfirmedCount: this.unconfirmedUpdates.length,
      waitingForServerMs,
      serverSilentMs: waitingForServerMs > 0 ? now - this.lastInboundFrameMs : 0,
      resendingCount: this.unconfirmedUpdates.some((entry) => entry.seq <= this.resendThroughSeq)
        ? this.resendBatchSize
        : 0,
      stalled: waitingForServerMs >= EDIT_DELIVERY_STALLED_AFTER_MS,
    });
  }

  private sendSyncStep1(): void {
    const stateVector = Y.encodeStateVector(this.doc);
    this.sendRaw(MSG_SYNC_STEP_1, stateVector);
  }

  private sendRaw(msgType: number, payload: Uint8Array): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const msg = new Uint8Array(1 + payload.length);
    msg[0] = msgType;
    msg.set(payload, 1);
    this.ws.send(msg);
  }

  private sendModeTransitionRequest(): void {
    const request: ModeTransitionRequest = {
      ...(this.initialTransitionRequest ?? {
        requestId: randomUuid(),
        clientInstanceId: this.clientInstanceId,
        docPath: this.docPath,
        requestedMode: "editor",
        editorFocusTarget: null,
      }),
      previous_doc_session_id: recallDocSessionId(this.docPath),
    };
    this.initialTransitionRequest = null;
    const payload = new TextEncoder().encode(JSON.stringify(request));
    this.sendRaw(MSG_MODE_TRANSITION_REQUEST, payload);
  }

  /** Surface a protocol-level parse error and terminate the connection. */
  private closeWithProtocolError(msg: string): void {
    this.setState("error");
    this.events.onError?.(msg);
    if (this.ws) {
      this.ws.onclose = null;
      this.ws.close();
      this.ws = null;
    }
  }

  private onPageWake(): void {
    this.deliveryClockStartMs = Date.now();
    if (this.destroyed || !this.wakeReconnectPending) return;
    this.wakeReconnectPending = false;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }
    this.clearReconnectTimer();
    this.reconnectAttempts = 0;
    this.openWebSocket();
  }

  private scheduleReconnect(): void {
    if (this.destroyed) return;
    this.clearReconnectTimer();
    this.reconnectAttempts++;
    const delay = Math.min(
      this.reconnectDelayMs * Math.pow(2, this.reconnectAttempts - 1),
      this.maxReconnectDelayMs,
    );
    this.setState("reconnecting");
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.openWebSocket();
    }, delay);
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }
}
