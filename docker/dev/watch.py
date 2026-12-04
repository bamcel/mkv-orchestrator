"""Poll Rust inputs so SMB saves trigger a rebuild without host tooling."""
import os
from pathlib import Path
import signal
import subprocess
import time

process = None
stopping = False


def stop_child():
    global process
    if process is not None and process.poll() is None:
        os.killpg(process.pid, signal.SIGTERM)
        try:
            process.wait(timeout=10)
        except subprocess.TimeoutExpired:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait()


def shutdown(*_):
    global stopping
    stopping = True


def snapshot():
    paths = [Path("Cargo.toml"), Path("Cargo.lock")]
    for root in ("apps/server", "crates", ".cargo"):
        paths.extend(p for p in Path(root).rglob("*") if p.is_file())
    return {str(p): (p.stat().st_mtime_ns, p.stat().st_size) for p in paths if p.exists()}


signal.signal(signal.SIGTERM, shutdown)
signal.signal(signal.SIGINT, shutdown)
previous = None
try:
    while not stopping:
        current = snapshot()
        if current != previous:
            stop_child()
            print("Rust inputs changed; rebuilding and restarting mkvo-server", flush=True)
            process = subprocess.Popen(
                ["cargo", "run", "--locked", "--package", "mkvo-server"],
                start_new_session=True,
            )
            previous = current
        time.sleep(1)
finally:
    stop_child()
