use super::*;

impl MkvoRuntime {
    pub(super) async fn build_rename_preview_impl(
        &self,
        request: RenamePreviewRequest,
    ) -> RuntimeResult<RenamePreviewResponse> {
        let mut files = self.resolve_rows(&request.files, &[]).await?;
        if files.is_empty() {
            return Err(RuntimeError::invalid(
                "Scan and select files before building a rename preview.",
            ));
        }
        let provider = self
            .rename_provider_for_result(&request.selected_result, request.provider.as_deref())
            .await?;
        let episodes = self
            .load_rename_episodes(
                provider,
                &request.selected_result.media_id(),
                request.language.as_deref(),
            )
            .await?;
        let database_order_paths =
            assign_rename_episodes(&mut files, &episodes, &request, provider);
        let settings = self.dependencies().settings.load().await?.0;
        let settings_fingerprint = stable_fingerprint(&settings)
            .map_err(|error| RuntimeError::internal(error.to_string()))?;
        let key = request
            .idempotency_key
            .unwrap_or_else(IdempotencyKey::generate);
        let files_for_access = files.clone();
        let plan = RenamePlanner.build_plan(RenamePlanRequest {
            files,
            template: request
                .template
                .unwrap_or_else(|| settings.rename.template.clone()),
            provider: Some(provider),
            check_existing_files: true,
            existing_paths: self.current_existing_paths().await,
            source_access: self
                .probe_source_access(&files_for_access, RequiredAccess::ReadWrite)
                .await,
            existing_parents: self.existing_parents(&files_for_access).await,
            authorized_roots: self.authorized_root_paths(),
            settings_fingerprint,
            expires_in_seconds: 900,
            idempotency_key: key.clone(),
        })?;
        self.persist_plan(&plan).await?;
        let scopes = scope_rows(&episodes);
        Ok(rename_preview_response(
            &plan,
            scopes,
            key,
            &files_for_access,
            &database_order_paths,
        ))
    }

    pub(super) async fn probe_source_access(
        &self,
        files: &[MediaFile],
        access: RequiredAccess,
    ) -> BTreeMap<String, FileAccessState> {
        let mut probed = BTreeMap::new();
        for file in files {
            match self
                .dependencies()
                .file_system
                .probe_access(&file.path, access)
                .await
            {
                Ok(state) => {
                    probed.insert(mkvo_application::paths::path_key(&file.path), state);
                }
                Err(error) => {
                    tracing::debug!(
                        path = %file.path.display(),
                        %error,
                        "source access could not be probed"
                    );
                }
            }
        }
        probed
    }

    pub(super) async fn existing_parents(&self, files: &[MediaFile]) -> BTreeSet<String> {
        let mut parents = BTreeSet::new();
        for parent in files.iter().filter_map(|file| file.path.parent()) {
            if self
                .dependencies()
                .file_system
                .is_directory(parent)
                .await
                .unwrap_or(false)
            {
                parents.insert(mkvo_application::paths::path_key(parent));
            }
        }
        parents
    }

