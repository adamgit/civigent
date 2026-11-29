import type { CrdtConnectionState } from "./crdt-provider";
import type { EditDeliveryStatus } from "./edit-delivery-status";
import type { LiveDocumentSession } from "../status/live-document-session";

export type CrdtConnectionPhase = "live" | "connecting" | "reconnecting" | "offline";

export function crdtConnectionPhase(state: CrdtConnectionState): CrdtConnectionPhase {
  switch (state) {
    case "connected":
      return "live";
    case "connecting":
      return "connecting";
    case "reconnecting":
      return "reconnecting";
    case "error":
    case "disconnected":
      return "offline";
  }
}

export interface CrdtBannerInfo {
  tone: "amber" | "red" | "green";
  message: string;
  sectionLabel: string;
  offersReconnect: boolean;
}

function editCount(count: number): string {
  return count === 1 ? "1 edit" : `${count} edits`;
}

function stalledBannerInfo(editDelivery: EditDeliveryStatus): CrdtBannerInfo {
  const waitedSeconds = Math.floor(editDelivery.waitingForServerMs / 1000);
  const silentSeconds = Math.floor(editDelivery.serverSilentMs / 1000);
  const serverActivity = silentSeconds >= 10
    ? `nothing heard from the server for ${silentSeconds}s`
    : "the server is still sending other updates";
  return {
    tone: "red",
    message: `Your last ${editCount(editDelivery.unconfirmedCount)} have not been confirmed by the server for ${waitedSeconds}s (${serverActivity}) — editing paused`,
    sectionLabel: "Edits not confirmed — editing paused",
    offersReconnect: true,
  };
}

export function editDeliveryBannerInfo(
  session: LiveDocumentSession,
  editDelivery: EditDeliveryStatus,
  resentEditsConfirmedCount: number | null,
): CrdtBannerInfo | null {
  if (session.kind !== "editing" || session.pipe.phase !== "live") return null;
  if (editDelivery.resendingCount > 0) {
    return {
      tone: "amber",
      message: `Reconnected — resending ${editCount(editDelivery.resendingCount)} the server had not confirmed…`,
      sectionLabel: "Resending edits…",
      offersReconnect: false,
    };
  }
  if (resentEditsConfirmedCount !== null) {
    return {
      tone: "green",
      message: `${editCount(resentEditsConfirmedCount)} resent and confirmed by the server`,
      sectionLabel: "Edits resent and confirmed",
      offersReconnect: false,
    };
  }
  return null;
}

export function crdtBannerInfo(state: CrdtConnectionState): CrdtBannerInfo | null {
  switch (crdtConnectionPhase(state)) {
    case "live":
      return null;
    case "connecting":
      return {
        tone: "amber",
        message: "Connecting to server…",
        sectionLabel: "Connecting — editing paused",
        offersReconnect: false,
      };
    case "reconnecting":
      return {
        tone: "amber",
        message: "Connection lost — reconnecting…",
        sectionLabel: "Reconnecting — editing paused",
        offersReconnect: false,
      };
    case "offline":
      return {
        tone: "red",
        message: "Offline — changes won’t be saved",
        sectionLabel: "Offline — editing paused",
        offersReconnect: false,
      };
  }
}

function lostEditingBannerInfo(session: LiveDocumentSession): CrdtBannerInfo | null {
  switch (session.kind) {
    case "superseded":
      return {
        tone: "amber",
        message: "Editing moved to another tab — this tab can no longer change the document",
        sectionLabel: "Editing moved to another tab",
        offersReconnect: false,
      };
    case "socketStopped":
      return {
        tone: "amber",
        message: "This tab's editing session ended — click a section to start editing again",
        sectionLabel: "Editing session ended",
        offersReconnect: false,
      };
    case "viewing":
    case "editing":
      return null;
  }
}

export function connectionBannerInfo(
  session: LiveDocumentSession,
  editDelivery: EditDeliveryStatus,
  resentEditsConfirmedCount: number | null,
): CrdtBannerInfo | null {
  if (session.kind === "editing") {
    switch (session.pipe.phase) {
      case "live":
        return editDeliveryBannerInfo(session, editDelivery, resentEditsConfirmedCount);
      case "stalled":
        return stalledBannerInfo(editDelivery);
      case "connecting":
        return crdtBannerInfo("connecting");
      case "reconnecting":
        return crdtBannerInfo("reconnecting");
      case "error":
        return crdtBannerInfo("error");
    }
  }
  switch (session.pipe.phase) {
    case "connecting":
      return {
        tone: "amber",
        message: "Connecting to server…",
        sectionLabel: "Connecting…",
        offersReconnect: false,
      };
    case "reconnecting":
      return {
        tone: "amber",
        message: "Connection lost — live updates paused, reconnecting…",
        sectionLabel: "Reconnecting…",
        offersReconnect: false,
      };
    case "live":
      return lostEditingBannerInfo(session);
  }
}
