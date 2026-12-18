use std::collections::BTreeSet;
use std::path::Path;

use mkvo_application::{parse_episode_number, parse_season_episode, try_match_absolute_episode};
use mkvo_contracts::RenameScopeRow;
use mkvo_domain::{EpisodeMetadata, ExternalSubtitle, RemuxMode, RemuxPlanItem, TrackKind};

pub(super) fn selected_seasons(keys: &[String]) -> BTreeSet<u32> {
    keys.iter()
        .filter_map(|key| key.strip_prefix("season:"))
        .filter_map(|value| value.parse().ok())
        .collect()
}

pub(super) fn scope_rows(episodes: &[EpisodeMetadata]) -> Vec<RenameScopeRow> {
    let mut seasons: Vec<_> = episodes.iter().map(|episode| episode.season).collect();
    seasons.sort_unstable();
    seasons.dedup();
    let mut rows = vec![RenameScopeRow {
        key: "all".to_owned(),
        label: format!("All episodes ({})", episodes.len()),
        is_selected: true,
    }];
    rows.extend(seasons.into_iter().map(|season| RenameScopeRow {
        key: format!("season:{season}"),
        label: format!("Season {season}"),
        is_selected: false,
    }));
    rows
}

pub(super) fn match_episode_for_file<'a>(
    file_name: &str,
    episodes: &'a [EpisodeMetadata],
    selected_seasons: &BTreeSet<u32>,
) -> Option<&'a EpisodeMetadata> {
    let in_scope = |episode: &&EpisodeMetadata| {
        selected_seasons.is_empty() || selected_seasons.contains(&episode.season)
    };

    if let Some((season, number)) = parse_season_episode(file_name) {
        return episodes
            .iter()
            .filter(in_scope)
            .find(|episode| episode.season == season && episode.episode == number);
    }

    let number = rename_episode_number(file_name)?;
    let mut matches = episodes
        .iter()
        .filter(in_scope)
        .filter(|episode| episode.episode == number);
    let matched = matches.next();
    if matched.is_some() && matches.next().is_none() {
        return matched;
    }

    // Anime releases commonly use one continuously increasing episode number
    // instead of season/episode notation. When that number is ambiguous (or no
    // season contains it), treat it as a one-based position in the provider's
    // regular episode order: 1 = S01E01, then continue across seasons. A
    // concrete season scope remains authoritative and must not be silently
    // reinterpreted as an all-series absolute number.
    if !selected_seasons.is_empty() {
        return None;
    }
    let absolute = try_match_absolute_episode(episodes, Some(number))?;
    episodes
        .iter()
        .find(|episode| episode.id == absolute.episode.id)
}

#[derive(Clone, Copy)]
pub(super) struct RenameEpisodeMatch<'a> {
    pub episode: &'a EpisodeMetadata,
    pub by_database_order: bool,
}

/// Files arrive in natural filename order. Reserve automatic matches before
/// assigning unmatched files to the remaining episodes in the selected scope.
pub(super) fn scoped_episode_matches<'a>(
    names: &[String],
    episodes: &'a [EpisodeMetadata],
    seasons: &BTreeSet<u32>,
) -> Vec<Option<RenameEpisodeMatch<'a>>> {
    let candidates = names
        .iter()
        .map(|name| {
            (
                parse_season_episode(name).is_some(),
                match_episode_for_file(name, episodes, seasons),
            )
        })
        .collect::<Vec<_>>();
    let mut matches = vec![None; names.len()];
    let mut used = BTreeSet::new();
    // An explicit season/episode match wins over a filename that only exposes
    // an episode number. Extra files for the same slot are left for review.
    for explicit in [true, false] {
        for (matched, &(has_season, candidate)) in matches.iter_mut().zip(&candidates) {
            if has_season == explicit
                && let Some(episode) = candidate
                && used.insert((episode.season, episode.episode))
            {
                *matched = Some(RenameEpisodeMatch {
                    episode,
                    by_database_order: false,
                });
            }
        }
    }
    let has_regular_episodes = episodes.iter().any(|episode| episode.season > 0);
    let mut remaining = episodes
        .iter()
        .filter(|episode| {
            (if seasons.is_empty() {
                !has_regular_episodes || episode.season > 0
            } else {
                seasons.contains(&episode.season)
            }) && !used.contains(&(episode.season, episode.episode))
        })
        .collect::<Vec<_>>();
    remaining.sort_by_key(|episode| {
        (
            episode.season,
            episode.episode,
            episode.aired_at.is_none(),
            episode.aired_at,
            episode.id.as_str(),
        )
    });
    remaining.dedup_by_key(|episode| (episode.season, episode.episode));
    // Keep database numbering as the order when dates are incomplete. A
    // partial set of dates can't reliably position the undated episodes.
    if remaining.iter().all(|episode| episode.aired_at.is_some()) {
        remaining.sort_by_key(|episode| episode.aired_at);
    }
    let mut remaining = remaining.into_iter();
    for (matched, (_, candidate)) in matches.iter_mut().zip(candidates) {
        if candidate.is_none() {
            *matched = remaining.next().map(|episode| RenameEpisodeMatch {
                episode,
                by_database_order: true,
            });
        }
    }
    matches
}