    pub async fn apply_rename_preview(
        &self,
        request: RenameApplyRequest,
    ) -> RuntimeResult<RenameApplyResponse> {
        let (plan_id, fingerprint, key) = require_plan_fields(
            request.plan_id,
            request.plan_fingerprint,
            request.idempotency_key,
        )?;
        let referenced: RenamePlan = self
            .load_referenced_plan(plan_id, &fingerprint, &key)
            .await?;
        let selected = rename_apply_selection(&referenced, &request.items)?;
        let resources = referenced.context.resources.clone();
        let runtime = self.clone();
        let (plan, selected, replay) = self
            .jobs()
            .with_resource_lease(
                &resources,
                tokio_util::sync::CancellationToken::new(),
                || {
                    async move {
                        // Re-check after acquiring the lease. A concurrent request
                        // may have completed while this request was waiting.
                        if let Some(journal) = runtime.dependencies().journal.get(&key).await? {
                            if journal.plan_id == plan_id
                                && journal.status == mkvo_application::JournalStatus::Completed
                            {
                                if !matches_rename_replay(&referenced, &selected, &journal) {
                                    return Err(ApplicationError::Conflict(
                                        "idempotency key was already used for a different rename selection".to_owned(),
                                    ));
                                }
                                return Ok((referenced, selected, true));
                            }
                            return Err(ApplicationError::Conflict(
                                "idempotency key already belongs to a recorded operation".to_owned(),
                            ));
                        }
                        let plan = referenced;
                        plan.validate_integrity(Utc::now())?;
                        runtime
                            .validate_plan_environment(&plan.context)
                            .await
                            .map_err(runtime_application_error)?;
                        let runnable: Vec<_> = plan.payload.items.iter()
                            .filter(|item| selected.contains(&path_key(&item.source)))
                            .collect();
                        for item in &runnable {
                            runtime
                                .revalidate_fingerprint(&item.source_fingerprint)
                                .await
                                .map_err(runtime_application_error)?;
                        }
                        let mutation_resources: Vec<_> = runnable.iter().flat_map(|item| {
                            [
                                mkvo_domain::ResourceClaim::write(item.source.clone()),
                                mkvo_domain::ResourceClaim::write(item.target.clone()),
                            ]
                        }).collect();
                        let mut journal = runtime
                            .begin_journal(
                                plan_id,
                                &key,
                                &mutation_resources,
                                runnable.iter().map(|item| item.source.to_string_lossy().into_owned()),
                            )
                            .await?;

                        let batch_id = RenameBatchId::new();
                        let mut batch = RenameBatchRecord {
                            id: batch_id,
                            created_at: Utc::now(),
                            undone_at: None,
                            provider: plan.payload.provider,
                            template: plan.payload.template.clone(),
                            entries: Vec::new(),
                        };
                        let mutation = async {
                            for item in runnable {
                                runtime
                                    .revalidate_fingerprint(&item.source_fingerprint)
                                    .await
                                    .map_err(runtime_application_error)?;
                                journal.detail = Some(format!(
                                    "prepared move {} -> {}; batchId={batch_id}",
                                    item.source.display(),
                                    item.target.display()
                                ));
                                journal.updated_utc = Utc::now();
                                runtime.dependencies().journal.advance(&journal).await?;
                                runtime
                                    .dependencies()
                                    .file_system
                                    .move_file(&item.source, &item.target)
                                    .await?;
                                let renamed_fingerprint = runtime
                                    .dependencies()
                                    .file_system
                                    .fingerprint(&item.target)
                                    .await
                                    .ok();
                                batch.entries.push(RenameBatchEntry {
                                    original_path: item.source.clone(),
                                    renamed_path: item.target.clone(),
                                    original_fingerprint: item.source_fingerprint.clone(),
                                    renamed_fingerprint,
                                });
                                // Persist after every move. Together with the pre-move journal
                                // detail this permits deterministic crash reconciliation.
                                runtime.dependencies().rename_history.add(&batch).await?;
                                journal.step = journal.step.saturating_add(1);
                                journal.complete_item(&item.source.to_string_lossy());
                                journal.detail = Some(format!(
                                    "completed move {} -> {}; batchId={batch_id}",
                                    item.source.display(),
                                    item.target.display()
                                ));
                                journal.updated_utc = Utc::now();
                                runtime.dependencies().journal.advance(&journal).await?;
                                runtime
                                    .apply_renames_to_working_set(&[(
                                        item.source.clone(),
                                        item.target.clone(),
                                    )])
                                    .await;
                            }
                            Ok::<(), ApplicationError>(())
                        }
                        .await;
                        if let Err(error) = mutation {
                            journal.fail_first_pending_item(error.to_string());
                            journal.status = mkvo_application::JournalStatus::Failed;
                            journal.detail = Some(format!(
                            "rename failed after {} completed move(s); batchId={batch_id}; {error}",
                            journal.step
                        ));
                            journal.updated_utc = Utc::now();
                            let _ = runtime.dependencies().journal.advance(&journal).await;
                            return Err(error);
                        }
                        journal.status = mkvo_application::JournalStatus::Completed;
                        journal.detail = Some("rename plan completed".to_owned());
                        journal.updated_utc = Utc::now();
                        runtime.dependencies().journal.advance(&journal).await?;
                        runtime
                            .append_log(
                                "Rename",
                                "Rename plan completed",
                                &format!("planId={plan_id}; fingerprint={fingerprint}"),
                            )
                            .await;
                        Ok((plan, selected, false))
                    }
                },
            )
            .await?;

        Ok(rename_apply_response(&plan, &selected, replay))
    }

