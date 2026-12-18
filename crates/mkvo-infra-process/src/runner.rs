use std::{ffi::OsString, path::PathBuf, process::Stdio, time::Duration};

use thiserror::Error;
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::Command,
    sync::mpsc,
};
use tokio_util::sync::CancellationToken;

const DEFAULT_OUTPUT_LIMIT: usize = 16 * 1024 * 1024;
const EVENT_LINE_LIMIT: usize = 64 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OutputStream {
    Stdout,
    Stderr,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcessEvent {
    pub stream: OutputStream,
    pub line: String,
}

#[derive(Debug, Clone)]
pub struct ProcessSpec {
    pub executable: PathBuf,
    pub args: Vec<OsString>,
    pub current_dir: Option<PathBuf>,
    pub timeout: Option<Duration>,
    pub output_limit: usize,
}

impl ProcessSpec {
    pub fn new(executable: impl Into<PathBuf>) -> Self {
        Self {
            executable: executable.into(),
            args: Vec::new(),
            current_dir: None,
            timeout: None,
            output_limit: DEFAULT_OUTPUT_LIMIT,
        }
    }

    pub fn arg(mut self, arg: impl Into<OsString>) -> Self {
        self.args.push(arg.into());
        self
    }

    pub fn args<I, S>(mut self, args: I) -> Self
    where
        I: IntoIterator<Item = S>,
        S: Into<OsString>,
    {
        self.args.extend(args.into_iter().map(Into::into));
        self
    }

    pub fn current_dir(mut self, path: impl Into<PathBuf>) -> Self {
        self.current_dir = Some(path.into());
        self
    }

    pub const fn timeout(mut self, timeout: Duration) -> Self {
        self.timeout = Some(timeout);
        self
    }

    pub const fn output_limit(mut self, bytes: usize) -> Self {
        self.output_limit = bytes;
        self
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProcessOutput {
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
    pub stdout_truncated: bool,
    pub stderr_truncated: bool,
}

impl ProcessOutput {
    pub const fn success(&self) -> bool {
        matches!(self.exit_code, Some(0))
    }
}

#[derive(Debug, Error)]
pub enum ProcessError {
    #[error("the executable path is empty")]
    EmptyExecutable,
    #[error("could not start external tool `{executable}`: {source}")]
    Start {
        executable: PathBuf,
        #[source]
        source: std::io::Error,
    },
    #[error("external tool I/O failed: {0}")]
    Io(#[from] std::io::Error),
    #[error("external tool task failed: {0}")]
    Join(#[from] tokio::task::JoinError),
    #[error("external tool execution was cancelled")]
    Cancelled,
    #[error("external tool exceeded its {0:?} timeout")]
    TimedOut(Duration),
}

#[derive(Debug, Clone, Default)]
pub struct ProcessRunner;

impl ProcessRunner {
    pub async fn run(
        &self,
        spec: ProcessSpec,
        cancellation: CancellationToken,
    ) -> Result<ProcessOutput, ProcessError> {
        self.run_streaming(spec, cancellation, None).await
    }

    pub async fn run_streaming(
        &self,
        spec: ProcessSpec,
        cancellation: CancellationToken,
        events: Option<mpsc::Sender<ProcessEvent>>,
    ) -> Result<ProcessOutput, ProcessError> {
        if spec.executable.as_os_str().is_empty() {
            return Err(ProcessError::EmptyExecutable);
        }
        if cancellation.is_cancelled() {
            return Err(ProcessError::Cancelled);
        }

        let mut command = Command::new(&spec.executable);
        command
            .args(&spec.args)
            // Media paths and mkvmerge's JSON diagnostics are UTF-8. The
            // Debian slim image may otherwise inherit a C locale, which can
            // truncate non-ASCII filenames such as "Bon Appétit".
            .env("LANG", "C.UTF-8")
            .env("LC_ALL", "C.UTF-8")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .kill_on_drop(true);
        // A release desktop host uses the Windows GUI subsystem, but console
        // executables such as ffmpeg and mkvmerge otherwise create a transient
        // console window every time MKVO probes or runs them. Keep child tools
        // fully headless; their output is already captured through pipes.
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.as_std_mut().creation_flags(CREATE_NO_WINDOW);
        }
        if let Some(current_dir) = &spec.current_dir {
            command.current_dir(current_dir);
        }

        let mut child = command.spawn().map_err(|source| ProcessError::Start {
            executable: spec.executable.clone(),
            source,
        })?;
        let stdout = child.stdout.take().expect("stdout is configured as piped");
        let stderr = child.stderr.take().expect("stderr is configured as piped");

        let stdout_capture = capture_stream(
            stdout,
            OutputStream::Stdout,
            spec.output_limit,
            events.clone(),
        );
        let stderr_capture =
            capture_stream(stderr, OutputStream::Stderr, spec.output_limit, events);
        let collect = async { tokio::try_join!(child.wait(), stdout_capture, stderr_capture) };
        let deadline = async {
            if let Some(timeout) = spec.timeout {
                tokio::time::sleep(timeout).await;
                timeout
            } else {
                std::future::pending().await
            }
        };
        let result = tokio::select! {
            biased;
            () = cancellation.cancelled() => Err(ProcessError::Cancelled),
            timeout = deadline => Err(ProcessError::TimedOut(timeout)),
            result = collect => result.map_err(ProcessError::from),
        };
        let (exit_status, stdout, stderr) = match result {
            Ok(output) => output,
            Err(error) => {
                terminate(&mut child).await;
                return Err(error);
            }
        };
        Ok(ProcessOutput {
            exit_code: exit_status.code(),
            stdout: String::from_utf8_lossy(&stdout.bytes).into_owned(),
            stderr: String::from_utf8_lossy(&stderr.bytes).into_owned(),
            stdout_truncated: stdout.truncated,
            stderr_truncated: stderr.truncated,
        })
    }
}

async fn terminate(child: &mut tokio::process::Child) {
    if let Err(error) = child.kill().await {
        tracing::debug!(%error, "external tool was already stopped or could not be killed");
    }
    let _ = child.wait().await;
}

struct CapturedBytes {
    bytes: Vec<u8>,
    truncated: bool,
}

async fn capture_stream(
    mut stream: impl AsyncRead + Unpin,
    kind: OutputStream,
    limit: usize,
    events: Option<mpsc::Sender<ProcessEvent>>,
) -> Result<CapturedBytes, std::io::Error> {
    let mut bytes = Vec::with_capacity(limit.min(64 * 1024));
    let mut line = Vec::new();
    let mut line_truncated = false;
    let mut truncated = false;
    let mut buffer = [0_u8; 8192];

    loop {
        let count = stream.read(&mut buffer).await?;
        if count == 0 {
            break;
        }
        let chunk = &buffer[..count];
        let remaining = limit - bytes.len();
        bytes.extend_from_slice(&chunk[..count.min(remaining)]);
        truncated |= count > remaining;

        if let Some(sender) = &events {
            for part in chunk.split_inclusive(|byte| *byte == b'\n') {
                let remaining = EVENT_LINE_LIMIT - line.len();
                line.extend_from_slice(&part[..part.len().min(remaining)]);
                line_truncated |= part.len() > remaining;
                if part.ends_with(b"\n") {
                    send_line(sender, kind, &line, line_truncated);
                    line.clear();
                    line_truncated = false;
                }
            }
        }
    }
    if let Some(sender) = &events
        && !line.is_empty()
    {
        send_line(sender, kind, &line, line_truncated);
    }
    Ok(CapturedBytes { bytes, truncated })
}

fn send_line(
    sender: &mpsc::Sender<ProcessEvent>,
    stream: OutputStream,
    bytes: &[u8],
    truncated: bool,
) {
    let mut line = String::from_utf8_lossy(bytes)
        .trim_end_matches(['\r', '\n'])
        .to_owned();
    if truncated {
        line.push('…');
    }
    let _ = sender.try_send(ProcessEvent { stream, line });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn capture_bounds_long_lines_and_preserves_later_events() {
        let (sender, mut receiver) = mpsc::channel(3);
        let mut output = vec![b'x'; EVENT_LINE_LIMIT + 5];
        output.extend_from_slice(b"\r\nlast line");
        let captured = capture_stream(output.as_slice(), OutputStream::Stdout, 3, Some(sender))
            .await
            .unwrap();
        assert_eq!(captured.bytes, b"xxx");
        assert!(captured.truncated);
        let first = receiver.try_recv().unwrap();
        assert_eq!(first.line.chars().count(), EVENT_LINE_LIMIT + 1);
        assert!(first.line.ends_with('…'));
        assert_eq!(receiver.try_recv().unwrap().line, "last line");
    }

    #[test]
    fn process_spec_preserves_argument_boundaries() {
        let spec = ProcessSpec::new("mkvmerge")
            .arg("--identify")
            .arg("a file; rm -rf never.mkv");

        assert_eq!(spec.args.len(), 2);
        assert_eq!(spec.args[1], OsString::from("a file; rm -rf never.mkv"));
    }

    #[test]
    fn process_output_success_requires_zero_exit_code() {
        let output = ProcessOutput {
            exit_code: Some(0),
            stdout: String::new(),
            stderr: String::new(),
            stdout_truncated: false,
            stderr_truncated: false,
        };
        assert!(output.success());
    }
}
