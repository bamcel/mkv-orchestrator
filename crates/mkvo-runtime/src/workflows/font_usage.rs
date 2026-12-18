use super::remux_workflow::{
    ass_font_family_names, font_match_key, is_editable_ass_track, is_font_attachment,
};
use super::*;
use tokio::io::AsyncReadExt;

const MAX_ANALYSIS_BYTES: u64 = 32 * 1024 * 1024;

impl MkvoRuntime {
    /// Analyze only a scanned file; no arbitrary client-supplied paths are read.
    pub async fn attachment_font_usage(&self, path: &str) -> RuntimeResult<BTreeMap<u64, String>> {
        let file = self
            .current_domain_file(Path::new(path))
            .await
            .ok_or_else(|| RuntimeError::invalid("Select a scanned file to inspect its fonts."))?;
        self.revalidate_fingerprint(&file.fingerprint).await?;
        let fonts = file
            .attachments
            .iter()
            .filter(|a| is_font_attachment(a))
            .collect::<Vec<_>>();
        if fonts.is_empty() {
            return Ok(BTreeMap::new());
        }
        let executable = self.tool_path("mkvextract").await?;
        let directory =
            std::env::temp_dir().join(format!("mkvo-font-usage-{}", uuid::Uuid::new_v4()));
        tokio::fs::create_dir(&directory)
            .await
            .map_err(|e| RuntimeError::internal(e.to_string()))?;
        let result = async {
            let mut references = Vec::new();
            let mut incomplete = false;
            for track in file
                .tracks
                .iter()
                .filter(|t| t.kind == TrackKind::Subtitle && is_editable_ass_track(t))
            {
                let output = directory.join(format!("track-{}.ass", track.mkvmerge_id));
                let invocation = ToolInvocation {
                    tool: "mkvextract".to_owned(),
                    executable: executable.clone(),
                    arguments: vec![
                        "tracks".to_owned(),
                        file.path.to_string_lossy().into_owned(),
                        format!("{}:{}", track.mkvmerge_id, output.display()),
                    ],
                    working_directory: None,
                    expected_outputs: vec![output.clone()],
                };
                let execution = self
                    .dependencies()
                    .tool_executor
                    .execute(&invocation, tokio_util::sync::CancellationToken::new())
                    .await?;
                if !matches!(execution.exit_code, Some(0 | 1)) {
                    incomplete = true;
                    continue;
                }
                let Some(content) = read_analysis_output(&output)
                    .await
                    .and_then(|data| String::from_utf8(data).ok())
                else {
                    incomplete = true;
                    continue;
                };
                let label = format!(
                    "#{} {}{}",
                    track.mkvmerge_id,
                    track.language_or_undetermined(),
                    track
                        .name
                        .as_deref()
                        .filter(|s| !s.trim().is_empty())
                        .map(|name| format!(" — {name}"))
                        .unwrap_or_default()
                );
                references.push((label, ass_font_family_names(&content)));
            }
            let mut descriptions = BTreeMap::new();
            for attachment in fonts {
                if attachment
                    .size_bytes
                    .is_some_and(|size| size > MAX_ANALYSIS_BYTES)
                {
                    descriptions.insert(
                        attachment.id,
                        "Font usage unavailable: attachment exceeds analysis limit".to_owned(),
                    );
                    continue;
                }
                let output = directory.join(format!("font-{}", attachment.id));
                let invocation = ToolInvocation {
                    tool: "mkvextract".to_owned(),
                    executable: executable.clone(),
                    arguments: vec![
                        "attachments".to_owned(),
                        file.path.to_string_lossy().into_owned(),
                        format!("{}:{}", attachment.id, output.display()),
                    ],
                    working_directory: None,
                    expected_outputs: vec![output.clone()],
                };
                let execution = self
                    .dependencies()
                    .tool_executor
                    .execute(&invocation, tokio_util::sync::CancellationToken::new())
                    .await?;
                let families = if matches!(execution.exit_code, Some(0 | 1)) {
                    read_analysis_output(&output)
                        .await
                        .map(|data| font_families(&data))
                        .unwrap_or_default()
                } else {
                    BTreeSet::new()
                };
                descriptions.insert(
                    attachment.id,
                    describe_usage(&families, &references, incomplete),
                );
            }
            Ok(descriptions)
        }
        .await;
        let _ = tokio::fs::remove_dir_all(&directory).await;
        result
    }
}

async fn read_analysis_output(path: &Path) -> Option<Vec<u8>> {
    let file = tokio::fs::File::open(path).await.ok()?;
    let mut data = Vec::new();
    file.take(MAX_ANALYSIS_BYTES + 1)
        .read_to_end(&mut data)
        .await
        .ok()?;
    (data.len() as u64 <= MAX_ANALYSIS_BYTES).then_some(data)
}

