import { useEffect } from "react";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";

import { ReorderTracksPage } from "./ReorderTracksPage";
import { MediaLibraryProvider, useMediaLibrary } from "../state/MediaLibraryContext";
import { OperationJobProvider } from "../state/OperationJobContext";
import { renderWithBackend } from "../test/render";
import type { MediaFileRow, MuxPreviewRequest } from "../api";

const tracks = [
  { id: 0, trackNumber: 1, type: "video", codec: "HEVC", language: "und", name: "", channels: null, default: true, forced: false },
  { id: 1, trackNumber: 2, type: "subtitles", codec: "ASS", language: "eng", name: "Dialogue", channels: null, default: true, forced: false },
  { id: 2, trackNumber: 3, type: "subtitles", codec: "ASS", language: "eng", name: "Signs/Songs", channels: null, default: false, forced: false }
];

function file(name: string): MediaFileRow {
  return { path: `/media/${name}`, fileName: name, extension: ".mkv", status: "Scanned", reader: "mkvmerge", codec: "HEVC", resolution: "1080p", bitDepth: "10", hdr: "", videoSummary: "", audioSummary: "", subtitleSummary: "eng x2", attachmentSummary: "", tracks, attachments: [] };
}

function Scan({ files }: { files: MediaFileRow[] }) {
  const library = useMediaLibrary();
  useEffect(() => {
    library.setFiles(files);
    library.setSelectedPaths(files.map((item) => item.path));
  }, []);
  return null;
}

it("builds a batch request from the user-arranged template order", async () => {
  localStorage.clear(); sessionStorage.clear();
  const files = [file("01.mkv"), file("02.mkv")];
  const buildMuxPreview = vi.fn((_request: MuxPreviewRequest) => Promise.resolve({ actions: [], noChangeFiles: [], summary: "ready", status: "ready", planId: null, planFingerprint: null, idempotencyKey: null }));
  const user = userEvent.setup();
  renderWithBackend(
    <MediaLibraryProvider><OperationJobProvider><Scan files={files}/><ReorderTracksPage/></OperationJobProvider></MediaLibraryProvider>,
    { buildMuxPreview, setFileSelection: (paths) => Promise.resolve({ files, selectedPaths: paths, updatedUtc: null, summary: { total: 2, mkv: 2, mp4: 0, failed: 0, cached: 0 } }) }
  );

  await screen.findByText("Dialogue");
  await user.click(screen.getByRole("button", { name: "Move Dialogue down" }));
  expect(screen.getByRole("heading", { name: "File Info" })).toBeInTheDocument();
  expect(screen.getByRole("checkbox", { name: "Select 01.mkv" })).toBeChecked();
  expect(screen.getByRole("checkbox", { name: "Select 02.mkv" })).toBeChecked();
  await user.click(screen.getByRole("button", { name: "Preview Summary" }));

  await waitFor(() => expect(buildMuxPreview).toHaveBeenCalled());
  expect(buildMuxPreview.mock.calls[0][0]).toMatchObject({
    reorderTracks: true,
    reorderTemplatePath: "/media/01.mkv",
    reorderTemplateTrackIds: [0, 2, 1],
    selectedPaths: ["/media/01.mkv", "/media/02.mkv"],
    preserveOriginal: false
  });
});

it("sorts the displayed selection status", async () => {
  localStorage.clear(); sessionStorage.clear();
  const files = [file("01.mkv"), file("02.mkv"), file("03.mkv")];
  const user = userEvent.setup();
  renderWithBackend(<MediaLibraryProvider><Scan files={files}/><ReorderTracksPage/></MediaLibraryProvider>, {
    setFileSelection: async (selectedPaths) => ({ files, selectedPaths, summary: { total: 3, mkv: 3, mp4: 0, failed: 0, cached: 0 } })
  });

  await user.click(await screen.findByRole("checkbox", { name: "Select 03.mkv" }));
  await user.click(screen.getByRole("button", { name: "Sort by Status" }));
  const table = within(screen.getByLabelText("Reorder Tracks file selection"));
  const rows = table.getAllByRole("row").slice(1);
  expect(rows.map((row) => within(row).getAllByRole("cell").at(-1)?.textContent)).toEqual(["Not selected", "Selected", "Template"]);
});