    pub async fn get_rename_batches(&self) -> RuntimeResult<RenameBatchListResponse> {
        let records = self.dependencies().rename_history.list_recent(100).await?;
        let native_ids: BTreeSet<_> = records.iter().map(|record| record.id.to_string()).collect();
        let mut batches: Vec<_> = records.iter().map(rename_batch_dto).collect();
        batches.extend(
            self.legacy_rename_history()
                .iter()
                .filter(|record| !native_ids.contains(&record.id))
                .filter_map(legacy_rename_batch_dto),
        );
        batches.sort_by_key(|batch| std::cmp::Reverse(batch.created_at));
        batches.truncate(100);
        Ok(RenameBatchListResponse { batches })
    }

    pub async fn preview_rename_batch_undo(
        &self,
        id: &str,
    ) -> RuntimeResult<RenameBatchUndoPreviewResponse> {
        if let Some(batch) = self
            .legacy_rename_history()
            .iter()
            .find(|batch| batch.id == id)
        {
            let skipped = batch.entries.len().max(batch.total_files);
            return Ok(RenameBatchUndoPreviewResponse {
                restorable: 0,
                skipped,
                lines: batch
                    .entries
                    .iter()
                    .map(|entry| {
                        format!(
                            "Read-only legacy history: {} -> {} cannot be safely undone because the old record has no file fingerprint",
                            entry.original_path.display(),
                            entry.renamed_path.display()
                        )
                    })
                    .collect(),
                has_skipped_files: skipped > 0,
            });
        }
        let batch = self.rename_batch(id).await?;
        let mut response = RenameBatchUndoPreviewResponse::default();
        for entry in &batch.entries {
            let blocked = if batch.undone_at.is_some() {
                Some("batch already undone")
            } else {
                self.rename_undo_blocker(entry).await?
            };
            if let Some(reason) = blocked {
                response.skipped += 1;
                response
                    .lines
                    .push(format!("Skip {}: {reason}", entry.renamed_path.display()));
            } else {
                response.restorable += 1;
                response.lines.push(format!(
                    "Restore {} -> {}",
                    entry.renamed_path.display(),
                    entry.original_path.display()
                ));
            }
        }
        response.has_skipped_files = response.skipped > 0;
        Ok(response)
    }

    async fn rename_undo_blocker(
        &self,
        entry: &RenameBatchEntry,
    ) -> Result<Option<&'static str>, ApplicationError> {
        let file_system = &self.dependencies().file_system;
        if !file_system.exists(&entry.renamed_path).await? {
            return Ok(Some("renamed file is missing"));
        }
        if file_system.exists(&entry.original_path).await? {
            return Ok(Some("original path already exists"));
        }
        match file_system
            .probe_access(&entry.renamed_path, RequiredAccess::ReadWrite)
            .await?
        {
            FileAccessState::Available => {}
            FileAccessState::Missing => return Ok(Some("renamed file is missing")),
            FileAccessState::ReadOnly => return Ok(Some("renamed file is read-only")),
            FileAccessState::Busy => return Ok(Some("renamed file is locked")),
        }

