import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect } from "react";

import { countCompletedRenameRows, RenamePage } from "./RenamePage";
import { MediaLibraryProvider, useMediaLibrary } from "../state/MediaLibraryContext";
import { renderWithBackend } from "../test/render";
import { ApiError } from "../backend/error";
import type { MediaFileRow, RenamePreviewResponse, RenameScopeRow } from "../api";
import type { RenameApplyRequest, RenamePreviewRequest, RenameScopesRequest } from "../backend/client";

function mediaFile(fileName: string): MediaFileRow {
  return {
    path: String.raw`C:\media` + "\\" + fileName,
    fileName,
    extension: ".mkv",
    status: "Scanned",
    reader: "mkvmerge",
    codec: "HEVC/H.265",
    resolution: "1920x1080",
    bitDepth: "",
    hdr: "",
    videoSummary: "",
    audioSummary: "eng x1",
    subtitleSummary: "",
    attachmentSummary: "None",
    tracks: [],
    attachments: []
  };
}

/**
 * Puts a scan into the live library, the way the Dashboard does.
 *
 * Mounting a second tree would not do: the working set is persisted, so a
 * fresh mount restores the previous scan rather than adopting a new one.
 */
function Scan({ fileNames }: { fileNames: string[] }) {
  const { setFiles } = useMediaLibrary();
  // `setFiles` is rebuilt whenever the library changes, so depending on it
  // here would re-run this forever.
  useEffect(() => setFiles(fileNames.map(mediaFile)), [fileNames]);
  return null;
}

function renderRename(fileNames: string[]) {
  return renderWithBackend(
    <MediaLibraryProvider>
      <Scan fileNames={fileNames} />
      <RenamePage />
    </MediaLibraryProvider>,
    {
      getCurrentScanFiles: () =>
        Promise.resolve({
          updatedUtc: null,
          files: [],
          summary: { total: 0, mkv: 0, mp4: 0, failed: 0, cached: 0 },
          selectedPaths: []
        })
    }
  );
}

function rerenderWith(rerender: (ui: React.ReactElement) => void, fileNames: string[]) {
  rerender(
    <MediaLibraryProvider>
      <Scan fileNames={fileNames} />
      <RenamePage />
    </MediaLibraryProvider>
  );
}

async function searchTitleField() {
  return (await screen.findAllByRole("textbox"))[0];
}

const searchResult = (format: "movie" | "series") => ({
  id: format === "movie" ? "movie:12345" : "12345",
  name: "Obsession",
  year: "2026",
  overview: "",
  provider: "tmdb",
  format,
  databaseUrl: "",
  displayName: "Obsession (2026)",
  providerDisplay: "TMDB"
});

describe("rename apply progress", () => {
  it("counts source paths that have left the live scan as completed", () => {
    const first = mediaFile("Episode 01.mkv");
    const second = mediaFile("Episode 02.mkv");
    const rows = [first, second].map((file) => ({
      selected: true,
      sourcePath: file.path,
      currentFileName: file.fileName,
      detected: "",
      episodeName: "",
      newFileName: `Renamed ${file.fileName}`,
      confidence: "High",
      status: "Ready",
      canApply: true
    }));

    expect(countCompletedRenameRows(rows, [second])).toBe(1);
    expect(countCompletedRenameRows(rows, [])).toBe(2);
  });
});

/** Renders the page and runs a search that returns one result of this kind. */
async function searchReturning(format: "movie" | "series") {
  const user = userEvent.setup();
  renderWithBackend(
    <MediaLibraryProvider>
      <Scan fileNames={["Obsession (Bluray) 2026.mkv"]} />
      <RenamePage />
    </MediaLibraryProvider>,
    {
      getCurrentScanFiles: () =>
        Promise.resolve({
          updatedUtc: null,
          files: [],
          summary: { total: 0, mkv: 0, mp4: 0, failed: 0, cached: 0 },
          selectedPaths: []
        }),
      searchRenameMetadata: () => Promise.resolve({ results: [searchResult(format)] }),
      loadRenameScopes: () =>
        Promise.resolve({ scopes: [{ key: "all", label: "All episodes (78)", isSelected: false }] })
    }
  );

  const title = (await screen.findAllByRole("textbox"))[0];
  await user.type(title, "Obsession");
  await user.click(screen.getByRole("button", { name: /^search$/i }));
  return user;
}

