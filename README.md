# Discoseerr

Discoseerr is a self-hosted music discovery and request portal for **Plex + Lidarr**. It signs users in with Plex, searches artists and albums through Lidarr’s lookup APIs, and turns approved requests into Lidarr downloads.

![Discoseerr sign-in screen](public/images/discoseerr-login.png)

The discovery layer learns from reader feedback, auditions tracks through Deezer, and uses ListenBrainz similar-artist relationships to help readers find their next album.

## Features

- Plex OAuth sign-in with shared-server access validation
- Artist, discography, and album requests
- Lidarr availability and request-status tracking
- Rolling request quotas and admin approval controls
- Markov discovery queue with Tune In / Dismiss feedback
- Deezer preview auditions and ListenBrainz similar-artist caching
- Single-container deployment with SQLite persistence

## Requirements

- Docker with Compose v2
- A Plex Media Server that users can access through Plex
- Lidarr with its API key available from **Settings → General**

Node.js 22 is required only for local development.

## Quick start

```bash
git clone https://github.com/woofleek-svg/discoseerr.git
cd discoseerr
cp .env.example .env
docker compose up -d --build
```

Open `http://localhost:8687`. The first Plex login becomes the administrator. Open `/setup` and enter:

1. Your Plex server URL and owner token.
2. Your Lidarr URL and API key.
3. The desired quality profile, metadata profile, and library root folder.

The setup wizard can also be used when these values were not supplied through `.env`.

If the app is accessed from another machine, set `APP_URL` to the address its browser can reach and set `APP_PORT` to the desired host port. Change both together.

## Configuration

Compose reads `.env` automatically. Blank Plex and Lidarr values are intentional; they can be entered in the setup wizard later.

| Variable | Purpose |
| --- | --- |
| `APP_URL` | Public URL used for Plex OAuth redirects |
| `APP_PORT` | Host port published by Compose |
| `PLEX_URL` | Plex Media Server URL |
| `PLEX_TOKEN` | Plex server owner token |
| `LIDARR_URL` | Lidarr base URL |
| `LIDARR_API_KEY` | Lidarr API key |
| `SESSION_SECRET` | Session encryption secret; a random persistent secret is generated when blank |
| `COOKIE_SECURE` | Set to `true` only when serving exclusively over HTTPS |
| `ALLOWED_DEV_ORIGINS` | Comma-separated hostnames for Next.js development HMR |
| `OUTBOUND_MAX_CONCURRENCY` | Shared Lidarr/Deezer/ListenBrainz request slots; default `4` |
| `OUTBOUND_MAX_RATE_PER_SECOND` | Shared request-start rate; default `8`, use `0` to disable spacing |
| `OUTBOUND_MAX_QUEUE` | Bounded waiting queue; default `32`, use `0` to reject immediately when busy |
| `OUTBOUND_MAX_RETRIES` | Retries after the initial attempt for HTTP 429/503; default `2` |
| `OUTBOUND_BACKOFF_BASE_MS` | Initial exponential backoff plus jitter; default `250` |
| `OUTBOUND_BACKOFF_MAX_MS` | Maximum exponential component; default `5000` (Retry-After still wins) |

SQLite data is stored in the `discoseerr-data` named volume. `docker compose down` preserves it; `docker compose down -v` deletes it.

## Why not Ombi?

Discoseerr searches through Lidarr’s artist and album lookup endpoints rather than calling MusicBrainz directly. Lidarr throttles and caches those upstream requests, avoiding the unthrottled MusicBrainz bursts that can make Ombi’s music results appear empty.

## Development

```bash
npm ci
cp .env.example .env
npm run db:migrate
npm run dev
```

The development server listens on port 3000. Set `ALLOWED_DEV_ORIGINS` when browsing through a LAN hostname.

```bash
npm run typecheck
npm run lint
npm test
npm run build
npm run audit:prod
```

Prisma migrations live in `prisma/migrations` and are applied transactionally at startup. Fresh Docker volumes are initialized automatically; existing volumes are baselined and upgraded without losing data. Back up the named volume before schema upgrades.

### Dependency maintenance

Dependabot checks npm packages, GitHub Actions, and Docker base images weekly and opens pull
requests for review. Updates are not merged automatically.

Run `npm run audit:prod` for the repeatable production audit. It intentionally omits optional
peers because the Prisma 6.19 CLI peer pulls in `@prisma/config`, whose `deepmerge-ts` and `effect`
dependencies currently have high-severity advisories. Continue to run a full `npm audit` during
development reviews; the Prisma upgrade below is the follow-up for those findings.

### Prisma 7/8 compatibility plan

Prisma 7/8 cannot be adopted by changing package versions alone. The application currently uses
the `prisma-client-js` generator, the default client output, and `new PrismaClient()` in
`src/lib/db.ts`; the startup migrator calls raw SQL and transaction APIs on that client.

1. Upgrade `prisma` and `@prisma/client` together to 7.x. Move the package to ESM, align the
   TypeScript module settings with Prisma's requirements, and add `prisma.config.ts` for the schema,
   migration directory, and `DATABASE_URL`. Load environment variables explicitly for CLI commands.
2. Replace the generator with `prisma-client` and its required output path, then update the client
   import in `src/lib/db.ts`.
3. Add `better-sqlite3` and `@prisma/adapter-better-sqlite3`, construct `PrismaBetterSqlite3` with
   the resolved SQLite URL, and pass the adapter to `PrismaClient`. Select the `unixepoch-ms`
   timestamp format to preserve the existing DateTime representation.
4. Verify the raw SQL startup migrator against the adapter, including fresh and legacy database
   baselines, migration checksum failures, and transaction rollback. Update the Dockerfile for the
   generated client and native adapter binding.
5. Treat Prisma 8 as a follow-up after the Prisma 7 migration. Prisma's official Prisma 6-to-8
   upgrade guide directs non-MongoDB applications through Prisma 7 first.

See the [Prisma 7 upgrade guide](https://www.prisma.io/docs/guides/upgrade-prisma-orm/v7) and
[SQLite driver adapter documentation](https://www.prisma.io/docs/orm/v7/core-concepts/supported-databases/sqlite).

## Operational notes

- The in-process scheduler and discovery cache assume **one application replica**.
- Secrets belong in `.env` or the SQLite settings table, never in Git.
- The Plex authentication flow is derived from Seerr; see `NOTICE` and `LICENSE`.

## License

MIT. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
