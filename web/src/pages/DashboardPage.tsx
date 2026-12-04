import { FileName } from "../components/FileName";
import { Fragment, type MouseEvent, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ChevronUp, Copy, FileCheck, FileVideo, Folder, FolderOpen, Plus, RefreshCw, Search, Trash2, X } from "lucide-react";
import { authorizeBrowsedRoot, cancelScan, clearCurrentScanFiles, FileSystemEntry, getBackendTransport, getCurrentScanFiles, getScanJob, getStatus, getWebSettings, MediaFileRow, saveWebSettings, startScan } from "../api";
import { SectionHeader } from "../components/SectionHeader";
import { FileBrowser } from "../components/FileBrowser";
import { SortableColumnHeader, type SortDirection } from "../components/SortableColumnHeader";
import { useMediaLibrary } from "../state/MediaLibraryContext";

const lastBrowsePathStorageKey = "mkvo.web.lastBrowsePath";
const ignoreCodecMismatchesStorageKey = "mkvo.web.ignoreCodecMismatches";
const scanSourcesStorageKey = "mkvo.web.scanSources";
const ignoredFoldersDraftStorageKey = "mkvo.web.ignoredFoldersDraft";
type DashboardSortKey = "file" | "reader" | "codec" | "resolution" | "audio" | "subtitles" | "status";