describe("rename episode scope", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  /// A film has no seasons to pick between, so offering the list as though a
  /// choice were pending is misleading.
  it("greys the episode list out for a movie", async () => {
    await searchReturning("movie");

    await waitFor(() =>
      expect(screen.getByText(/not applicable to a movie/i)).toBeInTheDocument()
    );
    const scope = screen.getByText(/not applicable to a movie/i).parentElement;
    expect(scope).toHaveAttribute("aria-disabled", "true");
  });

  it("keeps the episode list usable for a series", async () => {
    await searchReturning("series");

    await waitFor(() => expect(screen.getByText("All episodes (78)")).toBeInTheDocument());
    expect(screen.queryByText(/not applicable to a movie/i)).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Custom {series}" })).toHaveValue("Obsession");
  });

  it("treats the backend all scope as exclusive", async () => {
    const user = userEvent.setup();
    renderWithBackend(
      <MediaLibraryProvider>
        <Scan fileNames={["Superstore.S06E01.mkv"]} />
        <RenamePage />
      </MediaLibraryProvider>,
      {
        searchRenameMetadata: () => Promise.resolve({ results: [searchResult("series")] }),
        loadRenameScopes: () => Promise.resolve({ scopes: [
          { key: "all", label: "All episodes (113)", isSelected: true },
          { key: "season:1", label: "Season 1", isSelected: false },
          { key: "season:6", label: "Season 6", isSelected: false }
        ] })
      }
    );

    const title = await searchTitleField();
    await user.clear(title);
    await user.type(title, "Superstore");
    await user.click(screen.getByRole("button", { name: /^search$/i }));

    const all = await screen.findByRole("checkbox", { name: "All episodes (113)" });
    const seasonSix = screen.getByRole("checkbox", { name: "Season 6" });
    expect(all).toBeChecked();

    await user.click(seasonSix);
    expect(all).not.toBeChecked();
    expect(seasonSix).toBeChecked();

    await user.click(all);
    expect(all).toBeChecked();
    expect(seasonSix).not.toBeChecked();
  });
});

function renamePlan(names: string[], id: string, review = false): RenamePreviewResponse {
  return {
    items: names.map((name, index) => ({
      selected: true, sourcePath: mediaFile(name).path, currentFileName: name,
      newFileName: `${id} ${name}`, episodeName: `Episode ${index + 1}`,
      detected: review ? "Database order → S01E01" : "S01E01",
      confidence: review ? "Review" : "High", status: "Ready", canApply: true
    })),
    scopes: [], summary: `${id} preview`, status: "Ready",
    planId: id, planFingerprint: `${id}-fingerprint`, idempotencyKey: `${id}-key`
  };
}

