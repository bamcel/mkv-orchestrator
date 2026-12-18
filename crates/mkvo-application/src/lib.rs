//! MKV Orchestrator use cases, ports, planners, and background-job ownership.

pub mod error;
pub mod jobs;
pub mod library;
pub mod paths;
pub mod ports;
pub mod propedit;
pub mod remux;
pub mod rename;
pub mod scan;
pub mod settings;

pub use error::*;
pub use jobs::*;
pub use library::*;
pub use paths::*;
pub use ports::*;
pub use propedit::*;
pub use remux::*;
pub use rename::*;
pub use scan::*;
pub use settings::*;

fn plan_expiry(
    now: chrono::DateTime<chrono::Utc>,
    seconds: u64,
    operation: &str,
) -> ApplicationResult<chrono::DateTime<chrono::Utc>> {
    if seconds == 0 {
        return Err(ApplicationError::InvalidRequest(format!(
            "{operation} plan expiration must be positive"
        )));
    }
    i64::try_from(seconds)
        .ok()
        .and_then(chrono::TimeDelta::try_seconds)
        .and_then(|duration| now.checked_add_signed(duration))
        .ok_or_else(|| {
            ApplicationError::InvalidRequest(format!("{operation} plan expiration is too large"))
        })
}

#[cfg(test)]
mod plan_expiry_tests {
    use super::*;

    #[test]
    fn rejects_unrepresentable_expiration() {
        let now = chrono::Utc::now();
        for seconds in [0, u64::MAX, 10_000_000_000_000] {
            assert!(matches!(
                plan_expiry(now, seconds, "rename"),
                Err(ApplicationError::InvalidRequest(_))
            ));
        }
        assert_eq!(
            plan_expiry(now, 60, "rename").unwrap() - now,
            chrono::TimeDelta::minutes(1)
        );
    }
}
