import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { buildRemovedTrackDetails, MuxRemuxPage } from "./MuxRemuxPage";
import { MediaLibraryProvider } from "../state/MediaLibraryContext";
import { renderWithBackend } from "../test/render";
import type { MediaFileRow, MuxPreviewRequest, WebSettings } from "../generated/contracts";

function mediaFile(name: string): MediaFileRow {
  return {
    path: `/media/Show/${name}`,
    fileName: name,
    extension: ".mkv",
    status: "Scanned",
    reader: "mkvmerge",
    codec: "HEVC/H.265",
    resolution: "1920x1080",
    bitDepth: "10",
    hdr: "None",
    videoSummary: "HEVC/H.265",
    audioSummary: "eng x1",
    subtitleSummary: "eng x1",
    attachmentSummary: "None",
    tracks: [],
    attachments: []
  };
}

beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
});
describe("MKV Operations file selection", () => {
  it("keeps hidden track removal and subtitle actions out of the current workflow", async () => {
    const user = userEvent.setup();
    const file = mediaFile("Episode 01.mkv");
    const scan = { files: [file], selectedPaths: [file.path], summary: { total: 1, mkv: 1, mp4: 0, failed: 0, cached: 0 } };
    const buildMuxPreview = vi.fn((_request: MuxPreviewRequest) => Promise.resolve({
      actions: [], noChangeFiles: [], summary: "ready", status: "ready", planId: null, planFingerprint: null, idempotencyKey: null
    }));
    const view = renderWithBackend(<MediaLibraryProvider><MuxRemuxPage workflow="remove" /></MediaLibraryProvider>, {
      getCurrentScanFiles: async () => scan,
      getWebSettings: async () => ({} as WebSettings),
      setFileSelection: async (selectedPaths) => ({ ...scan, selectedPaths }),
      buildMuxPreview
    });
    await screen.findByText(file.fileName);
    await user.click(screen.getByRole("checkbox", { name: "Remove unwanted track IDs" }));
    view.rerender(<MediaLibraryProvider><MuxRemuxPage workflow="subtitles" /></MediaLibraryProvider>);
    await user.click(screen.getByRole("checkbox", { name: "Mux matching external subtitles" }));
    await user.click(screen.getByRole("tab", { name: "Subtitle Extract" }));
    await user.click(screen.getByRole("checkbox", { name: /^Extract subtitles$/ }));
    await user.click(screen.getByRole("button", { name: "Preview Summary" }));
    await waitFor(() => expect(buildMuxPreview).toHaveBeenCalledTimes(1));
    expect(buildMuxPreview.mock.calls[0][0]).toMatchObject({
      removeUnwantedTrackIds: false,
      muxMatchingExternalSubtitles: false,
      extractSubtitles: true
    });
    await user.click(screen.getByRole("button", { name: "Close" }));
    await user.click(screen.getByRole("tab", { name: "Subtitle Mux" }));
    await user.click(screen.getByRole("button", { name: "Preview Summary" }));
    await waitFor(() => expect(buildMuxPreview).toHaveBeenCalledTimes(2));
    expect(buildMuxPreview.mock.calls[1][0]).toMatchObject({
      removeUnwantedTrackIds: false,
      muxMatchingExternalSubtitles: true,
      extractSubtitles: false
    });
  });

  it("shows subtitle font references alongside the original attachment description", async () => {
    const file = mediaFile("Episode 01.mkv");
    file.attachments = [{ id: 1, fileName: "Arial_1.ttf", contentType: "font/ttf", sizeBytes: 1234, description: "Embedded font" }];
    const getAttachmentFontUsage = vi.fn().mockResolvedValue({ "1": "Font family referenced by subtitles: #3 eng — Dialogue; #5 eng — Signs & Songs" });
    renderWithBackend(<MediaLibraryProvider><MuxRemuxPage workflow="subtitles" /></MediaLibraryProvider>, {
      getCurrentScanFiles: async () => ({ files: [file], selectedPaths: [file.path], summary: { total: 1, mkv: 1, mp4: 0, failed: 0, cached: 0 } }),
      getWebSettings: async () => ({} as WebSettings),
      getAttachmentFontUsage
    });
    await screen.findByText("Episode 01.mkv");
    expect(getAttachmentFontUsage).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "File Details: Attachments" }));
    expect(await screen.findByText(/Embedded font · Font family referenced by subtitles: #3 eng/)).toBeInTheDocument();
    expect(getAttachmentFontUsage).toHaveBeenCalledWith(file.path);
  });

  it("replaces originals by default and allows preserving them", async () => {
    const user = userEvent.setup();
    const file = mediaFile("Episode 01.mkv");
    const buildMuxPreview = vi.fn((_request: MuxPreviewRequest) => Promise.resolve({
      actions: [], noChangeFiles: [], summary: "Preview ready", status: "Preview ready",
      planId: null, planFingerprint: null, idempotencyKey: null
    }));
    renderWithBackend(
      <MediaLibraryProvider><MuxRemuxPage workflow="remove" /></MediaLibraryProvider>,
      {
        getCurrentScanFiles: () => Promise.resolve({
          updatedUtc: "2026-09-15T20:00:00Z", files: [file], selectedPaths: [file.path],
          summary: { total: 1, mkv: 1, mp4: 0, failed: 0, cached: 0 }
        }),
        getWebSettings: () => Promise.resolve({ mkvMergeDefaultAudioLanguages: "eng", mkvMergeDefaultSubtitleLanguages: "eng" } as WebSettings),
        buildMuxPreview
      }
    );

    await screen.findByText("Episode 01.mkv");
    expect(screen.getByRole("radio", { name: "Replace the original" })).toBeChecked();
    expect(screen.queryByLabelText("Output suffix")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Preview Summary" }));
    await waitFor(() => expect(buildMuxPreview).toHaveBeenCalled());
    expect(buildMuxPreview.mock.calls[0][0]).toMatchObject({
      preserveOriginal: false,
      remuxOutputSuffix: ".remuxed"
    });

    await user.click(screen.getByRole("radio", { name: "Create new file and preserve original" }));
    expect(screen.getByLabelText("Output suffix")).toHaveValue(".remuxed");
    await user.click(screen.getByRole("button", { name: "Preview Summary" }));
    await waitFor(() => expect(buildMuxPreview).toHaveBeenCalledTimes(2));
    expect(buildMuxPreview.mock.calls[1][0].preserveOriginal).toBe(true);
  });

  it("removes manual subtitle browsing and does not skip existing subtitles by default", async () => {
    const user = userEvent.setup();
    const file = mediaFile("Episode 01.mkv");
    const buildMuxPreview = vi.fn((_request: MuxPreviewRequest) => Promise.resolve({
      actions: [],
      noChangeFiles: [],
      summary: "Preview ready",
      status: "Preview ready",
      planId: null,
      planFingerprint: null,
      idempotencyKey: null
    }));
    renderWithBackend(
      <MediaLibraryProvider><MuxRemuxPage workflow="subtitles" /></MediaLibraryProvider>,
      {
        getCurrentScanFiles: () => Promise.resolve({
          updatedUtc: "2026-09-07T20:00:00Z",
          files: [file],
          selectedPaths: [file.path],
          summary: { total: 1, mkv: 1, mp4: 0, failed: 0, cached: 0 }
        }),
        getWebSettings: () => Promise.resolve({ mkvMergeDefaultAudioLanguages: "eng", mkvMergeDefaultSubtitleLanguages: "eng", libraryRoots: [] } as unknown as WebSettings),
        buildMuxPreview
      }
    );

    await screen.findByText("Episode 01.mkv");
    expect(screen.queryByRole("tab", { name: "Batch Subtitles" })).not.toBeInTheDocument();
    expect(screen.queryByRole("tab", { name: "Manual" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Browse subtitle files" })).not.toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: "Skip if matching subtitle already exists" })).not.toBeChecked();

    await user.click(screen.getByRole("button", { name: "Preview Summary" }));
    await waitFor(() => expect(buildMuxPreview).toHaveBeenCalled());
    expect(buildMuxPreview.mock.calls[0][0].manualSubtitleSelections).toEqual([]);
    expect(buildMuxPreview.mock.calls[0][0].muxMatchingExternalSubtitles).toBe(false);
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("checkbox", { name: /^Extract subtitles$/ })).not.toBeInTheDocument();
    await user.click(screen.getByRole("tab", { name: "Subtitle Extract" }));
    expect(screen.getByRole("tab", { name: "Subtitle Extract" })).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByRole("checkbox", { name: "Mux matching external subtitles" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("checkbox", { name: /^Extract subtitles$/ }));
    await user.click(screen.getByRole("checkbox", { name: "Extract all subtitles regardless of language" }));
    await user.click(screen.getByRole("button", { name: "Preview Summary" }));
    await waitFor(() => expect(buildMuxPreview).toHaveBeenCalledTimes(2));
    expect(buildMuxPreview.mock.calls[1][0]).toEqual(expect.objectContaining({ extractSubtitles: true, extractSubtitleLanguages: "all" }));
  });

  it("shows MP4 conversion above track removal when MP4 files are present", async () => {
    const mp4 = { ...mediaFile("Movie.mp4"), extension: ".mp4", reader: "ffprobe" };
    renderWithBackend(
      <MediaLibraryProvider><MuxRemuxPage workflow="convert" /></MediaLibraryProvider>,
      {
        getCurrentScanFiles: () => Promise.resolve({
          updatedUtc: "2026-08-28T20:00:00Z",
          files: [mp4],
          selectedPaths: [mp4.path],
          summary: { total: 1, mkv: 0, mp4: 1, failed: 0, cached: 0 }
        }),
        getWebSettings: () => Promise.resolve({ mkvMergeDefaultAudioLanguages: "eng", mkvMergeDefaultSubtitleLanguages: "eng" } as WebSettings),
        setFileSelection: (selectedPaths) => Promise.resolve({
          updatedUtc: "2026-08-28T20:00:00Z",
          files: [mp4],
          selectedPaths,
          summary: { total: 1, mkv: 0, mp4: 1, failed: 0, cached: 0 }
        })
      }
    );

    const conversion = await screen.findByRole("heading", { name: "MP4 Conversion" });
    expect(conversion).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Track Removal" })).not.toBeInTheDocument();
  });

  it("restores a running operation after navigating away and back", async () => {
    const files = [mediaFile("Episode 01.mkv")];
    window.sessionStorage.setItem("mkvo.web.activeOperationJob", JSON.stringify({ id: "mux-job", label: "MKV Operations" }));

    renderWithBackend(
      <MediaLibraryProvider><MuxRemuxPage /></MediaLibraryProvider>,
      {
        getCurrentScanFiles: () => Promise.resolve({
          updatedUtc: "2026-08-25T20:00:00Z",
          files,
          selectedPaths: files.map((file) => file.path),
          summary: { total: 1, mkv: 1, mp4: 0, failed: 0, cached: 0 }
        }),
        getWebSettings: () => Promise.resolve({ mkvMergeDefaultAudioLanguages: "eng", mkvMergeDefaultSubtitleLanguages: "eng" } as WebSettings),
        getOperationJob: () => Promise.resolve({
          id: "mux-job",
          kind: "Remux",
          status: "Running",
          createdUtc: "2026-08-25T20:00:00Z",
          startedUtc: "2026-08-25T20:00:01Z",
          completedUtc: null,
          completed: 10,
          failed: 0,
          skipped: 0,
          total: 283,
          currentFile: "Episode 11.mkv",
          currentFilePercent: 50,
          lines: [],
          muxResult: null,
          propEditResult: null,
          error: ""
        })
      }
    );

    expect(await screen.findByText(/Applying 10\/283.*Episode 11\.mkv 50%/i)).toBeInTheDocument();
  });

  it("selects every current file by default and offers select-all controls on right click", async () => {
    const user = userEvent.setup();
    const files = [mediaFile("Episode 01.mkv"), { ...mediaFile("Episode 02.mkv"), subtitleSummary: "eng x2" }];
    const setFileSelection = vi.fn((selectedPaths: string[]) => Promise.resolve({
      updatedUtc: "2026-08-15T20:00:00Z",
      files,
      selectedPaths,
      summary: { total: 2, mkv: 2, mp4: 0, failed: 0, cached: 0 }
    }));

    renderWithBackend(
      <MediaLibraryProvider><MuxRemuxPage /></MediaLibraryProvider>,
      {
        getCurrentScanFiles: () => Promise.resolve({
          updatedUtc: "2026-08-15T20:00:00Z",
          files,
          // A partial selection from another page must not change MKV
          // Operations' full-batch default.
          selectedPaths: [files[0].path],
          summary: { total: 2, mkv: 2, mp4: 0, failed: 0, cached: 0 }
        }),
        getWebSettings: () => Promise.resolve({
          mkvMergeDefaultAudioLanguages: "eng,jpn",
          mkvMergeDefaultSubtitleLanguages: "eng"
        } as WebSettings),
        setFileSelection
      }
    );

    await screen.findByText("Episode 01.mkv");
    expect(screen.getByRole("button", { name: "Sort by Reader" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sort by Codec" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sort by Resolution" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sort by Status" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Track Removal" })).toBeInTheDocument();
    expect(screen.getByRole("heading", { name: "Track Options" })).toBeInTheDocument();
    const selection = screen.getByLabelText("MKV Operations file selection");
    const checkboxes = within(selection).getAllByRole("checkbox");
    await waitFor(() => checkboxes.forEach((checkbox) => expect(checkbox).toBeChecked()));
    expect(setFileSelection).toHaveBeenCalledWith(files.map((file) => file.path));

    const rows = within(selection).getAllByRole("row").slice(1);
    expect(rows[0]).toHaveTextContent("Template");
    expect(rows[1]).toHaveTextContent("Warning");
    await user.click(rows[0]);
    fireEvent.click(rows[1], { ctrlKey: true });
    fireEvent.keyDown(selection, { key: " " });
    await waitFor(() => checkboxes.forEach((checkbox) => expect(checkbox).not.toBeChecked()));

    fireEvent.keyDown(selection, { key: " " });
    await waitFor(() => checkboxes.forEach((checkbox) => expect(checkbox).toBeChecked()));

    await user.click(rows[0]);
    fireEvent.contextMenu(rows[0], { clientX: 120, clientY: 140 });
    await user.click(screen.getByRole("menuitem", { name: "Deselect highlighted rows" }));
    await waitFor(() => expect(checkboxes[0]).not.toBeChecked());
    expect(checkboxes[1]).toBeChecked();

    fireEvent.contextMenu(rows[0], { clientX: 120, clientY: 140 });
    await user.click(screen.getByRole("menuitem", { name: "Select highlighted rows" }));
    await waitFor(() => expect(checkboxes[0]).toBeChecked());
  });

  it("sorts the visible file rows while preserving path-based selection", async () => {
    const user = userEvent.setup();
    const files = [mediaFile("Episode 10.mkv"), mediaFile("Episode 2.mkv")];
    renderWithBackend(
      <MediaLibraryProvider><MuxRemuxPage /></MediaLibraryProvider>,
      {
        getCurrentScanFiles: () => Promise.resolve({
          updatedUtc: "2026-08-25T20:00:00Z",
          files,
          selectedPaths: files.map((file) => file.path),
          summary: { total: 2, mkv: 2, mp4: 0, failed: 0, cached: 0 }
        }),
        getWebSettings: () => Promise.resolve({ mkvMergeDefaultAudioLanguages: "eng", mkvMergeDefaultSubtitleLanguages: "eng" } as WebSettings),
        setFileSelection: (selectedPaths) => Promise.resolve({ updatedUtc: "2026-08-25T20:00:00Z", files, selectedPaths, summary: { total: 2, mkv: 2, mp4: 0, failed: 0, cached: 0 } })
      }
    );

    const table = await screen.findByLabelText("MKV Operations file selection");
    const rows = () => within(table).getAllByRole("row").slice(1);
    await waitFor(() => expect(rows()[0]).toHaveTextContent("Episode 2.mkv"));
    await user.click(within(table).getByRole("button", { name: "Sort by File" }));
    expect(rows()[0]).toHaveTextContent("Episode 10.mkv");
    within(table).getAllByRole("checkbox").forEach((checkbox) => expect(checkbox).toBeChecked());
  });
});

describe("MKV Operations removed-track preview", () => {
  it("lists exact IDs and metadata removed by explicit and language filters", () => {
    const file = mediaFile("Episode 01.mkv");
    file.tracks = [
      { id: 0, trackNumber: 1, type: "video", codec: "HEVC/H.265", language: "und", name: "Main", channels: null, default: true, forced: false },
      { id: 1, trackNumber: 2, type: "audio", codec: "E-AC-3", language: "eng", name: "English", channels: 6, default: true, forced: false },
      { id: 2, trackNumber: 3, type: "audio", codec: "AAC", language: "spa", name: "Spanish", channels: 2, default: false, forced: false },
      { id: 3, trackNumber: 4, type: "subtitle", codec: "SubRip/SRT", language: "eng", name: "SDH", channels: null, default: false, forced: true }
    ];

    const details = buildRemovedTrackDetails({
      files: [file],
      selectedPaths: [file.path],
      removeUnwantedAudioLanguages: true,
      keepAudioLanguages: "eng",
      removeUnwantedSubtitleLanguages: false,
      keepSubtitleLanguages: "eng",
      removeUnwantedTrackIds: true,
      removeTrackIdsText: "3"
    })[file.path];

    expect(details).toEqual([
      "Removed tracks (2):",
      "• ID 2 · audio · spa · AAC · Spanish",
      "• ID 3 · subtitle · eng · SubRip/SRT · SDH · forced"
    ]);
  });
});


it("builds a fresh plan and applies without a manual preview", async () => {
  const user = userEvent.setup();
  const file = mediaFile("Episode 01.mkv");
  const buildMuxPreview = vi.fn(() => Promise.resolve({
    actions: [{ filePath: file.path, fileName: file.fileName, index: 0, operation: "Remux", toolName: "mkvmerge", description: "Remux", command: "mkvmerge" }],
    noChangeFiles: [], summary: "Ready", status: "Ready", planId: "fresh-plan", planFingerprint: "fresh-fingerprint", idempotencyKey: "fresh-key"
  }));
  const startMuxApply = vi.fn(() => Promise.reject(new Error("Test stops before tracking a job")));
  renderWithBackend(<MediaLibraryProvider><MuxRemuxPage /></MediaLibraryProvider>, {
    getCurrentScanFiles: () => Promise.resolve({ files: [file], selectedPaths: [file.path], templateFilePath: file.path, summary: { total: 1, mkv: 1, mp4: 0, failed: 0, cached: 0 }, updatedUtc: "2026-09-17" }),
    buildMuxPreview, startMuxApply
  });
  const applyButton = screen.getByRole("button", { name: "Apply Changes" });
  await waitFor(() => expect(applyButton).toBeEnabled());
  expect(screen.queryByRole("button", { name: "Preview" })).not.toBeInTheDocument();
  await user.click(applyButton);
  await waitFor(() => expect(startMuxApply).toHaveBeenCalledWith(expect.objectContaining({ planId: "fresh-plan", planFingerprint: "fresh-fingerprint", idempotencyKey: "fresh-key" })));
  expect(buildMuxPreview).toHaveBeenCalledTimes(1);
});