describe("rename preview consistency", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it("ignores scopes from a result that finished loading after the new result", async () => {
    const names = ["Unmatched.mkv"];
    const first = { ...searchResult("series"), id: "first", displayName: "First result" };
    const second = { ...searchResult("series"), id: "second", displayName: "Second result" };
    let finishFirst!: (response: { scopes: RenameScopeRow[] }) => void;
    const firstScopes = new Promise<{ scopes: RenameScopeRow[] }>((resolve) => { finishFirst = resolve; });
    const loadRenameScopes = vi.fn(({ selectedResult }: RenameScopesRequest) => selectedResult.id === first.id
      ? firstScopes
      : Promise.resolve({ scopes: [{ key: "season:2", label: "Second result scope", isSelected: true }] }));
    const buildRenamePreview = vi.fn(async ({ selectedResult }: RenamePreviewRequest) => renamePlan(names, String(selectedResult.id)));
    const user = userEvent.setup();
    renderWithBackend(<MediaLibraryProvider><Scan fileNames={names}/><RenamePage/></MediaLibraryProvider>, {
      searchRenameMetadata: async () => ({ results: [first, second] }), loadRenameScopes, buildRenamePreview
    });

    await user.click(screen.getByRole("button", { name: "Search" }));
    await waitFor(() => expect(loadRenameScopes).toHaveBeenCalledWith(expect.objectContaining({ selectedResult: first })));
    await user.selectOptions(screen.getByRole("combobox", { name: "Series/Movie" }), "1");
    expect(await screen.findByRole("checkbox", { name: "Second result scope" })).toBeChecked();
    expect(await screen.findByText("second Unmatched.mkv")).toBeInTheDocument();
    await act(async () => finishFirst({ scopes: [{ key: "season:1", label: "First result scope", isSelected: true }] }));

    expect(screen.queryByRole("checkbox", { name: "First result scope" })).not.toBeInTheDocument();
    expect(buildRenamePreview).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ selectedResult: second, scopeKeys: ["season:2"] }));
  });

  it("ignores a manual preview that returns after the episode scope changes", async () => {
    const names = ["Unmatched.mkv"];
    sessionStorage.setItem("mkvo.web.renameState", JSON.stringify({
      searchResults: [searchResult("series")], scopeKeys: ["all"], scopeRows: [
        { key: "all", label: "All episodes", isSelected: true },
        { key: "season:2", label: "Season 2", isSelected: false }
      ]
    }));
    let finishOldPreview!: (response: RenamePreviewResponse) => void;
    const oldPreview = new Promise<RenamePreviewResponse>((resolve) => { finishOldPreview = resolve; });
    const buildRenamePreview = vi.fn(({ scopeKeys }: RenamePreviewRequest) => scopeKeys?.includes("all")
      ? oldPreview
      : Promise.resolve(renamePlan(names, "current")));
    const user = userEvent.setup();
    renderWithBackend(<MediaLibraryProvider><Scan fileNames={names}/><RenamePage/></MediaLibraryProvider>, { buildRenamePreview });

    await user.click(await screen.findByRole("button", { name: "Preview Summary" }));
    await waitFor(() => expect(buildRenamePreview).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole("button", { name: "Close" }));
    await user.click(screen.getByRole("checkbox", { name: "Season 2" }));
    await user.click(screen.getByRole("button", { name: "Preview Summary" }));
    const fileSelection = within(screen.getByLabelText("Rename file selection"));
    expect(await fileSelection.findByText("current Unmatched.mkv")).toBeInTheDocument();
    await act(async () => finishOldPreview(renamePlan(names, "stale")));

    expect(fileSelection.getByText("current Unmatched.mkv")).toBeInTheDocument();
    expect(fileSelection.queryByText("stale Unmatched.mkv")).not.toBeInTheDocument();
  });

  it("confirms and applies the displayed fallback plan with its reviewed selection", async () => {
    const names = ["Unknown A.mkv", "Unknown B.mkv"];
    const firstPlan = renamePlan(names, "reviewed", true);
    const buildRenamePreview = vi.fn().mockResolvedValueOnce(firstPlan).mockResolvedValue(renamePlan(names, "unexpected"));
    const applyRenamePreview = vi.fn(async ({ items }: RenameApplyRequest) => ({
      items, summary: "complete", status: "complete"
    }));
    const user = userEvent.setup();
    renderWithBackend(<MediaLibraryProvider><Scan fileNames={names}/><RenamePage/></MediaLibraryProvider>, {
      searchRenameMetadata: async () => ({ results: [searchResult("series")] }),
      loadRenameScopes: async () => ({ scopes: [{ key: "all", label: "All episodes", isSelected: true }] }),
      buildRenamePreview, applyRenamePreview
    });

    await user.click(screen.getByRole("button", { name: "Search" }));
    await screen.findByText("reviewed Unknown B.mkv");
    const fileSelection = within(screen.getByLabelText("Rename file selection"));
    const secondRow = fileSelection.getByText("reviewed Unknown B.mkv").closest("tr")!;
    await user.click(within(secondRow).getByRole("checkbox"));
    await user.click(screen.getByRole("button", { name: "Apply Changes" }));

    expect(screen.getByText("Unknown A.mkv → reviewed Unknown A.mkv (Database order → S01E01)")).toBeInTheDocument();
    expect(applyRenamePreview).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Apply Anyway" }));
    await waitFor(() => expect(applyRenamePreview).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      planId: "reviewed", planFingerprint: "reviewed-fingerprint", idempotencyKey: "reviewed-key",
      items: [firstPlan.items[0], { ...firstPlan.items[1], selected: false }]
    })));
    expect(buildRenamePreview).toHaveBeenCalledTimes(1);
  });

  it("builds a new plan after changing scope and requires a new preview if that plan expires", async () => {
    const names = ["Unknown.mkv"];
    const buildRenamePreview = vi.fn(async ({ scopeKeys }: RenamePreviewRequest) => (
      renamePlan(names, scopeKeys?.includes("season:2") ? "season-two" : "original")
    ));
    const applyRenamePreview = vi.fn(async (_request: RenameApplyRequest) => {
      throw new ApiError("The rename plan expired.", { code: "plan_expired" });
    });
    const user = userEvent.setup();
    renderWithBackend(<MediaLibraryProvider><Scan fileNames={names}/><RenamePage/></MediaLibraryProvider>, {
      searchRenameMetadata: async () => ({ results: [searchResult("series")] }),
      loadRenameScopes: async () => ({ scopes: [
        { key: "all", label: "All episodes", isSelected: true },
        { key: "season:2", label: "Season 2", isSelected: false }
      ] }),
      buildRenamePreview, applyRenamePreview
    });

    await user.click(screen.getByRole("button", { name: "Search" }));
    await screen.findByText("original Unknown.mkv");
    await user.click(screen.getByRole("checkbox", { name: "Season 2" }));
    await user.click(screen.getByRole("button", { name: "Apply Changes" }));

    await waitFor(() => expect(applyRenamePreview).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ planId: "season-two" })));
    expect(buildRenamePreview).toHaveBeenCalledTimes(2);
    expect(buildRenamePreview).toHaveBeenLastCalledWith(expect.objectContaining({ scopeKeys: ["season:2"] }));
    expect(await screen.findByText(/Build a new preview and review the filenames/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Apply Changes" })).toBeDisabled();
    await user.click(screen.getByRole("button", { name: "Preview Summary" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Apply Changes" })).toBeEnabled());
    expect(buildRenamePreview).toHaveBeenCalledTimes(3);
    expect(applyRenamePreview).toHaveBeenCalledTimes(1);
  });
});

describe("rename preview row selection", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it("supports Ctrl and Shift highlights, Space toggling, and highlighted-row context actions", async () => {
    const names = ["Episode 01.mkv", "Episode 02.mkv", "Episode 03.mkv"];
    window.sessionStorage.setItem("mkvo.web.renameState", JSON.stringify({
      previewRows: names.map((name, index) => ({
        selected: true,
        sourcePath: String.raw`C:\media` + "\\" + name,
        currentFileName: name,
        detected: `S01E0${index + 1}`,
        episodeName: `Episode ${index + 1}`,
        newFileName: `Show - S01E0${index + 1}.mkv`,
        confidence: "High",
        status: "Ready",
        canApply: true
      }))
    }));

    const user = userEvent.setup();
    renderRename(names);
    const selection = await screen.findByLabelText("Rename file selection");
    const rows = within(selection).getAllByRole("row").slice(1);
    const checkboxes = within(selection).getAllByRole("checkbox");

    await user.click(rows[0]);
    fireEvent.click(rows[2], { shiftKey: true });
    fireEvent.keyDown(selection, { key: " " });
    checkboxes.forEach((checkbox) => expect(checkbox).not.toBeChecked());

    fireEvent.click(rows[0]);
    fireEvent.click(rows[2], { ctrlKey: true });
    fireEvent.contextMenu(rows[2], { clientX: 140, clientY: 160 });
    await user.click(screen.getByRole("menuitem", { name: "Select highlighted rows" }));
    expect(checkboxes[0]).toBeChecked();
    expect(checkboxes[1]).not.toBeChecked();
    expect(checkboxes[2]).toBeChecked();

    fireEvent.contextMenu(rows[2], { clientX: 140, clientY: 160 });
    await user.click(screen.getByRole("menuitem", { name: "Deselect all" }));
    checkboxes.forEach((checkbox) => expect(checkbox).not.toBeChecked());
  });
});

