//! Authorized-root validation and resilient filesystem watching.

mod adapter;
mod paths;
mod reconcile;
mod watcher;

pub use adapter::{LocalFileSystem, LocalMediaCatalog, WatchService};
pub use mkvo_application::scan::is_supported_media_path;

pub use paths::{
    AccessMode, AuthorizedPath, AuthorizedRoot, AuthorizedRoots, PathAuthorizationError,
};
pub use reconcile::{
    FileIdentity, ReconcileChange, ReconcileChangeKind, Snapshot, SnapshotError, diff_snapshots,
    snapshot_roots,
};
pub use watcher::{
    WatchEvent, WatchEventKind, WatchHandle, WatchMode, WatchOptions, WatchStartError,
};