        let actual = file_system.fingerprint(&entry.renamed_path).await?;
        let mut expected = entry.renamed_fingerprint.clone().unwrap_or_else(|| {
            let mut original = entry.original_fingerprint.clone();
            original.path.clone_from(&entry.renamed_path);
            original
        });
        if same_path(&expected.path, &actual.path) {
            expected.path.clone_from(&actual.path);
        }
        Ok((!expected.matches(&actual)).then_some("renamed file has changed since the batch"))
    }

    pub async fn undo_rename_batch(&self, id: &str) -> RuntimeResult<RenameBatchUndoResponse> {
        if self
            .legacy_rename_history()
            .iter()
            .any(|batch| batch.id == id)
        {
            return Err(RuntimeError::invalid(
                "legacy rename history is read-only and cannot be safely undone because it has no file fingerprints",
            ));
        }
        let batch = self.rename_batch(id).await?;
        let resources: Vec<_> = batch
            .entries
            .iter()
            .flat_map(|entry| {
                [
                    mkvo_domain::ResourceClaim::write(entry.renamed_path.clone()),
                    mkvo_domain::ResourceClaim::write(entry.original_path.clone()),
                ]
            })
            .collect();
        let runtime = self.clone();
        let id = id.to_owned();
        self.jobs()
            .with_resource_lease(
                &resources,
                tokio_util::sync::CancellationToken::new(),
                || {
                    async move {
                        // Re-read under the lease so concurrent undo calls cannot
                        // both pass the undone check.
                        let batch = runtime
                            .rename_batch(&id)
                            .await
                            .map_err(runtime_application_error)?;
                        if batch.undone_at.is_some() {
                            return Err(ApplicationError::Conflict(
                                "rename batch was already undone".to_owned(),
                            ));
                        }
                        let mut response = RenameBatchUndoResponse::default();
                        for entry in &batch.entries {
                            if let Some(reason) = runtime.rename_undo_blocker(entry).await? {
                                response.skipped += 1;
                                response.lines.push(format!(
                                    "Skipped {}: {reason}",
                                    entry.renamed_path.display()
                                ));
                                continue;
                            }
                            runtime
                                .dependencies()
                                .file_system
                                .move_file(&entry.renamed_path, &entry.original_path)
                                .await?;
                            runtime
                                .apply_renames_to_working_set(&[(
                                    entry.renamed_path.clone(),
                                    entry.original_path.clone(),
                                )])
                                .await;
                            response.renamed += 1;
                            response
                                .lines
                                .push(format!("Restored {}", entry.original_path.display()));
                            response.restored.push(RenameBatchRestoreMove {
                                original_path: display_path(&entry.original_path),
                                renamed_path: display_path(&entry.renamed_path),
                                original_file_name: file_name(&entry.original_path),
                            });
                        }
                        if response.renamed > 0 {
                            runtime
                                .dependencies()
                                .rename_history
                                .mark_undone(batch.id, Utc::now())
                                .await?;
                        }
                        runtime
                            .append_log("Rename", "Rename batch undo completed", &id)
                            .await;
                        Ok(response)
                    }
                },
            )
            .await
            .map_err(RuntimeError::from)
    }

    pub async fn clear_rename_batches(&self) -> RuntimeResult<RenameBatchListResponse> {
        self.dependencies().rename_history.clear().await?;
        self.get_rename_batches().await
    }

    pub(crate) async fn load_rename_episodes(
        &self,
        provider: MetadataProvider,
        media_id: &str,
        language: Option<&str>,
    ) -> RuntimeResult<Vec<mkvo_domain::EpisodeMetadata>> {
        let client = self
            .provider_client(Some(provider_name(provider)), language)
            .await?;
        client
            .episodes(
                media_id,
                language,
                tokio_util::sync::CancellationToken::new(),
            )
            .await
            .map_err(RuntimeError::from)
    }

    pub(super) async fn rename_batch(&self, id: &str) -> RuntimeResult<RenameBatchRecord> {
        let id = id
            .parse::<RenameBatchId>()
            .map_err(|_| RuntimeError::invalid(format!("invalid rename batch id: {id}")))?;
        self.dependencies()
            .rename_history
            .get(id)
            .await?
            .ok_or_else(|| RuntimeError::not_found(format!("rename batch {id}")))
    }
}