describe("rename search title", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it("fills itself in from the scanned filenames", async () => {
    renderRename(["Justified.S01E01.1080p.mkv", "Justified.S01E02.1080p.mkv"]);

    await waitFor(async () => expect(await searchTitleField()).toHaveValue("Justified"));
  });

  /// The field is persisted, so the title from the first scan used to stick for
  /// the whole session and a later scan kept searching for the wrong show.
  it("follows a later scan of a different show", async () => {
    const { rerender } = renderRename(["Justified.S01E01.mkv"]);
    await waitFor(async () => expect(await searchTitleField()).toHaveValue("Justified"));

    rerenderWith(rerender, ["Cowboy.Bebop.S01E01.mkv", "Cowboy.Bebop.S01E02.mkv"]);

    await waitFor(async () => expect(await searchTitleField()).toHaveValue("Cowboy Bebop"));
  });

  /// Scanning a second film while the first film's title sat in the box meant
  /// searching for the wrong one, so a scan replaces whatever is there.
  it("replaces a typed title when a new scan arrives", async () => {
    const user = userEvent.setup();
    const { rerender } = renderRename(["Justified.S01E01.mkv"]);
    const field = await searchTitleField();
    await waitFor(() => expect(field).toHaveValue("Justified"));

    await user.clear(field);
    await user.type(field, "My Own Search");

    rerenderWith(rerender, ["Cowboy.Bebop.S01E01.mkv"]);

    // Give the effect a chance to fire before concluding it did not.
    await waitFor(async () => expect(await searchTitleField()).toHaveValue("Cowboy Bebop"));
  });
});