/// Extract an episode number for rename matching.
///
/// The shared parser intentionally requires an episode marker or numeric
/// bracket. Rename additionally accepts the common release form `Title - 55`,
/// including bracketed release tags after the episode number. Keeping this
/// rule here avoids making library audits mistake unrelated numbers for episode
/// identities.
pub(super) fn rename_episode_number(file_name: &str) -> Option<u32> {
    parse_episode_number(file_name).or_else(|| {
        let stem = Path::new(file_name).file_stem()?.to_string_lossy();
        let suffix = stem
            .split(" - ")
            .skip(1)
            .find_map(|part| {
                let part = part.trim();
                let end = part
                    .find(|character: char| !character.is_ascii_digit())
                    .unwrap_or(part.len());
                let number = &part[..end];
                let tail = part[end..].trim();
                (!number.is_empty() && (tail.is_empty() || tail.starts_with('['))).then_some(number)
            })
            .or_else(|| {
                // Fansub releases also use "Series 01 [quality] [checksum]".
                // Read the final token before the first trailing metadata block,
                // while ignoring a leading release-group block.
                let title = if stem.starts_with('[') {
                    stem.split_once(']')?.1.trim()
                } else {
                    &stem
                };
                let title = title.split('[').next()?.trim();
                let token = title.split_whitespace().last()?;
                token
                    .bytes()
                    .all(|byte| byte.is_ascii_digit())
                    .then_some(token)
            })?;
        (!suffix.is_empty()
            && suffix.len() <= 4
            && suffix.bytes().all(|byte| byte.is_ascii_digit()))
        .then(|| suffix.parse().ok())
        .flatten()
    })
}

pub(super) fn track_kind_label(kind: TrackKind) -> &'static str {
    match kind {
        TrackKind::Video => "Video",
        TrackKind::Audio => "Audio",
        TrackKind::Subtitle => "Subtitle",
        TrackKind::Buttons => "Buttons",
        TrackKind::Other => "Track",
    }
}

pub(super) fn remux_mode_label(mode: RemuxMode) -> &'static str {
    match mode {
        RemuxMode::Remux => "Remux",
        RemuxMode::ConvertToMkv => "Convert to MKV",
        RemuxMode::MuxSubtitles => "Mux subtitles",
        RemuxMode::ExtractSubtitles => "Extract subtitles",
    }
}

pub(super) fn remux_tool_name(mode: RemuxMode) -> &'static str {
    if mode == RemuxMode::ExtractSubtitles {
        "mkvextract"
    } else {
        "mkvmerge"
    }
}

