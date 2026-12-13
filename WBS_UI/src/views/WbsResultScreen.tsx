import { useState, useEffect, useCallback, useMemo, useRef, FC, ReactNode, type RefObject } from 'react';
import {
  ChevronRight,
  ChevronDown,
  RotateCcw,
  CheckSquare,
  Download,
  FileText,
  Edit2,
  Move,
  Trash2,
  X,
  Sparkles,
  AlertTriangle,
  Info,
  RefreshCw,
  FileSpreadsheet,
  FileCode,
  Share2,
  ArrowLeft,
  GripVertical,
  Save,
} from 'lucide-react';
import { downloadExport, getExport, startExport } from '../services/exportsApi';
import { pollResource } from '../services/polling';
import { getLatestWbs, getWbsVersion, resetWbs, updateWbs } from '../services/wbsApi';
import { presentWbs, withWbsTree } from '../services/workflowPresentation';
import { savedEvidencePages } from '../services/evidenceText';
import DocumentViewer from '../components/DocumentViewer';
import WbsMappingReview from './WbsMappingReview';
import type {
  ExportFormat,
  ProjectResponse,
  TemplateResponse,
  UnmappedRequirement,
  WbsNode,
  WbsPlannerRequirement,
  WbsResultPayload,
  WbsSourceClassification,
  WbsSourceEvidence,
} from '../services/workflowTypes';
import { useAuth } from '../auth/authContext';
import { PERMISSIONS } from '../auth/permissions';
import './WbsResultScreen.css';

export type WbsScreenTab = 'structure' | 'coverage' | 'insights' | 'unmapped' | 'hierarchy' | 'scope';

const sourceLabels: Record<WbsSourceClassification | 'rfp_only', string> = {
  rfp_and_wbs: 'RFP and WBS',
  ai_added: 'AI added',
  rfp_only: 'RFP only · Missing from WBS',
  needs_review: 'Needs source review',
};

function SourceLabel({ classification }: { classification: keyof typeof sourceLabels }) {
  return <span className={`wbs-source-label wbs-source-${classification}`}>{sourceLabels[classification]}</span>;
}

const sourceKey = {
  section: 'Section heading',
  rfp_and_wbs: 'In RFP and WBS',
  ai_added: 'AI-added WBS step without RFP support',
  rfp_only: 'RFP requirement missing from WBS',
  needs_review: 'RFP support needs review',
} satisfies Record<keyof typeof sourceLabels | 'section', string>;

function nodeSourceTone(node: WbsNode, classification?: WbsSourceClassification) {
  if (classification) return ` wbs-source-${classification}`;
  return node.type === 'Phase' || node.children?.length ? ' wbs-source-section' : '';
}

function SourceColorKey() {
  return (
    <aside className="wbs-color-key" aria-label="WBS color key">
      <h2>WBS color key</h2>
      <ul>
        {Object.entries(sourceKey).map(([classification, meaning]) => (
          <li key={classification} className={`wbs-source-${classification}`}>
            <span className="wbs-color-key-dot" aria-hidden="true" />
            {meaning}
          </li>
        ))}
      </ul>
    </aside>
  );
}

interface WbsResultScreenProps {
  tenantId: string;
  project: ProjectResponse;
  template: TemplateResponse | null;
  versionId?: string;
  historicalOutput?: boolean;
  initialTab?: WbsScreenTab;
  onBack?: () => void;
  onNavigateToValidation?: () => void | Promise<void>;
  onProceedToValidation?: () => void | Promise<void>;
  onRegenerate?: () => void | Promise<void>;
  navigationGuardRef?: RefObject<((proceed: () => void) => void) | null>;
}

function findNodeRecursive(nodes: WbsNode[], id: string): WbsNode | null {
  for (const node of nodes) {
    if (node.id === id) return node;
    if (node.children && node.children.length > 0) {
      const match = findNodeRecursive(node.children, id);
      if (match) return match;
    }
  }
  return null;
}

function updateNodeRecursive(nodes: WbsNode[], updated: WbsNode): WbsNode[] {
  return nodes.map((node) => {
    if (node.id === updated.id) {
      return { ...node, ...updated };
    }
    if (node.children && node.children.length > 0) {
      return { ...node, children: updateNodeRecursive(node.children, updated) };
    }
    return node;
  });
}

function removeNodeRecursive(nodes: WbsNode[], targetId: string): WbsNode[] {
  return nodes
    .filter((n) => n.id !== targetId)
    .map((node) => {
      if (node.children && node.children.length > 0) {
        return { ...node, children: removeNodeRecursive(node.children, targetId) };
      }
      return node;
    });
}

type DropPosition = 'before' | 'inside' | 'after';
type DropTarget = { id: string; position: DropPosition };

function insertNodeRecursive(
  nodes: WbsNode[], parentId: string, newNode: WbsNode, adjacent?: DropTarget,
): WbsNode[] {
  const addAt = (siblings: WbsNode[]) => {
    const index = adjacent ? siblings.findIndex((node) => node.id === adjacent.id) : -1;
    const at = index < 0 ? siblings.length : index + (adjacent?.position === 'after' ? 1 : 0);
    return [...siblings.slice(0, at), { ...newNode, parent: parentId }, ...siblings.slice(at)];
  };
  if (parentId === 'Root') {
    return addAt(nodes);
  }
  return nodes.map((node) => {
    if (node.id === parentId) {
      return {
        ...node,
        children: addAt(node.children ?? []),
      };
    }
    if (node.children && node.children.length > 0) {
      return { ...node, children: insertNodeRecursive(node.children, parentId, newNode, adjacent) };
    }
    return node;
  });
}

function isDescendantRecursive(nodes: WbsNode[], potentialParentId: string, targetId: string): boolean {
  for (const node of nodes) {
    if (node.id === targetId) {
      const checkChildren = (children?: WbsNode[]): boolean => {
        if (!children) return false;
        for (const child of children) {
          if (child.id === potentialParentId || checkChildren(child.children)) {
            return true;
          }
        }
        return false;
      };
      return checkChildren(node.children);
    }
    if (node.children && isDescendantRecursive(node.children, potentialParentId, targetId)) {
      return true;
    }
  }
  return false;
}

function recodeBranch(branch: WbsNode, tree: WbsNode[], parent: WbsNode | null): WbsNode {
  const used = new Set<string>();
  const collect = (nodes: WbsNode[]) => {
    for (const node of nodes) {
      used.add(node.code);
      if (node.children) collect(node.children);
    }
  };
  collect(tree);
  const numericSuffix = (code: string) => code.match(/\.(\d+)$/)?.[1].length ?? 0;
  const recode = (node: WbsNode, prefix: string, ordinal: number, width: number): WbsNode => {
    const format = (value: number) => prefix
      ? `${prefix}.${String(value).padStart(width, '0')}` : `${value}.0`;
    let code = format(ordinal);
    while (used.has(code)) code = format(++ordinal);
    used.add(code);
    return {
      ...node, code,
      children: node.children?.map((child, index) => recode(
        child, code.replace(/\.0$/, ''), index + 1, numericSuffix(child.code) || width,
      )),
    };
  };
  const siblingWidth = parent?.children?.map((child) => numericSuffix(child.code)).find(Boolean);
  return recode(branch, parent?.code.replace(/\.0$/, '') ?? '', 1,
    siblingWidth || numericSuffix(branch.code) || 1);
}

