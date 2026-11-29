import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useNavigate, useOutletContext } from "react-router-dom";
import type { AppLayoutOutletContext } from "../app/AppLayout";
import {
  hasInFlightEditsOnThisPage,
  hasUnpublishedChangesOnThisPage,
} from "./document-tab-edit-state";
import { SectionTransferService, type SectionTransfer } from "../services/section-transfer";
import { useSectionDragDrop } from "../hooks/useSectionDragDrop";
import { useDocumentGripDragSession } from "../hooks/useDocumentGripDragSession";
import { rememberRecentDoc } from "../services/recent-docs";
import { ProposalPanel } from "../components/ProposalPanel";
import { DocumentTopbar, parentFolderRoute } from "../components/DocumentTopbar";
import { DocumentConnectionBanner } from "../components/DocumentConnectionBanner";
import { UnconfirmedEditsLostAlert } from "../components/UnconfirmedEditsLostAlert";
import { DocumentLoadErrorView } from "../components/DocumentLoadErrorView";
import { DocumentCanvas } from "../components/DocumentCanvas";
import type { SectionArrowExit } from "../components/sectionEdge";
import { runExtendedCursorExit } from "../components/crossSectionSelection";
import { SharedDraftBanner } from "../components/SharedDraftBanner";
import { useForcePublish } from "../hooks/useForcePublish";
import { buildUnpublishedHistoryRow } from "../models/unpublished-history";
import { connectionBannerInfo } from "../services/crdt-connection-ux";
import { DocumentFooter } from "../components/DocumentFooter";
import { DocumentHistory } from "../components/DocumentHistory";
import DocumentDiagnostics from "../components/DocumentDiagnostics";
import { AdminOverwriteMarkdownModal } from "../components/AdminOverwriteMarkdownModal";
import { SectionEditRejectedModal } from "../components/SectionEditRejectedModal";
import { useCrossSectionCopy } from "../hooks/useCrossSectionCopy";
import { useDocumentWebSocket } from "../hooks/useDocumentWebSocket";
import { useDocumentActivity } from "../hooks/useDocumentActivity";
import { DocumentActivityIndicator } from "../components/DocumentActivityIndicator";
import {
  DocumentSectionNav,
  DocumentSectionNavOverlay,
  type DocumentSectionNavItem,
} from "../components/DocumentSectionNav";
import { pickTopViewportSection, useSectionViewportVisibility } from "../hooks/useTopViewportSection";
import { DocumentResourceModel } from "../models/document-resource-model";
import {
  sectionHeadingKey,
  sectionGlobalKey,
  type DocumentReplacementNoticePayload,
} from "../types/shared.js";
import {
  type WorkspaceSectionDto,
  headingPathToLabel,
  BEFORE_FIRST_HEADING_KEY,
  getSectionFragmentKey,
  formatRelativeAgeFromMs,
  getDocDisplayName,
  headingText,
  isDocumentEffectivelyEmpty,
} from "./document-page-utils";
import { useDocumentSessionController } from "../hooks/useDocumentSessionController";
import { useDocLayoutMode } from "../hooks/useDocLayoutMode";
import { useEditorWindowEviction } from "../hooks/useEditorRegistry";
import { useLiveSectionReplica } from "../hooks/useLiveSectionReplica";
import { useActiveEditors } from "../hooks/useActiveEditors";
import { useDocumentPresenceModel } from "../presence/useDocumentPresenceModel";
import { useCurrentUser } from "../contexts/CurrentUserContext";
import {
  EditorSessionCommandsProvider,
  useEditorSessionCommandsValue,
} from "../contexts/EditorSessionCommandsContext";
import { SectionAltJump, type SectionAltJumpHost } from "../components/SectionAltJump";
import { DocumentPaperHeader } from "../components/DocumentPaperHeader";
import type { DocumentAction } from "../components/DocumentActions";
import { ShareTargetDialog } from "../components/ShareTargetDialog";
import { CanonicalWriteFailureDialog } from "../components/CanonicalWriteFailureDialog";
import {
  DocumentPaperStickyHeader,
  docPaperSectionScrollOffsetPx,
} from "../components/DocumentPaperStickyHeader";
import {
  DocumentWholeReadNotes,
  type AgentDocumentRead,
  type AgentSectionRead,
} from "../components/DocumentAgentReadNotes";
import { apiClient, resolveWriterId, CanonicalWriteFailedError } from "../services/api-client";
import { unwrapLiveEditorBindingForMilkdown, type ClaimedSection, type LiveEditorBinding } from "../services/live-section-replica";
import {
  SectionId,
  syntheticBeforeFirstHeadingSeed,
  type RenderSectionRef,
  type WorkspaceSectionLockSignal,
} from "../types/live-sections";
import {
  deriveWorkspaceBootstrap,
  deriveWorkspaceSectionLockSignals,
  seedMarkdownFor,
  lockSignalFor,
  dtoToRenderRef,
} from "./cold-bootstrap";
import { useSplitCaretHandoff } from "../hooks/useSplitCaretHandoff";
import { SectionHoverProvider } from "../contexts/SectionHoverContext";
import { useDocSaveStatusInputs } from "../hooks/useDocSaveStatusInputs";
import { resolveTransportStatus } from "../services/section-save-state";
import {
  EphemeralSessionAuthorshipLedger,
  type LocalEditOriginSink,
  type SessionAuthorshipView,
} from "../status/sessionAuthorship";
import { copyTextToClipboard } from "../utils/copy-text";
import {
  focusedSection,
  onActivateRow,
  type EditPipe,
} from "../status/live-document-session";
import type { CrdtConnectionState } from "../services/crdt-provider";
import { DocPath, HeadingLevel } from "../types/shared";

const NO_CLAIMED_SECTIONS: readonly ClaimedSection[] = [];

function topbarConnectionState(pipe: EditPipe): CrdtConnectionState {
  switch (pipe.phase) {
    case "live":
      return "connected";
    case "connecting":
      return "connecting";
    case "reconnecting":
      return "reconnecting";
    case "error":
      return "error";
    case "stalled":
      return "connected";
  }
}

interface DocumentPageProps {
  docPath: DocPath;
  /** Rendered in DocumentTopbar before History (e.g. view-mode toggle). */
  toolbarAccessory?: ReactNode;
}