pub(super) fn remux_description(item: &RemuxPlanItem) -> String {
    let operation = match item.mode {
        RemuxMode::ExtractSubtitles => {
            format!("Extract {} subtitle track(s)", item.extract_tracks.len())
        }
        RemuxMode::MuxSubtitles => format!(
            "Remux with {} matching external subtitle(s):\n{}",
            item.external_subtitles.len(),
            external_subtitle_list(&item.external_subtitles)
        ),
        RemuxMode::ConvertToMkv => "Losslessly copy streams into MKV".to_owned(),
        RemuxMode::Remux if !item.subtitle_transforms.is_empty() => {
            let converted = item
                .subtitle_transforms
                .iter()
                .filter(|track| track.source_format.eq_ignore_ascii_case("srt"))
                .count();
            if converted > 0 {
                format!(
                    "Format {} text subtitle track(s), converting {converted} SRT track(s) to ASS",
                    item.subtitle_transforms.len()
                )
            } else {
                format!(
                    "Restyle {} ASS/SSA subtitle track(s)",
                    item.subtitle_transforms.len()
                )
            }
        }
        RemuxMode::Remux if !item.track_order_ids.is_empty() => {
            format!(
                "Reorder {} track(s) to match the template",
                item.track_order_ids.len()
            )
        }
        RemuxMode::Remux => format!("Keep {} selected track(s)", item.selected_track_ids.len()),
    };
    if !same_path(&item.source, &item.final_output) {
        format!("{operation}\nOutput: {}", file_name(&item.final_output))
    } else {
        operation
    }
}

fn external_subtitle_list(subtitles: &[ExternalSubtitle]) -> String {
    subtitles
        .iter()
        .map(|subtitle| {
            let mut details = Vec::new();
            if !subtitle.language.trim().is_empty() {
                details.push(subtitle.language.trim().to_owned());
            }
            if let Some(name) = subtitle
                .name
                .as_deref()
                .map(str::trim)
                .filter(|name| !name.is_empty())
            {
                details.push(name.to_owned());
            }
            if subtitle.default {
                details.push("default".to_owned());
            }
            if subtitle.forced {
                details.push("forced".to_owned());
            }

            let suffix = if details.is_empty() {
                String::new()
            } else {
                format!(" ({})", details.join(" · "))
            };
            format!("• {}{suffix}", file_name(&subtitle.path))
        })
        .collect::<Vec<_>>()
        .join("\n")
}

pub(super) fn redacted_remux_command(item: &RemuxPlanItem) -> String {
    format!(
        "{} [structured arguments] \"{}\"",
        remux_tool_name(item.mode),
        item.source.display()
    )
}

pub(super) fn same_path(left: &Path, right: &Path) -> bool {
    mkvo_application::paths::path_key(left) == mkvo_application::paths::path_key(right)
}

