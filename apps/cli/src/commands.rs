//! The four verbs, each driving the shared runtime rather than its own logic.

use anyhow::{Context, Result, bail};
use mkvo_contracts::{MediaFileRow, ScanRequest, TitleEditMode};
use mkvo_runtime::compat::{
    PropEditPreviewRequest, PropEditPreviewResponse, RenameApplyRequest, RenamePreviewRequest,
    RenamePreviewResponse, RenameSearchRequest,
};
use mkvo_runtime::{AllTrackEditIntent, MkvoRuntime, TrackKind};

use crate::cli::{CleanupArgs, RenameArgs, ScanArgs, ToolArgs};
use crate::{EXIT_NOTHING_TO_DO, EXIT_OK};

async fn scan_folder(
    runtime: &MkvoRuntime,
    path: &std::path::Path,
    ignore: &[String],
    force_refresh: bool,
    tools: &ToolArgs,
) -> Result<Vec<MediaFileRow>> {
    let mut snapshot = runtime
        .start_scan(ScanRequest {
            source_path: Some(path.display().to_string()),
            ignored_folder_names: ignore.to_vec(),
            mkv_merge_path: tools.mkvmerge.clone(),
            ff_probe_path: tools.ffprobe.clone(),
            force_refresh,
            ..Default::default()
        })
        .await
        .context("scan could not be started")?;

    while !snapshot.status.is_terminal() {
        tokio::time::sleep(std::time::Duration::from_millis(150)).await;
        snapshot = runtime.get_scan_job(&snapshot.id.to_string()).await?;
    }

    if snapshot.status != mkvo_contracts::JobStatus::Completed {
        let reason = if snapshot.error.is_empty() {
            format!("{:?}", snapshot.status)
        } else {
            snapshot.error.clone()
        };
        bail!("scan did not complete: {reason}");
    }

    let mut files = snapshot.files;
    files.sort_by_key(|file| file.path.to_lowercase());
    Ok(files)
}

pub async fn scan(runtime: &MkvoRuntime, args: ScanArgs) -> Result<u8> {
    let files = scan_folder(
        runtime,
        &args.path,
        &args.ignore,
        args.force_refresh,
        &args.tools,
    )
    .await?;

    if args.json {
        println!("{}", serde_json::to_string_pretty(&files)?);
        return Ok(EXIT_OK);
    }

    println!("Scanned {} file(s).", files.len());
    for file in &files {
        println!(
            "{} | {} | {} | {} | {} | {}",
            file.file_name,
            file.codec,
            file.resolution,
            file.audio_summary,
            file.subtitle_summary,
            file.status
        );
    }
    Ok(EXIT_OK)
}

pub async fn cleanup(runtime: &MkvoRuntime, args: CleanupArgs) -> Result<u8> {
    let files = scan_folder(runtime, &args.path, &args.ignore, false, &args.tools).await?;
    if files.is_empty() {
        if args.json {
            println!(
                "{}",
                serde_json::to_string_pretty(&PropEditPreviewResponse {
                    actions: Vec::new(),
                    skipped: Vec::new(),
                    no_change: Vec::new(),
                    summary: "0 action(s), 0 skipped, 0 no-change".into(),
                    status: "Track-properties preview ready".into(),
                    plan_id: None,
                    plan_fingerprint: None,
                    idempotency_key: None,
                })?
            );
        } else {
            println!("Planned 0 cleanup action(s).");
        }
        return Ok(EXIT_NOTHING_TO_DO);
    }

    let all_track_edits = [
        AllTrackEditIntent {
            kind: TrackKind::Audio,
            clear_name: args.remove_audio_titles,
            language: args.set_audio_language,
        },
        AllTrackEditIntent {
            kind: TrackKind::Subtitle,
            clear_name: args.remove_subtitle_titles,
            language: args.set_subtitle_language,
        },
    ]
    .into_iter()
    .filter(|edit| edit.clear_name || edit.language.is_some())
    .collect();

    // Built once and reused: apply replays the same request with the plan
    // fields the preview issued, so the bytes that were previewed are the bytes
    // that get written.
    let request = PropEditPreviewRequest {
        selected_paths: files.iter().map(|file| file.path.clone()).collect(),
        files,
        template_path: None,
        container_title_mode: if args.keep_container_title {
            TitleEditMode::Keep
        } else {
            TitleEditMode::Remove
        },
        custom_container_title: String::new(),
        video_title_mode: if args.keep_video_title {
            TitleEditMode::Keep
        } else {
            TitleEditMode::Remove
        },
        custom_video_title: String::new(),
        video_track_language: None,
        selected_default_video: String::new(),
        audio_tracks: Vec::new(),
        subtitle_tracks: Vec::new(),
        // Left blank so existing default and forced flags are kept; the retired
        // CLI had no switch for them either.
        selected_default_audio: String::new(),
        selected_forced_audio: String::new(),
        selected_default_subtitle: String::new(),
        selected_forced_subtitle: String::new(),
        plan_id: None,
        plan_fingerprint: None,
        idempotency_key: None,
    };

    let preview = runtime
        .build_propedit_preview_with_all_track_edits(request.clone(), all_track_edits)
        .await?;

    if args.json {
        println!("{}", serde_json::to_string_pretty(&preview)?);
    } else {
        println!("Planned {} cleanup action(s).", preview.actions.len());
        for action in &preview.actions {
            println!("{}: {}", action.file_name, action.description);
        }
        for skipped in &preview.skipped {
            println!("{}: skipped, {}", skipped.file_name, skipped.reason);
        }
    }

    if preview.actions.is_empty() {
        return Ok(EXIT_NOTHING_TO_DO);
    }

    if args.apply {
        let mut job = runtime
            .start_propedit_apply(PropEditPreviewRequest {
                plan_id: preview.plan_id,
                plan_fingerprint: preview.plan_fingerprint.clone(),
                idempotency_key: preview.idempotency_key,
                ..request
            })
            .await?;
        while !job.status.is_terminal() {
            tokio::time::sleep(std::time::Duration::from_millis(200)).await;
            job = runtime.get_operation_job(&job.id).await?;
        }
        let summary = format!(
            "Apply {:?}: {} done, {} failed, {} skipped.",
            job.status, job.completed, job.failed, job.skipped
        );
        if args.json {
            eprintln!("{summary}");
        } else {
            println!("{summary}");
        }
        if job.status != mkvo_contracts::JobStatus::Completed || job.failed > 0 {
            bail!(
                "property edits did not complete: {}",
                if job.error.is_empty() {
                    "see the logs"
                } else {
                    &job.error
                }
            );
        }
    }

    Ok(EXIT_OK)
}

