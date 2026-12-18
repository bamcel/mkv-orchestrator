use std::{collections::BTreeSet, path::PathBuf};

use mkvo_application::paths::path_key;
use mkvo_contracts::{
    PropEditActionRow, PropEditNoChangeRow, PropEditSkippedRow, RenameApplyResponse,
    RenamePreviewRow, RenameScopeRow,
};
use mkvo_domain::{
    EpisodeIdentity, IdempotencyKey, MediaFile, PropertyEditPlan, RemuxPlan, RenamePlan,
};

use super::rename_presentation::{
    file_name, redacted_remux_command, remux_description, remux_mode_label, remux_tool_name,
    rename_episode_number, same_path,
};
use crate::compat::{MuxPreviewResponse, PropEditPreviewResponse, RenamePreviewResponse};
use crate::runtime::display_path;

pub(super) fn rename_preview_response(
    plan: &RenamePlan,
    scopes: Vec<RenameScopeRow>,
    key: IdempotencyKey,
    files: &[MediaFile],
    database_order_paths: &BTreeSet<PathBuf>,
) -> RenamePreviewResponse {
    let items: Vec<_> = plan
        .payload
        .items
        .iter()
        .map(|item| {
            let episode = files
                .iter()
                .find(|file| file.path == item.source)
                .and_then(|file| file.episode.as_ref());
            let by_database_order = database_order_paths.contains(&item.source);
            let (detected, episode_name) =
                rename_episode_details(&file_name(&item.source), episode, by_database_order);
            let no_change = same_path(&item.source, &item.target);
            let status = item.conflicts.first().map_or_else(
                || {
                    if by_database_order {
                        "Ready (database order)".to_owned()
                    } else {
                        "Ready".to_owned()
                    }
                },
                |conflict| conflict.message.clone(),
            );
            RenamePreviewRow {
                selected: item.can_apply(),
                source_path: display_path(&item.source),
                current_file_name: file_name(&item.source),
                detected,
                episode_name,
                new_file_name: item.new_file_name.clone(),
                confidence: if item.can_apply() {
                    if by_database_order {
                        "Review".to_owned()
                    } else {
                        "High".to_owned()
                    }
                } else {
                    String::new()
                },
                status: if no_change && !item.conflicts.iter().any(|conflict| conflict.blocking) {
                    "No change".to_owned()
                } else {
                    status
                },
                can_apply: item.can_apply(),
            }
        })
        .collect();
    let ready = items.iter().filter(|item| item.can_apply).count();
    RenamePreviewResponse {
        summary: format!("{ready} of {} file(s) ready to rename", items.len()),
        status: format!("Rename preview ready: {ready} change(s)"),
        items,
        scopes,
        plan_id: Some(plan.metadata.id),
        plan_fingerprint: Some(plan.metadata.fingerprint.clone()),
        idempotency_key: Some(key),
    }
}

fn rename_episode_details(
    name: &str,
    episode: Option<&EpisodeIdentity>,
    by_database_order: bool,
) -> (String, String) {
    let detected = if episode.is_some_and(|episode| episode.is_movie) {
        "Movie".to_owned()
    } else if by_database_order
        && let Some((season, number)) =
            episode.and_then(|episode| episode.season.zip(episode.episode))
    {
        format!("Database order → S{season:02}E{number:02}")
    } else if let Some((season, number)) = mkvo_application::parse_season_episode(name) {
        format!("S{season:02}E{number:02}")
    } else if let Some(number) = rename_episode_number(name) {
        match episode.and_then(|episode| episode.season.zip(episode.episode)) {
            Some((season, matched_number)) => {
                format!("Episode {number} → S{season:02}E{matched_number:02}")
            }
            None => format!("Episode {number}"),
        }
    } else {
        "Not detected".to_owned()
    };
    let title = episode
        .filter(|episode| !episode.is_movie)
        .and_then(|episode| episode.episode_title.as_deref())
        .filter(|title| !title.trim().is_empty())
        .unwrap_or("-")
        .to_owned();
    (detected, title)
}

