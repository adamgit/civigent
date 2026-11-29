export const UNCONFIRMED_EDITS_VISIBLE_AFTER_MS = 5000;
export const EDIT_DELIVERY_STALLED_AFTER_MS = 30000;
export interface EditDeliveryStatus {
  allReceived: boolean;
  pendingFragmentKeys: string[];
  unconfirmedCount: number;
  waitingForServerMs: number;
  serverSilentMs: number;
  resendingCount: number;
  stalled: boolean;
}

export const NO_UNCONFIRMED_EDITS: EditDeliveryStatus = {
  allReceived: true,
  pendingFragmentKeys: [],
  unconfirmedCount: 0,
  waitingForServerMs: 0,
  serverSilentMs: 0,
  resendingCount: 0,
  stalled: false,
};

export type UnconfirmedEditsAbandonReason =
  | "sessionRestarted"
  | "documentReplaced"
  | "documentDeleted"
  | "adminRebuild"
  | "takenOverByAnotherTab"
  | "editingStopped";

export interface AbandonedUnconfirmedEdits {
  count: number;
  fragmentKeys: string[];
  reason: UnconfirmedEditsAbandonReason;
}
