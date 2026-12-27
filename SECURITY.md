# Security Policy

## Supported Versions

Discoseerr is currently maintained on the latest commit on the `main` branch (`0.1.x`). Security fixes are applied to `main`; older commits are not backported.

| Version | Supported |
| --- | --- |
| `main` / latest `0.1.x` | Yes |
| Older commits | No |

## Reporting a Vulnerability

**Please do not report security vulnerabilities through public GitHub issues, discussions, or pull requests.**

Instead, please report them privately using GitHub's private vulnerability reporting feature:

1. Open the repository's **Security** tab (`https://github.com/woofleek-svg/discoseerr/security`).
2. Select **Report a vulnerability** to open a private security advisory draft.

Please include as much of the following as you can without exposing real secrets or private infrastructure:

- A clear description of the vulnerability and its potential impact.
- Steps to reproduce or a minimal proof of concept using synthetic/placeholder values.
- The affected version/commit and relevant environment details (Docker vs. local Node.js, reverse proxy/HTTPS setup).
- Any suggested remediation, if known.

## Security Hygiene

- Store secrets (`PLEX_TOKEN`, `LIDARR_API_KEY`, `SESSION_SECRET`) only in `.env` or the SQLite settings table—never in Git.
- Set `COOKIE_SECURE=true` only when serving Discoseerr exclusively over HTTPS.
- Treat `discoseerr-data` volume backups as sensitive files because they contain encrypted session/settings data.
