import { screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { ApiError } from "../backend/error";
import { renderWithBackend } from "../test/render";
import { useOperationJob } from "./OperationJobContext";

const storageKey = "mkvo.web.activeOperationJob";

function JobControls() {
  const { isRunning, statusText } = useOperationJob();
  return <><button disabled={isRunning}>Apply</button><span role="status">{statusText}</span></>;
}

afterEach(() => sessionStorage.removeItem(storageKey));

it("releases apply controls when the saved job no longer exists", async () => {
  sessionStorage.setItem(storageKey, JSON.stringify({ id: "deleted-job", label: "MKV Operations" }));
  const getOperationJob = vi.fn().mockRejectedValue(new ApiError("Job not found", { code: "not_found" }));

  renderWithBackend(<JobControls />, { getOperationJob });

  await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("job no longer available"));
  expect(screen.getByRole("button", { name: "Apply" })).toBeEnabled();
  expect(getOperationJob).toHaveBeenCalledExactlyOnceWith("deleted-job");
});
