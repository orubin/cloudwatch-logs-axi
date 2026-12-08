# Contributing

Issues and pull requests are welcome.

1. `npm ci`
2. Make the change in `src/`, with a test in `test/` (fixtures are synthetic: build them in `test/helpers.ts`).
3. `npm run build:skill && npm run build:plugin` when the help text or the code changed.
4. `npm run check` and `claude plugin validate .` must pass.

Never add real log events, log group names, account ids or profile names: logs hold real people's data. Build fixtures by hand in test/fake/.
