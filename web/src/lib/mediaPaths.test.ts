import { expect, it } from "vitest";
import { mediaPathWithinSource, sameMediaPath } from "./mediaPaths";

it("keeps POSIX case and literal backslashes significant", () => {
  expect(sameMediaPath("/media/Show.mkv", "/media/show.mkv")).toBe(false);
  expect(sameMediaPath("/media/with\\slash.mkv", "/media/with/slash.mkv")).toBe(false);
  expect(mediaPathWithinSource("/media/Show/Episode.mkv", "/")).toBe(true);
  expect(mediaPathWithinSource("/media/Show/Episode.mkv", "/media/show")).toBe(false);
  expect(mediaPathWithinSource("/media/Shows/Episode.mkv", "/media/Show")).toBe(false);
});

it("matches Windows drive and UNC paths across common spellings", () => {
  expect(sameMediaPath("\\\\?\\C:\\Media\\Show.mkv", "c:/media/show.mkv")).toBe(true);
  expect(sameMediaPath("\\\\?\\UNC\\NAS\\Share\\Show.mkv", "//nas/share/show.mkv")).toBe(true);
  expect(mediaPathWithinSource("C:\\Media\\Show.mkv", "c:/media/")).toBe(true);
});
