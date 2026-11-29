import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useOutletContext } from "react-router-dom";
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
import { DocumentTopbar } from "../components/DocumentTopbar";
import { DocumentConnectionBanner } from "../components/DocumentConnectionBanner";
import { UnconfirmedEditsLostAlert } from "../components/UnconfirmedEditsLostAlert";
import { useDocumentActivity } from "../hooks/useDocumentActivity";
import { DocumentActivityIndicator } from "../components/DocumentActivityIndicator";
import { DocumentLoadingSkeleton } from "../components/DocumentLoadingSkeleton";
import { DocumentLoadErrorView } from "../components/DocumentLoadErrorView";
import { DocumentSectionRenderer } from "../components/DocumentSectionRenderer";
import type { SectionArrowExit } from "../components/sectionEdge";
import { runExtendedCursorExit, useCrossSectionSpanKeys } from "../components/crossSectionSelection";
import { docPaperSectionScrollOffsetPx } from "../components/DocumentPaperStickyHeader";
import { SharedDraftBanner } from "../components/SharedDraftBanner";
import { useForcePublish } from "../hooks/useForcePublish";
import { DocumentHistory } from "../components/DocumentHistory";
import { buildUnpublishedHistoryRow } from "../models/unpublished-history";
import { connectionBannerInfo } from "../services/crdt-connection-ux";
import { DocumentFooter } from "../components/DocumentFooter";
import DocumentDiagnostics from "../components/DocumentDiagnostics";
import { AdminOverwriteMarkdownModal } from "../components/AdminOverwriteMarkdownModal";
import { useCrossSectionCopy } from "../hooks/useCrossSectionCopy";
import { DocumentResourceModel } from "../models/document-resource-model";
import {
  sectionHeadingKey,
  sectionGlobalKey,
  type DocStructureNode,
} from "../types/shared.js";
import {
  type WorkspaceSectionDto,
  headingPathToLabel,
  BEFORE_FIRST_HEADING_KEY,
  shouldMountEditorForFragment,
  getSectionFragmentKey,
  formatRelativeAgeFromMs,
  getDocDisplayName,
  isDocumentEffectivelyEmpty,
  LOADING_REVEAL_DELAY_MS,
} from "./document-page-utils";
import { useDocumentSessionController } from "../hooks/useDocumentSessionController";
import { useEditorWindowEviction } from "../hooks/useEditorRegistry";
import { useLiveSectionReplica } from "../hooks/useLiveSectionReplica";
import { unwrapLiveEditorBindingForMilkdown, type ClaimedSection, type LiveEditorBinding } from "../services/live-section-replica";
import {
  SectionId,
  syntheticBeforeFirstHeadingSeed,
  type RenderSectionRef,
} from "../types/live-sections";
import {
  deriveWorkspaceBootstrap,
  deriveWorkspaceSectionLockSignals,
  seedMarkdownFor,
  lockSignalFor,
  dtoToRenderRef,
} from "./cold-bootstrap";
import { useSplitCaretHandoff } from "../hooks/useSplitCaretHandoff";
import { useDocumentWebSocket } from "../hooks/useDocumentWebSocket";
import { useGovernanceData } from "../hooks/useGovernanceData";
import { useBlameData } from "../hooks/useBlameData";
import { buildSectionAuthorshipTargets } from "../models/section-authorship-model";
import { GovernanceLeftGutter, type GovernanceInProgressProposal } from "../components/GovernanceLeftGutter";
import { GovernanceRightGutter } from "../components/GovernanceRightGutter";
import { AttributionOverlay } from "../components/AttributionOverlay";
import { SectionHoverProvider } from "../contexts/SectionHoverContext";
import { useCurrentUser } from "../contexts/CurrentUserContext";
import {
  EditorSessionCommandsProvider,
  useEditorSessionCommandsValue,
} from "../contexts/EditorSessionCommandsContext";
import { SectionAltJump, type SectionAltJumpHost } from "../components/SectionAltJump";
import { useDocSaveStatusInputs } from "../hooks/useDocSaveStatusInputs";
import { resolveTransportStatus } from "../services/section-save-state";
import {
  EphemeralSessionAuthorshipLedger,
  type LocalEditOriginSink,
  type SessionAuthorshipView,
} from "../status/sessionAuthorship";
import "../governance-gutters.css";
import { DocPath } from "../types/shared";
import {
  focusedSection,
  mountEditor,
  onActivateRow,
  rowReadOnly,
  type EditPipe,
} from "../status/live-document-session";
import type { CrdtConnectionState } from "../services/crdt-provider";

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