pub(super) fn rename_apply_response(
    plan: &RenamePlan,
    renamed_paths: &BTreeSet<String>,
    replay: bool,
) -> RenameApplyResponse {
    let items = plan
        .payload
        .items
        .iter()
        .map(|item| {
            let was_renamed = renamed_paths.contains(&path_key(&item.source));
            let current_path = if was_renamed {
                &item.target
            } else {
                &item.source
            };
            RenamePreviewRow {
                selected: false,
                source_path: display_path(current_path),
                current_file_name: file_name(current_path),
                detected: String::new(),
                episode_name: String::new(),
                new_file_name: item.new_file_name.clone(),
                confidence: String::new(),
                status: if was_renamed { "Renamed" } else { "Skipped" }.to_owned(),
                can_apply: false,
            }
        })
        .collect();
    let renamed = renamed_paths.len();
    let skipped = plan.payload.items.len() - renamed;
    let replay_label = if replay { " (idempotent replay)" } else { "" };
    RenameApplyResponse {
        items,
        summary: format!("{renamed} renamed, {skipped} skipped{replay_label}"),
        status: format!("Rename complete: {renamed} renamed, {skipped} skipped"),
    }
}

pub(super) fn mux_preview_response(plan: &RemuxPlan) -> MuxPreviewResponse {
    let actions = plan
        .payload
        .items
        .iter()
        .filter(|item| item.can_apply())
        .enumerate()
        .map(|(index, item)| mkvo_contracts::MuxActionRow {
            index,
            file_path: item.source.to_string_lossy().into_owned(),
            file_name: file_name(&item.source),
            operation: remux_mode_label(item.mode).to_owned(),
            tool_name: remux_tool_name(item.mode).to_owned(),
            description: remux_description(item),
            command: redacted_remux_command(item),
        })
        .collect::<Vec<_>>();
    let no_change_files = plan
        .payload
        .items
        .iter()
        .filter(|item| !item.can_apply())
        .map(|item| item.source.to_string_lossy().into_owned())
        .collect::<Vec<_>>();
    MuxPreviewResponse {
        summary: format!(
            "{} action(s), {} skipped/no-change file(s)",
            actions.len(),
            no_change_files.len()
        ),
        status: "Mux/remux preview ready".to_owned(),
        actions,
        no_change_files,
        plan_id: Some(plan.metadata.id),
        plan_fingerprint: Some(plan.metadata.fingerprint.clone()),
        idempotency_key: Some(plan.metadata.idempotency_key.clone()),
    }
}