fn assign_rename_episodes(
    files: &mut [MediaFile],
    episodes: &[mkvo_domain::EpisodeMetadata],
    request: &RenamePreviewRequest,
    provider: MetadataProvider,
) -> BTreeSet<PathBuf> {
    use super::rename_presentation::{RenameEpisodeMatch, scoped_episode_matches};

    let result = &request.selected_result;
    let is_movie = result.format.eq_ignore_ascii_case("movie");
    let series_title = if !is_movie && !request.custom_series_title.trim().is_empty() {
        request.custom_series_title.trim()
    } else {
        result.name.as_str()
    };
    let matches = if is_movie {
        // A film uses the selected database entry regardless of its filename.
        vec![
            episodes.first().map(|episode| RenameEpisodeMatch {
                episode,
                by_database_order: false,
            });
            files.len()
        ]
    } else {
        files.sort_by(|left, right| {
            mkvo_domain::natural_compare(
                &left.path.to_string_lossy(),
                &right.path.to_string_lossy(),
            )
            .then_with(|| left.path.cmp(&right.path))
        });
        let names = files.iter().map(MediaFile::file_name).collect::<Vec<_>>();
        scoped_episode_matches(&names, episodes, &selected_seasons(&request.scope_keys))
    };
    let media_id = result.media_id();
    let year = result.year.parse().ok();
    let mut database_order_paths = BTreeSet::new();
    for (file, matched) in files.iter_mut().zip(matches) {
        let Some(RenameEpisodeMatch {
            episode,
            by_database_order,
        }) = matched
        else {
            // Scan-derived episode data or an older provider match cannot
            // authorize a rename against the newly selected result.
            file.episode = None;
            file.provider_match = None;
            continue;
        };
        file.episode = Some(EpisodeIdentity {
            series_title: Some(series_title.to_owned()),
            season: Some(episode.season),
            episode: Some(episode.episode),
            absolute_episode: episode.absolute_episode,
            episode_title: Some(episode.title.clone()),
            year,
            is_movie,
        });
        file.provider_match = Some(ProviderMatch {
            provider,
            media_id: media_id.clone(),
            episode_id: Some(episode.id.clone()),
            title: series_title.to_owned(),
            episode_title: Some(episode.title.clone()),
            confidence: (!by_database_order).then_some(100),
        });
        if by_database_order {
            database_order_paths.insert(file.path.clone());
        }
    }
    database_order_paths
}

#[cfg(test)]
mod chronological_preview_tests {
    use super::*;
    use crate::{MkvoRuntimeBuilder, compat::RenameSearchResult};
    use mkvo_domain::{ContainerMetadata, EpisodeMetadata, FileFingerprint, MediaStatus};

    fn file(name: &str) -> MediaFile {
        let path = PathBuf::from(name);
        MediaFile {
            path: path.clone(),
            original_file_name: None,
            watch_root: None,
            relative_path: None,
            fingerprint: FileFingerprint {
                path,
                size_bytes: 10,
                modified_at: Utc::now(),
                quick_hash: None,
            },
            container: ContainerMetadata::default(),
            tracks: Vec::new(),
            attachments: Vec::new(),
            episode: Some(EpisodeIdentity {
                series_title: Some("Old selection".to_owned()),
                season: Some(8),
                episode: Some(42),
                absolute_episode: None,
                episode_title: None,
                year: None,
                is_movie: false,
            }),
            provider_match: Some(ProviderMatch {
                provider: MetadataProvider::Tvdb,
                media_id: "old".to_owned(),
                episode_id: None,
                title: "Old selection".to_owned(),
                episode_title: None,
                confidence: None,
            }),
            status: MediaStatus::Ready,
        }
    }