describe("batch movie matching", () => {
  beforeEach(() => {
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  it("shows Series / Movie by default and searches every selected file independently", async () => {
    const movieFiles = [mediaFile("Arrival.2016.mkv"), mediaFile("Heat.1995.mkv")];
    const searchRenameMetadata = vi.fn(async ({ query }: { query: string }) => ({
      results: [{ ...searchResult("movie"), name: query, displayName: `${query} (2026)` }]
    }));
    const user = userEvent.setup();

    renderWithBackend(
      <MediaLibraryProvider>
        <Scan fileNames={movieFiles.map((file) => file.fileName)} />
        <RenamePage />
      </MediaLibraryProvider>,
      {
        getCurrentScanFiles: () => Promise.resolve({
          updatedUtc: "2026-08-16T12:00:00Z",
          files: movieFiles,
          summary: { total: 2, mkv: 2, mp4: 0, failed: 0, cached: 0 },
          selectedPaths: movieFiles.map((file) => file.path)
        }),
        searchRenameMetadata
      }
    );

    expect(await screen.findByRole("button", { name: "Series / Movie" })).toHaveClass("text-text");
    await user.click(screen.getByRole("button", { name: "Batch Movies" }));
    const matchButton = await screen.findByRole("button", { name: /Match \d+ Movie File/ });
    await waitFor(() => expect(matchButton).toHaveTextContent("Match 2 Movie File(s)"));
    await user.click(matchButton);

    await waitFor(() => expect(searchRenameMetadata).toHaveBeenCalledTimes(2));
    expect(searchRenameMetadata.mock.calls.map(([request]) => request.query)).toEqual(["Arrival", "Heat"]);
    expect(await screen.findByText("Arrival (2026)")).toBeInTheDocument();
    expect(screen.getByText("Heat (2026)")).toBeInTheDocument();
  });
});