fn describe_usage(
    families: &BTreeSet<String>,
    references: &[(String, BTreeSet<String>)],
    incomplete: bool,
) -> String {
    if families.is_empty() {
        return "Font usage unavailable: embedded family name could not be read".to_owned();
    }
    let keys = families
        .iter()
        .map(|name| font_match_key(name))
        .filter(|key| !key.is_empty())
        .collect::<BTreeSet<_>>();
    let tracks = references
        .iter()
        .filter(|(_, names)| {
            names
                .iter()
                .any(|name| keys.contains(&font_match_key(name)))
        })
        .map(|(label, _)| label.as_str())
        .collect::<Vec<_>>();
    if tracks.is_empty() {
        if incomplete {
            "Font usage unknown: some subtitle tracks could not be read".to_owned()
        } else {
            "No matching font-family reference in ASS/SSA subtitles".to_owned()
        }
    } else {
        format!(
            "Font family referenced by subtitles: {}{}",
            tracks.join("; "),
            if incomplete {
                " (partial analysis)"
            } else {
                ""
            }
        )
    }
}

// Read SFNT family names directly, including TrueType collections. Attachment
// filenames are unreliable (Arial_1.ttf, etc.). Every binary access is bounded.
fn font_families(data: &[u8]) -> BTreeSet<String> {
    fn u16_at(data: &[u8], offset: usize) -> Option<u16> {
        Some(u16::from_be_bytes(
            data.get(offset..offset.checked_add(2)?)?.try_into().ok()?,
        ))
    }
    fn u32_at(data: &[u8], offset: usize) -> Option<u32> {
        Some(u32::from_be_bytes(
            data.get(offset..offset.checked_add(4)?)?.try_into().ok()?,
        ))
    }
    let mut result = BTreeSet::new();
    let offsets = if data.starts_with(b"ttcf") {
        (0..u32_at(data, 8).unwrap_or(0).min(256))
            .filter_map(|i| u32_at(data, 12 + i as usize * 4).map(|n| n as usize))
            .collect::<Vec<_>>()
    } else {
        vec![0]
    };
    for base in offsets {
        let Some(count) = u16_at(data, base.saturating_add(4)) else {
            continue;
        };
        for index in 0..count.min(4096) as usize {
            let record = base.saturating_add(12 + index * 16);
            if data.get(record..record.saturating_add(4)) != Some(b"name".as_slice()) {
                continue;
            }
            let Some(offset) = u32_at(data, record + 8).map(|n| n as usize) else {
                continue;
            };
            let Some(length) = u32_at(data, record + 12).map(|n| n as usize) else {
                continue;
            };
            let Some(table) = data.get(offset..offset.saturating_add(length)) else {
                continue;
            };
            let strings = usize::from(u16_at(table, 4).unwrap_or(0));
            for i in 0..u16_at(table, 2).unwrap_or(0).min(4096) as usize {
                let pos = 6 + i * 12;
                if !matches!(u16_at(table, pos + 6), Some(1 | 16)) {
                    continue;
                }
                let start = strings + usize::from(u16_at(table, pos + 10).unwrap_or(0));
                let end = start + usize::from(u16_at(table, pos + 8).unwrap_or(0));
                let Some(bytes) = table.get(start..end) else {
                    continue;
                };
                let name = if matches!(u16_at(table, pos), Some(0 | 3)) {
                    String::from_utf16(
                        &bytes
                            .chunks_exact(2)
                            .map(|b| u16::from_be_bytes([b[0], b[1]]))
                            .collect::<Vec<_>>(),
                    )
                    .ok()
                } else if bytes.is_ascii() {
                    String::from_utf8(bytes.to_vec()).ok()
                } else {
                    None
                };
                if let Some(name) = name.filter(|n| !n.trim().is_empty()) {
                    result.insert(name.trim().to_owned());
                }
            }
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn family_references_include_shared_tracks_and_vertical_fonts() {
        let families = BTreeSet::from(["Arial".to_owned()]);
        let references = vec![
            (
                "#3 eng — Signs".to_owned(),
                BTreeSet::from(["@Arial".to_owned()]),
            ),
            (
                "#5 eng — Dialogue".to_owned(),
                BTreeSet::from(["Arial".to_owned()]),
            ),
        ];
        let text = describe_usage(&families, &references, false);
        assert!(text.contains("#3 eng — Signs"));
        assert!(text.contains("#5 eng — Dialogue"));
        assert!(describe_usage(&BTreeSet::new(), &references, false).contains("unavailable"));
        assert!(
            describe_usage(&BTreeSet::from(["Tahoma".to_owned()]), &references, true)
                .contains("unknown")
        );
    }
    #[test]
    fn font_metadata_reads_family_and_rejects_truncated_tables() {
        let mut data = vec![0; 52];
        data[4..6].copy_from_slice(&1u16.to_be_bytes());
        data[12..16].copy_from_slice(b"name");
        data[20..24].copy_from_slice(&28u32.to_be_bytes());
        data[24..28].copy_from_slice(&24u32.to_be_bytes());
        data[30..32].copy_from_slice(&1u16.to_be_bytes());
        data[32..34].copy_from_slice(&18u16.to_be_bytes());
        data[34..36].copy_from_slice(&3u16.to_be_bytes());
        data[40..42].copy_from_slice(&1u16.to_be_bytes());
        data[42..44].copy_from_slice(&6u16.to_be_bytes());
        data[46..52].copy_from_slice(&[0, b'A', 0, b'b', 0, b'c']);
        assert_eq!(font_families(&data), BTreeSet::from(["Abc".to_owned()]));
        assert!(font_families(&data[..35]).is_empty());
    }
}
