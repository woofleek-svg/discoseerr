# Releases and GHCR deployment

## Create a release

Releases use semantic version tags with a `v` prefix. Update the version in
`package.json` and `package-lock.json` together, commit the release, and push the
tag:

```bash
npm version patch --no-git-tag-version
git add package.json package-lock.json
git commit -m "chore: release v0.1.1"
git tag v0.1.1
git push origin main
git push origin v0.1.1
```

Use `npm version minor` or `npm version major` for those release types. The
workflow rejects tags that do not exactly match the version in `package.json`.

Pushing a `vX.Y.Z` tag runs the release workflow. It runs the existing typecheck,
lint, test, build, production-audit, Compose, and Docker checks before publishing.
The workflow builds and pushes `linux/amd64` and `linux/arm64` images to:

- `ghcr.io/woofleek-svg/discoseerr:vX.Y.Z`
- `ghcr.io/woofleek-svg/discoseerr:X.Y.Z`
- `ghcr.io/woofleek-svg/discoseerr:X.Y`
- `ghcr.io/woofleek-svg/discoseerr:latest`

Buildx generates an SBOM and provenance attestations for the image. The workflow
verifies that both architecture manifests exist, starts the published AMD64 image
with a disposable data volume, and requires its existing `/api/status` healthcheck
to become healthy. Only then does it create the GitHub release with generated
notes.

Inspect the published manifest and its attestation references with:

```bash
docker buildx imagetools inspect ghcr.io/woofleek-svg/discoseerr:v0.1.0
```

## Deploy a published image

The normal Compose file continues to build locally. For an image-based deployment,
create a local override such as `compose.image.yaml`:

```yaml
services:
  discoseerr:
    image: ghcr.io/woofleek-svg/discoseerr:v0.1.0
```

Then pull and start the published image without changing the base Compose file:

```bash
docker compose -f compose.yaml -f compose.image.yaml pull
docker compose -f compose.yaml -f compose.image.yaml up -d --pull always
```

Replace `v0.1.0` with the desired release tag. Pin production to a semantic tag;
`latest` is mutable. Remove the override and use `docker compose up -d --build`
to return to a local build.

## Rollback and retention

Back up the `discoseerr-data` volume before changing application versions. To
rollback, change the override to the previous known-good semantic tag and run:

```bash
docker compose -f compose.yaml -f compose.image.yaml up -d --pull always --force-recreate
```

Preserve the data volume during rollback; do not use `docker compose down -v`.

GHCR does not automatically prune old image tags. Retain at least the previous
stable release and the tag currently used for rollback. Remove older tags only
after confirming that no production deployment references them.