pub(super) fn file_name(path: &Path) -> String {
    path.file_name()
        .map_or_else(String::new, |value| value.to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn episode(season: u32, number: u32, title: &str) -> EpisodeMetadata {
        EpisodeMetadata {
            id: format!("{season}-{number}"),
            season,
            episode: number,
            absolute_episode: None,
            title: title.to_owned(),
            aired_at: None,
        }
    }

    #[test]
    fn generic_fallback_uses_provider_order_without_an_exact_file_count() {
        let episodes = vec![
            episode(0, 1, "Special"),
            episode(1, 2, "Second"),
            episode(1, 1, "First"),
            episode(2, 1, "Third"),
        ];
        let names = ["Unknown A.mkv", "Unknown B.mkv"].map(str::to_owned);
        let matches = scoped_episode_matches(&names, &episodes, &BTreeSet::new());
        assert_eq!(
            matches
                .iter()
                .map(|matched| matched.map(|m| (m.episode.season, m.episode.episode)))
                .collect::<Vec<_>>(),
            vec![Some((1, 1)), Some((1, 2))]
        );
    }

    #[test]
    fn specials_fall_back_to_selected_season_order_without_an_exact_count() {
        let episodes = vec![
            episode(1, 1, "Regular"),
            episode(0, 3, "Third"),
            episode(0, 1, "First"),
            episode(0, 2, "Second"),
            episode(0, 4, "Fourth"),
        ];
        let names = ["Special A.mkv", "Special B.mkv", "Special C.mkv"].map(str::to_owned);
        let matches = scoped_episode_matches(&names, &episodes, &BTreeSet::from([0]));
        assert_eq!(
            matches
                .iter()
                .map(|matched| matched.map(|m| (m.episode.season, m.episode.episode)))
                .collect::<Vec<_>>(),
            vec![Some((0, 1)), Some((0, 2)), Some((0, 3))]
        );
    }

    #[test]
    fn all_episodes_falls_back_to_specials_when_they_are_the_only_episodes() {
        let episodes = [episode(0, 2, "Second"), episode(0, 1, "First")];
        let names = ["Special A.mkv", "Special B.mkv"].map(str::to_owned);
        let matches = scoped_episode_matches(&names, &episodes, &BTreeSet::new());
        assert_eq!(matches[0].unwrap().episode.episode, 1);
        assert_eq!(matches[1].unwrap().episode.episode, 2);
    }

    #[test]
    fn ordered_fallback_reserves_automatic_matches_and_stays_in_scope() {
        let episodes = vec![
            episode(0, 1, "First"),
            episode(0, 2, "Second"),
            episode(1, 1, "Regular"),
        ];
        let names = ["Special A.mkv", "Series S00E01.mkv", "Special B.mkv"].map(str::to_owned);
        let matches = scoped_episode_matches(&names, &episodes, &BTreeSet::from([0]));
        assert_eq!(
            matches
                .iter()
                .map(|matched| matched.map(|m| (m.episode.season, m.episode.episode)))
                .collect::<Vec<_>>(),
            vec![Some((0, 2)), Some((0, 1)), None]
        );
    }

    #[test]
    fn multi_season_filename_matches_its_encoded_season() {
        let episodes = vec![episode(1, 1, "Pilot"), episode(6, 1, "Essential")];
        let matched = match_episode_for_file(
            "Superstore (2015) - S06E01 - Essential.mkv",
            &episodes,
            &BTreeSet::new(),
        )
        .expect("season six match");
        assert_eq!((matched.season, matched.episode), (6, 1));
        assert_eq!(matched.title, "Essential");
    }

    #[test]
    fn database_order_uses_air_dates_and_only_available_slots_in_scope() {
        let dated = |season, number, day| EpisodeMetadata {
            aired_at: chrono::NaiveDate::from_ymd_opt(2025, 1, day),
            ..episode(season, number, "Episode")
        };
        let episodes = [
            dated(2, 2, 20),
            dated(2, 3, 10),
            dated(1, 1, 1),
            dated(2, 1, 15),
            dated(2, 3, 11),
        ];
        let names = [
            "Unlabelled A.mkv",
            "Known S02E01.mkv",
            "Outside scope S08E01.mkv",
            "Unlabelled B.mkv",
        ]
        .map(str::to_owned);
        let matches = scoped_episode_matches(&names, &episodes, &BTreeSet::from([2]));
        assert_eq!(
            matches
                .iter()
                .map(|matched| matched.map(|m| (m.episode.episode, m.by_database_order)))
                .collect::<Vec<_>>(),
            vec![Some((3, true)), Some((1, false)), Some((2, true)), None]
        );
    }

    #[test]
    fn incomplete_dates_keep_season_and_episode_order() {
        let episodes = [
            EpisodeMetadata {
                aired_at: chrono::NaiveDate::from_ymd_opt(2025, 1, 1),
                ..episode(2, 1, "Early date")
            },
            episode(1, 1, "No date"),
        ];
        let names = ["Unknown A.mkv", "Unknown B.mkv"].map(str::to_owned);
        let matches = scoped_episode_matches(&names, &episodes, &BTreeSet::new());
        assert_eq!(
            matches
                .iter()
                .map(|matched| matched.map(|m| m.episode.season))
                .collect::<Vec<_>>(),
            vec![Some(1), Some(2)]
        );
    }

    #[test]
    fn duplicate_filename_matches_do_not_take_another_episodes_slot() {
        let episodes = [episode(1, 1, "First"), episode(1, 2, "Second")];
        let names = ["Episode 1.mkv", "Explicit S01E01.mkv", "Unknown.mkv"].map(str::to_owned);
        let matches = scoped_episode_matches(&names, &episodes, &BTreeSet::from([1]));
        assert!(matches[0].is_none());
        assert_eq!(matches[1].unwrap().episode.episode, 1);
        assert_eq!(matches[2].unwrap().episode.episode, 2);
        assert!(matches[2].unwrap().by_database_order);
    }

    #[test]
    fn an_unmatched_long_episode_number_is_not_truncated_into_a_direct_match() {
        let episodes = [episode(1, 1, "First"), episode(1, 123, "Later")];
        let names = ["Old S01E1234.mkv".to_owned()];
        let matched = scoped_episode_matches(&names, &episodes, &BTreeSet::from([1]))[0].unwrap();
        assert_eq!(matched.episode.episode, 1);
        assert!(matched.by_database_order);
    }

    #[test]
    fn episode_only_filename_must_be_unambiguous_in_scope() {
        let episodes = vec![episode(1, 1, "Pilot"), episode(6, 1, "Essential")];
        let release_order =
            match_episode_for_file("Superstore - Episode 1.mkv", &episodes, &BTreeSet::new())
                .expect("first regular episode by release order");
        assert_eq!((release_order.season, release_order.episode), (1, 1));

        let selected = BTreeSet::from([6]);
        let matched = match_episode_for_file("Superstore - Episode 1.mkv", &episodes, &selected)
            .expect("unique selected-season match");
        assert_eq!(matched.season, 6);
    }

    #[test]
    fn episode_only_filename_falls_back_to_cross_season_release_order() {
        let episodes = vec![
            episode(2, 2, "Fourth"),
            episode(1, 2, "Second"),
            episode(2, 1, "Third"),
            episode(1, 1, "First"),
        ];

        let matched = match_episode_for_file("Example Show - 3.mkv", &episodes, &BTreeSet::new())
            .expect("third regular episode");

        assert_eq!((matched.season, matched.episode), (2, 1));
        assert_eq!(matched.title, "Third");
    }

    #[test]
    fn explicit_season_episode_still_wins_over_release_order() {
        let episodes = vec![episode(1, 1, "First"), episode(2, 1, "Second season")];

        let matched =
            match_episode_for_file("Example Show - S02E01.mkv", &episodes, &BTreeSet::new())
                .expect("explicit season match");

        assert_eq!((matched.season, matched.episode), (2, 1));
    }

    #[test]
    fn trailing_release_number_is_a_rename_only_episode_number() {
        assert_eq!(
            rename_episode_number("[Anime Time] My Hero Academia - 55.mkv"),
            Some(55)
        );
        assert_eq!(
            rename_episode_number(
                "[sam] Ascendance of a Bookworm - 01 [BD 1080p FLAC] [BD4D712C] - SE.mkv"
            ),
            Some(1)
        );
        assert_eq!(rename_episode_number("Example Show - 20240.mkv"), None);
        assert_eq!(
            rename_episode_number(
                "[Asakura] Tensei Shitara Slime Datta Ken 01 [BDRip 1920x1080 x265 10bit FLAC] [DA6CE52F].mkv"
            ),
            Some(1)
        );
        assert_eq!(
            rename_episode_number("[Asakura] Tensei Shitara Slime Datta Ken 24.5 [BDRip].mkv"),
            None
        );
        assert_eq!(rename_episode_number("Example Show 55.mkv"), Some(55));
    }

    #[test]
    fn external_subtitle_list_names_every_matching_sidecar() {
        let subtitles = vec![
            ExternalSubtitle {
                path: "shows/Episode 01.eng.srt".into(),
                language: "eng".to_owned(),
                name: Some("English".to_owned()),
                default: true,
                forced: false,
            },
            ExternalSubtitle {
                path: "shows/Episode 01.jpn.forced.ass".into(),
                language: "jpn".to_owned(),
                name: None,
                default: false,
                forced: true,
            },
        ];

        assert_eq!(
            external_subtitle_list(&subtitles),
            "• Episode 01.eng.srt (eng · English · default)\n• Episode 01.jpn.forced.ass (jpn · forced)"
        );
    }
}