    fn selected_result() -> RenameSearchResult {
        RenameSearchResult {
            id: serde_json::json!("series:456"),
            name: "Selected Show".to_owned(),
            year: "2025".to_owned(),
            overview: String::new(),
            provider: "tmdb".to_owned(),
            format: "series".to_owned(),
            database_url: String::new(),
            display_name: "Selected Show".to_owned(),
            provider_display: "TMDB".to_owned(),
        }
    }

    #[tokio::test]
    async fn the_selected_result_owns_the_database_id() {
        let directory = tempfile::tempdir().unwrap();
        let runtime = MkvoRuntimeBuilder::new(directory.path(), directory.path().join("config"))
            .build()
            .unwrap();
        assert_eq!(
            runtime
                .rename_provider_for_result(&selected_result(), Some("tvdb"))
                .await
                .unwrap(),
            MetadataProvider::Tmdb,
        );
    }

    #[test]
    fn preview_assigns_natural_file_order_and_blocks_excess_rows_with_old_matches() {
        let mut files = [
            file("Unsorted 10 raw.mkv"),
            file("Unsorted 20 raw.mkv"),
            file("Unsorted 2 raw.mkv"),
            file("Known S02E01.mkv"),
        ];
        let episodes = [2, 3, 1].map(|episode| EpisodeMetadata {
            id: format!("episode-{episode}"),
            season: 2,
            episode,
            absolute_episode: None,
            title: format!("Episode {episode}"),
            aired_at: chrono::NaiveDate::from_ymd_opt(2025, 1, 4 - episode),
        });
        let request = RenamePreviewRequest {
            selected_result: selected_result(),
            scope_keys: vec!["season:2".into()],
            files: Vec::new(),
            provider: None,
            language: None,
            template: None,
            custom_series_title: String::new(),
            idempotency_key: None,
        };
        let provider = MetadataProvider::Tmdb;
        let fallback = assign_rename_episodes(&mut files, &episodes, &request, provider);
        let key = IdempotencyKey::generate();
        let plan = RenamePlanner
            .build_plan(RenamePlanRequest {
                files: files.to_vec(),
                template: "{series} - S{season:00}E{episode:00}".to_owned(),
                provider: Some(provider),
                check_existing_files: false,
                existing_paths: BTreeSet::new(),
                source_access: BTreeMap::new(),
                existing_parents: BTreeSet::new(),
                authorized_roots: Vec::new(),
                settings_fingerprint: String::new(),
                expires_in_seconds: 900,
                idempotency_key: key.clone(),
            })
            .unwrap();
        let response =
            rename_preview_response(&plan, scope_rows(&episodes), key, &files, &fallback);
        assert_eq!(response.items[0].detected, "S02E01");
        assert_eq!(response.items[1].current_file_name, "Unsorted 2 raw.mkv");
        assert_eq!(
            response.items[1].new_file_name,
            "Selected Show - S02E03.mkv"
        );
        assert_eq!(response.items[1].detected, "Database order → S02E03");
        assert_eq!(response.items[1].confidence, "Review");
        assert_eq!(
            response.items[2].new_file_name,
            "Selected Show - S02E02.mkv"
        );
        assert!(!response.items[3].can_apply);
        assert!(
            response.items[3]
                .status
                .contains("No provider episode matched")
        );
        assert!(files[3].provider_match.is_none());
        assert!(files[3].episode.is_none());
    }
}

