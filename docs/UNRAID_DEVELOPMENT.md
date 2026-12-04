# Shared Unraid development

Open `\\192.168.1.100\projects\mkvo` on both computers using the existing
Secure SMB projects share and the brett account. This is the same checkout as
`/mnt/cache/projects/mkvo` on Unraid. Use one checkout and avoid editing the same
files concurrently. The initial branch is `main`; no commits or pushes are
needed to preview changes.

Connect Tailscale before opening the share from outside the LAN. Unraid's
advertised route is `192.168.1.100/32`. Outside-network laptop access must be
verified separately.

## Run on Unraid

Use the authenticated Unraid terminal at `http://192.168.1.100:8880`.
Run all commands below from `/mnt/cache/projects/mkvo`.

```sh
docker compose -f compose.dev.yml config --quiet
docker compose -f compose.dev.yml up -d --build
docker compose -f compose.dev.yml ps
docker compose -f compose.dev.yml logs -f --tail=80
docker compose -f compose.dev.yml stop
docker compose -f compose.dev.yml start
```

Preview: http://192.168.1.100:5174. The frontend proxies `/api` to
`backend:8080`; direct API diagnostics use http://192.168.1.100:7980/api/health.
Both published ports bind to the server's LAN IP. Keep access on LAN/Tailscale.

The Compose project is `mkvo-workspace`, with `frontend` and `backend` services
using `mkvo-development:local`. Node 22, Rust 1.88, Debian Bookworm, Python 3,
MKVToolNix, FFmpeg, OpenSSL and D-Bus build dependencies live inside the image.
Dependencies use the committed npm and Cargo lockfiles. Exact installed package
versions can be checked with `node --version`, `rustc --version`,
`mkvmerge --version` and `ffmpeg -version` inside the containers.

Frontend source saves hot-reload through Vite with polling enabled. Rust source
or Cargo manifest/lockfile saves are polled every second and restart `cargo run
--locked --package mkvo-server`. The API is briefly unavailable during a rebuild.
A failed Rust build remains visible in the logs and retries on the next edit.
Image/system-dependency changes require `up -d --build` again. A frontend lockfile
change requires restarting `frontend` to rerun `npm ci`.

Named Docker volumes hold node_modules, npm cache, Cargo cache, Rust target and
web build output. Processes run as Unraid UID 99/GID 100; startup adjusts only
the dedicated volume roots and config root. Runtime settings, credentials,
SQLite cache and history stay in `/mnt/user/appdata/mkvo-development/config`.
Only this backend uses that config directory.

Test media and downloads default to dedicated `media` and `downloads` folders
under `/mnt/user/appdata/mkvo-development`. Add copies of sample media there to
test editing. Optional host-path overrides are listed in `.env.example`; put
local values and any secrets in ignored `.env`. The production MKVOrchestrator
container on port 8886 and PosterView on 5173/7979 use separate data and services.

## Checks

```sh
docker compose -f compose.dev.yml exec -T --user 99:100 frontend npm test
docker compose -f compose.dev.yml exec -T --user 99:100 frontend npm run build
docker compose -f compose.dev.yml exec -T --user 99:100 backend cargo test --locked --workspace --exclude mkvo-desktop
docker compose -f compose.dev.yml exec -T --user 99:100 backend cargo build --locked --package mkvo-server --package mkvo-cli
```

The headless development image excludes Tauri GUI system dependencies; desktop
checks require a desktop build environment. Never use `down -v` to stop this
workspace because that removes dependency/build caches. Do not delete appdata.

## Initial verification

On setup, Compose configuration and image build passed, both services started,
and the backend became healthy. The dashboard reported ready, with direct and
proxied `/api/health` responses both returning `{"status":"ok"}`. A temporary
frontend text edit saved over SMB appeared in the open browser without a page
reload, then was restored. A Rust edit triggered a rebuild and server restart.
All 163 frontend tests passed and the frontend production build passed. The
headless Rust workspace tests and server/CLI build passed after correcting an
existing Windows-specific test fixture to use platform-native paths.

Observed tools: Docker 29.8.2, Compose 2.40.3, Git 2.56.0, Node 22.23.4,
Rust 1.88.0, Python 3.11.2, MKVToolNix 74.0.0 and FFmpeg 5.1.9.
Runtime config/database files were owned by UID 99/GID 100. Authentication is
disabled for this LAN development instance; no provider credentials or real
media were copied into it. Provider lookups and real-media operations therefore
still need your sample media and optional API keys. Outside-network laptop
access remains unverified. No changes were committed or pushed.
