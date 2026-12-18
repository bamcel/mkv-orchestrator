import { useQuery } from "@tanstack/react-query";
import { createContext, ReactNode, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import { CurrentScanResponse, getCurrentScanFiles, MediaFileRow, setFileSelection } from "../api";
import { mediaPathKey as pathKey, mediaPathWithinSource as isPathWithinSource } from "../lib/mediaPaths";

type MediaLibraryContextValue = {
  files: MediaFileRow[];
  removeFilesFromView: (paths: string[]) => void;
  setFiles: (files: MediaFileRow[]) => void;
  /** Replace the visible operation scope without replacing the backend scan. */
  setWorkingView: (files: MediaFileRow[], selectedPaths: string[], templatePath: string) => void;
  isWorkingView: boolean;
  /**
   * Paths the user has selected to operate on.
   *
   * Rust owns this: it is pushed to the backend on every change and hydrated
   * from `getCurrentScanFiles`, so it is the same on the desktop and in the
   * browser and cannot disagree with the working set an operation runs against.
   * The local copy is a cache that keeps the UI responsive.
   */
  selectedPaths: string[];
  selectionError: string | null;
  setSelectedPaths: (paths: string[]) => void;
  toggleSelectedPath: (path: string) => void;
  /** Adopt the selection the backend reports, without echoing it back. */
  hydrateSelection: (paths: string[]) => void;
  /**
   * Adopt the backend's working set when it is newer than what is held.
   *
   * Rust owns the working set and updates it as operations land, so pages read
   * it rather than guessing. They used to adopt it only while holding nothing,
   * which meant the very first scan won and every later change -- a rename, a
   * property edit -- was invisible until the app was restarted.
   */
  syncFromBackend: (scan: CurrentScanResponse, sourcePaths?: string[]) => void;
  templateFilePath: string;
  setTemplateFilePath: (path: string) => void;
  /** Clear scan-derived UI state without removing settings or source folders. */
  clearLibraryCache: () => void;
  updateFilesAfterRename: (renames: Array<{ oldPath: string; newPath: string; newFileName: string; status?: string }>) => void;
};

const MediaLibraryContext = createContext<MediaLibraryContextValue | null>(null);
const storageKey = "mkvo.web.scannedFiles";
const templateStorageKey = "mkvo.web.templateFilePath";
const removedPathsStorageKey = "mkvo.web.removedPaths";
// Selection outlives the tab: it is a deliberate user action, and losing it
// after a restart means re-picking files across a large library.
const selectionStorageKey = "mkvo.web.selectedPaths";

function readStoredList<T>(storage: "localStorage" | "sessionStorage", key: string): T[] {
  try {
    const value: unknown = JSON.parse(window[storage].getItem(key) ?? "null");
    return Array.isArray(value) ? value : [];
  } catch {
    return [];
  }
}

function write(storage: "localStorage" | "sessionStorage", key: string, value: unknown): void {
  try {
    window[storage].setItem(key, JSON.stringify(value));
  } catch {
    // Storage is a convenience cache; every workflow still works without it.
  }
}

export function MediaLibraryProvider({ children }: { children: ReactNode }) {
  const [files, setFilesState] = useState<MediaFileRow[]>(() =>
    readStoredList<MediaFileRow>("sessionStorage", storageKey)
  );
  const [selectedPaths, setSelectedPathsState] = useState<string[]>(() =>
    readStoredList<string>("localStorage", selectionStorageKey)
  );
  const selectedPathsRef = useRef(selectedPaths);
  const replaceSelection = useCallback((paths: string[]) => {
    selectedPathsRef.current = paths;
    setSelectedPathsState(paths);
  }, []);
  // What the adopted set was stamped with, so a repeat of the same answer does
  // not keep replacing local state on every refetch.
  // This is synchronization bookkeeping, not render state. Keeping it in a
  // ref also lets syncFromBackend remain stable: Dashboard depends on that
  // callback, and recreating it whenever files changed caused the cached empty
  // scan response to overwrite a newly completed scan after Clear UI Cache.
  const removedPaths = useRef(new Set(readStoredList<string>("sessionStorage", removedPathsStorageKey)));
  const adoptedUpdatedUtc = useRef<string | null>(null);
  const [selectionError, setSelectionError] = useState<string | null>(null);
  const selectionPush = useRef<Promise<void>>(Promise.resolve());
  const selectionRevision = useRef(0);
  const selectionPending = useRef(false);
  const workingViewPaths = useRef<Set<string> | null>(null);
  const [isWorkingView, setIsWorkingView] = useState(false);
  const [templateFilePath, setTemplateFilePath] = useState(() => {
    try {
      return sessionStorage.getItem(templateStorageKey) ?? "";
    } catch {
      return "";
    }
  });

  useEffect(() => write("sessionStorage", storageKey, files), [files]);
  useEffect(() => write("localStorage", selectionStorageKey, selectedPaths), [selectedPaths]);

  useEffect(() => {
    try {
      sessionStorage.setItem(templateStorageKey, templateFilePath);
    } catch {
      // Session storage is a convenience cache; scans still work without it.
    }
  }, [templateFilePath]);

  const pushSelection = useCallback((paths: string[]): void => {
    const revision = ++selectionRevision.current;
    selectionPending.current = true;
    replaceSelection(paths);
    selectionPush.current = selectionPush.current
      .catch(() => undefined)
      .then(async () => {
        if (revision !== selectionRevision.current) return;
        try {
          const response = await setFileSelection(paths);
          if (revision !== selectionRevision.current) return;
          replaceSelection(response.selectedPaths);
          setSelectionError(null);
        } catch (error) {
          if (revision !== selectionRevision.current) return;
          const message = error instanceof Error ? error.message : "The selection could not be saved.";
          setSelectionError(message);
          try {
            const authoritative = await getCurrentScanFiles();
            if (revision === selectionRevision.current) replaceSelection(authoritative.selectedPaths);
          } catch {
            // Keep the visible error; the next successful refresh reconciles it.
          }
        } finally {
          if (revision === selectionRevision.current) selectionPending.current = false;
        }
      });
  }, [replaceSelection]);

  const syncFromBackend = useCallback((scan: CurrentScanResponse, sourcePaths?: string[]) => {
    if (scan.updatedUtc && adoptedUpdatedUtc.current && scan.updatedUtc <= adoptedUpdatedUtc.current) {
      return;
    }

    adoptedUpdatedUtc.current = scan.updatedUtc ?? null;
    const viewPaths = workingViewPaths.current;
    const scopedFiles = sourcePaths?.length
      ? scan.files.filter((file) => sourcePaths.some((source) => isPathWithinSource(file.path, source)))
      : scan.files;
    const visibleFiles = scopedFiles.filter((file) => !removedPaths.current.has(pathKey(file.path)));
    const nextFiles = viewPaths
      ? visibleFiles.filter((file) => viewPaths.has(pathKey(file.path)))
      : visibleFiles;
    setFilesState(nextFiles);
    if (!selectionPending.current) {
      if (viewPaths || sourcePaths?.length || removedPaths.current.size) {
        const available = new Set(nextFiles.map((file) => pathKey(file.path)));
        replaceSelection(scan.selectedPaths.filter((path) => available.has(pathKey(path))));
      } else {
        replaceSelection(scan.selectedPaths);
      }
    }
    setTemplateFilePath((current) => {
      if (nextFiles.length === 0) return "";
      return current && nextFiles.some((file) => pathKey(file.path) === pathKey(current)) ? current : nextFiles[0].path;
    });
  }, [replaceSelection]);

  const clearLibraryCache = useCallback(() => {
    removedPaths.current.clear();
    workingViewPaths.current = null;
    setIsWorkingView(false);
    adoptedUpdatedUtc.current = null;
    setFilesState([]);
    selectionRevision.current++;
    selectionPending.current = false;
    replaceSelection([]);
    setTemplateFilePath("");
    setSelectionError(null);
    try {
      sessionStorage.removeItem(removedPathsStorageKey);
      sessionStorage.removeItem(storageKey);
      sessionStorage.removeItem(templateStorageKey);
      localStorage.removeItem(selectionStorageKey);
    } catch {
      // State is already cleared; storage is only a persistence cache.
    }
  }, [replaceSelection]);

  const value = useMemo<MediaLibraryContextValue>(() => ({
    files,
    removeFilesFromView: (paths) => {
      for (const path of paths) removedPaths.current.add(pathKey(path));
      write("sessionStorage", removedPathsStorageKey, [...removedPaths.current]);
      setFilesState((current) => current.filter((file) => !removedPaths.current.has(pathKey(file.path))));
    },
    setFiles: (nextFiles) => {
      // A direct replacement is a new Dashboard scan or an explicit clear and
      // therefore ends a scoped Library handoff.
      workingViewPaths.current = null;
      setIsWorkingView(false);
      for (const file of nextFiles) removedPaths.current.delete(pathKey(file.path));
      write("sessionStorage", removedPathsStorageKey, [...removedPaths.current]);
      setFilesState(nextFiles);
      setTemplateFilePath((current) => {
        if (nextFiles.length === 0) return "";
        if (current && nextFiles.some((file) => file.path === current)) return current;
        return nextFiles[0].path;
      });
      // A job that remuxes, converts, or renames changes which paths exist.
      // Selections pointing at paths that are gone would silently be sent to
      // the next operation, so the selection is reconciled against the new
      // list rather than left stale. An empty list is a cleared working set,
      // not a reason to forget a selection that will be restored with it.
      if (nextFiles.length > 0) {
        const available = new Set(nextFiles.map((file) => pathKey(file.path)));
        replaceSelection(selectedPathsRef.current.filter((path) => available.has(pathKey(path))));
      }
    },
    setWorkingView: (nextFiles, nextSelectedPaths, nextTemplatePath) => {
      workingViewPaths.current = new Set(nextFiles.map((file) => pathKey(file.path)));
      setIsWorkingView(true);
      setFilesState(nextFiles);
      setTemplateFilePath(nextTemplatePath || nextFiles[0]?.path || "");
      pushSelection(nextSelectedPaths);
    },
    isWorkingView,
    selectedPaths,
    selectionError,
    setSelectedPaths: pushSelection,
    toggleSelectedPath: (path) => {
      const current = selectedPathsRef.current;
      const key = pathKey(path);
      const next = current.some((selected) => pathKey(selected) === key)
        ? current.filter((selected) => pathKey(selected) !== key)
        : [...current, path];
      pushSelection(next);
    },
    hydrateSelection: replaceSelection,
    syncFromBackend,
    templateFilePath,
    setTemplateFilePath,
    clearLibraryCache,
    updateFilesAfterRename: (renames) => {
      const byOldPath = new Map(renames.map((rename) => [pathKey(rename.oldPath), rename]));
      if (workingViewPaths.current) {
        workingViewPaths.current = new Set([...workingViewPaths.current].map((path) => {
          const rename = byOldPath.get(path);
          return rename ? pathKey(rename.newPath) : path;
        }));
      }
      setFilesState((current) => current.map((file) => {
        const rename = byOldPath.get(pathKey(file.path));
        if (!rename) return file;

        return {
          ...file,
          path: rename.newPath,
          fileName: rename.newFileName,
          status: rename.status ?? "Renamed"
        };
      }));
      // A renamed file is still the file the user picked, so the selection
      // follows it to its new path instead of being dropped.
      replaceSelection(selectedPathsRef.current.map((path) => byOldPath.get(pathKey(path))?.newPath ?? path));
      setTemplateFilePath((current) => {
        const rename = byOldPath.get(pathKey(current));
        return rename ? rename.newPath : current;
      });
    }
  }), [files, selectedPaths, selectionError, templateFilePath, isWorkingView, pushSelection, replaceSelection, syncFromBackend, clearLibraryCache]);

  return (
    <MediaLibraryContext.Provider value={value}>
      {children}
    </MediaLibraryContext.Provider>
  );
}

export function useMediaLibrary() {
  const context = useContext(MediaLibraryContext);
  if (!context) {
    throw new Error("useMediaLibrary must be used inside MediaLibraryProvider");
  }

  return context;
}

export function MediaLibrarySynchronizer() {
  const { syncFromBackend } = useMediaLibrary();
  const currentScan = useQuery({ queryKey: ["current-scan-files"], queryFn: getCurrentScanFiles });
  useEffect(() => { if (currentScan.data) syncFromBackend(currentScan.data); }, [currentScan.data, syncFromBackend]);
  return null;
}
