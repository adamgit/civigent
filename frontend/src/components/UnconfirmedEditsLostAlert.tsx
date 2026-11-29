import type { UnconfirmedEditsLostNotice } from "../hooks/useLiveSectionReplica";
import type { UnconfirmedEditsAbandonReason } from "../services/edit-delivery-status";

interface UnconfirmedEditsLostAlertProps {
  notice: UnconfirmedEditsLostNotice;
  onDismiss: () => void;
}

const REASON_TEXT: Record<UnconfirmedEditsAbandonReason, string> = {
  sessionRestarted: "the server restarted the editing session",
  documentReplaced: "the document was replaced on the server",
  documentDeleted: "the document was deleted",
  adminRebuild: "an administrator rebuilt the document",
  takenOverByAnotherTab: "editing moved to another tab",
  editingStopped: "editing stopped in this tab",
};

export function UnconfirmedEditsLostAlert({ notice, onDismiss }: UnconfirmedEditsLostAlertProps) {
  const edits = notice.count === 1 ? "1 recent edit was" : `${notice.count} recent edits were`;
  return (
    <div
      className="mb-2 flex items-start gap-3 rounded border border-red-300 bg-red-50 px-3 py-2 text-xs text-red-800"
      role="alert"
    >
      <div className="flex-1">
        <div className="font-semibold">
          {edits} not confirmed by the server before {REASON_TEXT[notice.reason]}, and may be missing.
        </div>
        <div className="mt-1">
          Check {notice.sectionLabels.length === 1 ? "this section" : "these sections"}:{" "}
          {notice.sectionLabels.length > 0 ? notice.sectionLabels.join(" · ") : "(section unknown)"}
        </div>
      </div>
      <button
        type="button"
        className="rounded border border-red-300 bg-white px-2 py-0.5 font-semibold text-red-800 hover:bg-red-100"
        onClick={onDismiss}
      >
        Dismiss
      </button>
    </div>
  );
}