fn rename_apply_selection(
    plan: &RenamePlan,
    rows: &[mkvo_contracts::RenamePreviewRow],
) -> RuntimeResult<BTreeSet<String>> {
    let mut selected = BTreeSet::new();
    if rows.is_empty() {
        // Older callers submit only the immutable plan reference.
        selected.extend(
            plan.payload
                .items
                .iter()
                .filter(|item| item.can_apply())
                .map(|item| path_key(&item.source)),
        );
    } else {
        let sources: BTreeMap<_, _> = plan
            .payload
            .items
            .iter()
            .map(|item| (path_key(&item.source), item))
            .collect();
        let mut seen = BTreeSet::new();
        for row in rows {
            let key = path_key(Path::new(&row.source_path));
            let Some(item) = sources.get(&key) else {
                return Err(RuntimeError::invalid(format!(
                    "File is not in the rename preview: {}",
                    row.source_path
                )));
            };
            if !seen.insert(key.clone()) {
                return Err(RuntimeError::invalid(format!(
                    "File occurs more than once in the rename selection: {}",
                    row.source_path
                )));
            }
            if row.selected {
                if !item.can_apply() {
                    return Err(RuntimeError::invalid(format!(
                        "Selected file cannot be renamed: {}",
                        row.source_path
                    )));
                }
                selected.insert(key);
            }
        }
    }
    if selected.is_empty() {
        return Err(RuntimeError::invalid(
            "Select at least one applicable rename.",
        ));
    }
    if plan
        .payload
        .items
        .iter()
        .filter(|item| selected.contains(&path_key(&item.source)))
        .count()
        != selected.len()
    {
        return Err(RuntimeError::invalid(
            "Rename preview contains duplicate source paths. Build a new preview.",
        ));
    }
    Ok(selected)
}

fn matches_rename_replay(
    plan: &RenamePlan,
    selected: &BTreeSet<String>,
    journal: &mkvo_application::JournalRecord,
) -> bool {
    if u64::try_from(selected.len()).ok() != Some(journal.step) {
        return false;
    }
    if journal.items.is_empty() {
        // Older completed journals recorded a move count and always applied
        // every applicable row in the stored plan.
        return selected.len() == plan.payload.rename_count();
    }
    journal.items.len() == selected.len()
        && journal
            .items
            .iter()
            .filter(|item| item.status == mkvo_application::JournalItemStatus::Completed)
            .map(|item| path_key(Path::new(&item.key)))
            .collect::<BTreeSet<_>>()
            == *selected
}

#[cfg(test)]
mod apply_tests {
    use std::sync::Arc;

    use mkvo_contracts::{ApiErrorCode, RenamePreviewRow};

    use super::*;
    use crate::{MemorySecretStore, MkvoRuntimeBuilder};

    async fn rename_fixture() -> (tempfile::TempDir, MkvoRuntime, RenamePlan) {
        let directory = tempfile::tempdir().unwrap();
        let media = directory.path().join("media");
        std::fs::create_dir(&media).unwrap();
        let runtime = MkvoRuntimeBuilder::new(&media, directory.path().join("config"))
            .secret_store(Arc::new(MemorySecretStore::new()))
            .build()
            .unwrap();
        let mut files = Vec::new();
        for name in ["first.mkv", "second.mkv"] {
            let path = media.join(name);
            std::fs::write(&path, name).unwrap();
            let fingerprint = runtime
                .dependencies()
                .file_system
                .fingerprint(&path)
                .await
                .unwrap();
            files.push(MediaFile {
                path: fingerprint.path.clone(),
                original_file_name: None,
                watch_root: None,
                relative_path: None,
                fingerprint,
                container: ContainerMetadata::default(),
                tracks: Vec::new(),
                attachments: Vec::new(),
                episode: None,
                provider_match: None,
                status: MediaStatus::Ready,
            });
        }
        let settings = runtime.dependencies().settings.load().await.unwrap().0;
        let plan = RenamePlanner
            .build_plan(RenamePlanRequest {
                files,
                template: "{title} - renamed".to_owned(),
                provider: None,
                check_existing_files: false,
                existing_paths: BTreeSet::new(),
                source_access: BTreeMap::new(),
                existing_parents: BTreeSet::new(),
                authorized_roots: runtime.authorized_root_paths(),
                settings_fingerprint: stable_fingerprint(&settings).unwrap(),
                expires_in_seconds: 60,
                idempotency_key: IdempotencyKey::generate(),
            })
            .unwrap();
        runtime.persist_plan(&plan).await.unwrap();
        (directory, runtime, plan)
    }

