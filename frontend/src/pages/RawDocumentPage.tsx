import { useCallback, useEffect, useLayoutEffect, useState, type ReactNode } from "react";
import { useOutletContext } from "react-router-dom";
import type { AppLayoutOutletContext } from "../app/AppLayout";
import { apiClient } from "../services/api-client";
import { AdminOverwriteMarkdownModal } from "../components/AdminOverwriteMarkdownModal";
import DocumentDiagnostics from "../components/DocumentDiagnostics";
import { DocumentHistory } from "../components/DocumentHistory";
import { DocumentTopbar } from "../components/DocumentTopbar";
import { NO_UNCONFIRMED_EDITS } from "../services/edit-delivery-status";
import { useDocLayoutMode } from "../hooks/useDocLayoutMode";
import { getDocDisplayName } from "./document-page-utils";
import type { DocPath } from "../types/shared";

interface RawDocumentPageProps {
  docPath: DocPath;
  toolbarAccessory?: ReactNode;
}

type OverwriteSeed =
  | { kind: "published-markdown"; markdown: string }
  | { kind: "history-version"; sha: string; markdown: string };

export function RawDocumentPage({ docPath, toolbarAccessory }: RawDocumentPageProps) {
  const [publishedMarkdown, setPublishedMarkdown] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [overwriteSeed, setOverwriteSeed] = useState<OverwriteSeed | null>(null);
  const layoutOutlet = useOutletContext<AppLayoutOutletContext | undefined>();
  const layoutMode = useDocLayoutMode();
  const setDocLayoutNarrow = layoutOutlet?.setDocLayoutNarrow;
  useLayoutEffect(() => {
    if (!setDocLayoutNarrow) return;
    setDocLayoutNarrow(layoutMode === "narrow");
    return () => setDocLayoutNarrow(false);
  }, [layoutMode, setDocLayoutNarrow]);

  const loadPublishedMarkdown = useCallback(async (isCancelled: () => boolean) => {
    setPublishedMarkdown(null);
    setLoadError(null);
    try {
      const response = await apiClient.getDocument(docPath);
      if (isCancelled()) return;
      setPublishedMarkdown(response.content);
    } catch (err) {
      if (isCancelled()) return;
      setLoadError(err instanceof Error ? (err.stack ?? err.message) : String(err));
    }
  }, [docPath]);

  useEffect(() => {
    let cancelled = false;
    void loadPublishedMarkdown(() => cancelled);
    return () => { cancelled = true; };
  }, [loadPublishedMarkdown]);

  const topbar = (
    <DocumentTopbar
      docPath={docPath}
      title={getDocDisplayName(docPath)}
      layoutMode={layoutMode}
      toolbarAccessory={toolbarAccessory}
      showHistory={showHistory}
      onToggleHistory={() => setShowHistory((v) => !v)}
      showDiagnostics={showDiagnostics}
      onToggleDiagnostics={() => setShowDiagnostics((v) => !v)}
      crdtState="connected"
      publishPaused={false}
      isEditing={false}
      allReceived={true}
      editDelivery={NO_UNCONFIRMED_EDITS}
      hasLocalUncommittedEdits={false}
      hasInboundActivity={false}
      hadLocalEdits={false}
      backendError={null}
    />
  );

  return (
    <div
      data-doc-layout={layoutMode}
      className="relative flex h-dvh min-h-0 flex-col overflow-hidden"
      style={{ background: "var(--color-page-bg)" }}
    >
      {layoutMode === "narrow" ? (
        <header className="doc-narrow-sticky">{topbar}</header>
      ) : (
        <div className="relative shrink-0">{topbar}</div>
      )}

      {showHistory ? (
        <div className="border-b border-[#eae7e2] bg-canvas-bg">
          <div className="max-w-[700px] mx-auto">
            <div className="flex items-center justify-between px-4 py-2 border-b border-[#f5f2ed]">
              <span className="text-xs font-bold text-text-primary">Version History</span>
              <button
                type="button"
                onClick={() => setShowHistory(false)}
                className="text-[11px] text-text-muted hover:text-text-primary"
              >
                Close
              </button>
            </div>
            <DocumentHistory
              docPath={docPath}
              onRestored={() => {
                setShowHistory(false);
                void loadPublishedMarkdown(() => false);
              }}
              onAdminEditThenRestore={(version) => setOverwriteSeed({ kind: "history-version", ...version })}
            />
          </div>
        </div>
      ) : null}

      {showDiagnostics ? (
        <DocumentDiagnostics docPath={docPath} onClose={() => setShowDiagnostics(false)} />
      ) : null}

      <div className="flex-1 min-h-0 overflow-auto canvas-scroll px-5 pt-6 pb-24">
        <div className="mx-auto" style={{ maxWidth: "1000px" }}>
          <div className="flex items-center justify-between mb-3">
            <span className="text-xs text-text-muted">Published markdown, as stored. Unpublished live edits are not shown.</span>
            <button
              type="button"
              onClick={() => {
                if (publishedMarkdown === null) return;
                setOverwriteSeed({ kind: "published-markdown", markdown: publishedMarkdown });
              }}
              disabled={publishedMarkdown === null}
              className="px-3 py-1.5 text-xs rounded bg-red-600 text-white hover:bg-red-700 disabled:opacity-40 disabled:cursor-not-allowed"
            >
              Overwrite
            </button>
          </div>
          {loadError !== null ? (
            <pre className="text-xs text-red-600 whitespace-pre-wrap font-mono">{loadError}</pre>
          ) : publishedMarkdown === null ? (
            <div className="text-sm text-text-muted">Loading raw markdown...</div>
          ) : (
            <pre
              data-testid="raw-document-markdown"
              className="text-xs bg-white border border-[#eae7e2] rounded p-4 whitespace-pre-wrap break-words font-mono"
            >
              {publishedMarkdown}
            </pre>
          )}
        </div>
      </div>

      {overwriteSeed !== null && (
        <AdminOverwriteMarkdownModal
          key={overwriteSeed.kind === "history-version" ? overwriteSeed.sha : "published-markdown"}
          docPath={docPath}
          seedMarkdown={overwriteSeed.markdown}
          seededFromHistoryVersionSha={overwriteSeed.kind === "history-version" ? overwriteSeed.sha : undefined}
          onClose={() => setOverwriteSeed(null)}
        />
      )}
    </div>
  );
}