export function DocumentPage({ docPath, toolbarAccessory }: DocumentPageProps) {
  const navigate = useNavigate();
  const layoutOutlet = useOutletContext<AppLayoutOutletContext | undefined>();

  const [sections, setSections] = useState<WorkspaceSectionDto[]>([]);
  const [canWriteDocument, setCanWriteDocument] = useState<boolean | null>(null);
  const [sectionsLoading, setSectionsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState("");
  const [renameError, setRenameError] = useState<string | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [moveError, setMoveError] = useState<string | null>(null);
  const [deleteWriteFailure, setDeleteWriteFailure] = useState<string | null>(null);
  const [pathCopied, setPathCopied] = useState(false);
  const pathCopiedTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const paperHeaderRef = useRef<HTMLDivElement>(null);
  const layoutMode = useDocLayoutMode();
  const setDocLayoutNarrow = layoutOutlet?.setDocLayoutNarrow;
  useLayoutEffect(() => {
    if (!setDocLayoutNarrow) return;
    setDocLayoutNarrow(layoutMode === "narrow");
    return () => setDocLayoutNarrow(false);
  }, [layoutMode, setDocLayoutNarrow]);
  const [sectionNavOverlayOpen, setSectionNavOverlayOpen] = useState(false);
  const [showHistory, setShowHistory] = useState(false);
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [showOverwrite, setShowOverwrite] = useState(false);
  const [historyVersionSeedingOverwrite, setHistoryVersionSeedingOverwrite] = useState<{ sha: string; markdown: string } | null>(null);
  const [showShareDialog, setShowShareDialog] = useState(false);
  const [loadDurationMs, setLoadDurationMs] = useState<number | null>(null);
  const loadStartedAtRef = useRef<number | null>(null);

  const [replacementNotice, setReplacementNotice] = useState<DocumentReplacementNoticePayload | null>(null);
  const handleDocumentReplacementNotice = useCallback(
    (payload: DocumentReplacementNoticePayload) => setReplacementNotice(payload),
    [],
  );

  const [editAccessError, setEditAccessError] = useState<string | null>(null);

  const sectionsContainerRef = useRef<HTMLDivElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const paperRef = useRef<HTMLDivElement>(null);
  const resourceModel = useMemo(() => new DocumentResourceModel(), []);
  const requestedDocPathRef = useRef(docPath);
  requestedDocPathRef.current = docPath;

  const loadSections = useCallback(async (docPath: DocPath): Promise<WorkspaceSectionDto[]> => {
    loadStartedAtRef.current = Date.now();
    setLoadDurationMs(null);
    setSectionsLoading(true);
    setError(null);
    try {
      const nextSections = await resourceModel.loadSections(docPath);
      if (requestedDocPathRef.current !== docPath) return nextSections;
      setCanWriteDocument(resourceModel.canWriteDocument);
      setSections(nextSections);
      return nextSections;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return [];
    } finally {
      if (loadStartedAtRef.current !== null) {
        setLoadDurationMs(Date.now() - loadStartedAtRef.current);
      }
      setSectionsLoading(false);
    }
  }, [resourceModel]);

  const handleLiveSessionReinit = useCallback(() => {
    void loadSections(docPath);
  }, [docPath, loadSections]);
  const handleLiveSessionEnded = useCallback((completeSessionEndHandoff: () => void) => {
    if (sectionsLoading) {
      completeSessionEndHandoff();
      return;
    }
    resourceModel.loadSections(docPath).then(
      (nextSections) => {
        if (requestedDocPathRef.current !== docPath) {
          completeSessionEndHandoff();
          return;
        }
        setCanWriteDocument(resourceModel.canWriteDocument);
        setSections(nextSections);
        setError(null);
        completeSessionEndHandoff();
      },
      (err) => {
        setError(err instanceof Error ? err.message : String(err));
        completeSessionEndHandoff();
      },
    );
  }, [docPath, resourceModel, sectionsLoading]);
  // 4026: the document was deleted out from under this tab. There is nothing to
  // reseed and nothing to edit — leave for the parent folder rather than sitting
  // on a document that no longer exists.
  const handleDocumentDeleted = useCallback(() => {
    navigate(parentFolderRoute(docPath), { replace: true });
  }, [navigate, docPath]);
  const caretHandoff = useSplitCaretHandoff();
  const liveReplica = useLiveSectionReplica({
    docPath,
    onSessionEnded: handleLiveSessionEnded,
    // 4022 restore / 4024 force-rebuild: the hook replaces the live pipeline;
    // reseed canonical so cold previews reflect the replaced content.
    onSessionReinit: handleLiveSessionReinit,
    onDocumentReplacementNotice: handleDocumentReplacementNotice,
    onDocumentDeleted: handleDocumentDeleted,
    caretFrameHooks: caretHandoff.caretFrameHooks,
  });
  const liveReplicaReadyRef = useRef(false);
  useEffect(() => { liveReplicaReadyRef.current = liveReplica.bound; }, [liveReplica.bound]);

  const workspaceSeeds = useMemo(() => deriveWorkspaceBootstrap(sections), [sections]);
  const sectionLockSignals = useMemo(() => deriveWorkspaceSectionLockSignals(sections), [sections]);
  const sectionLockSignalsRef = useRef<WorkspaceSectionLockSignal[]>([]);
  useEffect(() => { sectionLockSignalsRef.current = sectionLockSignals; }, [sectionLockSignals]);

  const isEditing = liveReplica.session.kind === "editing";
  const coldRenderRefs = useMemo<readonly RenderSectionRef[]>(() => {
    if (sections.length > 0) return sections.map(dtoToRenderRef);
    if (isEditing) return [syntheticBeforeFirstHeadingSeed().ref];
    return [];
  }, [sections, isEditing]);
  const baseRenderRows = useMemo<readonly RenderSectionRef[]>(
    () => (liveReplica.bound ? liveReplica.topology : coldRenderRefs),
    [liveReplica.bound, liveReplica.topology, coldRenderRefs],
  );

  const lastEditorByKey = useMemo(() => {
    const map = new Map<string, NonNullable<WorkspaceSectionDto["last_editor"]>>();
    for (const s of sections) {
      if (s.last_editor) map.set(getSectionFragmentKey(s), s.last_editor);
    }
    return map;
  }, [sections]);
  const getLastEditor = useCallback(
    (fragmentKey: string) => lastEditorByKey.get(fragmentKey),
    [lastEditorByKey],
  );

  const getActiveEditors = useActiveEditors(liveReplica.awareness, liveReplica.bound);
  const publishDecision = liveReplica.replica?.getPublishDecision() ?? null;

  // Shared-draft banner inputs (FP4-FP6). The bound proposal id, its claimed
  // changed-section count, and the actively-edited count all come from the ONE
  // live replica (the server's authoritative wire state) — no second client-side
  // source of truth. The banner shows only when a proposal is actually bound.
  const boundProposalId = liveReplica.bound
    ? (liveReplica.replica?.getBoundProposalId() ?? null)
    : null;
  const changedSectionCount = liveReplica.replica?.getChangedSectionCount() ?? 0;
  const activelyEditedCount = liveReplica.replica?.getActivelyEditedSectionKeys().length ?? 0;
  const claimedSections = boundProposalId
    ? (liveReplica.replica?.getClaimedSections() ?? NO_CLAIMED_SECTIONS)
    : NO_CLAIMED_SECTIONS;
  // Unpublished-history row built from the ordered live proposal snapshot (FP15).
  const unpublishedHistoryRow = boundProposalId
    ? buildUnpublishedHistoryRow(boundProposalId, claimedSections)
    : null;
  const changedFragmentKeys = useMemo(
    () => new Set(claimedSections.flatMap((claim) => (claim.fragmentKey ? [claim.fragmentKey] : []))),
    [claimedSections],
  );

  const getLiveBinding = useCallback(
    (fragmentKey: string): LiveEditorBinding | undefined => {
      const replica = liveReplica.replica;
      if (!liveReplica.bound || !replica) return undefined;
      return replica.findInTopology(SectionId.brand(fragmentKey))?.createEditorBinding();
    },
    [liveReplica.replica, liveReplica.bound],
  );

  const getLiveMarkdown = useCallback(
    (fragmentKey: string): string | undefined => {
      const replica = liveReplica.replica;
      if (!liveReplica.bound || !replica) return undefined;
      return replica.findInTopology(SectionId.brand(fragmentKey))?.readMarkdown();
    },
    [liveReplica],
  );

  const {
    bootstrapFocusedSectionIndex,
    setBootstrapFocusedSectionIndex,
    readyEditors,
    setReadyEditors,
    proposalMode,
    activeProposal,
    activeProposalStatus,
    proposalIntent,
    canEditProposalScope,
    creatingProposal,
    acquiringLocks,
    publishingProposal,
    cancellingProposal,
    proposalScopeMutationInFlight,
    panelError,
    selectedProposalSectionKeys,
    proposalSectionConflicts,
    proposalOverlayVersion,
    proposalSectionsRef,
    editorRefs,
    pendingCaretTargetRef,
    mouseDownPosRef,
    isSectionBlocked,
    canFocusSection,
    publishViewingSection,
    startManualPublish,
    acquireProposalLocks,
    commitActiveProposal,
    cancelActiveProposal,
    applyProposalSectionAvailabilityEvent,
    updateProposalIntent,
    toggleProposalSection,
    removeProposalSection,
    handleProposalSectionChange,
    handleCursorExit,
    setEditorRef,
  } = useDocumentSessionController({
    docPath,
    sections: baseRenderRows,
    workspaceSections: sections,
    setError,
    loadSections,
    liveReplica,
  });
  const clientInstanceId = liveReplica.clientInstanceId;

  const sectionsRef = useRef<readonly RenderSectionRef[]>([]);

  const renderSections = useMemo<readonly RenderSectionRef[]>(() => {
    if (proposalMode && activeProposalStatus === "inprogress") return coldRenderRefs;
    return baseRenderRows;
  }, [proposalMode, activeProposalStatus, coldRenderRefs, baseRenderRows]);

  const getProposalOverlayMarkdown = useCallback(
    (ref: RenderSectionRef): string | undefined => {
      const key = sectionGlobalKey(docPath, [...ref.headingPath]);
      if (!selectedProposalSectionKeys.has(key)) return undefined;
      return proposalSectionsRef.current.get(key)?.content;
    },
    [docPath, selectedProposalSectionKeys, proposalSectionsRef, proposalOverlayVersion],
  );
  const getDisplayMarkdown = useCallback(
    (ref: RenderSectionRef): string => {
      if (proposalMode) {
        return getProposalOverlayMarkdown(ref) ?? seedMarkdownFor(workspaceSeeds, ref.id) ?? "";
      }
      return liveReplica.paintMarkdown(ref.id, seedMarkdownFor(workspaceSeeds, ref.id) ?? "");
    },
    [proposalMode, getProposalOverlayMarkdown, workspaceSeeds, liveReplica.paintMarkdown],
  );

  useEffect(() => {
    sectionsRef.current = renderSections;
  }, [renderSections]);

  const liveFocusedSection = focusedSection(liveReplica.session);
  const effectiveFocusedIndex = useMemo(() => {
    if (proposalMode) return bootstrapFocusedSectionIndex;
    if (liveFocusedSection === null) return null;
    const idx = renderSections.findIndex((s) => s.id === liveFocusedSection);
    return idx >= 0 ? idx : null;
  }, [proposalMode, liveFocusedSection, bootstrapFocusedSectionIndex, renderSections]);

  // Focus identity as a raw fragment key (live: SectionId; cold: derived from
  // the stored cold index) — the currency for hover/mount/eviction windows.
  // Positions are derived from the ordered rows per pass, never stored.
  const focusedFragmentKey = useMemo(() => {
    if (effectiveFocusedIndex === null) return null;
    const row = renderSections[effectiveFocusedIndex];
    return row ? SectionId.text(row.id) : null;
  }, [effectiveFocusedIndex, renderSections]);

  useEffect(() => {
    if (!liveReplica.bound || focusedFragmentKey === null) return;
    const replica = liveReplica.replica;
    if (!replica) return;
    if (replica.findInTopology(SectionId.brand(focusedFragmentKey))) return;
    const row = renderSections.find((section) => SectionId.text(section.id) === focusedFragmentKey);
    const label = row && row.headingPath.length > 0
      ? row.headingPath.join(" > ")
      : "the before-first-heading section";
    setEditAccessError(
      `Cannot edit “${label}”. That section is not in the live document, so editing it was refused.`,
    );
  }, [liveReplica.bound, liveReplica.replica, liveReplica.topology, focusedFragmentKey, renderSections]);

  // Evict ready editors outside the mount window around the focused FRAGMENT.
  useEditorWindowEviction(renderSections, focusedFragmentKey, setReadyEditors);

  caretHandoff.configRef.current = {
    editorMode: isEditing,
    focusedFragmentKey,
    topology: liveReplica.topology,
    getView: (fk) => editorRefs.current.get(fk)?.getView() ?? null,
    readFragment: (fk) => {
      const replica = liveReplica.replica;
      if (!liveReplica.bound || !replica) return null;
      const binding = replica.findInTopology(SectionId.brand(fk))?.createEditorBinding();
      if (!binding) return null;
      const { doc } = unwrapLiveEditorBindingForMilkdown(binding);
      if (!doc.share.has(fk)) return null;
      return doc.getXmlFragment(fk);
    },
    onRetarget: (plan) => {
      if (plan.action === "follow-promotion") {
        liveReplica.retargetCaret(plan.sectionId, {
          slot: plan.slot,
          offset: plan.offset,
          fingerprint: plan.fingerprint,
        });
        return;
      }
      liveReplica.retargetCaret(plan.sectionId, {
        slot: plan.slot,
        offset: plan.offset,
      });
    },
  };

  const [injectedSections, setInjectedSections] = useState<
    Map<string, { writerDisplayName: string; injectedAtMs: number; sectionLabel: string }>
  >(new Map());

  const onSectionsInjectedByProposal = useCallback((headingPaths: string[][], writerDisplayName: string) => {
    const injectedAtMs = Date.now();
    setInjectedSections((prev) => {
      const next = new Map(prev);
      for (const hp of headingPaths) {
        const key = sectionHeadingKey(hp);
        const sectionLabel = headingPathToLabel(hp);
        next.set(key, { writerDisplayName, injectedAtMs, sectionLabel });
      }
      return next;
    });
    for (const hp of headingPaths) {
      const key = sectionHeadingKey(hp);
      setTimeout(() => {
        setInjectedSections((prev) => {
          const entry = prev.get(key);
          if (!entry || entry.injectedAtMs !== injectedAtMs) return prev;
          const next = new Map(prev);
          next.delete(key);
          return next;
        });
      }, 5000);
    }
  }, []);

  const injectedByLabel = useMemo(() => {
    const map = new Map<string, string>();
    for (const { sectionLabel, writerDisplayName } of injectedSections.values()) {
      map.set(sectionLabel, writerDisplayName);
    }
    return map;
  }, [injectedSections]);

  const [sectionEditRejection, setSectionEditRejection] = useState<
    import("../types/shared").SectionEditRejectedEvent | null
  >(null);
  const rejectionFocusMemoryRef = useRef<{ fragmentKey: string; rowIndex: number } | null>(null);
  const onSectionEditRejected = useCallback(
    (event: import("../types/shared").SectionEditRejectedEvent) => {
      if (focusedFragmentKey !== null) {
        const rowIndex = sectionsRef.current.findIndex(
          (r) => SectionId.text(r.id) === focusedFragmentKey,
        );
        rejectionFocusMemoryRef.current = { fragmentKey: focusedFragmentKey, rowIndex };
      } else {
        rejectionFocusMemoryRef.current = null;
      }
      setSectionEditRejection(event);
    },
    [focusedFragmentKey],
  );

  const {
    recentlyChangedSections,
    recentlyChangedByLabel,
    agentReads,
    pendingProposalIndicatorsRef,
    coldPendingByFragmentKey,
    documentActivity: documentActivitySnapshot,
  } = useDocumentWebSocket({
    docPath,
    clientInstanceId,
    liveReplicaReadyRef,
    loadSections,
    setError,
    onSectionsInjectedByProposal,
    onProposalSectionAvailability: applyProposalSectionAvailabilityEvent,
    onSectionEditRejected,
  });
  const visibleAgentReads = useMemo(
    () => [...agentReads].sort(
      (a, b) => a.occurred_at_ms - b.occurred_at_ms,
    ),
    [agentReads],
  );
  const documentReadNotes = useMemo(
    () => visibleAgentReads.filter(
      (read): read is AgentDocumentRead => read.kind === "document_read",
    ),
    [visibleAgentReads],
  );
  const agentReadsBySectionKey = useMemo(() => {
    const bySection = new Map<string, AgentSectionRead[]>();
    for (const read of visibleAgentReads) {
      if (read.kind !== "section_read") continue;
      const key = sectionHeadingKey(read.heading_path);
      const existing = bySection.get(key);
      if (existing) existing.push(read);
      else bySection.set(key, [read]);
    }
    return bySection;
  }, [visibleAgentReads]);

  // Document presence model — shared by the narrative activity line in both
  // paper headers. Fed the server's complete `document:activity` snapshot
  // plus the authenticated local user.
  const currentUser = useCurrentUser();
  const presenceModel = useDocumentPresenceModel({
    activity: documentActivitySnapshot,
    currentUser,
  });
  const shareAvailable = currentUser?.auth_source !== "share" && layoutOutlet?.singleUser === false;

  const sectionUncommitted = useCallback(
    (fragmentKey: string): boolean => {
      const replica = liveReplica.replica;
      if (liveReplica.bound && replica) {
        return replica.isPending(SectionId.brand(fragmentKey));
      }
      // Cold hint path: app-WS section:pending/settled while no live authority.
      return coldPendingByFragmentKey.has(fragmentKey);
    },
    [liveReplica, coldPendingByFragmentKey],
  );

  const crdtBanner = connectionBannerInfo(
    liveReplica.session,
    liveReplica.editDelivery,
    liveReplica.resentEditsConfirmedCount,
  );
  const focusedHeadingPath = effectiveFocusedIndex !== null && renderSections[effectiveFocusedIndex]
    ? [...renderSections[effectiveFocusedIndex].headingPath]
    : null;

  const navItems = useMemo<DocumentSectionNavItem[]>(
    () =>
      renderSections
        .filter((s) => s.headingPath.length > 0)
        .map((s) => ({
          fragmentKey: SectionId.text(s.id),
          heading: headingText([...s.headingPath]),
          headingLevel:
            s.headingLevel === HeadingLevel.beforeFirstHeading ? HeadingLevel.parse(1) : s.headingLevel,
          headingPath: [...s.headingPath],
        })),
    [renderSections],
  );
  const navVisibilityByFragmentKey = useSectionViewportVisibility(
    scrollContainerRef,
    renderSections.length,
  );
  const navEditingFragmentKey =
    isEditing && effectiveFocusedIndex !== null && renderSections[effectiveFocusedIndex]
      ? SectionId.text(renderSections[effectiveFocusedIndex].id)
      : null;
  const currentSectionPick = pickTopViewportSection(navVisibilityByFragmentKey, navItems);
  const handleNavigateToSection = useCallback((fragmentKey: string) => {
    const container = scrollContainerRef.current;
    if (!container) return;
    let target: HTMLElement | null = null;
    for (const el of container.querySelectorAll<HTMLElement>("[data-fragment-key]")) {
      if (el.getAttribute("data-fragment-key") === fragmentKey) {
        target = el;
        break;
      }
    }
    if (!target) return;
    const top =
      container.scrollTop + (target.getBoundingClientRect().top - container.getBoundingClientRect().top);
    container.scrollTo({
      top: Math.max(0, top - docPaperSectionScrollOffsetPx()),
      behavior: "smooth",
    });
  }, []);
  const handleNavigateToTop = useCallback(() => {
    scrollContainerRef.current?.scrollTo({ top: 0, behavior: "smooth" });
  }, []);

  const transferServiceRef = useRef<SectionTransferService | null>(null);
  const activeTransport = liveReplica.editorTransport;
  if (activeTransport && !transferServiceRef.current) {
    transferServiceRef.current = new SectionTransferService({
      transport: activeTransport,
      getSections: () => sectionsRef.current.map(s => ({
        heading_path: [...s.headingPath],
        fragment_key: SectionId.text(s.id),
        locked: lockSignalFor(sectionLockSignalsRef.current, s.id)?.locked ?? false,
        blockState: isSectionBlocked(SectionId.text(s.id)),
      })),
      getProposalIndicators: () => pendingProposalIndicatorsRef.current.map(p => ({
        sectionKey: p.sectionKey,
        writerDisplayName: p.writerDisplayName,
      })),
    });
  }
  if (!activeTransport) transferServiceRef.current = null;

  const { dragOverFragmentKey } = useSectionDragDrop({
    containerRef: sectionsContainerRef,
    transferService: transferServiceRef.current,
    getHeadingPath: (fk) => {
      const s = sectionsRef.current.find((row) => SectionId.text(row.id) === fk);
      return s ? [...s.headingPath] : null;
    },
    hasEditor: (fk) => editorRefs.current.has(fk),
    getSectionContent: (fk) => {
      const s = sectionsRef.current.find((row) => SectionId.text(row.id) === fk);
      return s ? getDisplayMarkdown(s) : null;
    },
    onTransferComplete: (result) => {
      if (!result.success && result.error) setMoveError(result.error);
      else if (result.success) setMoveError(null);
    },
  });

  // Copy rows carry each render row's CURRENT display markdown (overlay /
  // live / seed via the page selector), keyed by fragment identity.
  const copyDisplayRows = useMemo(
    () =>
      renderSections.map((ref) => ({
        fragment_key: SectionId.text(ref.id),
        displayMarkdown: getDisplayMarkdown(ref),
      })),
    [renderSections, getDisplayMarkdown],
  );
  useCrossSectionCopy({
    containerRef: sectionsContainerRef,
    displayRows: copyDisplayRows,
    editorRefs,
    getLiveMarkdown,
  });

  useEffect(() => {
    rememberRecentDoc(docPath);
  }, [docPath]);

  useEffect(() => {
    return () => {
      if (pathCopiedTimeoutRef.current) {
        clearTimeout(pathCopiedTimeoutRef.current);
      }
    };
  }, []);

  // Initial canonical load. The live replica connects its observer socket on
  // mount by itself — there is no separate observer to start here.
  useEffect(() => {
    setCanWriteDocument(null);
  }, [docPath]);

  useEffect(() => {
    void loadSections(docPath);
  }, [docPath, loadSections]);

  const docTitle = getDocDisplayName(docPath);

  const publishPaused = liveReplica.publishPaused;
  const { forcePublishing, lastOutcome: forcePublishOutcome, forcePublish } = useForcePublish(docPath);
  const sectionAltJumpHostRef = useRef<SectionAltJumpHost | null>(null);
  const sectionAltJump = useMemo(() => new SectionAltJump(sectionAltJumpHostRef), []);
  sectionAltJumpHostRef.current = {
    sections: () => sectionsRef.current,
    canFocus: (section) => canFocusSection(section),
    getHandle: (fragmentKey) => editorRefs.current.get(fragmentKey) ?? null,
    proposalMode: () => proposalMode,
    focusLive: (section) => liveReplica.focusSection(section.id),
    focusProposal: (section) => {
      const rows = sectionsRef.current;
      const idx = rows.findIndex((row) => SectionId.equals(row.id, section.id));
      if (idx < 0) return;
      pendingCaretTargetRef.current = null;
      setBootstrapFocusedSectionIndex(idx);
      publishViewingSection(SectionId.text(section.id));
    },
  };
  const editorSessionCommands = useEditorSessionCommandsValue({
    boundProposalId,
    forcePublishing,
    publishPaused,
    forcePublish,
    jumpSection: sectionAltJump.jump,
  });
  const authorshipLedger = useMemo(() => new EphemeralSessionAuthorshipLedger(), []);
  const localEditSink: LocalEditOriginSink = authorshipLedger;
  useDocumentGripDragSession({
    canvasScrollRef: scrollContainerRef,
    sectionListRef: sectionsContainerRef,
    sections: renderSections,
    editorRefs,
    transferService: transferServiceRef.current,
    readyEditors,
    recordLocalEdit: (fragmentKey) => localEditSink.recordLocalEdit(fragmentKey),
    onMoveRefused: (message) => setMoveError(message),
  });
  const authorshipView: SessionAuthorshipView = authorshipLedger;
  const saveStatus = useDocSaveStatusInputs(
    {
      allReceived: liveReplica.allReceived,
      pendingSectionKeys: liveReplica.replica?.getPendingSectionKeys() ?? [],
      backendError: liveReplica.transportError,
    },
    isEditing,
    authorshipView,
  );
  const reportFocusedDocTabEditState = layoutOutlet?.reportFocusedDocTabEditState;
  const clearFocusedDocTabEditState = layoutOutlet?.clearFocusedDocTabEditState;
  useEffect(() => {
    if (!reportFocusedDocTabEditState || !clearFocusedDocTabEditState) {
      return;
    }
    reportFocusedDocTabEditState(docPath, {
      hasUnpublishedChanges: hasUnpublishedChangesOnThisPage(
        liveReplica.bound,
        changedSectionCount,
      ),
      hasInFlightEdits: hasInFlightEditsOnThisPage(
        saveStatus.allReceived,
        saveStatus.hasLocalUncommittedEdits,
      ),
    });
    return () => {
      clearFocusedDocTabEditState(docPath);
    };
  }, [
    docPath,
    reportFocusedDocTabEditState,
    clearFocusedDocTabEditState,
    liveReplica.bound,
    changedSectionCount,
    saveStatus.allReceived,
    saveStatus.hasLocalUncommittedEdits,
  ]);
  const topbarCrdtState = liveReplica.session.kind === "editing"
    ? topbarConnectionState(liveReplica.session.pipe)
    : "connected";
  const transportStatus = resolveTransportStatus(
    topbarCrdtState,
    publishPaused,
    isEditing,
    saveStatus.allReceived,
    saveStatus.hasLocalUncommittedEdits,
    saveStatus.hasInboundActivity,
    saveStatus.hadLocalEdits,
    saveStatus.backendError,
    liveReplica.editDelivery,
  );
  const documentActivity = useDocumentActivity(transportStatus);

  const focusFragmentAndSetCaretTarget = useCallback((fk: string, coords?: { x: number; y: number }) => {
    setEditAccessError(null);
    const pos = sectionsRef.current.findIndex((row) => SectionId.text(row.id) === fk);
    setBootstrapFocusedSectionIndex(pos >= 0 ? pos : fk === BEFORE_FIRST_HEADING_KEY ? 0 : null);
    pendingCaretTargetRef.current = { fragmentKey: fk, position: "start", coords };
    publishViewingSection(fk);
  }, [setBootstrapFocusedSectionIndex, pendingCaretTargetRef, publishViewingSection]);

  const handleFocusSection = useCallback((fk: string, _headingPath: string[], coords: { x: number; y: number }) => {
    focusFragmentAndSetCaretTarget(fk, coords);
  }, [focusFragmentAndSetCaretTarget]);

  const handleActivateRow = useCallback((fk: string, coords?: { x: number; y: number }) => {
    if (!coords) return;
    const command = onActivateRow(liveReplica.session, SectionId.brand(fk), coords, isSectionBlocked(fk));
    if (!command) return;
    if (command.type === "openEditor") {
      if (canWriteDocument !== true) return;
      liveReplica.openEditor(command.section, command.coords);
    } else liveReplica.moveCaretToPoint(command.section, command.coords);
  }, [liveReplica.session, liveReplica.openEditor, liveReplica.moveCaretToPoint, isSectionBlocked, canWriteDocument]);

  const dismissSectionEditRejection = useCallback(() => {
    setSectionEditRejection(null);
    const memory = rejectionFocusMemoryRef.current;
    rejectionFocusMemoryRef.current = null;
    if (!memory) return;
    const rows = sectionsRef.current;
    const currentIdx = rows.findIndex((r) => SectionId.text(r.id) === memory.fragmentKey);
    if (currentIdx >= 0 && canFocusSection(rows[currentIdx])) return;
    const anchor = currentIdx >= 0
      ? currentIdx
      : Math.max(0, Math.min(memory.rowIndex, rows.length - 1));
    for (let dist = 0; dist < rows.length; dist++) {
      const candidates = dist === 0 ? [anchor] : [anchor - dist, anchor + dist];
      for (const idx of candidates) {
        if (idx < 0 || idx >= rows.length) continue;
        const row = rows[idx];
        if (!canFocusSection(row)) continue;
        if (proposalMode) focusFragmentAndSetCaretTarget(SectionId.text(row.id));
        else liveReplica.moveCaretToEdge(row.id, "start", null);
        return;
      }
    }
  }, [canFocusSection, proposalMode, focusFragmentAndSetCaretTarget, liveReplica.moveCaretToEdge]);

  const handleSectionCursorExit = useCallback((fk: string, exit: SectionArrowExit) => {
    const rows = sectionsRef.current;
    const orderedKeys = rows.map((row) => SectionId.text(row.id));
    if (exit.extend) {
      runExtendedCursorExit({
        sourceFk: fk,
        exit,
        orderedKeys,
        canFocusKey: (key) => {
          const row = rows.find((r) => SectionId.text(r.id) === key);
          return canFocusSection(row);
        },
        getView: (key) => editorRefs.current.get(key)?.getView() ?? null,
        focusDest: (destFk) => {
          const dest = rows.find((row) => SectionId.text(row.id) === destFk);
          if (!dest) return;
          if (proposalMode) {
            const idx = rows.findIndex((row) => SectionId.text(row.id) === destFk);
            if (idx < 0) return;
            setBootstrapFocusedSectionIndex(idx);
            publishViewingSection(destFk);
            return;
          }
          liveReplica.focusSection(dest.id);
        },
      });
      return;
    }
    const pos = rows.findIndex((row) => SectionId.text(row.id) === fk);
    if (pos < 0) return;
    if (proposalMode) {
      handleCursorExit(pos, exit);
      return;
    }
    const target = rows[exit.toward === "up" ? pos - 1 : pos + 1];
    if (!target || !canFocusSection(target)) return;
    liveReplica.moveCaretToEdge(target.id, exit.toward === "up" ? "end" : "start", exit.column);
  }, [proposalMode, handleCursorExit, canFocusSection, liveReplica.moveCaretToEdge, liveReplica.focusSection, editorRefs, setBootstrapFocusedSectionIndex, publishViewingSection]);

  const handleDocumentBoundary = useCallback((boundary: "start" | "end") => {
    const rows = sectionsRef.current;
    let targetIdx = -1;
    if (boundary === "start") {
      for (let idx = 0; idx < rows.length; idx++) {
        if (canFocusSection(rows[idx])) { targetIdx = idx; break; }
      }
    } else {
      for (let idx = rows.length - 1; idx >= 0; idx--) {
        if (canFocusSection(rows[idx])) { targetIdx = idx; break; }
      }
    }
    if (targetIdx < 0) return;
    const targetFk = SectionId.text(rows[targetIdx].id);
    if (proposalMode) {
      setBootstrapFocusedSectionIndex(targetIdx);
      pendingCaretTargetRef.current = { fragmentKey: targetFk, position: boundary };
      publishViewingSection(targetFk);
      if (readyEditors.has(targetFk)) {
        requestAnimationFrame(() => {
          editorRefs.current.get(targetFk)?.focus(boundary);
          pendingCaretTargetRef.current = null;
        });
      }
    } else {
      liveReplica.moveCaretToEdge(rows[targetIdx].id, boundary, null);
    }
    if (boundary === "start") {
      handleNavigateToTop();
    } else {
      handleNavigateToSection(targetFk);
    }
  }, [canFocusSection, proposalMode, setBootstrapFocusedSectionIndex, pendingCaretTargetRef, publishViewingSection, readyEditors, editorRefs, liveReplica.moveCaretToEdge, handleNavigateToTop, handleNavigateToSection]);

  const handleEditorReady = useCallback((fk: string) => {
    setReadyEditors(prev => {
      if (prev.has(fk)) return prev;
      const next = new Set(prev);
      next.add(fk);
      return next;
    });
  }, []);

  const handleEditorUnready = useCallback((fk: string) => {
    setReadyEditors(prev => {
      if (!prev.has(fk)) return prev;
      const next = new Set(prev);
      next.delete(fk);
      return next;
    });
  }, []);

  const handleCrossSectionDrop = useCallback((target: RenderSectionRef, transfer: SectionTransfer) => {
    transfer.targetHeadingPath = [...target.headingPath];
    const srcSection = sectionsRef.current.find(s =>
      SectionId.text(s.id) === transfer.sourceFragmentKey,
    );
    if (srcSection) transfer.sourceHeadingPath = [...srcSection.headingPath];
    void transferServiceRef.current?.execute(transfer).then((result) => {
      if (!result) return;
      if (!result.success && result.error) setMoveError(result.error);
      else if (result.success) setMoveError(null);
    });
  }, []);

  // ── Render ───────────────────────────────────────────────

  // Document-not-found / error: show a non-document page instead of the white paper.
  // Non-404 failures must show the backend message (incl. stack) — never a generic substitute.
  if (!sectionsLoading && error) {
    return <DocumentLoadErrorView docPath={docPath} error={error} />;
  }

  const documentActions: DocumentAction[] = [
    {
      id: "rename",
      label: "Rename",
      onClick: () => {
        setRenameValue(docPath);
        setRenaming(true);
      },
    },
    {
      id: "export",
      label: "Export",
      onClick: () => {
        void (async () => {
          try {
            const { markdown } = await apiClient.getLiveMarkdown(docPath);
            const blob = new Blob([markdown], { type: "text/markdown" });
            const url = URL.createObjectURL(blob);
            const anchor = document.createElement("a");
            anchor.href = url;
            anchor.download = `${getDocDisplayName(docPath)}.md`;
            anchor.click();
            URL.revokeObjectURL(url);
          } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
          }
        })();
      },
    },
  ];
  if (shareAvailable) {
    documentActions.push({
      id: "share",
      label: "Share",
      onClick: () => setShowShareDialog(true),
    });
  }
  documentActions.push({
    id: "delete",
    label: "Delete",
    danger: true,
    onClick: () => {
      void (async () => {
        if (!window.confirm("Delete this document? This cannot be undone.")) return;
        setDeleteError(null);
        setDeleteWriteFailure(null);
        try {
          await resourceModel.deleteDocument(docPath);
          navigate(parentFolderRoute(docPath));
        } catch (err) {
          if (err instanceof CanonicalWriteFailedError) setDeleteWriteFailure(err.message);
          else setDeleteError(err instanceof Error ? err.message : String(err));
        }
      })();
    },
  });

  const documentTopbar = (
        <DocumentTopbar
          docPath={docPath}
          title={docTitle}
          layoutMode={layoutMode}
          pathCopied={pathCopied}
          onCopyPath={async () => {
            const didCopy = await copyTextToClipboard(docPath);
            if (!didCopy) return;
            setPathCopied(true);
            if (pathCopiedTimeoutRef.current) {
              clearTimeout(pathCopiedTimeoutRef.current);
            }
            pathCopiedTimeoutRef.current = setTimeout(() => setPathCopied(false), 1500);
          }}
          actions={documentActions}
          toolbarAccessory={toolbarAccessory}
          showHistory={showHistory}
          onToggleHistory={() => setShowHistory((v) => !v)}
          showDiagnostics={showDiagnostics}
          onToggleDiagnostics={() => setShowDiagnostics((v) => !v)}
          showOverwrite={showOverwrite}
          onToggleOverwrite={currentUser?.is_admin ? () => setShowOverwrite((v) => !v) : undefined}
          crdtState={topbarCrdtState}
          publishPaused={publishPaused}
          isEditing={isEditing}
          allReceived={saveStatus.allReceived}
          hasLocalUncommittedEdits={saveStatus.hasLocalUncommittedEdits}
          hasInboundActivity={saveStatus.hasInboundActivity}
          hadLocalEdits={saveStatus.hadLocalEdits}
          backendError={saveStatus.backendError}
          editDelivery={liveReplica.editDelivery}
          publishDecision={publishDecision}
        />
  );

  return (
    <SectionHoverProvider activeFragmentKey={focusedFragmentKey}>
    <DocumentActivityIndicator activity={documentActivity} />
    <div data-doc-layout={layoutMode} className="relative flex h-dvh min-h-0 flex-col overflow-hidden" style={{ background: "var(--color-page-bg)" }}>
      {layoutMode === "wide" ? (
        <DocumentPaperStickyHeader
          title={docTitle}
          presenceModel={presenceModel}
          currentUserId={currentUser?.id ?? null}
          documentActivity={documentActivitySnapshot}
          scrollContainerRef={scrollContainerRef}
          paperHeaderRef={paperHeaderRef}
          paperRef={paperRef}
        />
      ) : null}
      {layoutMode === "narrow" ? (
      <header className="doc-narrow-sticky">
      <div className="relative">
        {documentTopbar}
        <DocumentConnectionBanner banner={crdtBanner} onReconnect={liveReplica.reconnectEditorNow} />
      </div>

      <button
        type="button"
        className="doc-narrow-sticky__title"
        title={pathCopied ? "Copied" : "Copy document path"}
        aria-label={pathCopied ? "Path copied" : "Copy document path"}
        onClick={() => {
          void (async () => {
            const didCopy = await copyTextToClipboard(docPath);
            if (!didCopy) return;
            setPathCopied(true);
            if (pathCopiedTimeoutRef.current) {
              clearTimeout(pathCopiedTimeoutRef.current);
            }
            pathCopiedTimeoutRef.current = setTimeout(() => setPathCopied(false), 1500);
          })();
        }}
      >
        <span className="doc-narrow-sticky__doc-glyph" aria-hidden="true">
          <svg width="22" height="22" viewBox="0 0 16 16" fill="none">
            <path
              d="M4.25 2.4h5.15L12.6 5.7v7.75A1.15 1.15 0 0 1 11.45 14.6H4.25A1.15 1.15 0 0 1 3.1 13.45V3.55A1.15 1.15 0 0 1 4.25 2.4Z"
              stroke="currentColor"
              strokeWidth="1.35"
              strokeLinejoin="round"
            />
            <path
              d="M9.25 2.5v3.2h3.2"
              stroke="currentColor"
              strokeWidth="1.35"
              strokeLinejoin="round"
            />
          </svg>
        </span>
        <h1 className="doc-narrow-sticky__doc-title">
          <span className="doc-narrow-sticky__doc-title-text">{docTitle}</span>
          <span className="doc-narrow-sticky__doc-suffix">.md</span>
        </h1>
        {pathCopied ? (
          <span className="doc-narrow-sticky__doc-copied" aria-hidden="true">Copied</span>
        ) : null}
      </button>

      <button
        type="button"
        onClick={() => setSectionNavOverlayOpen(true)}
        className="doc-narrow-sticky__section"
        disabled={!currentSectionPick}
        aria-label={
          currentSectionPick
            ? `Section ${currentSectionPick.index + 1} of ${navItems.length}: ${navItems[currentSectionPick.index].heading}`
            : "Sections"
        }
      >
        {currentSectionPick ? (
          <>
            <span className="doc-narrow-sticky__section-count" aria-hidden="true">
              {currentSectionPick.index + 1}/{navItems.length}
            </span>
            <span className="doc-narrow-sticky__section-spacer" aria-hidden="true" />
            <span className="doc-narrow-sticky__section-level" aria-hidden="true">
              H{navItems[currentSectionPick.index].headingLevel}
            </span>
            <span
              className="doc-narrow-sticky__section-heading"
              data-heading-level={navItems[currentSectionPick.index].headingLevel}
            >
              {navItems[currentSectionPick.index].heading}
            </span>
            <span className="doc-narrow-sticky__section-chevron" aria-hidden="true">▾</span>
          </>
        ) : sectionsLoading ? (
          <>
            <span className="h-3 w-10 bg-slate-100 rounded-full animate-pulse self-center" aria-hidden="true" />
            <span className="h-3 w-36 bg-slate-100 rounded animate-pulse self-center" aria-hidden="true" />
          </>
        ) : null}
      </button>

      {boundProposalId ? (
        <div
          className="doc-narrow-sticky__draft-overlay flex items-center gap-2 px-4 py-1.5 text-xs bg-accent-light border-t border-accent-border"
          role="status"
          aria-live="polite"
          data-testid="shared-draft-compact-bar"
        >
          <span className="min-w-0 truncate font-medium text-accent-text">
            Draft — {changedSectionCount} changed
            {activelyEditedCount > 0 ? `, ${activelyEditedCount} editing` : ""}
          </span>
          <button
            type="button"
            className="ml-auto shrink-0 rounded bg-accent px-2.5 py-1 text-[11px] font-medium text-white transition-colors hover:opacity-90 disabled:opacity-50 disabled:cursor-not-allowed"
            disabled={forcePublishing || publishPaused}
            onClick={forcePublish}
          >
            {forcePublishing || publishPaused
              ? "Publishing…"
              : `Publish ${changedSectionCount}`}
          </button>
        </div>
      ) : null}
      </header>
      ) : (
      <div className="relative shrink-0">
        {documentTopbar}
        <DocumentConnectionBanner banner={crdtBanner} onReconnect={liveReplica.reconnectEditorNow} />
      </div>
      )}

      {/* Replacement notice — shown after a reconnect following restore/overwrite */}
      {replacementNotice && (
        <div className="replacement-notice-banner">
          <span>{replacementNotice.message}</span>
          <button onClick={() => setReplacementNotice(null)}>×</button>
        </div>
      )}

      {/* Version history panel */}
      {showHistory && (
        <div className="border-b border-[#eae7e2] bg-canvas-bg">
          <div className="max-w-[700px] mx-auto">
            <div className="flex items-center justify-between px-4 py-2 border-b border-[#f5f2ed]">
              <span className="text-xs font-bold text-text-primary">Version History</span>
              <button
                onClick={() => setShowHistory(false)}
                className="text-[11px] text-text-muted hover:text-text-primary"
              >
                Close
              </button>
            </div>
            <DocumentHistory
              docPath={docPath}
              unpublishedRow={unpublishedHistoryRow}
              onAdminEditThenRestore={currentUser?.is_admin ? setHistoryVersionSeedingOverwrite : undefined}
              onRestored={() => {
                setShowHistory(false);
                // Trigger a re-fetch of sections by re-navigating
                setSectionsLoading(true);
                resourceModel.loadSections(docPath).then(
                  (nextSections) => {
                    if (requestedDocPathRef.current !== docPath) {
                      setSectionsLoading(false);
                      return;
                    }
                    setCanWriteDocument(resourceModel.canWriteDocument);
                    setSections(nextSections);
                    setSectionsLoading(false);
                  },
                  () => { setSectionsLoading(false); },
                );
              }}
            />
          </div>
        </div>
      )}

      {/* Diagnostics modal */}
      {showDiagnostics && (
        <DocumentDiagnostics docPath={docPath} onClose={() => setShowDiagnostics(false)} />
      )}

      {/* Overwrite from Markdown modal */}
      {currentUser?.is_admin && showOverwrite && (
        <AdminOverwriteMarkdownModal docPath={docPath} onClose={() => setShowOverwrite(false)} />
      )}
      {currentUser?.is_admin && historyVersionSeedingOverwrite && (
        <AdminOverwriteMarkdownModal
          key={historyVersionSeedingOverwrite.sha}
          docPath={docPath}
          seedMarkdown={historyVersionSeedingOverwrite.markdown}
          seededFromHistoryVersionSha={historyVersionSeedingOverwrite.sha}
          onClose={() => setHistoryVersionSeedingOverwrite(null)}
        />
      )}

      {showShareDialog && (
        <ShareTargetDialog target={{ kind: "file", path: docPath }} onClose={() => setShowShareDialog(false)} />
      )}

      {/* Origin-only CRDT live-edit rejection modal */}
      {sectionEditRejection && (
        <SectionEditRejectedModal
          event={sectionEditRejection}
          onDismiss={dismissSectionEditRejection}
        />
      )}

      {currentUser?.auth_source === "share" ? (
        <div
          className="px-5 py-2 text-xs border-b border-[rgba(0,0,0,0.08)] bg-accent-light text-accent-text"
          data-testid="shared-document-banner"
        >
          You're viewing a shared document as {currentUser.displayName} —{" "}
          {currentUser.scope_action === "write" ? "you can edit this document." : "you can view this document."}
        </div>
      ) : null}

      {/* Canvas scroll area — min-h-0 so THIS is the scrollport sticky math uses */}
      <div
        ref={scrollContainerRef}
        className="flex-1 min-h-0 overflow-auto canvas-scroll px-5 pt-8 pb-24"
        style={{ background: "var(--color-page-bg)" }}
      >
        <div ref={sectionsContainerRef} className="doc-agent-read-stage mx-auto" style={{ maxWidth: "1400px" }}>
          <DocumentWholeReadNotes reads={documentReadNotes} />

          {/* Header row */}
          <div className="flex">
            <div className="doc-gutter-left" />
            <div ref={paperRef} className="doc-paper-col border-t border-[rgba(0,0,0,0.06)] rounded-t-sm pt-8 relative">
              <DocumentPaperHeader
                title={docTitle}
                docPath={docPath}
                layoutMode={layoutMode}
                presenceModel={presenceModel}
                currentUserId={currentUser?.id ?? null}
                documentActivity={documentActivitySnapshot}
                renaming={renaming}
                renameValue={renameValue}
                renameError={renameError}
                pathCopied={pathCopied}
                rootRef={paperHeaderRef}
                actions={documentActions}
                onRenameValueChange={setRenameValue}
                onCancelRename={() => { setRenaming(false); setRenameError(null); }}
                onSubmitRename={async () => {
                  if (!renameValue.trim()) return;
                  setRenameError(null);
                  try {
                    await resourceModel.renameDocument(docPath, DocPath.parse(renameValue.trim()));
                    setRenaming(false);
                  } catch (err) {
                    setRenameError(err instanceof Error ? err.message : String(err));
                  }
                }}
                onCopyPath={async () => {
                  const didCopy = await copyTextToClipboard(docPath);
                  if (!didCopy) return;
                  setPathCopied(true);
                  if (pathCopiedTimeoutRef.current) {
                    clearTimeout(pathCopiedTimeoutRef.current);
                  }
                  pathCopiedTimeoutRef.current = setTimeout(() => setPathCopied(false), 1500);
                }}
              />

              {canWriteDocument === false ? (
                <div
                  className="mb-4 border border-amber-200 bg-amber-50 px-4 py-2 rounded-sm text-xs text-amber-900"
                  role="status"
                >
                  You have read only access to this document, due to permissions settings.
                </div>
              ) : null}

              {/* Recently changed sections */}
              {recentlyChangedSections.length > 0 ? (
                <div className="flex flex-wrap gap-1.5 mb-4">
                  {recentlyChangedSections.sort((a, b) => b.changedAtMs - a.changedAtMs).map((entry) => (
                    <span key={entry.key} className="inline-flex items-center gap-1 text-[10px] font-medium text-agent-text bg-agent-light px-[7px] py-px rounded-sm">
                      {entry.label} ({entry.changedByName}, {formatRelativeAgeFromMs(entry.changedAtMs)})
                    </span>
                  ))}
                </div>
              ) : null}

              {/* Status / error */}
              {deleteError ? (
                <pre className="text-xs text-status-red mb-2 whitespace-pre-wrap break-words font-mono">
                  {deleteError}
                </pre>
              ) : null}
              {moveError ? (
                <pre className="text-xs text-status-red mb-2 whitespace-pre-wrap break-words font-mono">
                  {moveError}
                </pre>
              ) : null}
              {editAccessError ? (
                <pre className="text-xs text-status-red mb-2 whitespace-pre-wrap break-words font-mono" role="alert">
                  {editAccessError}
                </pre>
              ) : null}
              {liveReplica.unconfirmedEditsLost ? (
                <UnconfirmedEditsLostAlert
                  notice={liveReplica.unconfirmedEditsLost}
                  onDismiss={liveReplica.dismissUnconfirmedEditsLost}
                />
              ) : null}
              {liveReplica.transportError ? (
                <pre className="text-xs text-status-red mb-2 whitespace-pre-wrap break-words font-mono" role="alert">
                  {liveReplica.transportError}
                </pre>
              ) : null}
              {error ? (
                <pre className="text-xs text-status-red mb-2 whitespace-pre-wrap break-words font-mono">
                  {error}
                </pre>
              ) : null}

              {!sectionsLoading && isDocumentEffectivelyEmpty(renderSections, getDisplayMarkdown) && !isEditing && !error ? (
                <button
                  type="button"
                  className="text-sm text-text-muted italic hover:text-text-primary hover:underline cursor-text text-left block"
                  onClick={(e) => {
                    const firstKey = renderSections[0]
                      ? SectionId.text(renderSections[0].id)
                      : BEFORE_FIRST_HEADING_KEY;
                    if (proposalMode) {
                      if (canEditProposalScope && renderSections[0]) {
                        void toggleProposalSection(renderSections[0]);
                        return;
                      }
                      handleFocusSection(firstKey, [], { x: e.clientX, y: e.clientY });
                      return;
                    }
                    handleActivateRow(firstKey, { x: e.clientX, y: e.clientY });
                  }}
                >
                  Document is empty.
                </button>
              ) : null}
            </div>
            <div className="doc-gutter-right" />
          </div>

          {/* Live-owner boundary: keyed on the replica generation so a pipeline
              rebuild unmounts every editor/presence binding (running its
              cleanup against the still-alive old doc) in the same commit that
              first renders the replacement replica — before the hook's drain
              effect destroys the old Y.Doc. */}
          <EditorSessionCommandsProvider value={editorSessionCommands}>
          <DocumentCanvas
            key={`live-gen-${liveReplica.replicaGeneration}`}
            sections={renderSections}
            sectionsLoading={sectionsLoading}
            focusedFragmentKey={focusedFragmentKey}
            proposalMode={proposalMode}
            canEditProposalScope={canEditProposalScope}
            canEditProposalContent={activeProposalStatus === "inprogress"}
            proposalScopeMutationInFlight={proposalScopeMutationInFlight}
            selectedProposalSectionKeys={selectedProposalSectionKeys}
            proposalSectionConflicts={proposalSectionConflicts}
            docPath={docPath}
            recentlyChangedByLabel={recentlyChangedByLabel}
            injectedByLabel={injectedByLabel}
            agentReadsBySectionKey={agentReadsBySectionKey}
            dragOverFragmentKey={dragOverFragmentKey}
            isSectionBlocked={isSectionBlocked}
            publishPaused={publishPaused}
            session={liveReplica.session}
            transferService={transferServiceRef.current}
            readyEditors={readyEditors}
            getDisplayMarkdown={getDisplayMarkdown}
            getFragmentVersion={liveReplica.getFragmentVersion}
            getLiveBinding={getLiveBinding}
            getLastEditor={getLastEditor}
            getActiveEditors={getActiveEditors}
            publishDecision={publishDecision}
            sectionUncommitted={sectionUncommitted}
            changedFragmentKeys={changedFragmentKeys}
            localEditSink={localEditSink}
            mouseDownPosRef={mouseDownPosRef}
            onStartEditing={handleActivateRow}
            onFocusSection={handleFocusSection}
            onSetEditorRef={setEditorRef}
            onEditorReady={handleEditorReady}
            onEditorUnready={handleEditorUnready}
            onProposalSectionChange={handleProposalSectionChange}
            onToggleProposalSection={toggleProposalSection}
            onCursorExit={handleSectionCursorExit}
            onDocumentBoundary={handleDocumentBoundary}
            onCrossSectionDrop={handleCrossSectionDrop}
            caretRequest={liveReplica.pendingPlacement}
            onCaretPlaced={liveReplica.clearPendingPlacement}
            onEditBlocked={setEditAccessError}
          />
          </EditorSessionCommandsProvider>

          {/* Footer row — closes the paper */}
          <div className="flex">
            <div className="doc-gutter-left" />
            <div className="doc-paper-col border-b border-[rgba(0,0,0,0.06)] rounded-b-sm pb-16 min-h-[100px]" />
            <div className="doc-gutter-right" />
          </div>

        </div>
      </div>

      {/* Section navigation index — right-gutter panel (wide) / overlay (narrow) */}
      {layoutMode === "wide" ? (
        <DocumentSectionNav
          title={docTitle}
          items={navItems}
          editingFragmentKey={navEditingFragmentKey}
          visibilityByFragmentKey={navVisibilityByFragmentKey}
          changedFragmentKeys={changedFragmentKeys}
          onNavigate={handleNavigateToSection}
          onNavigateToTop={handleNavigateToTop}
          anchorRef={paperRef}
          scrollContainerRef={scrollContainerRef}
        />
      ) : sectionNavOverlayOpen ? (
        <DocumentSectionNavOverlay
          title={docTitle}
          items={navItems}
          editingFragmentKey={navEditingFragmentKey}
          visibilityByFragmentKey={navVisibilityByFragmentKey}
          changedFragmentKeys={changedFragmentKeys}
          onNavigate={(fragmentKey) => {
            handleNavigateToSection(fragmentKey);
            setSectionNavOverlayOpen(false);
          }}
          onNavigateToTop={() => {
            handleNavigateToTop();
            setSectionNavOverlayOpen(false);
          }}
          onClose={() => setSectionNavOverlayOpen(false)}
        />
      ) : null}

      <DocumentFooter
        docPath={docPath}
        session={liveReplica.session}
        headingLabel={focusedHeadingPath === null ? null : headingPathToLabel(focusedHeadingPath)}
        proposalMode={proposalMode}
        transportError={liveReplica.transportError}
        loadDurationMs={loadDurationMs}
      />

      {/* Shared-draft publish bar — floats over the bottom of the view only
          while a live inprogress proposal is bound to this document (FP7).
          Retained across an aborted/failed force-publish while the proposal
          stays in progress. */}
      {layoutMode === "wide" && boundProposalId ? (
        <SharedDraftBanner
          changedSectionCount={changedSectionCount}
          forcePublishing={forcePublishing}
          pauseActive={publishPaused}
          lastOutcome={forcePublishOutcome}
          onForcePublish={forcePublish}
        />
      ) : null}

      {/* Proposal floating panel (wide only) */}
      {layoutMode === "wide" ? (
      <ProposalPanel
        proposalMode={proposalMode}
        activeProposal={activeProposal}
        creatingProposal={creatingProposal}
        acquiringLocks={acquiringLocks}
        publishingProposal={publishingProposal}
        cancellingProposal={cancellingProposal}
        proposalScopeMutationInFlight={proposalScopeMutationInFlight}
        panelError={panelError}
        onStartManualPublish={startManualPublish}
        onAcquireLocks={acquireProposalLocks}
        onPublish={commitActiveProposal}
        onCancel={cancelActiveProposal}
        onRemoveProposalSection={removeProposalSection}
        proposalSectionConflicts={proposalSectionConflicts}
        proposalIntent={proposalIntent}
        canEditIntent={activeProposalStatus === "draft"}
        onProposalIntentChange={updateProposalIntent}
      />
      ) : null}

      {deleteWriteFailure ? (
        <CanonicalWriteFailureDialog
          operation="Delete document"
          error={deleteWriteFailure}
          onDismiss={() => setDeleteWriteFailure(null)}
        />
      ) : null}
    </div>
    </SectionHoverProvider>
  );
}