// ─── Component ───────────────────────────────────────────────────

interface GovernanceDocumentPageProps {
  docPath: DocPath;
  /** Rendered in DocumentTopbar before History (e.g. view-mode toggle). */
  toolbarAccessory?: ReactNode;
}

export function GovernanceDocumentPage({ docPath, toolbarAccessory }: GovernanceDocumentPageProps) {
  const layoutOutlet = useOutletContext<AppLayoutOutletContext | undefined>();

  // ── Section data ─────────────────────────────────────────
  const [sections, setSections] = useState<WorkspaceSectionDto[]>([]);
  const [canWriteDocument, setCanWriteDocument] = useState<boolean | null>(null);
  // Fresher REST rows fetched ONLY for section-keyed proposal/lock META while
  // the live replica is authoritative (gutters, lock signals). Never painted
  // as body and never adopted into `sections`/seeds — the live center stays on
  // replica display authority. Cleared when the live session ends (the normal
  // `loadSections` reload takes over again).
  const [liveMetaSections, setLiveMetaSections] = useState<WorkspaceSectionDto[] | null>(null);
  const [sectionsLoading, setSectionsLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [showHistory, setShowHistory] = useState(false);
  const [showDiagnostics, setShowDiagnostics] = useState(false);
  const [showOverwrite, setShowOverwrite] = useState(false);
  const [historyVersionSeedingOverwrite, setHistoryVersionSeedingOverwrite] = useState<{ sha: string; markdown: string } | null>(null);
  const [structureTree, setStructureTree] = useState<DocStructureNode[] | null>(null);
  const [showLoading, setShowLoading] = useState(false);
  const [loadDurationMs, setLoadDurationMs] = useState<number | null>(null);
  const loadStartedAtRef = useRef<number | null>(null);

  // ── Metadata state ───────────────────────────────────────
  const [moveError, setMoveError] = useState<string | null>(null);
  const [editAccessError, setEditAccessError] = useState<string | null>(null);

  const sectionsContainerRef = useRef<HTMLDivElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const resourceModel = useMemo(() => new DocumentResourceModel(), []);
  const requestedDocPathRef = useRef(docPath);
  requestedDocPathRef.current = docPath;

  // ── Load sections ────────────────────────────────────────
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

  // ── Live-section replica (cold-seed / ready-gate / session-end handoff) ──
  // Shared live-page bootstrap path (task 325): one page-owned `LiveSectionReplica`
  // seam. It opens the CRDT observer socket and becomes `ready` only after an
  // actor-captured bootstrap; on `4021` session_ended the replica is parked as
  // display data while the page refetches workspace rows in the background, then
  // the completion call swaps the display atomically.
  const handleLiveSessionReinit = useCallback(() => {
    setLiveMetaSections(null);
    void loadSections(docPath);
  }, [docPath, loadSections]);
  const handleLiveSessionEnded = useCallback((completeSessionEndHandoff: () => void) => {
    setLiveMetaSections(null);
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
  const caretHandoff = useSplitCaretHandoff();
  const liveReplica = useLiveSectionReplica({
    docPath,
    onSessionEnded: handleLiveSessionEnded,
    // 4022 restore / 4024 force-rebuild: the hook replaces the live pipeline;
    // reseed canonical so cold previews reflect the replaced content.
    onSessionReinit: handleLiveSessionReinit,
    caretFrameHooks: caretHandoff.caretFrameHooks,
  });
  const liveReplicaReadyRef = useRef(false);
  useEffect(() => { liveReplicaReadyRef.current = liveReplica.bound; }, [liveReplica.bound]);

  // Meta-only refresh on proposal/lock lifecycle events while the center is
  // live: refetch the REST rows into `liveMetaSections` for the gutter/lock
  // maps only. The cold path is excluded — its lifecycle handling already
  // reloads `sections` outright.
  const refreshLiveGovernanceMeta = useCallback(() => {
    if (!liveReplicaReadyRef.current) return;
    void resourceModel
      .loadSections(docPath)
      .then((fresh) => {
        if (requestedDocPathRef.current !== docPath) return;
        setCanWriteDocument(resourceModel.canWriteDocument);
        setLiveMetaSections(fresh);
      })
      .catch(() => { /* best-effort: gutters keep the last known meta */ });
  }, [docPath, resourceModel]);

  // The rows governance meta (gutters, lock signals) is derived from: the
  // fresher meta fetch while live, the ordinary REST rows otherwise.
  const govMetaSections = liveReplica.bound && liveMetaSections
    ? liveMetaSections
    : sections;

  // Live focus as SectionId (task 377) — same rules as DocumentPage.

  const workspaceSeeds = useMemo(() => deriveWorkspaceBootstrap(sections), [sections]);
  const sectionLockSignals = useMemo(() => deriveWorkspaceSectionLockSignals(govMetaSections), [govMetaSections]);
  const sectionLockSignalsRef = useRef(sectionLockSignals);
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
    editorRefs,
    pendingCaretTargetRef,
    proposalSectionsRef,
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
    removeProposalSection,
    toggleProposalSection,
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
  const liveFocusedReady = liveFocusedSection !== null && readyEditors.has(SectionId.text(liveFocusedSection));

  // Focus identity as a raw fragment key (live: SectionId; cold: derived from
  // the stored cold index) — the currency for hover/mount/eviction windows.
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

  const orderedRenderKeys = useMemo(
    () => renderSections.map((row) => SectionId.text(row.id)),
    [renderSections],
  );

  // Evict ready editors outside the mount window around the focused FRAGMENT.
  useEditorWindowEviction(renderSections, focusedFragmentKey, setReadyEditors);
  const spanKeys = useCrossSectionSpanKeys();
  const spanKeySet = useMemo(() => new Set(spanKeys), [spanKeys]);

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

  // ── WebSocket hook ────────────────────────────────────────
  const {
    recentlyChangedSections,
    recentlyChangedByLabel,
    pendingProposalIndicatorsRef,
    inProgressProposalsBySectionKey,
  } = useDocumentWebSocket({
    docPath,
    clientInstanceId,
    liveReplicaReadyRef,
    loadSections,
    setError,
    onProposalSectionAvailability: applyProposalSectionAvailabilityEvent,
    onProposalMetaChanged: refreshLiveGovernanceMeta,
  });

  // Derived
  const focusedHeadingPath = effectiveFocusedIndex !== null && renderSections[effectiveFocusedIndex]
    ? [...renderSections[effectiveFocusedIndex].headingPath]
    : null;

  // ── Cross-section drag/drop service ──────────────────────
  const transferServiceRef = useRef<SectionTransferService | null>(null);
  const activeTransport = liveReplica.editorTransport;
  if (activeTransport && !transferServiceRef.current) {
    transferServiceRef.current = new SectionTransferService({
      transport: activeTransport,
      getSections: () => sectionsRef.current.map(s => ({
        heading_path: [...s.headingPath],
        fragment_key: SectionId.text(s.id),
        // Proposal FSM lock from the page-local cold-signal model (task 325).
        locked: lockSignalFor(sectionLockSignalsRef.current, s.id)?.locked ?? false,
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

  // ── Cross-section copy (clean markdown clipboard) ────────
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

  // ── Recent doc tracking ──────────────────────────────────
  useEffect(() => {
    rememberRecentDoc(docPath);
  }, [docPath]);

  // ── Fetch lightweight structure metadata (skeleton only, no git) ──
  useEffect(() => {
    let cancelled = false;
    setStructureTree(null);
    resourceModel.loadStructure(docPath).then((structure) => {
      if (cancelled) return;
      setStructureTree(structure);
    }).catch(() => { /* non-fatal background fetch */ });
    return () => { cancelled = true; };
  }, [docPath, resourceModel]);

  // ── Delayed loading reveal (suppress flicker on fast loads) ──
  useEffect(() => {
    if (!sectionsLoading) {
      setShowLoading(false);
      return;
    }
    const timer = setTimeout(() => setShowLoading(true), LOADING_REVEAL_DELAY_MS);
    return () => clearTimeout(timer);
  }, [sectionsLoading]);

  useEffect(() => {
    setCanWriteDocument(null);
  }, [docPath]);

  // Initial canonical load. The live replica connects its observer socket on
  // mount by itself — there is no separate observer to start here.
  useEffect(() => {
    void loadSections(docPath);
  }, [docPath, loadSections]);

  // Recently-changed sections are seeded live from `content:committed`
  // WebSocket events via `useDocumentWebSocket`. There is no page-load
  // history fetch.

  // ── Derived ──────────────────────────────────────────────
  const docTitle = getDocDisplayName(docPath);
  // Connection banner for every non-live transport phase — editor state while
  // editing, observer state while viewing (null when live / no banner needed).
  const crdtBanner = connectionBannerInfo(
    liveReplica.session,
    liveReplica.editDelivery,
    liveReplica.resentEditsConfirmedCount,
  );

  const currentUser = useCurrentUser();

  // Document-level publication-pause flag — drives the topbar status and the
  // editing banner.
  const publishPaused = liveReplica.publishPaused;

  // Shared-draft banner inputs (FP11) — identical derivation to DocumentPage,
  // sourced from the one live replica (no second source of authority).
  const boundProposalId = liveReplica.bound
    ? (liveReplica.replica?.getBoundProposalId() ?? null)
    : null;
  const changedSectionCount = liveReplica.replica?.getChangedSectionCount() ?? 0;
  const activelyEditedCount = liveReplica.replica?.getActivelyEditedSectionKeys().length ?? 0;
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
  const claimedSections = boundProposalId
    ? (liveReplica.replica?.getClaimedSections() ?? NO_CLAIMED_SECTIONS)
    : NO_CLAIMED_SECTIONS;
  const unpublishedHistoryRow = boundProposalId
    ? buildUnpublishedHistoryRow(boundProposalId, claimedSections)
    : null;
  const changedFragmentKeys = useMemo(
    () => new Set(claimedSections.flatMap((claim) => (claim.fragmentKey ? [claim.fragmentKey] : []))),
    [claimedSections],
  );
  // One session-authorship ledger per editing mount (see DocumentPage): dies on
  // unmount/refresh so stranded work reads as inbound. Handed down only as the
  // two segregated ports.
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
  // Honest save-status inputs with YOUR work split from inbound/remote activity
  // (shared with DocumentPage via the same hook).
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
  // Single authoritative save-state model, shared with the topbar. The activity
  // pill is a presentation adapter over it (same as DocumentPage), never a second
  // model derived from raw `publishPaused` + `hasLocalEdits`.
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
  // Presentation-only activity pill: "Saving… → Saved" (local) or
  // "Updating… → Up to date" (inbound) — "Saved" only once the model confirms.
  const documentActivity = useDocumentActivity(transportStatus);

  // ── Governance data (left + right gutters) ─────────────────
  // Gutter rows iterate the SAME ordered identity list as the center column
  // (live topology when ready, cold REST order otherwise); REST metadata is
  // joined by fragment key, never by array position.
  const gutterOrderedFragmentKeys = useMemo(
    () => renderSections.map((s) => SectionId.text(s.id)),
    [renderSections],
  );
  // Section-keyed in-progress proposal lookup. Walk the CENTER's ordered rows
  // so a live-only fragment (not yet in REST meta) can still join a
  // heading-path-keyed WS signal via its topology path. Sources are existing
  // signals only: `proposal:inprogress` indicators carry rich fields; REST/FSM
  // `locked` contributes the bare fact. Only fields the source actually
  // carries are attached.
  const inProgressByFragmentKey = useMemo(() => {
    const map = new Map<string, GovernanceInProgressProposal>();
    for (const row of renderSections) {
      const fk = SectionId.text(row.id);
      const wsFact = inProgressProposalsBySectionKey.get(
        sectionHeadingKey([...row.headingPath]),
      );
      if (wsFact) {
        map.set(fk, {
          proposalId: wsFact.proposalId,
          writerDisplayName: wsFact.writerDisplayName,
          intent: wsFact.intent,
        });
      } else if (lockSignalFor(sectionLockSignals, row.id)?.locked) {
        map.set(fk, {});
      }
    }
    return map;
  }, [renderSections, inProgressProposalsBySectionKey, sectionLockSignals]);
  const { leftGutterSections, rightGutterGroups } = useGovernanceData(govMetaSections, {
    orderedFragmentKeys: gutterOrderedFragmentKeys,
    inProgressByFragmentKey,
  });

  // ── Attribution overlay (blame) ──────────────────────────
  const [showAttribution, setShowAttribution] = useState(false);
  // Canonical `section_file` (git blame target) keyed by fragment identity. Built
  // from the REST `/sections` canonical read — NOT the body-free live topology, which
  // drops the field. Blame resolves the target through this on demand (task 418).
  const canonicalSectionFileByFragmentKey = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of sections) {
      const fk = getSectionFragmentKey(s);
      if (s.section_file && s.section_file.trim().length > 0) map.set(fk, s.section_file);
    }
    return map;
  }, [sections]);
  // GOVERNANCE authority boundary: attribution/blame represents the CANONICAL
  // document only — targets are built from the canonical REST section list and
  // canonical workspace bodies (seeds), never from live renderSections, CRDT
  // topology, or replica readers. (The center canvas below is live DOCUMENT
  // EDITING UI, deliberately split from this canonical governance view; the two
  // never share identity by index — only by fragment key.)
  const canonicalAuthorshipTargets = useMemo(
    () =>
      buildSectionAuthorshipTargets(sections.map(dtoToRenderRef), {
        resolveSectionFile: (fk) => canonicalSectionFileByFragmentKey.get(fk),
        resolveBody: (fk) => seedMarkdownFor(workspaceSeeds, SectionId.brand(fk)),
      }),
    [sections, canonicalSectionFileByFragmentKey, workspaceSeeds],
  );
  const blameMap = useBlameData(
    docPath,
    canonicalAuthorshipTargets,
    showAttribution && !sectionsLoading,
  );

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
    const container = scrollContainerRef.current;
    if (!container) return;
    if (boundary === "start") {
      container.scrollTo({ top: 0, behavior: "smooth" });
      return;
    }
    let target: HTMLElement | null = null;
    for (const el of container.querySelectorAll<HTMLElement>("[data-fragment-key]")) {
      if (el.getAttribute("data-fragment-key") === targetFk) {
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
  }, [canFocusSection, proposalMode, setBootstrapFocusedSectionIndex, pendingCaretTargetRef, publishViewingSection, readyEditors, editorRefs, liveReplica.moveCaretToEdge]);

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

  return (
    <SectionHoverProvider activeFragmentKey={focusedFragmentKey}>
    <DocumentActivityIndicator activity={documentActivity} />
    <div className="relative flex h-dvh min-h-0 flex-col overflow-hidden" style={{ background: "var(--color-page-bg)" }}>
      <div className="relative shrink-0">
        <DocumentTopbar
          docPath={docPath}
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
          publishDecision={liveReplica.replica?.getPublishDecision() ?? null}
        />

        {/* Document-level connection banner overlays the content so transient
            connect phases don't shift the document layout. */}
        <DocumentConnectionBanner banner={crdtBanner} onReconnect={liveReplica.reconnectEditorNow} />
      </div>

      {/* Version history panel — includes the grayed unpublished live-proposal
          row at the top (FP18). */}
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
                void loadSections(docPath);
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

      {/* Three-column governance layout scroll area */}
      <div ref={scrollContainerRef} className="flex-1 min-h-0 overflow-auto canvas-scroll px-5 pt-8 pb-24" style={{ background: "var(--color-page-bg)" }}>
        <div
          className="mx-auto"
          style={{
            display: "grid",
            gridTemplateColumns: "220px minmax(700px, 1fr) 240px",
            gap: 0,
            maxWidth: "1400px",
          }}
        >
          {/* Left gutter — governance controls */}
          <GovernanceLeftGutter sections={leftGutterSections} />

          {/* Center column — document content */}
          <div
            ref={sectionsContainerRef}
            className="bg-canvas-bg shadow-[0_1px_4px_rgba(0,0,0,0.04),0_6px_24px_rgba(0,0,0,0.025)] rounded-sm px-14 pt-12 pb-16 relative min-h-[calc(100vh-200px)]"
          >
            <h1 className="font-[family-name:var(--font-body)] text-[32px] font-bold text-text-primary leading-tight tracking-tight min-w-0 mb-1">
              {docTitle}
            </h1>
            <div className="text-xs text-text-muted mb-7 pb-5 border-b border-[#eae7e2] flex items-center justify-between gap-4">
              <span>{docPath}</span>
              <button
                onClick={() => setShowAttribution((v) => !v)}
                className={`shrink-0 text-[10px] font-medium px-2 py-0.5 rounded border transition-colors ${
                  showAttribution
                    ? "bg-agent-light text-agent-text border-agent-text/30"
                    : "bg-transparent text-text-muted border-[#ddd] hover:border-[#bbb]"
                }`}
              >
                {showAttribution ? "Hide authorship" : "Show authorship"}
              </button>
            </div>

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

            {/* Loading state */}
            {showLoading && renderSections.length === 0 ? <DocumentLoadingSkeleton structureTree={structureTree} /> : null}

            {/* Sections */}
            {!sectionsLoading && isDocumentEffectivelyEmpty(renderSections, getDisplayMarkdown) && !isEditing && !error ? (
              <button
                type="button"
                className="text-sm text-text-muted italic hover:text-text-primary hover:underline cursor-text text-left block"
                onClick={(e) => {
                  if (proposalMode) {
                    if (canEditProposalScope && renderSections[0]) {
                      void toggleProposalSection(renderSections[0]);
                      return;
                    }
                    return;
                  }
                  handleActivateRow(
                    renderSections[0] ? SectionId.text(renderSections[0].id) : BEFORE_FIRST_HEADING_KEY,
                    { x: e.clientX, y: e.clientY },
                  );
                }}
              >
                Document is empty.
              </button>
            ) : null}

            {/* Attribution mode renders the CANONICAL section list (governance
                view) — never the live render rows; the two views share identity
                only by fragment key, never by position. */}
            {!sectionsLoading && showAttribution ? canonicalAuthorshipTargets.map((target) => {
              const blameEntry = blameMap.get(target.key);
              const attributionReady = blameEntry && !blameEntry.loading;
              if (!attributionReady) {
                return (
                  <div key={target.key}>
                    <AttributionOverlay lines={null} loading={true} content="" />
                  </div>
                );
              }
              return (
                <div key={target.key}>
                  {target.heading ? (
                    <h2 className="font-[family-name:var(--font-body)] text-lg font-semibold text-text-primary mt-6 mb-2">
                      {target.heading}
                    </h2>
                  ) : null}
                  <AttributionOverlay
                    lines={blameEntry.lines}
                    loading={false}
                    content={target.bodyContent}
                    error={blameEntry.error}
                  />
                </div>
              );
            }) : null}

            {(!sectionsLoading || renderSections.length > 0) && !showAttribution ? (
            <EditorSessionCommandsProvider value={editorSessionCommands}>
            {renderSections.map((section) => {
              const sectionHeadingPathArr = [...section.headingPath];
              const sectionKey = sectionHeadingKey(sectionHeadingPathArr);
              const proposalKey = `${docPath}::${sectionKey}`;
              const isInProposal = !!(proposalMode && proposalKey && selectedProposalSectionKeys.has(proposalKey));
              const proposalConflictReason = proposalKey ? (proposalSectionConflicts.get(proposalKey) ?? null) : null;
              const lockedInProposalMode = proposalMode && isInProposal && proposalConflictReason !== null;
              const fk = SectionId.text(section.id);
              const sectionLabel = headingPathToLabel(sectionHeadingPathArr);
              const crdtBlocked = isSectionBlocked(fk);

              return (
                // Live-owner boundary: the generation in the key unmounts this
                // row's editor binding on a pipeline rebuild (cleanup against
                // the still-alive old doc) before the hook destroys that doc.
                <div key={`live-gen-${liveReplica.replicaGeneration}:${fk}`}>
                  {(
                    <DocumentSectionRenderer
                      section={section}
                      fragmentKey={fk}
                      isFocused={focusedFragmentKey === fk}
                      mountEditor={
                        proposalMode
                          ? (activeProposalStatus === "inprogress" && isInProposal
                              && (spanKeySet.has(fk) || shouldMountEditorForFragment(fk, focusedFragmentKey, orderedRenderKeys, focusedFragmentKey !== null && readyEditors.has(focusedFragmentKey))))
                          : (!crdtBlocked && (spanKeySet.has(fk) || mountEditor(liveReplica.session, section.id, orderedRenderKeys, liveFocusedReady)))
                      }
                      readOnly={rowReadOnly(liveReplica.session, section.id, crdtBlocked)}
                      isInProposal={isInProposal}
                      proposalConflictReason={proposalConflictReason}
                      isLockedByOtherHuman={
                        proposalMode
                          ? lockedInProposalMode
                          : (lockSignalFor(sectionLockSignals, section.id)?.locked ?? false)
                      }
                      crdtBlocked={crdtBlocked}
                      publishPaused={publishPaused}
                      highlightLabel={recentlyChangedByLabel.has(sectionLabel) ? sectionLabel : null}
                      injectedByWriter={null}
                      hasRemotePresence={false}
                      hasUnpublishedChanges={changedFragmentKeys.has(fk)}
                      dragOverFragmentKey={dragOverFragmentKey}
                      transferService={transferServiceRef.current}
                      proposalMode={proposalMode}
                      canEditProposalContent={activeProposalStatus === "inprogress"}
                      proposalScopeMutationInFlight={proposalScopeMutationInFlight}
                      isReady={readyEditors.has(fk)}
                      replicaFragmentVersion={liveReplica.getFragmentVersion(fk)}
                      getDisplayMarkdown={getDisplayMarkdown}
                      getLiveBinding={getLiveBinding}
                      localEditSink={localEditSink}
                      mouseDownPosRef={mouseDownPosRef}
                      onActivateRow={handleActivateRow}
                      onFocusSection={handleFocusSection}
                      onSetEditorRef={setEditorRef}
                      onEditorReady={handleEditorReady}
                      onEditorUnready={handleEditorUnready}
                      onProposalSectionChange={proposalMode ? handleProposalSectionChange : undefined}
                      onToggleProposalSection={
                        proposalMode && canEditProposalScope && !proposalScopeMutationInFlight
                          ? toggleProposalSection
                          : undefined
                      }
                      onCursorExit={handleSectionCursorExit}
                      onDocumentBoundary={handleDocumentBoundary}
                      onCrossSectionDrop={handleCrossSectionDrop}
                      caretRequest={liveReplica.pendingPlacement?.section === section.id ? liveReplica.pendingPlacement.placement : null}
                      onCaretPlaced={liveReplica.clearPendingPlacement}
                      onEditBlocked={setEditAccessError}
                    />
                  )}
                </div>
              );
            })}
            </EditorSessionCommandsProvider>
            ) : null}
          </div>

          {/* Right gutter — audit trail */}
          <GovernanceRightGutter sectionGroups={rightGutterGroups} />
        </div>
      </div>

      <DocumentFooter
        docPath={docPath}
        session={liveReplica.session}
        headingLabel={focusedHeadingPath === null ? null : headingPathToLabel(focusedHeadingPath)}
        proposalMode={proposalMode}
        transportError={liveReplica.transportError}
        loadDurationMs={loadDurationMs}
      />

      {/* Shared-draft publish bar — floats over the bottom of the view only
          while a live inprogress proposal is bound to this document (FP11). */}
      {boundProposalId ? (
        <SharedDraftBanner
          changedSectionCount={changedSectionCount}
          forcePublishing={forcePublishing}
          pauseActive={publishPaused}
          lastOutcome={forcePublishOutcome}
          onForcePublish={forcePublish}
        />
      ) : null}

      {/* Proposal floating panel */}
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
    </div>
    </SectionHoverProvider>
  );
}
