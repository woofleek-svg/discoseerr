# Contributing to Discoseerr

Thank you for contributing to Discoseerr! This guide covers local setup, Docker Compose usage, database migrations, backups, and verification commands.

## Prerequisites

- **Node.js 22+** (required for local development)
- **Docker with Compose v2** (required for containerized runs and deployment verification)
- A **Plex Media Server** and **Lidarr** instance only when testing live integrations

Keep all documentation, issues, and pull requests free of private hostnames, tokens, API keys, and internal infrastructure details.

## Local Development Setup

```bash
git clone https://github.com/woofleek-svg/discoseerr.git
cd discoseerr
npm ci
cp .env.example .env
npm run db:migrate
npm run dev
```

- The local development server listens on `http://localhost:3000`.
- When accessing the development server over a LAN hostname, set `ALLOWED_DEV_ORIGINS` in `.env` (comma-separated hostnames).
- Blank values for `PLEX_URL`, `PLEX_TOKEN`, `LIDARR_URL`, `LIDARR_API_KEY`, and `SESSION_SECRET` are intentional; you can configure them later in `/setup`, and a random persistent `SESSION_SECRET` is generated on first boot when left blank.
- Never commit `.env` or any real secrets.

## Docker Compose Setup

```bash
cp .env.example .env
docker compose up -d --build
```

- The app is exposed at `http://localhost:8687` by default (controlled by `APP_PORT` and `APP_URL` in `.env`; change both together when accessing from another machine).
- SQLite data is persisted in the `discoseerr-data` named volume at `/app/data/discoseerr.db`.
- `docker compose down` preserves the volume; `docker compose down -v` **deletes** all persisted data.

## Database Migrations & Backups

Prisma migrations live in `prisma/migrations` and are applied transactionally at container startup.

- Local migration deploy:
  ```bash
  npm run db:migrate
  ```
- Local schema push (rapid prototyping only):
  ```bash
  npm run db:push
  ```
- Back up the Docker named volume before schema upgrades:
  ```bash
  docker run --rm \
    -v discoseerr_discoseerr-data:/data:ro \
    -v "$(pwd):/backup" \
    alpine tar czf /backup/discoseerr-data-backup.tar.gz -C /data .
  ```
  (Check the actual volume name with `docker volume ls` if your Compose project name differs.)

## Verification Commands

Run the same checks configured in [`.github/workflows/ci.yml`](.github/workflows/ci.yml) before opening a pull request:

```bash
npm run typecheck
npm run lint
npm test -- --reporter=dot
npm run build
npm run audit:prod
docker compose config
docker build -t discoseerr:ci .
```

For live Lidarr verification against your own test instance (configured via `.env`), you can also run:

```bash
npm run lidarr:verify
```

## Pull Request Guidelines

- Keep pull requests focused on one clear change.
- Update documentation (`README.md`, `CONTRIBUTING.md`, etc.) when changing configuration, scripts, or deployment behavior.
- Note which checks you ran and any checks that could not be run locally.
- The in-process scheduler and discovery cache assume **one application replica**; keep that constraint in mind for runtime changes.
- Remember the Plex authentication flow is derived from Seerr; see [NOTICE](NOTICE) and [LICENSE](LICENSE).