pub async fn rename(runtime: &MkvoRuntime, args: RenameArgs) -> Result<u8> {
    let files = scan_folder(runtime, &args.path, &args.ignore, false, &args.tools).await?;
    if files.is_empty() {
        if !args.json {
            println!("Rename plan: 0 rename(s), 0 skip(s).");
        } else if args.list_matches {
            println!("[]");
        } else {
            println!(
                "{}",
                serde_json::to_string_pretty(&RenamePreviewResponse {
                    items: Vec::new(),
                    summary: "0 rename(s), 0 skip(s)".into(),
                    scopes: Vec::new(),
                    status: "Rename preview ready".into(),
                    plan_id: None,
                    plan_fingerprint: None,
                    idempotency_key: None,
                })?
            );
        }
        return Ok(EXIT_NOTHING_TO_DO);
    }

    // Renaming goes through a provider lookup, so it needs something to search
    // for. The folder name is the same guess a person makes by hand.
    let query = match args.query.clone() {
        Some(query) => query,
        None => args
            .path
            .canonicalize()
            .ok()
            .and_then(|path| {
                path.file_name()
                    .map(|name| name.to_string_lossy().into_owned())
            })
            .context("could not infer a title from the folder; pass --query")?,
    };

    let matches = runtime
        .search_rename_metadata(RenameSearchRequest {
            query: query.clone(),
            provider: args.provider.clone(),
            language: args.language.clone(),
        })
        .await
        .context("provider search failed")?;

    if args.list_matches {
        if args.json {
            println!("{}", serde_json::to_string_pretty(&matches)?);
        } else {
            for (index, result) in matches.iter().enumerate() {
                println!(
                    "{}. {} [{}]",
                    index + 1,
                    result.display_name,
                    result.provider
                );
            }
        }
        return Ok(if matches.is_empty() {
            EXIT_NOTHING_TO_DO
        } else {
            EXIT_OK
        });
    }

    if matches.is_empty() {
        bail!("no provider match for `{query}`; try --query or --provider");
    }
    let selected = matches
        .get(args.pick.get() - 1)
        .with_context(|| {
            format!(
                "--pick {} is out of range, {} match(es)",
                args.pick,
                matches.len()
            )
        })?
        .clone();

    let preview = runtime
        .build_rename_preview(RenamePreviewRequest {
            files,
            selected_result: selected,
            provider: args.provider.clone(),
            language: args.language.clone(),
            scope_keys: Vec::new(),
            template: args.template.clone(),
            custom_series_title: String::new(),
            idempotency_key: None,
        })
        .await?;

    let renames = preview.items.iter().filter(|item| item.can_apply).count();
    let skips = preview.items.len() - renames;

    if args.json {
        println!("{}", serde_json::to_string_pretty(&preview)?);
    } else {
        println!("Rename plan: {renames} rename(s), {skips} skip(s).");
        for item in &preview.items {
            println!(
                "{} -> {} [{}]",
                item.current_file_name, item.new_file_name, item.status
            );
        }
    }

    if args.apply && renames > 0 {
        let applied = runtime
            .apply_rename_preview(RenameApplyRequest {
                items: preview.items.clone(),
                provider: args.provider.clone(),
                template: args.template.clone(),
                plan_id: preview.plan_id,
                plan_fingerprint: preview.plan_fingerprint.clone(),
                idempotency_key: preview.idempotency_key,
            })
            .await?;
        if args.json {
            eprintln!("Applied: {}", applied.summary);
        } else {
            println!("Applied: {}", applied.summary);
        }
    }

    // Nothing renameable is not a failure, but a script should be able to tell.
    Ok(if renames == 0 {
        EXIT_NOTHING_TO_DO
    } else {
        EXIT_OK
    })
}