export function DashboardPage() {
  const [ignoreCodecMismatches, setIgnoreCodecMismatches] = useState(() => {
    try { return window.localStorage.getItem(ignoreCodecMismatchesStorageKey) === "true"; }
    catch { return false; }
  });
  useEffect(() => {
    try { window.localStorage.setItem(ignoreCodecMismatchesStorageKey, String(ignoreCodecMismatches)); }
    catch { /* Comparison still works when browser storage is unavailable. */ }
  }, [ignoreCodecMismatches]);
  const [ignoreResolutionMismatches, setIgnoreResolutionMismatches] = useState(() => {
    try { return localStorage.getItem("mkvo.web.ignoreResolutionMismatches") === "true"; }
    catch { return false; }
  });
  useEffect(() => {
    try { localStorage.setItem("mkvo.web.ignoreResolutionMismatches", String(ignoreResolutionMismatches)); }
    catch { /* Comparison works even when browser storage is unavailable. */ }
  }, [ignoreResolutionMismatches]);
  const queryClient = useQueryClient();
  const status = useQuery({ queryKey: ["status"], queryFn: getStatus });
  const {
    files,
    removeFilesFromView,
    setFiles,
    selectedPaths,
    setSelectedPaths,
    toggleSelectedPath,
    templateFilePath,
    setTemplateFilePath,
    clearLibraryCache,
    syncFromBackend,
    isWorkingView
  } = useMediaLibrary();
  const currentScan = useQuery({
    queryKey: ["current-scan-files"],
    queryFn: getCurrentScanFiles,
    // A Library handoff has already installed an exact scoped response. The
    // short normal grace period also covers the first render while the working
    // view state and route change are being committed together.
    staleTime: isWorkingView ? Number.POSITIVE_INFINITY : 1_000
  });
  const [sources, setSources] = useState<string[]>(() => {
    try {
      const stored = window.sessionStorage.getItem(scanSourcesStorageKey);
      return stored ? JSON.parse(stored) as string[] : [];
    } catch {
      return [];
    }
  });
  const previousSources = useRef<string[] | null>(null);
  const sourceSignature = JSON.stringify(sources.map((path) => normalizePathForSourceComparison(path)).sort());
  const [lastScannedSources, setLastScannedSources] = useState(() => sessionStorage.getItem("mkvo.web.lastScannedSources") ?? "");
  const requestedScanSources = useRef("");
  const isRescan = lastScannedSources === sourceSignature;
  const sourcesExplicitlyCleared = useRef(false);
  const [isBrowseOpen, setIsBrowseOpen] = useState(false);
  const [lastBrowsePath, setLastBrowsePath] = useState(() => {
    try {
      return window.localStorage.getItem(lastBrowsePathStorageKey) ?? "";
    } catch {
      return "";
    }
  });
  const [scanJobId, setScanJobId] = useState<string | null>(null);
  // The scan request carries this list, so seeding it from a local constant
  // would silently override the folders configured in Settings on every scan.
  const settings = useQuery({ queryKey: ["settings"], queryFn: getWebSettings });
  const ignoredFoldersDraft = useRef(readSessionValue(ignoredFoldersDraftStorageKey));
  const [ignoredFolders, setIgnoredFolders] = useState(ignoredFoldersDraft.current ?? "");
  const [ignoredFoldersEdited, setIgnoredFoldersEdited] = useState(ignoredFoldersDraft.current !== null);
  const [skipped, setSkipped] = useState<string[]>([]);
  const [selectedFilePath, setSelectedFilePath] = useState<string>("");
  const [selectionAnchorPath, setSelectionAnchorPath] = useState("");
  const [fileSort, setFileSort] = useState<{ key: DashboardSortKey; direction: SortDirection }>({ key: "file", direction: "asc" });
  const [actionStatus, setActionStatus] = useState("");
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; path: string } | null>(null);
  useEffect(() => {
    try {
      window.sessionStorage.setItem(scanSourcesStorageKey, JSON.stringify(sources));
    } catch {
      // Source persistence is a convenience; browsing and scanning still work.
    }
  }, [sources]);

  // Source removal is a working-set change, not just a display change. Drop
  // rows that no longer belong to any selected source immediately; otherwise
  // the File Info panel continues to show files from a source the user just
  // removed until the next scan.
  useEffect(() => {
    if (previousSources.current === null) {
      previousSources.current = sources;
      return;
    }
    const previousSignature = JSON.stringify(previousSources.current.map((path) => normalizePathForSourceComparison(path)).sort());
    if (previousSignature === sourceSignature) return;
    setLastScannedSources("");
    sessionStorage.removeItem("mkvo.web.lastScannedSources");
    sourcesExplicitlyCleared.current = previousSources.current.length > 0 && sources.length === 0;
    previousSources.current = sources;

    const remaining = files.filter((file) =>
      sources.some((source) => isPathWithinSource(file.path, source))
    );
    const remainingKeys = new Set(remaining.map((file) => normalizeCompareValue(file.path)));
    setFiles(remaining);
    setSelectedPaths(selectedPaths.filter((path) => remainingKeys.has(normalizeCompareValue(path))));
    setTemplateFilePath(remainingKeys.has(normalizeCompareValue(templateFilePath))
      ? templateFilePath
      : remaining[0]?.path ?? "");
    setSelectedFilePath((selected) => selected && remainingKeys.has(normalizeCompareValue(selected)) ? selected : remaining[0]?.path ?? "");
    setSelectionAnchorPath((anchor) => anchor && remainingKeys.has(normalizeCompareValue(anchor)) ? anchor : remaining[0]?.path ?? "");
  }, [sources]);
  const scanStart = useMutation({
    mutationFn: startScan,
    onSuccess: (job) => {
      setScanJobId(job.id);
    }
  });
  const scanCancel = useMutation({ mutationFn: cancelScan });
  const cacheClear = useMutation({
    mutationFn: clearCurrentScanFiles,
    onSuccess: (emptyScan) => {
      clearLibraryCache();
      setScanJobId(null);
      setSkipped([]);
      setSelectedFilePath("");
      setSelectionAnchorPath("");
      setContextMenu(null);
      try {
        window.sessionStorage.removeItem("mkvo.web.renameState");
        window.sessionStorage.removeItem("mkvo.web.trackPropertiesConfiguration");
      } catch {
        // In-memory and backend state are already cleared.
      }
      queryClient.removeQueries({
        predicate: (query) => {
          const key = query.queryKey[0];
          return typeof key === "string" && ["scan-job", "operation-job", "propedit-template", "library-cache-job", "library-artwork", "library-catalog"].includes(key);
        }
      });
      queryClient.setQueryData(["current-scan-files"], emptyScan);
      setActionStatus("UI cache cleared. Your scan sources and settings were kept.");
    },
    onError: (error) => setActionStatus(error instanceof Error ? error.message : "UI cache could not be cleared.")
  });
  const scanJob = useQuery({
    queryKey: ["scan-job", scanJobId],
    queryFn: () => getScanJob(scanJobId!),
    enabled: scanJobId !== null,
    refetchInterval: (query) => {
      const job = query.state.data;
      return job && ["Completed", "Failed", "Skipped", "Canceled"].includes(job.status) ? false : 1000;
    }
  });

  const configuredIgnoredFolders = settings.data?.ignoredScanFolderNames;
  useEffect(() => {
    if (ignoredFoldersEdited || !configuredIgnoredFolders) return;
    setIgnoredFolders(configuredIgnoredFolders.join(", "));
  }, [configuredIgnoredFolders, ignoredFoldersEdited]);

  // Keep an immediate tab-local draft so a refresh cannot discard typing, then
  // persist the normalized list to settings after the user pauses.
  useEffect(() => {
    if (!ignoredFoldersEdited) return;
    const timeout = window.setTimeout(async () => {
      const values = parseIgnoredFolders(ignoredFolders);
      try {
        const saved = await saveWebSettings({ ignoredScanFolderNames: values });
        window.sessionStorage.removeItem(ignoredFoldersDraftStorageKey);
        ignoredFoldersDraft.current = null;
        setIgnoredFoldersEdited(false);
        queryClient.setQueryData(["settings"], saved);
        queryClient.setQueryData(["web-settings"], saved);
      } catch (error) {
        setActionStatus(error instanceof Error ? error.message : "Ignored subfolders could not be saved.");
      }
    }, 500);
    return () => window.clearTimeout(timeout);
  }, [ignoredFolders, ignoredFoldersEdited, queryClient]);

  // A container has a mount to point at; a desktop has the whole machine, so
  // guidance that names /media is wrong there.
  const isDesktop = getBackendTransport() === "tauri";
  // An empty media root means the user has named no library folder yet, which
  // only the desktop can report. Browsing then opens at the volume list rather
  // than at a folder nobody chose.
  const defaultSourcePath = status.data?.mediaRoot ?? (isDesktop ? "" : "/media");
  const homePath = settings.data?.defaultRoot ?? defaultSourcePath;
  const browseRootOptions = useMemo(() => {
    const roots = settings.data?.libraryRoots ?? [];
    const seen = new Set<string>();
    return roots.filter((root) => {
      const path = root.path.trim();
      if (!path || normalizeCompareValue(path) === normalizeCompareValue(homePath) || seen.has(path.toLowerCase())) return false;
      seen.add(path.toLowerCase());
      return true;
    });
  }, [homePath, settings.data?.libraryRoots]);
  const browseHome = useMemo(() => {
    return { name: settings.data?.defaultRootName || "Home", path: homePath };
  }, [homePath, settings.data?.defaultRootName]);
  const activeSources = sources;
  const hasSources = sources.length > 0;
  const sourceSummary = sources.length === 0
    ? "No source selected"
    : sources.length === 1
      ? sourceDisplayName(sources[0])
      : `${sources.length} sources selected`;
  const currentScanJob = scanJob.data;
  const isScanning = scanStart.isPending || currentScanJob?.status === "Queued" || currentScanJob?.status === "WaitingForResources" || currentScanJob?.status === "Running" || currentScanJob?.status === "Canceling";
  const progressText = currentScanJob?.total
    ? `${currentScanJob.completed}/${currentScanJob.total} files`
    : isScanning ? "preparing scan" : "";
  const summary = useMemo(() => {
    const mkv = files.filter((file) => file.extension.toLowerCase() === ".mkv").length;
    const mp4 = files.filter((file) => file.extension.toLowerCase() === ".mp4").length;
    const failed = files.filter((file) => file.status.toLowerCase().includes("failed")).length;
    return { total: files.length, mkv, mp4, failed };
  }, [files]);
  const selectedFile = useMemo(() => {
    if (files.length === 0) return null;
    return files.find((file) => file.path === selectedFilePath) ?? files[0];
  }, [files, selectedFilePath]);
  const templateFile = useMemo(() => {
    if (files.length === 0) return null;
    return files.find((file) => file.path === templateFilePath) ?? files[0];
  }, [files, templateFilePath]);
  const warningFileCount = useMemo(
    () => files.filter((file) => file.path !== templateFile?.path && hasTemplateMismatch(file, templateFile, ignoreCodecMismatches, ignoreResolutionMismatches)).length,
    [files, templateFile, ignoreCodecMismatches, ignoreResolutionMismatches]
  );
  const displayedFiles = useMemo(
    () => sortMediaFiles(files, fileSort.key, fileSort.direction, templateFile, ignoreCodecMismatches, ignoreResolutionMismatches),
    [files, fileSort, templateFile, ignoreCodecMismatches, ignoreResolutionMismatches]
  );
  const selectedMismatchMessages = useMemo(
    () => selectedFile ? getTemplateMismatchMessages(selectedFile, templateFile, ignoreCodecMismatches, ignoreResolutionMismatches) : [],
    [selectedFile, templateFile, ignoreCodecMismatches, ignoreResolutionMismatches]
  );
  /**
   * Media Info rows, built either way so the panel keeps its shape.
   *
   * With nothing selected the labels still show, each against a dash: the
   * reader can see what the panel will tell them once a file is picked, rather
   * than an empty box.
   */
  const mediaInfoRows = useMemo(() => {
    if (!selectedFile) {
      return ["File", "Codec", "Resolution", "Bit Depth", "HDR", "Audio", "Channel", "Subtitles", "Status"].map(
        (label) => ({ label, value: "—", className: "text-subtle", title: undefined as string | undefined })
      );
    }

    const statusClass = isTemplate(selectedFile)
      ? "text-template"
      : hasTemplateMismatch(selectedFile, templateFile, ignoreCodecMismatches, ignoreResolutionMismatches)
        ? "text-warning"
        : "text-success";
    const statusText = isTemplate(selectedFile)
      ? "Template"
      : hasTemplateMismatch(selectedFile, templateFile, ignoreCodecMismatches, ignoreResolutionMismatches)
        ? "Warning"
        : selectedFile.status;

    return [
      {
        label: "File",
        value: selectedFile.fileName,
        // Not compared like the fields below it: every file's name differs from
        // the template's, so comparing would mark them all as mismatched. It
        // only needs to say whether this row is the template.
        className: "truncate text-text",
        title: selectedFile.path
      },
      { label: "Codec", value: selectedFile.codec || "Unknown", className: ignoreCodecMismatches ? "text-text" : compareTextClass(selectedFile, (row) => row.codec), title: undefined },
      { label: "Resolution", value: selectedFile.resolution || "Unknown", className: ignoreResolutionMismatches ? "text-text" : compareTextClass(selectedFile, (row) => row.resolution), title: undefined },
      { label: "Bit Depth", value: selectedFile.bitDepth || "Unknown", className: compareTextClass(selectedFile, (row) => row.bitDepth), title: undefined },
      { label: "HDR", value: selectedFile.hdr || "None", className: compareTextClass(selectedFile, (row) => row.hdr), title: undefined },
      {
        label: "Audio",
        value: selectedFile.audioSummary || "None",
        className: ["truncate", compareTextClass(selectedFile, (row) => row.audioSummary)].join(" "),
        title: selectedFile.audioSummary
      },
      {
        label: "Channel",
        value: audioChannelSummary(selectedFile),
        className: ["truncate", compareTextClass(selectedFile, audioChannelSummary)].join(" "),
        title: audioChannelSummary(selectedFile)
      },
      {
        label: "Subtitles",
        value: selectedFile.subtitleSummary || "None",
        className: ["truncate", compareTextClass(selectedFile, (row) => row.subtitleSummary)].join(" "),
        title: selectedFile.subtitleSummary
      },
      { label: "Status", value: statusText, className: statusClass, title: undefined }
    ];
  }, [selectedFile, templateFile, ignoreCodecMismatches, ignoreResolutionMismatches]);

  const dashboardStatus = actionStatus
    || (isScanning ? `scan executing ${progressText}` : files.length > 0 ? `${files.length} file(s) scanned` : hasSources ? "ready" : "choose a source to scan");

  useEffect(() => {
    if (!contextMenu) return;

    const close = () => setContextMenu(null);
    window.addEventListener("click", close);
    window.addEventListener("resize", close);

    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("resize", close);

    };
  }, [contextMenu]);

  useEffect(() => {
    if (!currentScanJob) return;

    setFiles(currentScanJob.files);
    setSkipped(currentScanJob.skipped);

    if (currentScanJob.status === "Completed") {
      setLastScannedSources(requestedScanSources.current);
      sessionStorage.setItem("mkvo.web.lastScannedSources", requestedScanSources.current);
      setFiles(currentScanJob.files);
      setSkipped(currentScanJob.skipped);
      setSelectedFilePath(currentScanJob.files[0]?.path ?? "");
    } else if (currentScanJob.status === "Failed") {
      setSkipped(currentScanJob.error ? [currentScanJob.error] : ["Scan failed."]);
    }
  }, [currentScanJob]);

  // Rust owns the working set and stamps it whenever an operation changes it,
  // so this adopts anything newer rather than only filling an empty page.
  useEffect(() => {
    if (!currentScan.data) return;
    // An empty source list on first load may still hydrate a backend working
    // set. An empty list produced by the user's Clear Sources action must not
    // immediately restore those same rows from the cached query response.
    if (sourcesExplicitlyCleared.current) return;
    // The Library page uses the same backend working set while it builds its
    // overview. Keep that shared result scoped to the folders selected here,
    // otherwise a Library scan can replace Dashboard rows with another
    // library's files when this query refreshes.
    syncFromBackend(currentScan.data, sources);
  }, [currentScan.data, sources, syncFromBackend]);

  useEffect(() => {
    if (files.length === 0) {
      setSelectedFilePath("");
    } else if (!files.some((file) => file.path === selectedFilePath)) {
      setSelectedFilePath(files[0].path);
    }
  }, [files, selectedFilePath]);

  function runScan(forceRefresh: boolean) {
    if (!hasSources) return;

    setFiles([]);
    setSkipped([]);
    setSelectedFilePath("");
    setActionStatus("");
    setScanJobId(null);
    requestedScanSources.current = sourceSignature;
    scanStart.mutate({
      sources: activeSources,
      ignoredFolderNames: parseIgnoredFolders(ignoredFolders),
      forceRefresh
    });
  }

  function cancelCurrentScan() {
    if (!scanJobId) return;
    scanCancel.mutate(scanJobId);
  }

  function addSource(path: string) {
    const cleanPath = path.trim();
    if (!cleanPath) return;
    setSources((current) => current.some((item) => item.toLowerCase() === cleanPath.toLowerCase())
      ? current
      : [...current, cleanPath]);
  }

  function removeSource(path: string) {
    setSources((current) => current.filter((item) => item !== path));
  }

  function rememberBrowsePath(path: string | null | undefined) {
    const cleanPath = path?.trim();
    if (!cleanPath) return;

    setLastBrowsePath(cleanPath);
    try {
      window.localStorage.setItem(lastBrowsePathStorageKey, cleanPath);
    } catch {
      // Ignore storage failures; browsing should still work.
    }
  }

  function openBrowse() {
    setIsBrowseOpen(true);
  }

  async function addBrowsePath(path: string, kind: FileSystemEntry["kind"] = "folder", browsePath?: string) {
    // Browsing may range wider than the authorized roots, so the chosen folder
    // is not usable as a scan source until the backend grants it. Choosing it
    // is the user's explicit act; the backend still validates the path.
    const folder = kind === "file" ? getParentPath(path) : path;
    try {
      await authorizeBrowsedRoot(folder || path);
    } catch (error) {
      setActionStatus(error instanceof Error ? error.message : "That folder could not be authorized.");
      return;
    }
    addSource(path);
    rememberBrowsePath(browsePath || folder || path);
    setIsBrowseOpen(false);
  }

  async function addBrowsePaths(entries: Array<{ path: string; kind: "folder" | "file" }>, browsePath?: string) {
    try {
      await Promise.all(entries.map((entry) => {
        const folder = entry.kind === "file" ? getParentPath(entry.path) : entry.path;
        return authorizeBrowsedRoot(folder || entry.path);
      }));
    } catch (error) {
      setActionStatus(error instanceof Error ? error.message : "One or more selections could not be authorized.");
      return;
    }
    setSources((current) => {
      const next = [...current];
      for (const entry of entries) {
        if (!next.some((path) => normalizeCompareValue(path) === normalizeCompareValue(entry.path))) {
          next.push(entry.path);
        }
      }
      return next;
    });
    if (browsePath) rememberBrowsePath(browsePath);
    setIsBrowseOpen(false);
  }

  async function pinBrowsePath(path: string, name: string) {
    const currentSettings = settings.data ?? (await settings.refetch()).data;
    if (!currentSettings) {
      setActionStatus("Quick Access settings could not be loaded.");
      return;
    }
    if (normalizeCompareValue(currentSettings.defaultRoot) === normalizeCompareValue(path)) {
      setActionStatus(`${name || folderName(path)} is already Home.`);
      return;
    }
    if (currentSettings.libraryRoots.some((root) => normalizeCompareValue(root.path) === normalizeCompareValue(path))) {
      setActionStatus(`${name} is already in Quick Access.`);
      return;
    }
    await saveWebSettings({
      libraryRoots: [...currentSettings.libraryRoots, { name: name || folderName(path), path }]
    });
    await Promise.all([settings.refetch(), status.refetch()]);
    setActionStatus(`${name || folderName(path)} pinned to Quick Access.`);
  }

  async function unpinBrowsePath(path: string, name: string) {
    const currentSettings = settings.data ?? (await settings.refetch()).data;
    if (!currentSettings) {
      setActionStatus("Quick Access settings could not be loaded.");
      return;
    }
    await saveWebSettings({
      libraryRoots: currentSettings.libraryRoots.filter(
        (root) => normalizeCompareValue(root.path) !== normalizeCompareValue(path)
      )
    });
    await Promise.all([settings.refetch(), status.refetch()]);
    setActionStatus(`${name || folderName(path)} removed from Quick Access.`);
  }

  function openFileContextMenu(event: MouseEvent<HTMLElement>, file: MediaFileRow) {
    event.preventDefault();
    setSelectedFilePath(file.path);
    // Opening the template menu must not replace the operation batch. A
    // template is a reference file, not an implicit one-file selection.
    setContextMenu({ x: event.clientX, y: event.clientY, path: file.path });
  }

  function setContextFileAsTemplate(file: MediaFileRow) {
    setTemplateFilePath(file.path);
    setActionStatus(`Template file set: ${file.fileName}`);
    setContextMenu(null);
  }

  async function copyContextFileText(file: MediaFileRow, value: string, label: string) {
    try {
      await navigator.clipboard.writeText(value);
      setActionStatus(`${label} copied: ${file.fileName}`);
    } catch {
      setActionStatus(`Unable to copy ${label.toLowerCase()}.`);
    }
    setContextMenu(null);
  }

  function removeFilesFromList(paths: string[]) {
    const selectedKeys = new Set(paths.map(normalizeCompareValue));
    const remaining = files.filter((item) => !selectedKeys.has(normalizeCompareValue(item.path)));
    removeFilesFromView(paths);
    setSelectedPaths([]);
    setSelectionAnchorPath("");
    setSelectedFilePath(remaining[0]?.path ?? "");
    setActionStatus(`Removed ${paths.length} file${paths.length === 1 ? "" : "s"} from the list.`);
    setContextMenu(null);
  }

  function removeContextFile(file: MediaFileRow) {
    const selected = selectedPaths.some((path) => normalizeCompareValue(path) === normalizeCompareValue(file.path))
      ? selectedPaths
      : [file.path];
    removeFilesFromList(selected);
  }

  function selectScannedFile(file: MediaFileRow, toggle: boolean, range: boolean) {
    setSelectedFilePath(file.path);
    if (range && selectionAnchorPath) {
      const anchorIndex = displayedFiles.findIndex(
        (item) => normalizeCompareValue(item.path) === normalizeCompareValue(selectionAnchorPath)
      );
      const fileIndex = displayedFiles.findIndex((item) => item.path === file.path);
      if (anchorIndex >= 0 && fileIndex >= 0) {
        const start = Math.min(anchorIndex, fileIndex);
        const end = Math.max(anchorIndex, fileIndex);
        setSelectedPaths(displayedFiles.slice(start, end + 1).map((item) => item.path));
        return;
      }
    }
    setSelectionAnchorPath(file.path);
    if (toggle) toggleSelectedPath(file.path);
    else setSelectedPaths([file.path]);
  }

  function isTemplate(file: MediaFileRow) {
    return templateFile?.path === file.path;
  }

  function isDifferent(file: MediaFileRow, selector: (row: MediaFileRow) => string) {
    if (!templateFile || isTemplate(file)) return false;
    return normalizeCompareValue(selector(file)) !== normalizeCompareValue(selector(templateFile));
  }

  function compareTextClass(file: MediaFileRow, selector: (row: MediaFileRow) => string, normal = "text-text") {
    if (isTemplate(file)) return normal;
    return isDifferent(file, selector) ? "text-warning" : normal;
  }

  function trackTextClass(index: number, selector: (track: MediaFileRow["tracks"][number]) => string) {
    if (!selectedFile) return "text-text";
    // The template is what everything else is measured against, so its own
    // tracks read as the reference rather than as a match or a mismatch.
    if (isTemplate(selectedFile)) return "text-text";
    if (!templateFile) return "text-text";
    const selectedTrack = selectedFile.tracks[index];
    const templateTrack = templateFile.tracks[index];
    if (!selectedTrack || !templateTrack) return "text-warning";
    return normalizeCompareValue(selector(selectedTrack)) === normalizeCompareValue(selector(templateTrack))
      ? "text-text"
      : "text-warning";
  }

  return (
    <div className="workspace-page flex h-full min-h-0 flex-col">
      <SectionHeader title="Dashboard" description="Scan folders and review MKV or MP4 file metadata." />
      <div className="grid min-h-0 min-w-0 flex-1 grid-cols-[18.75rem_minmax(0,1fr)] gap-5">
        <section className="min-h-0 overflow-auto rounded-xl border border-border bg-card p-5 shadow-[0_1.25rem_3.75rem_rgba(0,0,0,0.18)]">
          <h2 className="text-base font-semibold">Scan Sources</h2>

          <label className="mt-4 block text-xs font-semibold text-muted">Sources</label>
          <div className="mt-2 rounded-lg border border-border bg-panel p-2">
            <div className="flex items-center gap-2">
              <Folder size={15} className="shrink-0 text-accent" />
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm text-text" title={sources.length === 1 ? sources[0] : sourceSummary}>{sourceSummary}</div>
                <div className="mt-0.5 text-xs text-subtle">
                  {sources.length === 0 ? "Browse to choose a folder or file" : `${sources.length} selected`}
                </div>
              </div>
              {sources.length > 0 ? (
                <button
                  type="button"
                  onClick={() => setSources([])}
                  className="rounded-md p-2 text-subtle transition hover:bg-button-hover hover:text-text"
                  aria-label="Clear selected sources"
                >
                  <X size={15} />
                </button>
              ) : null}
            </div>

            {sources.length > 1 ? (
              <div className="mt-2 max-h-24 space-y-1 overflow-auto border-t border-border pt-2">
                {sources.map((path) => (
                  <div key={path} className="flex items-center gap-2 rounded-md bg-input px-2 py-1.5 text-xs text-muted">
                    <span className="min-w-0 flex-1 truncate" title={path}>{sourceDisplayName(path)}</span>
                    <button
                      type="button"
                      onClick={() => removeSource(path)}
                      className="rounded p-1 text-subtle transition hover:bg-button-hover hover:text-text"
                      aria-label={`Remove ${path}`}
                    >
                      <X size={13} />
                    </button>
                  </div>
                ))}
              </div>
            ) : null}
          </div>

          <div className="mt-3 flex gap-2">
            <button
              type="button"
              onClick={openBrowse}
              className="inline-flex h-9 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-md border border-border bg-button px-2 text-sm font-semibold text-muted transition hover:bg-button-hover hover:text-text"
            >
              <FolderOpen size={15} />
              Browse
            </button>
            <button
              type="button"
              onClick={() => isScanning ? cancelCurrentScan() : runScan(isRescan)}
              disabled={!hasSources || (isScanning && (!scanJobId || scanCancel.isPending || currentScanJob?.status === "Canceling"))}
              className={["inline-flex h-9 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-md px-2 text-sm font-semibold transition disabled:cursor-not-allowed disabled:bg-button disabled:text-disabled", isScanning ? "border border-warning bg-button text-warning hover:bg-button-hover" : "bg-accent text-window hover:bg-accent-hover"].join(" ")}
            >
              {scanStart.isPending || scanCancel.isPending || currentScanJob?.status === "Canceling"
                ? <RefreshCw size={15} className="animate-spin" />
                : isScanning ? <X size={15} /> : <Search size={15} />}
              {scanStart.isPending
                ? "Starting Scan"
                : scanCancel.isPending || currentScanJob?.status === "Canceling"
                  ? "Canceling Scan"
                  : isScanning ? "Cancel Scan" : isRescan ? "Rescan" : "Scan"}
            </button>
          </div>
          <button
            type="button"
            onClick={() => cacheClear.mutate()}
            disabled={isScanning || cacheClear.isPending}
            className="mt-2 inline-flex h-9 w-full items-center justify-center gap-2 rounded-md border border-border bg-button px-3 text-sm font-semibold text-muted transition hover:bg-button-hover hover:text-text disabled:cursor-not-allowed disabled:text-disabled"
          >
            {cacheClear.isPending ? <RefreshCw size={15} className="animate-spin" /> : <Trash2 size={15} />}
            {cacheClear.isPending ? "Clearing UI Cache" : "Clear UI Cache"}
          </button>

          <label className="mt-4 block text-xs font-semibold text-muted" htmlFor="ignored-folders">Ignored Subfolders</label>
          <textarea
            id="ignored-folders"
            value={ignoredFolders}
            onChange={(event) => {
              setIgnoredFoldersEdited(true);
              setIgnoredFolders(event.target.value);
              try {
                window.sessionStorage.setItem(ignoredFoldersDraftStorageKey, event.target.value);
              } catch {
                // The in-memory edit remains usable when storage is unavailable.
              }
            }}
            rows={4}
            className="mt-2 w-full resize-none rounded-md border border-border bg-input px-3 py-2 text-sm text-text outline-none placeholder:text-subtle transition focus:border-accent"
          />

          <div className="mt-4 flex flex-wrap items-center gap-x-2 gap-y-1 text-sm">
            <span className="text-success">{dashboardStatus}</span>
            {!actionStatus && !isScanning && files.length > 0 ? (
              <span className="text-warning">{warningFileCount} warning file(s)</span>
            ) : null}
          </div>
          {selectedMismatchMessages.length > 0 ? (
            <section aria-label="Selected file comparison" className="mt-3 rounded-md border border-warning bg-input p-3 text-xs">
              <h3 className="flex items-center gap-2 font-semibold text-warning"><AlertTriangle size={16} aria-hidden="true" />Differs from template</h3>
              <p className="mt-2 leading-5 text-muted">{selectedMismatchMessages.length} difference{selectedMismatchMessages.length === 1 ? "" : "s"} found. Review these before applying template-based edits.</p>
              <div className="mt-3 space-y-2 break-words text-muted [overflow-wrap:anywhere]">
                <p><span className="block font-semibold text-subtle">Template File</span>{templateFile?.fileName}</p>
                <p><span className="block font-semibold text-subtle">Selected File</span>{selectedFile?.fileName}</p>
              </div>
              <ul className="mt-3 space-y-3">
                {selectedMismatchMessages.map((difference, index) => <li key={`${difference.label}-${index}`} className="border-t border-border pt-2 break-words [overflow-wrap:anywhere]">
                  <div className="font-semibold text-warning">{difference.label}</div>
                  <dl className="mt-1 space-y-1 leading-5">
                    <div><dt className="text-subtle">Template File</dt><dd className="text-muted">{difference.templateValue}</dd></div>
                    <div><dt className="text-subtle">Selected File</dt><dd className="text-text">{difference.value}</dd></div>
                  </dl>
                </li>)}
              </ul>
            </section>
          ) : null}
          {currentScanJob?.currentSource && isScanning ? (
            <div className="mt-2 truncate text-xs text-subtle" title={currentScanJob.currentSource}>
              {currentScanJob.currentSource}
            </div>
          ) : null}
          {scanStart.error ? <div className="mt-3 rounded-md border border-warning bg-input p-3 text-xs text-warning">{String(scanStart.error.message)}</div> : null}
        </section>

        <section className="flex min-h-0 min-w-0 flex-col rounded-xl border border-border bg-card p-5 shadow-[0_1.25rem_3.75rem_rgba(0,0,0,0.18)]">
          <div className="flex min-w-0 shrink-0 items-start justify-between gap-4">
            <div className="min-w-0 flex-1">
              <h2 className="text-base font-semibold">File Info</h2>
              <div className="mt-1 truncate text-xs text-muted" title={templateFile?.path}>
                Template: {templateFile?.fileName ?? "None selected"}
              </div>
            </div>
            <div className="flex shrink-0 items-center gap-3">
              <div className="whitespace-nowrap text-xs text-muted">
                {summary.total} total | {summary.mkv} MKV | {summary.mp4} MP4 | {summary.failed} failed
              </div>
            </div>
          </div>

          <div
            data-library-handoff={isWorkingView || undefined}
            className={[
              "mt-4 overflow-hidden rounded-lg border border-border bg-panel",
              isWorkingView
                ? "h-[32vh] min-h-[13.75rem] max-h-[20rem] shrink-0"
                : "min-h-0 flex-1"
            ].join(" ")}
          >
            {files.length === 0 ? (
              <div className="flex h-full min-h-[13.75rem] flex-col items-center justify-center text-center">
                <div className="text-xl font-semibold">No files scanned yet</div>
                {/* The desktop browses the whole machine, so telling it to
                    mount something is advice for a container the user is not
                    running. */}
                <div className="mt-2 text-sm text-subtle">
                  {isDesktop
                    ? "Browse for a folder or file, then scan."
                    : "Mount media to /media, then scan."}
                </div>
              </div>
            ) : (
              <div
                className="h-full overflow-auto outline-none"
                tabIndex={0}
                aria-label="Scanned files"
                onMouseDown={(event) => event.currentTarget.focus()}
                onKeyDown={(event) => {
                  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "a") {
                    event.preventDefault();
                    setSelectedPaths(files.map((file) => file.path));
                    setSelectedFilePath(files[0]?.path ?? "");
                    setSelectionAnchorPath(files[0]?.path ?? "");
                  } else if (event.key === "Delete" && (selectedPaths.length > 0 || selectedFile)) {
                    event.preventDefault();
                    removeFilesFromList(selectedPaths.length > 0 ? selectedPaths : [selectedFile!.path]);
                  }
                }}
              >
                <table className="file-info-table border-collapse text-left text-sm">
                  <thead className="sticky top-0 bg-panel text-xs uppercase tracking-wide text-subtle">
                    <tr>
                      {(["file", "reader", "codec", "resolution", "audio", "subtitles", "status"] as DashboardSortKey[]).map((key) => (
                        <SortableColumnHeader key={key} active={fileSort.key === key} direction={fileSort.direction} label={{ file: "File", reader: "Reader", codec: "Codec", resolution: "Resolution", audio: "Audio", subtitles: "Subtitles", status: "Status" }[key]} onSort={() => setFileSort((current) => ({ key, direction: current.key === key && current.direction === "asc" ? "desc" : "asc" }))} />
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {displayedFiles.map((file) => {
                      const templateRow = isTemplate(file);
                      const mismatchRow = !templateRow && hasTemplateMismatch(file, templateFile, ignoreCodecMismatches, ignoreResolutionMismatches);
                      const rowSelected = selectedPaths.some(
                        (path) => normalizeCompareValue(path) === normalizeCompareValue(file.path)
                      );

                      return (
                        <tr
                          key={file.path}
                          onClick={(event) => {
                            selectScannedFile(
                              file,
                              event.ctrlKey || event.metaKey,
                              event.shiftKey
                            );
                          }}
                          onContextMenu={(event) => openFileContextMenu(event, file)}
                          className={[
                            "cursor-pointer bg-card hover:bg-selected",
                            rowSelected ? "bg-selected" : "",
                            templateRow ? "text-template" : mismatchRow ? "text-warning" : "text-text"
                          ].join(" ")}
                        >
                          <td className="max-w-[21.25rem] truncate border-b border-border px-3 py-2" title={file.path}><label className="mobile-file-actions mb-2 flex items-center gap-2" onClick={(event) => event.stopPropagation()}><input type="checkbox" aria-label={`Select ${file.fileName}`} checked={rowSelected} onChange={() => toggleSelectedPath(file.path)} />Select file</label><FileName value={file.fileName} /><button type="button" className="mobile-file-actions mt-2 rounded-md border border-border px-3" aria-label={`Actions for ${file.fileName}`} onClick={(event) => { event.stopPropagation(); openFileContextMenu(event, file); }}>File actions</button></td>
                          <td className="border-b border-border px-3 py-2">{file.reader}</td>
                          <td className="border-b border-border px-3 py-2">{file.codec || "Unknown"}</td>
                          <td className="border-b border-border px-3 py-2">{file.resolution || "Unknown"}</td>
                          <td className="max-w-[15.625rem] truncate border-b border-border px-3 py-2" title={file.audioSummary}>{file.audioSummary || "None"}</td>
                          <td className="max-w-[15.625rem] truncate border-b border-border px-3 py-2" title={file.subtitleSummary}>{file.subtitleSummary || "None"}</td>
                          <td className={["border-b border-border px-3 py-2", !templateRow && !mismatchRow ? "text-success" : ""].join(" ")}>
                            {templateRow ? "Template" : mismatchRow ? "Warning" : file.status}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {skipped.length > 0 ? (
            <div className="mt-3 max-h-20 shrink-0 overflow-auto rounded-md border border-warning bg-input p-3 text-xs text-warning">
              {skipped.map((line) => <div key={line}>{line}</div>)}
            </div>
          ) : null}

          {/* Both panels hold their place whether or not a file is selected.
              Showing them only after a scan made the dashboard reflow as files
              came and went, and an empty frame says what will appear here. */}
          <div className="mt-4 grid h-[26vh] min-h-[11.875rem] max-h-[15.625rem] min-w-0 shrink-0 grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)] gap-4">
              <section className="flex min-h-0 min-w-0 flex-col rounded-lg border border-border bg-panel p-4">
                <div className="flex items-center justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                    <h3 className="text-sm font-semibold">Media Info</h3>
                    <label className="flex cursor-pointer items-center gap-2 text-xs text-muted">
                      <input type="checkbox" checked={ignoreResolutionMismatches} onChange={(event) => setIgnoreResolutionMismatches(event.target.checked)} className="accent-accent" />
                      Ignore resolution mismatches
                    </label>
                  </div>
                  {selectedFile ? (
                    <div className="flex items-center gap-2">
                      {isTemplate(selectedFile) ? (
                        <span className="rounded-md bg-template/15 px-2 py-1 text-[0.6875rem] font-semibold uppercase tracking-wide text-template">
                          Template File
                        </span>
                      ) : null}
                      <span className="rounded-md bg-input px-2 py-1 text-[0.6875rem] font-semibold uppercase tracking-wide text-subtle">
                        {selectedFile.reader}
                      </span>
                    </div>
                  ) : null}
                </div>
                <dl className="mt-3 grid min-h-0 flex-1 grid-cols-[6.875rem_1fr] gap-x-3 gap-y-2 overflow-auto text-sm">
                  {mediaInfoRows.map((row) => (
                    <Fragment key={row.label}>
                      <dt className="text-subtle">{row.label}</dt>
                      <dd className={row.className} title={row.title}>{row.value}</dd>
                    </Fragment>
                  ))}
                </dl>
              </section>

              <section className="flex min-h-0 min-w-0 flex-col rounded-lg border border-border bg-panel p-4">
                <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                <h3 className={["text-sm font-semibold", selectedFile && !isTemplate(selectedFile) && normalizeTrackSignature(selectedFile, ignoreCodecMismatches) !== normalizeTrackSignature(templateFile ?? selectedFile, ignoreCodecMismatches) ? "text-warning" : ""].join(" ")}>Track Info</h3>
                  <label className="flex cursor-pointer items-center gap-2 text-xs text-muted">
                    <input type="checkbox" checked={ignoreCodecMismatches} onChange={(event) => setIgnoreCodecMismatches(event.target.checked)} className="accent-accent" />
                    Ignore codec mismatches
                  </label>
                </div>
                <div className="mt-3 min-h-0 flex-1 overflow-auto rounded-md border border-border">
                  <table className="w-full table-fixed border-collapse text-left text-xs">
                    <thead className="sticky top-0 bg-panel text-subtle">
                      <tr>
                        <th className="w-10 border-b border-border px-2 py-2">ID</th>
                        <th className="w-16 border-b border-border px-2 py-2">Type</th>
                        <th className="w-24 border-b border-border px-2 py-2">Codec</th>
                        <th className="w-14 border-b border-border px-2 py-2">Lang</th>
                        <th className="border-b border-border px-2 py-2">Name</th>
                        <th className="w-20 border-b border-border px-2 py-2">Flags</th>
                      </tr>
                    </thead>
                    <tbody>
                      {!selectedFile ? (
                        <tr>
                          <td colSpan={6} className="px-2 py-8 text-center text-subtle">Scan a folder, then select a file.</td>
                        </tr>
                      ) : selectedFile.tracks.length === 0 ? (
                        <tr>
                          <td colSpan={6} className="px-2 py-8 text-center text-subtle">No track data available.</td>
                        </tr>
                      ) : selectedFile.tracks.map((track, index) => (
                        <tr key={`${track.type}-${track.id}-${track.trackNumber}`} className="bg-card">
                          <td className={["truncate border-b border-border px-2 py-2", trackTextClass(index, (item) => String(item.id))].join(" ")}>{track.id}</td>
                          <td className={["truncate border-b border-border px-2 py-2 capitalize", trackTextClass(index, (item) => item.type)].join(" ")}>{track.type}</td>
                          <td className={["truncate border-b border-border px-2 py-2", ignoreCodecMismatches ? "text-text" : trackTextClass(index, (item) => item.codec)].join(" ")} title={track.codec}>{track.codec || "Unknown"}</td>
                          <td className={["truncate border-b border-border px-2 py-2", trackTextClass(index, (item) => item.language)].join(" ")}>{track.language || "und"}</td>
                          {/* A video track's name usually carries the release
                              string, which differs for every file, so it is not
                              compared -- but the template still colours as the
                              template. */}
                          <td className={["max-w-[13.75rem] truncate border-b border-border px-2 py-2", normalizeCompareValue(track.type) === "video" && !isTemplate(selectedFile) ? "text-text" : trackTextClass(index, (item) => item.name)].join(" ")} title={track.name}>{track.name || "-"}</td>
                          <td className={["truncate border-b border-border px-2 py-2", trackTextClass(index, (item) => `${item.default}-${item.forced}`), trackTextClass(index, (item) => `${item.default}-${item.forced}`) === "text-text" ? "text-subtle" : ""].join(" ")}>
                            {[track.default ? "Default" : "", track.forced ? "Forced" : ""].filter(Boolean).join(", ") || "-"}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
          </div>
        </section>
      </div>

      {isBrowseOpen ? (
        <FileBrowser
          initialPath={lastBrowsePath || sources[0] || defaultSourcePath}
          homeRoot={browseHome}
          roots={browseRootOptions}
          onCancel={() => setIsBrowseOpen(false)}
          onSelect={addBrowsePath}
          onSelectMany={addBrowsePaths}
          onPinToQuickAccess={pinBrowsePath}
          onUnpinFromQuickAccess={unpinBrowsePath}
          removableRootPaths={(settings.data?.libraryRoots ?? []).map((root) => root.path)}
        />
      ) : null}
      {contextMenu ? (
        <FileContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          file={files.find((file) => file.path === contextMenu.path) ?? null}
          onSetTemplate={setContextFileAsTemplate}
          onCopyName={(file) => copyContextFileText(file, file.fileName, "File name")}
          onCopyPath={(file) => copyContextFileText(file, file.path, "Full path")}
          onRemove={removeContextFile}
          removeCount={selectedPaths.length}
        />
      ) : null}
    </div>
  );
}

function FileContextMenu({ x, y, file, onSetTemplate, onCopyName, onCopyPath, onRemove, removeCount }: {
  x: number;
  y: number;
  file: MediaFileRow | null;
  onSetTemplate: (file: MediaFileRow) => void;
  onCopyName: (file: MediaFileRow) => void;
  onCopyPath: (file: MediaFileRow) => void;
  onRemove: (file: MediaFileRow) => void;
  removeCount: number;
}) {
  if (!file) return null;

  return (
    <div
      role="menu" aria-label="File actions"
      className="fixed z-[60] w-56 overflow-hidden rounded-lg border border-border-strong bg-card py-1 shadow-[0_1.125rem_3.4375rem_rgba(0,0,0,0.45)]"
      style={{ left: Math.max(8, Math.min(x, window.innerWidth - 240)), top: Math.max(8, Math.min(y, window.innerHeight - 256)) }}
      onClick={(event) => event.stopPropagation()}
    >
      <ContextMenuButton icon={<FileCheck size={15} />} label="Set as Template" onClick={() => onSetTemplate(file)} />
      <ContextMenuButton icon={<Copy size={15} />} label="Copy File Name" onClick={() => onCopyName(file)} />
      <ContextMenuButton icon={<Copy size={15} />} label="Copy Full Path" onClick={() => onCopyPath(file)} />
      <div className="my-1 border-t border-border" />
      <ContextMenuButton
        icon={<Trash2 size={15} />}
        label={removeCount > 1 ? `Remove ${removeCount} Selected Files` : "Remove from List"}
        onClick={() => onRemove(file)}
        warning
      />
    </div>
  );
}

function ContextMenuButton({ icon, label, onClick, warning = false }: { icon: ReactNode; label: string; onClick: () => void; warning?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={["flex w-full items-center gap-3 px-3 py-2 text-left text-sm transition hover:bg-selected", warning ? "text-warning" : "text-muted hover:text-text"].join(" ")}
    >
      {icon}
      <span>{label}</span>
    </button>
  );
}

function getParentPath(path: string) {
  const clean = path.trim().replace(/[\\/]+$/, "");
  if (!clean || clean === "/") return "";

  const slash = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  if (slash < 0) return "";
  if (slash === 0) return clean.startsWith("/") ? "/" : "";
  return clean.slice(0, slash);
}

function folderName(path: string) {
  const parts = path.replace(/[\\/]+$/, "").split(/[\\/]+/);
  return parts[parts.length - 1] ?? path;
}

function sourceDisplayName(path: string) {
  const name = folderName(path.trim());
  return name || path;
}

function normalizeCompareValue(value: string | null | undefined) {
  const clean = (value ?? "").trim();
  return clean.length === 0 ? "none" : clean.toLowerCase();
}

function readSessionValue(key: string) {
  try {
    return window.sessionStorage.getItem(key);
  } catch {
    return null;
  }
}

function parseIgnoredFolders(value: string) {
  return value.split(/[\n,]/).map((item) => item.trim()).filter(Boolean);
}

function audioChannelSummary(file: MediaFileRow) {
  const audioTracks = file.tracks.filter((track) => normalizeCompareValue(track.type) === "audio");
  if (audioTracks.length === 0) return "None";

  return audioTracks.map((track) => {
    const language = track.language.trim() || "und";
    return `${language} (${track.channels == null ? "Unknown" : channelDisplayName(track.channels)})`;
  }).join(", ");
}

function channelDisplayName(channels: number) {
  if (channels === 1) return "1.0";
  if (channels === 2) return "2.0";
  if (channels === 6) return "5.1";
  if (channels === 8) return "7.1";
  return `${channels}.0`;
}

function sortMediaFiles(files: MediaFileRow[], key: DashboardSortKey, direction: SortDirection, templateFile: MediaFileRow | null, ignoreCodecMismatches = false, ignoreResolutionMismatches = false) {
  const multiplier = direction === "asc" ? 1 : -1;
  return files.map((file, index) => ({ file, index })).sort((left, right) => {
    const compared = dashboardSortValue(left.file, key, templateFile, ignoreCodecMismatches, ignoreResolutionMismatches).localeCompare(dashboardSortValue(right.file, key, templateFile, ignoreCodecMismatches, ignoreResolutionMismatches), undefined, { numeric: true, sensitivity: "base" });
    return compared === 0 ? left.index - right.index : compared * multiplier;
  }).map(({ file }) => file);
}

function dashboardSortValue(file: MediaFileRow, key: DashboardSortKey, templateFile: MediaFileRow | null, ignoreCodecMismatches = false, ignoreResolutionMismatches = false) {
  if (key === "file") return file.fileName;
  if (key === "reader") return file.reader;
  if (key === "codec") return file.codec || "Unknown";
  if (key === "resolution") return file.resolution || "Unknown";
  if (key === "audio") return file.audioSummary || "None";
  if (key === "subtitles") return file.subtitleSummary || "None";
  if (templateFile?.path === file.path) return "Template";
  return hasTemplateMismatch(file, templateFile, ignoreCodecMismatches, ignoreResolutionMismatches) ? "Warning" : file.status;
}

function isPathWithinSource(filePath: string, sourcePath: string) {
  const file = normalizePathForSourceComparison(filePath);
  const source = normalizePathForSourceComparison(sourcePath);
  if (!file || !source) return false;
  if (file === source) return true;
  if (source === "/") return file.startsWith("/");
  return file.startsWith(`${source}/`);
}

function normalizePathForSourceComparison(value: string) {
  const normalized = value.trim().replace(/\\/g, "/").replace(/\/+/g, "/");
  if (!normalized) return "";
  if (normalized.length > 1) return normalized.replace(/\/+$/, "").toLowerCase();
  return normalized.toLowerCase();
}

function hasTemplateMismatch(file: MediaFileRow, templateFile: MediaFileRow | null, ignoreCodecMismatches = false, ignoreResolutionMismatches = false) {
  return getTemplateMismatchMessages(file, templateFile, ignoreCodecMismatches, ignoreResolutionMismatches).length > 0;
}

type TemplateDifference = { label: string; value: string; templateValue: string };

function getTemplateMismatchMessages(file: MediaFileRow, templateFile: MediaFileRow | null, ignoreCodecMismatches = false, ignoreResolutionMismatches = false) {
  if (!templateFile || file.path === templateFile.path) return [];

  const messages: TemplateDifference[] = [];
  if (!ignoreCodecMismatches) addValueMismatch(messages, "Codec", file.codec, templateFile.codec);
  if (!ignoreResolutionMismatches) addValueMismatch(messages, "Resolution", file.resolution, templateFile.resolution);
  addValueMismatch(messages, "Bit depth", file.bitDepth, templateFile.bitDepth);
  addValueMismatch(messages, "Audio summary", file.audioSummary, templateFile.audioSummary);
  addValueMismatch(messages, "Subtitle summary", file.subtitleSummary, templateFile.subtitleSummary);

  const trackCount = Math.max(file.tracks.length, templateFile.tracks.length);
  for (let index = 0; index < trackCount; index += 1) {
    const track = file.tracks[index];
    const templateTrack = templateFile.tracks[index];

    if (!track && templateTrack) {
      messages.push({ label: `Missing track · ID ${templateTrack.id}`, value: "Missing", templateValue: formatCompareValue(templateTrack.type) });
      continue;
    }
    if (track && !templateTrack) {
      messages.push({ label: `Extra track · ID ${track.id}`, value: formatCompareValue(track.type), templateValue: "No corresponding track" });
      continue;
    }
    if (!track || !templateTrack) continue;

    const label = `${track.type.charAt(0).toUpperCase() + track.type.slice(1)} track · ID ${track.id}`;
    addValueMismatch(messages, `Track position ${index + 1} mkvmerge ID`, String(track.id), String(templateTrack.id));
    addValueMismatch(messages, `${label} type`, track.type, templateTrack.type);
    if (!ignoreCodecMismatches) addValueMismatch(messages, `${label} codec`, track.codec, templateTrack.codec);
    addValueMismatch(messages, `${label} language`, track.language, templateTrack.language);
    const isVideo = normalizeCompareValue(track.type) === "video" || normalizeCompareValue(templateTrack.type) === "video";
    if (!isVideo) addValueMismatch(messages, `${label} name`, track.name, templateTrack.name);
    addValueMismatch(messages, `${label} · Default track`, track.default ? "Yes" : "No", templateTrack.default ? "Yes" : "No");
    addValueMismatch(messages, `${label} · Forced track`, track.forced ? "Yes" : "No", templateTrack.forced ? "Yes" : "No");
  }

  return messages;
}

function addValueMismatch(messages: TemplateDifference[], label: string, value: string, templateValue: string) {
  if (normalizeCompareValue(value) === normalizeCompareValue(templateValue)) return;
  messages.push({ label, value: formatCompareValue(value), templateValue: formatCompareValue(templateValue) });
}

function formatCompareValue(value: string | null | undefined) {
  const clean = (value ?? "").trim();
  return clean || "None";
}

function normalizeTrackSignature(file: MediaFileRow, ignoreCodecMismatches = false) {
  return file.tracks
    .map((track) => {
      const isVideo = normalizeCompareValue(track.type) === "video";
      return [
        String(track.id),
        track.type,
        ignoreCodecMismatches ? "" : track.codec,
        track.language,
        isVideo ? "" : track.name,
        track.default ? "default" : "",
        track.forced ? "forced" : ""
      ].map(normalizeCompareValue).join("|");
    })
    .join(";");
}