pub(super) fn propedit_preview_response(plan: &PropertyEditPlan) -> PropEditPreviewResponse {
    let mut actions = Vec::new();
    let mut skipped = Vec::new();
    let mut no_change = Vec::new();
    for item in &plan.payload.items {
        if item.can_apply() {
            actions.push(PropEditActionRow {
                index: actions.len(),
                file_path: item.path.to_string_lossy().into_owned(),
                file_name: file_name(&item.path),
                description: format!("Apply {} property mutation(s)", item.mutations.len()),
                command: format!(
                    "mkvpropedit \"{}\" [redacted structured edits]",
                    item.path.display()
                ),
            });
        } else {
            let row = PropEditSkippedRow {
                file_path: item.path.to_string_lossy().into_owned(),
                file_name: file_name(&item.path),
                reason: item.conflicts.first().map_or_else(
                    || "No property changes".to_owned(),
                    |value| value.message.clone(),
                ),
            };
            if item.mutations.is_empty() && !item.conflicts.iter().any(|conflict| conflict.blocking)
            {
                no_change.push(PropEditNoChangeRow {
                    file_path: row.file_path,
                    file_name: row.file_name,
                    reason: row.reason,
                });
            } else {
                skipped.push(row);
            }
        }
    }
    PropEditPreviewResponse {
        summary: format!(
            "{} action(s), {} skipped, {} no-change",
            actions.len(),
            skipped.len(),
            no_change.len()
        ),
        status: "Track-properties preview ready".to_owned(),
        actions,
        skipped,
        no_change,
        plan_id: Some(plan.metadata.id),
        plan_fingerprint: Some(plan.metadata.fingerprint.clone()),
        idempotency_key: Some(plan.metadata.idempotency_key.clone()),
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use chrono::{Duration, Utc};
    use mkvo_domain::{
        FileFingerprint, IdempotencyKey, OperationKind, OperationPlan, PlanContext, RenamePlanItem,
        RenamePlanPayload,
    };

    use super::rename_apply_response;

    #[test]
    fn detailed_episode_columns_show_detection_and_matched_title() {
        let episode = mkvo_domain::EpisodeIdentity {
            series_title: Some("Tower of God".into()),
            season: Some(1),
            episode: Some(1),
            absolute_episode: None,
            episode_title: Some("BALL".into()),
            year: None,
            is_movie: false,
        };
        assert_eq!(
            super::rename_episode_details(
                "Tower of God - S01E01 - Ball.mkv",
                Some(&episode),
                false
            ),
            ("S01E01".into(), "BALL".into())
        );
        assert_eq!(
            super::rename_episode_details("Tower of God - S02E01.mkv", None, false),
            ("S02E01".into(), "-".into())
        );
        let release_order_episode = mkvo_domain::EpisodeIdentity {
            season: Some(3),
            episode: Some(17),
            episode_title: Some("Relief for License Trainees".into()),
            ..episode.clone()
        };
        assert_eq!(
            super::rename_episode_details(
                "[Anime Time] My Hero Academia - 55.mkv",
                Some(&release_order_episode),
                false,
            ),
            (
                "Episode 55 → S03E17".into(),
                "Relief for License Trainees".into()
            )
        );
        assert_eq!(
            super::rename_episode_details("unmatched.mkv", None, false),
            ("Not detected".into(), "-".into())
        );
        assert_eq!(
            super::rename_episode_details(
                "Different Local Title [BD 1080p].mkv",
                Some(&episode),
                true
            ),
            ("Database order → S01E01".into(), "BALL".into())
        );
        assert_eq!(
            super::rename_episode_details("Old S08E01.mkv", Some(&episode), true),
            ("Database order → S01E01".into(), "BALL".into())
        );
        let movie = mkvo_domain::EpisodeIdentity {
            is_movie: true,
            ..episode
        };
        assert_eq!(
            super::rename_episode_details("Movie.mkv", Some(&movie), false),
            ("Movie".into(), "-".into())
        );
    }

    #[test]
    fn applied_rename_rows_present_the_target_as_the_current_file() {
        let created_at = Utc::now();
        let source = PathBuf::from("media").join("old-name.mkv");
        let target = PathBuf::from("media").join("new-name.mkv");
        let payload = RenamePlanPayload {
            template: "{title}".to_owned(),
            provider: None,
            items: vec![RenamePlanItem {
                source: source.clone(),
                target: target.clone(),
                source_fingerprint: FileFingerprint {
                    path: source,
                    size_bytes: 1,
                    modified_at: created_at,
                    quick_hash: None,
                },
                new_file_name: "new-name.mkv".to_owned(),
                conflicts: Vec::new(),
            }],
        };
        let plan = OperationPlan::new(
            OperationKind::Rename,
            &"request",
            payload,
            PlanContext::empty("settings"),
            created_at,
            created_at + Duration::minutes(15),
            IdempotencyKey::generate(),
        )
        .expect("valid rename plan");

        let selected = [super::path_key(&plan.payload.items[0].source)].into();
        let response = rename_apply_response(&plan, &selected, false);
        let row = &response.items[0];

        assert_eq!(row.current_file_name, "new-name.mkv");
        assert_eq!(PathBuf::from(&row.source_path), target);
        assert!(!row.selected);
        assert_eq!(row.status, "Renamed");
    }
}