    fn apply_request(plan: &RenamePlan, selected: [bool; 2]) -> RenameApplyRequest {
        RenameApplyRequest {
            items: plan
                .payload
                .items
                .iter()
                .zip(selected)
                .map(|(item, selected)| RenamePreviewRow {
                    selected,
                    source_path: display_path(&item.source),
                    current_file_name: file_name(&item.source),
                    detected: String::new(),
                    episode_name: String::new(),
                    new_file_name: "client-supplied target.mkv".to_owned(),
                    confidence: String::new(),
                    status: String::new(),
                    can_apply: false,
                })
                .collect(),
            plan_id: Some(plan.metadata.id),
            plan_fingerprint: Some(plan.metadata.fingerprint.clone()),
            idempotency_key: Some(plan.metadata.idempotency_key.clone()),
            ..Default::default()
        }
    }

    #[tokio::test]
    async fn applies_only_checked_rows_and_binds_replay_to_the_selection() {
        let (_directory, runtime, plan) = rename_fixture().await;
        let first = &plan.payload.items[0];
        let second = &plan.payload.items[1];
        std::fs::write(&second.source, b"changed after the preview").unwrap();
        let request = apply_request(&plan, [true, false]);
        let applied = runtime.apply_rename_preview(request.clone()).await.unwrap();
        assert_eq!(applied.status, "Rename complete: 1 renamed, 1 skipped");
        assert_eq!(applied.items[0].source_path, display_path(&first.target));
        assert_eq!(applied.items[1].source_path, display_path(&second.source));
        assert_eq!(applied.items[1].status, "Skipped");
        assert!(first.target.exists());
        assert!(!first.source.exists());
        assert!(second.source.exists());
        assert!(!second.target.exists());

        let replay = runtime.apply_rename_preview(request).await.unwrap();
        assert_eq!(replay.items, applied.items);
        assert!(replay.summary.contains("idempotent replay"));
        let conflict = runtime
            .apply_rename_preview(apply_request(&plan, [false, true]))
            .await
            .unwrap_err();
        assert_eq!(conflict.code, ApiErrorCode::Conflict);

        let journal = runtime
            .dependencies()
            .journal
            .get(&plan.metadata.idempotency_key)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(journal.step, 1);
        assert_eq!(journal.items.len(), 1);
        assert_eq!(journal.items[0].key, first.source.to_string_lossy());
        assert_eq!(journal.resources.len(), 2);
        let batches = runtime.get_rename_batches().await.unwrap();
        assert_eq!(batches.batches.len(), 1);
        assert_eq!(batches.batches[0].total_files, 1);
    }

    #[tokio::test]
    async fn rejects_an_invalid_selection_and_accepts_legacy_plan_only_requests() {
        let (_directory, runtime, plan) = rename_fixture().await;
        let none = apply_request(&plan, [false, false]);
        let error = runtime
            .apply_rename_preview(none.clone())
            .await
            .unwrap_err();
        assert_eq!(error.code, ApiErrorCode::InvalidRequest);

        let mut unknown = apply_request(&plan, [true, false]);
        unknown.items[0].source_path.push_str(".unknown");
        let error = runtime.apply_rename_preview(unknown).await.unwrap_err();
        assert_eq!(error.code, ApiErrorCode::InvalidRequest);

        let mut duplicate = apply_request(&plan, [true, false]);
        duplicate.items.push(duplicate.items[0].clone());
        let error = runtime.apply_rename_preview(duplicate).await.unwrap_err();
        assert_eq!(error.code, ApiErrorCode::InvalidRequest);

        let applied = runtime
            .apply_rename_preview(RenameApplyRequest {
                items: Vec::new(),
                ..none
            })
            .await
            .unwrap();
        assert_eq!(applied.status, "Rename complete: 2 renamed, 0 skipped");
    }
}