interface AccessibleModalProps {
  title: string;
  isOpen: boolean;
  onClose: () => void;
  children: ReactNode;
  maxWidth?: string;
  isDestructive?: boolean;
}

const AccessibleModal: FC<AccessibleModalProps> = ({
  title,
  isOpen,
  onClose,
  children,
  maxWidth = '480px',
  isDestructive = false,
}) => {
  const modalRef = useRef<HTMLDivElement>(null);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const previousActiveElement = useRef<HTMLElement | null>(null);

  useEffect(() => {
    if (isOpen) {
      previousActiveElement.current = document.activeElement as HTMLElement;
      setTimeout(() => closeButtonRef.current?.focus(), 50);
    } else if (previousActiveElement.current) {
      previousActiveElement.current.focus();
    }
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) return;

    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        onClose();
        return;
      }
      if (e.key === 'Tab' && modalRef.current) {
        const focusable = modalRef.current.querySelectorAll<HTMLElement>(
          'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
        );
        const first = focusable[0];
        const last = focusable[focusable.length - 1];

        if (e.shiftKey) {
          if (document.activeElement === first) {
            e.preventDefault();
            last?.focus();
          }
        } else {
          if (document.activeElement === last) {
            e.preventDefault();
            first?.focus();
          }
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="modal-heading"
      className="wbs-modal-backdrop"
      onClick={onClose}
    >
      <div
        ref={modalRef}
        className="wbs-modal-box"
        style={{ maxWidth }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="wbs-modal-header">
          <h3
            id="modal-heading"
            className={`wbs-modal-title ${
              isDestructive ? 'wbs-modal-title-destructive' : 'wbs-modal-title-standard'
            }`}
          >
            {title}
          </h3>
          <button
            ref={closeButtonRef}
            type="button"
            aria-label="Close dialog"
            onClick={onClose}
            className="wbs-modal-close-btn"
          >
            <X size={16} />
          </button>
        </div>
        {children}
      </div>
    </div>
  );
};

export const WbsResultScreen: FC<WbsResultScreenProps> = ({
  tenantId,
  project,
  template,
  versionId,
  initialTab = 'structure',
  historicalOutput = false,
  onBack,
  onNavigateToValidation,
  onProceedToValidation,
  onRegenerate,
  navigationGuardRef,
}) => {
  const { can } = useAuth();
  const canUpdateWbs = can(PERMISSIONS.WBS_UPDATE);
  const canGenerateWbs = can(PERMISSIONS.WBS_GENERATE);
  const canRunValidation = can(PERMISSIONS.VALIDATION_RUN);
  const canCreateExport = can(PERMISSIONS.EXPORT_CREATE);
  const handleValidate = onNavigateToValidation || onProceedToValidation;

  const resolveTab = useCallback((tab: WbsScreenTab): 'structure' | 'coverage' | 'insights' | 'unmapped' => {
    if (tab === 'coverage' || tab === 'scope') return 'coverage';
    if (tab === 'insights') return 'insights';
    if (tab === 'unmapped') return 'unmapped';
    return 'structure';
  }, []);

  const [data, setData] = useState<WbsResultPayload | null>(null);
  const [savedData, setSavedData] = useState<WbsResultPayload | null>(null);
  const dirty = data !== savedData;
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [expandedNodes, setExpandedNodes] = useState<Record<string, boolean>>({});

  const [activeTab, setActiveTab] = useState<'structure' | 'coverage' | 'insights' | 'unmapped'>(() => resolveTab(initialTab));
  const [prevInitialTab, setPrevInitialTab] = useState(initialTab);

  if (initialTab !== prevInitialTab) {
    setPrevInitialTab(initialTab);
    setActiveTab(resolveTab(initialTab));
  }

  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [isSaving, setIsSaving] = useState<boolean>(false);
  const [isExporting, setIsExporting] = useState<boolean>(false);
  const [isStartingAction, setIsStartingAction] = useState<boolean>(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [editStatus, setEditStatus] = useState('');
  const [resetOpen, setResetOpen] = useState(false);
  const [leaveOpen, setLeaveOpen] = useState(false);
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null);
  const [showExportMenu, setShowExportMenu] = useState<boolean>(false);
  const [reloadNonce, setReloadNonce] = useState<number>(0);
  const exportMenuRef = useRef<HTMLDivElement>(null);
  const exportControllerRef = useRef<AbortController | null>(null);
  const editControllerRef = useRef<AbortController | null>(null);
  const pendingNavigation = useRef<(() => void) | null>(null);

  // Modals
  const [editingNode, setEditingNode] = useState<WbsNode | null>(null);
  const [movingNode, setMovingNode] = useState<WbsNode | null>(null);
  const [nodePendingDelete, setNodePendingDelete] = useState<WbsNode | null>(null);
  const [viewerEvidence, setViewerEvidence] = useState<WbsSourceEvidence | null>(null);
  const [mappingReq, setMappingReq] = useState<UnmappedRequirement | null>(null);
  const [plannerRequirement, setPlannerRequirement] = useState<WbsPlannerRequirement | null>(null);
  const [targetParentId, setTargetParentId] = useState<string>('');
  const selectedRowRef = useRef<HTMLDivElement>(null);
  const goToSelectedRow = useRef(false);

  useEffect(() => {
    if (goToSelectedRow.current && activeTab === 'structure' && selectedRowRef.current) {
      selectedRowRef.current.scrollIntoView({ block: 'nearest' });
      goToSelectedRow.current = false;
    }
  }, [activeTab, expandedNodes, selectedNodeId]);

  useEffect(() => {
    let isMounted = true;

    async function load() {
      setIsLoading(true);
      setLoadError(null);
      try {
        const version = versionId
          ? await getWbsVersion(tenantId, versionId)
          : await getLatestWbs(tenantId, project.id);
        const res = presentWbs(version, project, template);
        if (!isMounted) return;

        setData(res);
        setSavedData(res);

        if (res.wbsTree && res.wbsTree.length > 0) {
          const initialExpanded = res.wbsTree.reduce((acc, rootNode) => {
            acc[rootNode.id] = true;
            return acc;
          }, {} as Record<string, boolean>);
          setExpandedNodes(initialExpanded);

          const allFlat: WbsNode[] = [];
          const flatten = (items: WbsNode[]) => {
            for (const item of items) {
              allFlat.push(item);
              if (item.children) flatten(item.children);
            }
          };
          flatten(res.wbsTree);

          const aiTarget = allFlat.find((n) => n.isAiAdded) || allFlat[0];
          setSelectedNodeId(aiTarget ? aiTarget.id : null);
        } else {
          setSelectedNodeId(null);
        }
      } catch (err: unknown) {
        if (!isMounted) return;
        setLoadError(err instanceof Error ? err.message : 'Failed to retrieve WBS generated hierarchy.');
      } finally {
        if (isMounted) {
          setIsLoading(false);
        }
      }
    }

    load();

    return () => {
      isMounted = false;
    };
  }, [project, reloadNonce, template, tenantId, versionId]);

  useEffect(() => () => {
    exportControllerRef.current?.abort();
    editControllerRef.current?.abort();
  }, []);

  const guardNavigation = useCallback((proceed: () => void) => {
    if (editControllerRef.current) return;
    if (!dirty) {
      proceed();
      return;
    }
    pendingNavigation.current = proceed;
    setLeaveOpen(true);
  }, [dirty]);

  useEffect(() => {
    if (!navigationGuardRef) return;
    navigationGuardRef.current = guardNavigation;
    return () => {
      if (navigationGuardRef.current === guardNavigation) navigationGuardRef.current = null;
    };
  }, [navigationGuardRef, guardNavigation]);

  useEffect(() => {
    if (!dirty) return;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      if (exportMenuRef.current && !exportMenuRef.current.contains(e.target as Node)) {
        setShowExportMenu(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  const selectedNode = useMemo(() => {
    if (!data || !selectedNodeId) return null;
    return findNodeRecursive(data.wbsTree, selectedNodeId);
  }, [data, selectedNodeId]);

  const candidateParents = useMemo(() => {
    if (!data) return [];
    const list: Array<{ id: string; label: string }> = [{ id: 'Root', label: 'Root (Top-Level Phase)' }];
    const collect = (nodes: WbsNode[]) => {
      for (const n of nodes) {
        list.push({ id: n.id, label: `${n.code} ${n.name}` });
        if (n.children && n.children.length > 0) collect(n.children);
      }
    };
    collect(data.wbsTree);
    return list;
  }, [data]);

  const moveOptions = useMemo(() => {
    if (!data || !movingNode) return [];
    return candidateParents.filter(
      (c) => c.id !== movingNode.id && !isDescendantRecursive(data.wbsTree, c.id, movingNode.id)
    );
  }, [data, movingNode, candidateParents]);

  const parentDisplayLabel = useMemo(() => {
    if (!selectedNode || !selectedNode.parent || selectedNode.parent === 'Root') {
      return 'Root (Top-Level Phase)';
    }
    const matched = candidateParents.find((c) => c.id === selectedNode.parent);
    return matched ? matched.label : selectedNode.parent;
  }, [selectedNode, candidateParents]);

  const toggleExpand = (id: string, e: React.MouseEvent) => {
    e.stopPropagation();
    setExpandedNodes((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const getDisplayConfidence = (confidenceVal?: number): number => {
    if (confidenceVal === undefined || confidenceVal === null) return 0;
    if (confidenceVal <= 1) return Math.round(confidenceVal * 100);
    return Math.min(100, Math.round(confidenceVal));
  };

  const handleExport = async (format: ExportFormat) => {
    if (!data || dirty || isExporting) return;
    setShowExportMenu(false);
    setActionError(null);
    setIsExporting(true);
    const controller = new AbortController();
    exportControllerRef.current = controller;
    try {
      const started = await startExport(tenantId, data.versionId, format, controller.signal);
      const completed = await pollResource({
        signal: controller.signal,
        request: (signal) => getExport(tenantId, started.id, signal),
        isTerminal: (value) => ['COMPLETED', 'FAILED', 'CANCELLED'].includes(value.status),
      });
      if (completed.status !== 'COMPLETED' || !completed.download_url) {
        throw new Error('The server could not prepare this export.');
      }
      const { blob, fileName } = await downloadExport(
        completed.download_url,
        format,
        completed.file_name ?? `wbs-export.${format === 'p6_xml' ? 'xml' : format}`,
        controller.signal,
      );
      if (blob.size === 0) throw new Error('The exported file was empty.');
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = fileName;
      anchor.click();
      URL.revokeObjectURL(url);
    } catch (err: unknown) {
      if (!controller.signal.aborted) {
        setActionError(err instanceof Error ? err.message : 'Unable to download the requested export.');
      }
    } finally {
      if (exportControllerRef.current === controller) exportControllerRef.current = null;
      setIsExporting(false);
    }
  };

  const runWorkflowAction = async (action: (() => void | Promise<void>) | undefined) => {
    if (!action || dirty || isStartingAction) return;
    setActionError(null);
    setIsStartingAction(true);
    try {
      await action();
    } catch (err: unknown) {
      setActionError(err instanceof Error ? err.message : 'The workflow action could not be started.');
    } finally {
      setIsStartingAction(false);
    }
  };

  const handleSaveEdit = () => {
    if (!data || !editingNode || isSaving) return;
    setActionError(null);
    const updatedTree = updateNodeRecursive(data.wbsTree, editingNode);
    setData({ ...data, wbsTree: updatedTree });
    setEditingNode(null);
  };

  const handleConfirmDelete = () => {
    if (!data || !nodePendingDelete || isSaving) return;
    setActionError(null);
    const filteredTree = removeNodeRecursive(data.wbsTree, nodePendingDelete.id);
    setData(withWbsTree(data, filteredTree));
    if (selectedNodeId && !findNodeRecursive(filteredTree, selectedNodeId)) {
      setSelectedNodeId(filteredTree[0]?.id ?? null);
    }
    setNodePendingDelete(null);
  };

  const moveBranch = (nodeId: string, target: DropTarget) => {
    if (!data || !canUpdateWbs || isSaving || target.id === nodeId
      || isDescendantRecursive(data.wbsTree, target.id, nodeId)) return false;
    const node = findNodeRecursive(data.wbsTree, nodeId);
    const anchor = target.id === 'Root' ? null : findNodeRecursive(data.wbsTree, target.id);
    if (!node || (!anchor && target.id !== 'Root')) return false;
    const parent = target.position === 'inside' ? target.id : anchor?.parent ?? 'Root';
    const pruned = removeNodeRecursive(data.wbsTree, nodeId);
    const branch = parent === node.parent ? node
      : recodeBranch(node, pruned, findNodeRecursive(pruned, parent));
    const next = insertNodeRecursive(pruned, parent, branch, target.position === 'inside' ? undefined : target);
    setData({ ...data, wbsTree: next });
    setSelectedNodeId(nodeId);
    setExpandedNodes((prev) => ({ ...prev, [parent]: true }));
    setActionError(null);
    setEditStatus(`Moved ${node.name}${node.children?.length ? ' and its child steps' : ''}.`);
    return true;
  };

  const handleExecuteMove = () => {
    if (movingNode && targetParentId && moveBranch(movingNode.id, { id: targetParentId, position: 'inside' })) {
      setMovingNode(null);
      setTargetParentId('');
    }
  };

  const openMove = (node: WbsNode) => {
    setMovingNode(node);
    setTargetParentId(node.parent || 'Root');
  };

  const clearDrag = () => {
    setDraggedId(null);
    setDropTarget(null);
  };

  const closeMapping = () => {
    setMappingReq(null);
    setPlannerRequirement(null);
    setTargetParentId('');
  };

  const openPlannerRequirement = (title = '', evidence?: WbsSourceEvidence, providerItemId?: string) => {
    setPlannerRequirement({
      id: crypto.randomUUID(),
      title: title.slice(0, 300),
      quote: (evidence?.text ?? '').slice(0, 2000),
      page: evidence?.pages?.length === 1 ? evidence.pages[0] : undefined,
      provider_item_id: providerItemId,
    });
    setTargetParentId(data?.wbsTree[0]?.id ?? 'Root');
  };

  const openReviewStep = (node: WbsNode) => {
    if (!data) return;
    const parents: Record<string, boolean> = {};
    let parent = findNodeRecursive(data.wbsTree, node.parent);
    while (parent && !parents[parent.id]) {
      parents[parent.id] = true;
      parent = findNodeRecursive(data.wbsTree, parent.parent);
    }
    goToSelectedRow.current = true;
    setExpandedNodes(current => ({ ...current, ...parents }));
    setSelectedNodeId(node.id);
    setActiveTab('structure');
  };

  const unlinkReviewStep = (node: WbsNode, id: string) => {
    if (!data || !canUpdateWbs || isSaving) return;
    const links = node.requirementIds?.filter(key => key !== id) ?? [];
    const tree = updateNodeRecursive(data.wbsTree, {
      ...node, requirementIds: links,
      sourceClassification: !links.length && node.sourceClassification === 'rfp_and_wbs'
        ? 'needs_review' : node.sourceClassification,
    });
    setData(withWbsTree(data, tree));
    setEditStatus('Requirement link removed.');
  };

  const handleMapRequirementToNode = () => {
    if (!data || !targetParentId || isSaving) return;
    const manual = plannerRequirement && {
      ...plannerRequirement, title: plannerRequirement.title.trim(), quote: plannerRequirement.quote.trim(),
    };
    if (manual && (!manual.title || manual.quote.length < 12)) return;
    const filename = data.mappingDetails?.requirements[0]?.sourceDoc ?? data.projectName;
    const requirement = mappingReq ?? (manual && {
      id: manual.id, code: manual.id, title: manual.title, sourceDoc: filename,
      reason: 'Planner-added requirement awaiting source review.',
      plannerReviewItemId: manual.provider_item_id,
      evidence: {
        text: manual.quote, document: filename,
        section: manual.page ? `PDF page ${manual.page}` : 'Source excerpt',
        pages: manual.page ? [manual.page] : [],
      },
    });
    if (!requirement) return;
    setActionError(null);

    const newPackage: WbsNode = {
      id: `wbs_${crypto.randomUUID()}`,
      code: '0.0',
      name: requirement.title,
      type: targetParentId === 'Root' ? 'Phase' : 'Work Package',
      parent: targetParentId,
      source: requirement.sourceDoc,
      template: data.templateName || 'Aligned with Standard Template',
      confidence: 0,
      sourceClassification: data.mappingDetails ? 'needs_review' : 'rfp_and_wbs',
      requirementIds: [requirement.id],
      description: manual ? manual.title : `Integrated deliverable mapped from: ${requirement.reason}`,
      evidence: requirement.evidence,
      children: [],
    };

    const parent = findNodeRecursive(data.wbsTree, targetParentId);
    const mappedPackage = recodeBranch(newPackage, data.wbsTree, parent);
    const inserted = insertNodeRecursive(data.wbsTree, targetParentId, mappedPackage);
    if (data.mappingDetails) {
      const draft = manual ? {
        ...data,
        plannerRequirements: [...(data.plannerRequirements ?? []), manual],
        mappingDetails: {
          ...data.mappingDetails,
          requirements: [...data.mappingDetails.requirements, {
            ...requirement, approvedNodeIds: [], blockedNodeIds: [],
          }],
        },
      } : data;
      setData(withWbsTree(draft, inserted));
      setExpandedNodes((prev) => ({ ...prev, [targetParentId]: true }));
      closeMapping();
      return;
    }
    const updatedUnmapped = data.unmappedRequirements.filter((r) => r.id !== requirement.id);

    const totalReqs = data.scopeCoverage?.totalRequirements ?? 0;
    const currentMapped = data.scopeCoverage?.mappedCount ?? 0;
    const currentGaps = data.scopeCoverage?.gapCount ?? 0;

    const newMappedCount = Math.min(totalReqs, currentMapped + 1);
    const newGapCount = Math.max(0, currentGaps - 1);
    const newOverallScore = totalReqs > 0 ? Math.round((newMappedCount / totalReqs) * 100) : 0;

    const updatedCoverage = {
      ...data.scopeCoverage,
      overallScore: newOverallScore,
      totalRequirements: totalReqs,
      mappedCount: newMappedCount,
      gapCount: newGapCount,
      categories: data.scopeCoverage?.categories || [],
    };

    setData({
      ...data,
      wbsTree: inserted,
      unmappedRequirements: updatedUnmapped,
      scopeCoverage: updatedCoverage,
    });

    setExpandedNodes((prev) => ({ ...prev, [targetParentId]: true }));
    closeMapping();
  };

  const persistDraft = async (reset = false) => {
    if (!data || !canUpdateWbs || editControllerRef.current || (!reset && !dirty)) return;
    const controller = new AbortController();
    editControllerRef.current = controller;
    setIsSaving(true);
    setActionError(null);
    setEditStatus('');
    try {
      const changedCoverage = !data.mappingDetails && data.scopeCoverage !== savedData?.scopeCoverage
        ? { ...data.scopeCoverage, unmappedRequirements: data.unmappedRequirements } : undefined;
      const version = reset
        ? await resetWbs(tenantId, data.versionId, data.revision, controller.signal)
        : await updateWbs(tenantId, data.versionId, data.wbsTree, changedCoverage,
          controller.signal, data.revision, data.plannerRequirements);
      if (controller.signal.aborted) return;
      const saved = presentWbs(version, project, template);
      setData(saved);
      setSavedData(saved);
      if (reset) {
        setSelectedNodeId(saved.wbsTree[0]?.id ?? null);
        setExpandedNodes(Object.fromEntries(saved.wbsTree.map((node) => [node.id, true])));
      }
      setResetOpen(false);
      setEditStatus(reset ? 'Original generated WBS restored.' : 'WBS changes saved.');
    } catch (error) {
      if (!controller.signal.aborted) {
        setResetOpen(false);
        setActionError(error instanceof Error ? error.message : 'The WBS could not be saved.');
      }
    } finally {
      editControllerRef.current = null;
      if (!controller.signal.aborted) setIsSaving(false);
    }
  };

  const renderTreeRows = (nodes: WbsNode[], depth: number = 0): React.ReactNode => {
    return nodes.map((node) => {
      const hasChildren = Boolean(node.children && node.children.length > 0);
      const isExpanded = Boolean(expandedNodes[node.id]);
      const isSelected = selectedNodeId === node.id;
      const classification = node.sourceClassification ?? (node.isAiAdded ? 'ai_added' : undefined);
      const validDrop = Boolean(draggedId && draggedId !== node.id && data
        && !isDescendantRecursive(data.wbsTree, node.id, draggedId));
      const highlight = dropTarget?.id === node.id ? ` wbs-drop-${dropTarget.position}` : '';
      const positionAt = (event: React.DragEvent<HTMLDivElement>): DropPosition => {
        const bounds = event.currentTarget.getBoundingClientRect();
        const fraction = (event.clientY - bounds.top) / bounds.height;
        return fraction < 0.22 ? 'before' : fraction > 0.78 ? 'after' : 'inside';
      };

      return (
        <div key={node.id} className="wbs-tree-row-wrapper">
          <div
            ref={isSelected ? selectedRowRef : undefined}
            onClick={() => setSelectedNodeId(node.id)}
            className={`wbs-tree-row${nodeSourceTone(node, classification)}${isSelected ? ' wbs-tree-row-selected' : ''}${highlight}${draggedId === node.id ? ' wbs-tree-row-dragging' : ''}`}
            style={{ paddingLeft: `${depth * 18 + 12}px` }}
            onDragOver={(event) => {
              if (!validDrop) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = 'move';
              const position = positionAt(event);
              setDropTarget((current) => current?.id === node.id && current.position === position
                ? current : { id: node.id, position });
            }}
            onDragLeave={(event) => {
              if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
                setDropTarget((current) => current?.id === node.id ? null : current);
              }
            }}
            onDrop={(event) => {
              if (!validDrop || !draggedId) return;
              event.preventDefault();
              moveBranch(draggedId, { id: node.id, position: positionAt(event) });
              clearDrag();
            }}
          >
            <div className="wbs-tree-row-left">
              {canUpdateWbs && <button type="button" className="wbs-drag-handle" draggable={!isSaving}
                disabled={isSaving} aria-label={`Move ${node.name}`} title="Drag to move, or select to choose a parent"
                onClick={(event) => { event.stopPropagation(); openMove(node); }}
                onDragStart={(event) => {
                  event.dataTransfer.effectAllowed = 'move';
                  event.dataTransfer.setData('text/plain', node.id);
                  const row = event.currentTarget.closest('.wbs-tree-row');
                  if (row) event.dataTransfer.setDragImage(row, 10, 12);
                  setDraggedId(node.id);
                  setDropTarget(null);
                }}
                onDragEnd={clearDrag}><GripVertical size={15} aria-hidden="true" /></button>}
              <div
                onClick={(e) => hasChildren && toggleExpand(node.id, e)}
                className="wbs-tree-toggle-btn"
                style={{ cursor: hasChildren ? 'pointer' : 'default' }}
              >
                {hasChildren ? (
                  isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />
                ) : (
                  <span className="wbs-tree-toggle-spacer" />
                )}
              </div>

              <span className="wbs-tree-node-code">
                {node.code}
              </span>

              <span className="wbs-tree-node-name">
                {node.name}
              </span>
            </div>

            <div className="wbs-tree-node-type">
              <span>{node.type}</span>
              {classification && <SourceLabel classification={classification} />}
            </div>
          </div>

          {hasChildren && isExpanded && renderTreeRows(node.children!, depth + 1)}
        </div>
      );
    });
  };

  if (isLoading) {
    return (
      <div className="wbs-state-loading">
        <RefreshCw size={30} color="#1A73E8" className="wbs-spin-icon" />
        <span className="wbs-state-loading-text">Loading WBS hierarchy & contracts...</span>
      </div>
    );
  }

  if (loadError || !data) {
    return (
      <div className="wbs-state-error-card">
        <AlertTriangle size={32} color="#DC2626" className="wbs-error-icon-top" />
        <h2 className="wbs-error-heading">
          Unable to Load WBS
        </h2>
        <p className="wbs-error-text">
          {loadError || 'The WBS results could not be retrieved.'}
        </p>
        <button
          onClick={() => setReloadNonce((prev) => prev + 1)}
          className="wbs-retry-btn"
        >
          <RefreshCw size={14} /> Retry Connection
        </button>
      </div>
    );
  }

  const confidenceScore = getDisplayConfidence(selectedNode?.confidence);
  const unmappedCount = data.unmappedRequirements?.length ?? 0;
  const selectedClassification = selectedNode?.sourceClassification ?? (selectedNode?.isAiAdded ? 'ai_added' : undefined);

  // Reliable dynamic evidence fallback so no node renders an empty card
  const activeEvidence = selectedNode?.evidence || (selectedNode && !data.generatedExternally ? {
    text: selectedNode.description || `Baseline scope requirement identified for ${selectedNode.name}.`,
    document: data.projectName || 'Project Specification Document',
    section: `Section ${selectedNode.code} Scope Clause`,
  } : null);

  return (
    <div className="wbs-result-container">
      {data.generationReview && <p className="wbs-action-error-banner" role="status">
        {data.generationReview === 'partial'
          ? 'Partial WBS draft. Some project scope may be missing. Review the hierarchy before use.'
          : 'Generated WBS draft. Human review is required before use.'}
      </p>}
      {historicalOutput && <p role="status">This saved WBS uses earlier inputs. Your saved edits are preserved. Regenerate explicitly to use the current inputs.</p>}
      {onBack && (
        <button type="button" className="project-back-button" onClick={() => guardNavigation(onBack)}>
          <ArrowLeft size={15} aria-hidden="true" />
          Back to Project
        </button>
      )}
      {actionError && (
        <div className="wbs-action-error-banner">
          <span>{actionError}</span>
          <button
            type="button"
            onClick={() => setActionError(null)}
            className="wbs-banner-close-btn"
          >
            <X size={15} />
          </button>
        </div>
      )}

      {/* Header Row */}
      <div className="wbs-result-header-row">
        <div>
          <h1 className="wbs-header-title">
            AI WBS Builder
          </h1>
          <div className="wbs-header-meta">
            <span>Project: <strong>{data.projectName}</strong></span>
            <span>|</span>
            <span>{data.version || 'Draft v1.0'}</span>
            <span>|</span>
            <span>Generated on {data.generatedDate}</span>
          </div>
        </div>

        <SourceColorKey />
      </div>

      <div className="wbs-header-actions">
        {canUpdateWbs && <>
          <button type="button" className="wbs-btn-validate" disabled={!dirty || isSaving || isStartingAction || isExporting}
            onClick={() => void persistDraft()}>
            <Save size={15} aria-hidden="true" /> Save changes
          </button>
          <button type="button" className="wbs-btn-regenerate" disabled={isSaving || isStartingAction || isExporting}
            onClick={() => setResetOpen(true)}>Reset to generated WBS</button>
        </>}
        {onRegenerate && canGenerateWbs && (
          <button
            type="button"
            disabled={dirty || isSaving || isExporting || isStartingAction}
            onClick={() => void runWorkflowAction(onRegenerate)}
            className="wbs-btn-regenerate"
          >
            <RotateCcw size={13} />
            <span>Regenerate</span>
          </button>
        )}

        {handleValidate && canRunValidation && (
          <button
            type="button"
            disabled={dirty || isSaving || isExporting || isStartingAction}
            onClick={() => void runWorkflowAction(handleValidate)}
            className="wbs-btn-validate"
          >
            <CheckSquare size={13} color="#FFFFFF" />
            <span>Validate & Proceed</span>
          </button>
        )}

        {/* Export Dropdown */}
        {canCreateExport && <div className="wbs-export-dropdown-wrapper" ref={exportMenuRef}>
          <button
            type="button"
            disabled={dirty || isSaving || isExporting || isStartingAction}
            onClick={() => setShowExportMenu(!showExportMenu)}
            className="wbs-btn-export"
          >
            <Download size={13} />
            <span>Export</span>
            <ChevronDown size={12} />
          </button>

          {showExportMenu && (
            <div className="wbs-export-menu">
              <button
                type="button"
                onClick={() => void handleExport('csv')}
                className="wbs-export-item"
              >
                <FileSpreadsheet size={15} color="#16A34A" />
                <span>Export as Excel (.csv)</span>
              </button>

              <button
                type="button"
                onClick={() => void handleExport('json')}
                className="wbs-export-item"
              >
                <FileCode size={15} color="#1A73E8" />
                <span>Export as JSON</span>
              </button>

              <button
                type="button"
                onClick={() => void handleExport('p6_xml')}
                className="wbs-export-item wbs-export-item-divider"
              >
                <Share2 size={15} color="#059669" />
                <span>Export as Primavera P6 (XML)</span>
              </button>
            </div>
          )}
        </div>}
      </div>
      {(dirty || editStatus || isSaving) && <p className="wbs-edit-status" role="status">
        {isSaving ? 'Saving the WBS…' : [editStatus, dirty ? 'Unsaved changes' : ''].filter(Boolean).join(' · ')}
      </p>}

      {/* Tabs */}
      <div className="wbs-tabs-container">
        {[
          { key: 'structure', label: 'WBS Structure' },
          { key: 'coverage', label: 'Scope Coverage' },
          { key: 'insights', label: 'AI Insights' },
          {
            key: 'unmapped',
            label: unmappedCount > 0 ? `Unmapped Requirements (${unmappedCount})` : 'Unmapped Requirements',
          },
        ].map((tab) => (
          <button
            type="button"
            key={tab.key}
            onClick={() => setActiveTab(tab.key as typeof activeTab)}
            className={`wbs-tab-btn ${
              activeTab === tab.key ? 'wbs-tab-btn-active' : 'wbs-tab-btn-inactive'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* TAB 1: STRUCTURE */}
      {activeTab === 'structure' && (
        <div className="wbs-structure-grid">
          {/* Tree View */}
          <div className="wbs-tree-card">
            <div className={`wbs-tree-card-header${draggedId ? ' wbs-root-drop' : ''}${dropTarget?.id === 'Root' ? ' wbs-drop-inside' : ''}`}
                onDragOver={(event) => {
                  if (!draggedId) return;
                  event.preventDefault();
                  event.dataTransfer.dropEffect = 'move';
                  setDropTarget({ id: 'Root', position: 'inside' });
                }}
                onDragLeave={() => setDropTarget((current) => current?.id === 'Root' ? null : current)}
                onDrop={(event) => {
                  if (!draggedId) return;
                  event.preventDefault();
                  moveBranch(draggedId, { id: 'Root', position: 'inside' });
                  clearDrag();
                }}>
              {draggedId ? <span>Drop to move to top level</span> : <><span>WBS</span><span>Type</span></>}
            </div>

            <div className="wbs-tree-scroll-area">
              {renderTreeRows(data.wbsTree)}
              {unmappedCount > 0 && <section className="wbs-missing-preview" aria-label="RFP items missing from WBS">
                <div className="wbs-missing-preview-heading">
                  <SourceLabel classification="rfp_only" />
                  <button type="button" className="wbs-view-doc-btn" onClick={() => setActiveTab('unmapped')}>
                    View all {unmappedCount}
                  </button>
                </div>
                <ul>{data.unmappedRequirements.slice(0, 3).map((requirement) =>
                  <li key={requirement.id} className="wbs-source-rfp_only"><s>{requirement.title}</s></li>)}</ul>
              </section>}
            </div>
          </div>

          {/* Node Inspector */}
          {selectedNode ? (
            <div className="wbs-inspector-card">
              <div className={`wbs-inspector-header${nodeSourceTone(selectedNode, selectedClassification)}`}>
                <h2 className="wbs-inspector-title">
                  {selectedNode.code} {selectedNode.name}
                </h2>

                {selectedClassification && <SourceLabel classification={selectedClassification} />}
              </div>

              {/* Node Details Grid */}
              <div className="wbs-node-details-grid">
                <div>
                  <span className="wbs-field-label">WBS Code</span>
                  <span className="wbs-field-val">{selectedNode.code}</span>
                </div>

                <div>
                  <span className="wbs-field-label">Type</span>
                  <span className="wbs-field-val">{selectedNode.type}</span>
                </div>

                <div>
                  <span className="wbs-field-label">Parent</span>
                  <span className="wbs-field-val">{parentDisplayLabel}</span>
                </div>

                <div>
                  <span className="wbs-field-label">Confidence</span>
                  <div className="wbs-confidence-row">
                    <span className="wbs-confidence-val">
                      {confidenceScore}%
                    </span>
                    <div className="wbs-confidence-track">
                      <div
                        className="wbs-confidence-fill"
                        style={{ width: `${confidenceScore}%` }}
                      />
                    </div>
                  </div>
                </div>

                <div>
                  <span className="wbs-field-label">Source</span>
                  <span className="wbs-field-val">{selectedNode.source || 'RFP Scope Clause'}</span>
                </div>

                <div>
                  <span className="wbs-field-label">Template</span>
                  <span className="wbs-field-val">{selectedNode.template || 'Custom Scope Addition'}</span>
                </div>
              </div>

              {/* Description */}
              <div>
                <span className="wbs-desc-label">Description</span>
                <p className="wbs-desc-body">
                  {selectedNode.description}
                </p>
              </div>

              {/* Source Evidence Box */}
              <div>
                <h3 className="wbs-evidence-title">
                  Source Evidence
                </h3>
                {activeEvidence ? (
                  <div className="wbs-evidence-box">
                    <p className="wbs-evidence-quote">
                      "{activeEvidence.text}"
                    </p>

                    <div className="wbs-evidence-footer">
                      <div className="wbs-evidence-meta">
                        <FileText size={15} color="#DC2626" />
                        <span className="wbs-evidence-doc-name">
                          {activeEvidence.document}
                        </span>
                        <span>|</span>
                        <span>{activeEvidence.section}</span>
                      </div>

                      {data.sourceDocumentId && can(PERMISSIONS.DOCUMENT_READ) && <button
                        type="button"
                        onClick={() => setViewerEvidence(activeEvidence)}
                        className="wbs-view-doc-btn"
                      >
                        View in Document
                      </button>}
                    </div>
                  </div>
                ) : (
                  <div className="wbs-evidence-empty-box">
                    No source evidence recorded for this deliverable.
                  </div>
                )}
              </div>

              {/* Node Operations */}
              {canUpdateWbs && <div className="wbs-node-ops-row">
                <button
                  type="button"
                  disabled={isSaving}
                  onClick={() => setEditingNode(selectedNode)}
                  className="wbs-node-op-btn"
                >
                  <Edit2 size={13} /> Edit
                </button>

                <button
                  type="button"
                  disabled={isSaving}
                  onClick={() => openMove(selectedNode)}
                  className="wbs-node-op-btn"
                >
                  <Move size={13} /> Move
                </button>

                <button
                  type="button"
                  disabled={isSaving}
                  onClick={() => setNodePendingDelete(selectedNode)}
                  className="wbs-node-delete-btn"
                >
                  <Trash2 size={13} /> Remove
                </button>
              </div>}
            </div>
          ) : (
            <div className="wbs-inspector-placeholder">
              Select any WBS node to view and configure properties.
            </div>
          )}
        </div>
      )}

      {/* TAB 2: COVERAGE */}
      {activeTab === 'coverage' && (
        <div className="wbs-coverage-card">
          <div className="wbs-coverage-grid">
            <div className="wbs-coverage-kpi-box">
              <span className="wbs-coverage-kpi-label">Overall Score</span>
              <div className="wbs-kpi-val-score">
                {data.scopeCoverage?.overallScore ?? 0}%
              </div>
            </div>
            <div className="wbs-coverage-kpi-box">
              <span className="wbs-coverage-kpi-label">Total Requirements</span>
              <div className="wbs-kpi-val-total">
                {data.scopeCoverage?.totalRequirements ?? 0}
              </div>
            </div>
            <div className="wbs-coverage-kpi-box">
              <span className="wbs-coverage-kpi-label">Mapped to WBS</span>
              <div className="wbs-kpi-val-mapped">
                {data.scopeCoverage?.mappedCount ?? 0}
              </div>
            </div>
            <div className="wbs-coverage-kpi-box">
              <span className="wbs-coverage-kpi-label">Potential Gaps</span>
              <div className="wbs-kpi-val-gaps">
                {data.scopeCoverage?.gapCount ?? 0}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* TAB 3: INSIGHTS */}
      {activeTab === 'insights' && (
        <div className="wbs-insights-container">
          {data.aiInsights?.map((insight) => (
            <div key={insight.id} className="wbs-insight-card">
              <div className="wbs-insight-icon-box">
                {insight.type === 'RISK_WARNING' && <AlertTriangle size={18} color="#DC2626" />}
                {insight.type === 'SCOPE_ADDITION' && <Sparkles size={18} color="#D97706" />}
                {insight.type === 'OPTIMIZATION' && <Info size={18} color="#1A73E8" />}
              </div>
              <div>
                <div className="wbs-insight-title-row">
                  <h4 className="wbs-insight-title">
                    {insight.title}
                  </h4>
                  <span
                    className={`wbs-priority-badge ${
                      insight.impact === 'High' ? 'wbs-priority-high' : 'wbs-priority-standard'
                    }`}
                  >
                    {insight.impact} Priority
                  </span>
                </div>
                <p className="wbs-insight-desc">
                  {insight.description}
                </p>
              </div>
            </div>
          ))}
          {data.mappingDetails && <WbsMappingReview
            key={data.versionId}
            tenantId={tenantId}
            draft={data}
            onOpenStep={openReviewStep}
            onOpenEvidence={data.sourceDocumentId && can(PERMISSIONS.DOCUMENT_READ) ? setViewerEvidence : undefined}
            onAddRequirement={canUpdateWbs && data.sourceDocumentId && !isSaving ? openPlannerRequirement : undefined}
            onUnlink={canUpdateWbs && !isSaving ? unlinkReviewStep : undefined}
          />}
        </div>
      )}

      {/* TAB 4: UNMAPPED REQUIREMENTS */}
      {activeTab === 'unmapped' && (
        <div className="wbs-unmapped-card">
          <h2 className="wbs-unmapped-title">
            Unmapped Requirements ({unmappedCount})
          </h2>

          <div className="wbs-unmapped-list">
            {data.unmappedRequirements?.map((req) => (
              <div key={req.id} className="wbs-unmapped-item wbs-source-rfp_only">
                <div>
                  <span className="wbs-unmapped-code">
                    {req.code}
                  </span>
                  <s className="wbs-unmapped-item-title">{req.title}</s>
                  <SourceLabel classification="rfp_only" />
                  <p className="wbs-unmapped-desc">
                    {req.reason} (Source: {req.sourceDoc})
                  </p>
                  {req.evidence && data.sourceDocumentId && can(PERMISSIONS.DOCUMENT_READ) &&
                    <button type="button" className="wbs-view-doc-btn"
                      onClick={() => setViewerEvidence(req.evidence ?? null)}>View in Document</button>}
                </div>

                {canUpdateWbs && <button
                  type="button"
                  disabled={isSaving}
                  onClick={() => {
                    setMappingReq(req);
                    setTargetParentId(data.wbsTree[0]?.id || 'Root');
                  }}
                  className="wbs-map-btn"
                >
                  Map to WBS
                </button>}
              </div>
            ))}
            {unmappedCount === 0 && <p className="wbs-unmapped-desc">No unmapped RFP requirements were identified for this draft.</p>}
          </div>
        </div>
      )}

      {/* Accessible Modals */}
      <AccessibleModal
        title="Edit Work Package"
        isOpen={Boolean(editingNode)}
        onClose={() => !isSaving && setEditingNode(null)}
      >
        {editingNode && (
          <>
            <div className="wbs-modal-form-stack">
              <div>
                <label htmlFor="edit-deliverable-name" className="wbs-form-label">Deliverable Name</label>
                <input
                  id="edit-deliverable-name"
                  type="text"
                  value={editingNode.name}
                  onChange={(e) => setEditingNode({ ...editingNode, name: e.target.value })}
                  className="wbs-form-input"
                />
              </div>
              <div>
                <label htmlFor="edit-deliverable-desc" className="wbs-form-label">Description</label>
                <textarea
                  id="edit-deliverable-desc"
                  rows={4}
                  value={editingNode.description}
                  onChange={(e) => setEditingNode({ ...editingNode, description: e.target.value })}
                  className="wbs-form-textarea"
                />
              </div>
            </div>
            <div className="wbs-modal-footer">
              <button type="button" disabled={isSaving} onClick={() => setEditingNode(null)} className="wbs-modal-cancel-btn">Cancel</button>
              <button type="button" disabled={isSaving} onClick={handleSaveEdit} className="wbs-modal-submit-btn">
                Apply edit
              </button>
            </div>
          </>
        )}
      </AccessibleModal>

      <AccessibleModal
        title={`Relocate "${movingNode?.name ?? ''}"`}
        isOpen={Boolean(movingNode)}
        onClose={() => !isSaving && setMovingNode(null)}
      >
        {movingNode && (
          <>
            <div className="wbs-modal-select-wrapper">
              <label htmlFor="relocate-target-parent" className="wbs-form-label">Select Target Parent Node</label>
              <select
                id="relocate-target-parent"
                value={targetParentId}
                onChange={(e) => setTargetParentId(e.target.value)}
                className="wbs-form-input"
              >
                {moveOptions.map((c) => (
                  <option key={c.id} value={c.id}>{c.label}</option>
                ))}
              </select>
            </div>
            <div className="wbs-modal-footer">
              <button type="button" disabled={isSaving} onClick={() => setMovingNode(null)} className="wbs-modal-cancel-btn">Cancel</button>
              <button type="button" disabled={isSaving} onClick={handleExecuteMove} className="wbs-modal-submit-btn">
                Move branch
              </button>
            </div>
          </>
        )}
      </AccessibleModal>

      <AccessibleModal
        title="Remove Deliverable?"
        isOpen={Boolean(nodePendingDelete)}
        onClose={() => !isSaving && setNodePendingDelete(null)}
        maxWidth="420px"
        isDestructive
      >
        {nodePendingDelete && (
          <>
            <p className="wbs-modal-delete-confirm-text">
              Are you sure you want to remove <strong>{nodePendingDelete.code} {nodePendingDelete.name}</strong>? Any child packages will also be removed.
            </p>
            <div className="wbs-modal-footer">
              <button type="button" disabled={isSaving} onClick={() => setNodePendingDelete(null)} className="wbs-modal-cancel-btn">Cancel</button>
              <button
                type="button"
                disabled={isSaving}
                onClick={handleConfirmDelete}
                className="wbs-modal-submit-btn wbs-modal-submit-btn-danger"
              >
                {isSaving ? 'Removing...' : 'Confirm Remove'}
              </button>
            </div>
          </>
        )}
      </AccessibleModal>

      <AccessibleModal title="Reset to generated WBS" isOpen={resetOpen}
        onClose={() => !isSaving && setResetOpen(false)} isDestructive>
        <p className="wbs-modal-delete-confirm-text">
          Restore the hierarchy and scope coverage originally generated for this WBS version.
          Saved and unsaved edits to this version will be replaced.
        </p>
        <div className="wbs-modal-footer">
          <button type="button" disabled={isSaving} className="wbs-modal-cancel-btn"
            onClick={() => setResetOpen(false)}>Cancel</button>
          <button type="button" disabled={isSaving} className="wbs-modal-submit-btn wbs-modal-submit-btn-danger"
            onClick={() => void persistDraft(true)}>{isSaving ? 'Restoring…' : 'Restore generated WBS'}</button>
        </div>
      </AccessibleModal>

      <AccessibleModal title="Discard unsaved WBS edits?" isOpen={leaveOpen}
        onClose={() => { setLeaveOpen(false); pendingNavigation.current = null; }} isDestructive>
        <p className="wbs-modal-delete-confirm-text">Leave this screen and keep the last saved WBS.</p>
        <div className="wbs-modal-footer">
          <button type="button" className="wbs-modal-cancel-btn"
            onClick={() => { setLeaveOpen(false); pendingNavigation.current = null; }}>Keep editing</button>
          <button type="button" className="wbs-modal-submit-btn wbs-modal-submit-btn-danger"
            onClick={() => {
              const proceed = pendingNavigation.current;
              pendingNavigation.current = null;
              setLeaveOpen(false);
              setData(savedData);
              setEditStatus('');
              proceed?.();
            }}>Discard and leave</button>
        </div>
      </AccessibleModal>

      {viewerEvidence && data.sourceDocumentId && can(PERMISSIONS.DOCUMENT_READ) &&
        <DocumentViewer tenantId={tenantId}
          source={{ id: data.sourceDocumentId, project_id: project.id, file_name: viewerEvidence.document }}
          evidence={{ text: viewerEvidence.text, pages: viewerEvidence.pages ?? savedEvidencePages(viewerEvidence.section) }}
          onClose={() => setViewerEvidence(null)} />}

      <AccessibleModal
        title={plannerRequirement ? 'Add sourced requirement' : 'Map Requirement to WBS'}
        isOpen={Boolean(mappingReq || plannerRequirement)}
        onClose={() => !isSaving && closeMapping()}
      >
        {(mappingReq || plannerRequirement) && (
          <>
            <div className="wbs-modal-form-stack">
              {mappingReq && <div className="wbs-modal-req-pill">
                <strong>{mappingReq.code}:</strong> {mappingReq.title}
              </div>}
              {plannerRequirement && <>
                <label className="wbs-form-label">
                  Requirement title
                  <input className="wbs-form-input" maxLength={300} value={plannerRequirement.title}
                    onChange={event => setPlannerRequirement({ ...plannerRequirement, title: event.target.value })} />
                </label>
                <label className="wbs-form-label">
                  Source quote
                  <textarea className="wbs-form-textarea" rows={4} maxLength={2000}
                    value={plannerRequirement.quote}
                    onChange={event => setPlannerRequirement({ ...plannerRequirement, quote: event.target.value })} />
                </label>
                <label className="wbs-form-label">
                  PDF viewer page number
                  <input className="wbs-form-input" type="number" min={1} step={1}
                    value={plannerRequirement.page ?? ''}
                    onChange={event => setPlannerRequirement({
                      ...plannerRequirement, page: event.target.value ? event.target.valueAsNumber : undefined,
                    })} />
                </label>
              </>}
              <div>
                <label htmlFor="map-target-parent" className="wbs-form-label">Assign Under Parent Node</label>
                <select
                  id="map-target-parent"
                  value={targetParentId}
                  onChange={(e) => setTargetParentId(e.target.value)}
                  className="wbs-form-input"
                >
                  {candidateParents.map((c) => (
                    <option key={c.id} value={c.id}>{c.label}</option>
                  ))}
                </select>
              </div>
            </div>
            <div className="wbs-modal-footer">
              <button type="button" disabled={isSaving} onClick={closeMapping} className="wbs-modal-cancel-btn">Cancel</button>
              <button type="button" disabled={isSaving || !targetParentId || Boolean(plannerRequirement && (
                !plannerRequirement.title.trim() || plannerRequirement.quote.trim().length < 12 ||
                (plannerRequirement.page != null && (!Number.isInteger(plannerRequirement.page) || plannerRequirement.page < 1))
              ))} onClick={handleMapRequirementToNode} className="wbs-modal-submit-btn">
                {isSaving ? 'Assigning...' : 'Assign Deliverable'}
              </button>
            </div>
          </>
        )}
      </AccessibleModal>
    </div>
  );
};

export default WbsResultScreen;
