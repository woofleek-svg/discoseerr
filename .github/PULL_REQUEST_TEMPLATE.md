## Summary

<!-- Briefly describe what changed and why. -->

## Related Issue

<!-- e.g., Closes #123 -->

## Checklist

- [ ] No private hostnames, tokens, API keys, or internal infrastructure details are included.
- [ ] Documentation is updated if configuration, commands, or behavior changed.
- [ ] Changes respect the single-replica assumption (in-process scheduler / discovery cache).

## Verification

<!-- List the commands you ran and their results (or note what could not be run locally). -->

- [ ] `npm run typecheck`
- [ ] `npm run lint`
- [ ] `npm test -- --reporter=dot`
- [ ] `npm run build`
- [ ] `npm run audit:prod`
- [ ] `docker compose config`
- [ ] `docker build -t discoseerr:ci .`
