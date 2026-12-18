import { createContext, type ReactNode, useContext, useEffect, useRef, useMemo, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { getOperationJob, type OperationJobResponse } from "../api";
import { ApiError } from "../backend/error";

const storageKey = "mkvo.web.activeOperationJob";
const terminalStatuses = new Set(["Completed", "Failed", "Skipped", "Canceled"]);

type ActiveOperation = { id: string; label: string };

type OperationJobContextValue = {
  activeOperation: ActiveOperation | null;
  job: OperationJobResponse | undefined;
  isRunning: boolean;
  statusText: string | null;
  trackJob: (id: string, label: string) => void;
  clearJob: () => void;
};

const OperationJobContext = createContext<OperationJobContextValue | null>(null);

function readActiveOperation(): ActiveOperation | null {
  try {
    const stored = JSON.parse(sessionStorage.getItem(storageKey) ?? "null");
    return typeof stored?.id === "string" && stored.id.trim() && typeof stored.label === "string" ? stored : null;
  } catch {
    return null;
  }
}

function isUnavailableJob(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 404 || error.code === "not_found" || error.code === "invalid_request");
}

export function OperationJobProvider({ children }: { children: ReactNode }) {
  const [activeOperation, setActiveOperation] = useState<ActiveOperation | null>(readActiveOperation);
  const jobQuery = useQuery({
    queryKey: ["operation-job", activeOperation?.id],
    queryFn: () => getOperationJob(activeOperation!.id),
    enabled: activeOperation !== null,
    retry: (count, error) => count < 1 && !isUnavailableJob(error),
    refetchInterval: (query) => {
      const job = query.state.data;
      return isUnavailableJob(query.state.error) || (job && terminalStatuses.has(job.status)) ? false : 1000;
    }
  });
  const queryClient = useQueryClient();
  const refreshedJob = useRef<string | null>(null);
  const job = jobQuery.data;
  useEffect(() => {
    if (!job || !terminalStatuses.has(job.status) || refreshedJob.current === job.id) return;
    refreshedJob.current = job.id;
    void queryClient.invalidateQueries({ queryKey: ["current-scan-files"] });
    void queryClient.invalidateQueries({ queryKey: ["propedit-template"] });
    void queryClient.invalidateQueries({ queryKey: ["attachment-font-usage"] });
  }, [job, queryClient]);
  const unavailable = isUnavailableJob(jobQuery.error);
  const isRunning = Boolean(activeOperation && !unavailable && (!job || !terminalStatuses.has(job.status)));
  const statusText = useMemo(() => {
    if (!activeOperation) return null;
    if (unavailable) return `${activeOperation.label}: job no longer available`;
    if (jobQuery.error && (!job || !terminalStatuses.has(job.status))) return `${activeOperation.label}: retrying job status`;
    if (!job) return `${activeOperation.label}: checking job`;
    const finished = job.completed + job.failed + job.skipped;
    if (!terminalStatuses.has(job.status)) {
      const file = job.currentFile ? ` · ${job.currentFile} ${job.currentFilePercent}%` : "";
      return `${activeOperation.label}: ${finished}/${job.total}${file}`;
    }
    if (job.status === "Completed") return `${activeOperation.label}: completed ${finished}/${job.total}`;
    if (job.status === "Failed") return `${activeOperation.label}: ${job.error || "failed"}`;
    return `${activeOperation.label}: ${job.status.toLowerCase()}`;
  }, [activeOperation, job, jobQuery.error, unavailable]);

  const value = useMemo<OperationJobContextValue>(() => ({
    activeOperation,
    job,
    isRunning,
    statusText,
    trackJob: (id, label) => {
      const next = { id, label };
      setActiveOperation(next);
      try { sessionStorage.setItem(storageKey, JSON.stringify(next)); } catch { /* state still tracks it */ }
    },
    clearJob: () => {
      setActiveOperation(null);
      try { sessionStorage.removeItem(storageKey); } catch { /* state is already clear */ }
    }
  }), [activeOperation, job, isRunning, statusText]);

  return <OperationJobContext.Provider value={value}>{children}</OperationJobContext.Provider>;
}

export function useOperationJob() {
  const value = useContext(OperationJobContext);
  if (!value) throw new Error("useOperationJob must be used inside OperationJobProvider");
  return value;
}
