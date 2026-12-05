# Contributing

Thank you for helping. This page says how to set up the project, what a change needs before it is merged, and under which terms contributions are accepted.

## Set up

You need Node 22 or later and pnpm 12.9.1 (`npm install -g pnpm@12.9.1`).

```sh
pnpm install
pnpm dev        # the server, with an embedded database in ./data
pnpm dev:web    # the web app with hot reload, in a second terminal
```

The README explains the first sign-in, the command line and the configuration.

## Before you open a pull request

- `pnpm run typecheck`, `pnpm run lint` and `pnpm test` pass. Tests that need a local ClickHouse are skipped when there is none.
- `pnpm run test:e2e` passes when the change touches the web app or the frame.
- New behaviour has tests: server tests in `test/`, web app, frame and plugin tests in `test/web/`.
- Code, comments, interface texts and documentation are in English. Interface texts also get their Spanish translation in `web/src/locales/es.ts`.
- Examples stay neutral: no company, customer or person names, and nothing that only fits one business.
- Comments explain why, in plain words. Keep functions small and follow the naming around them.

Describe in the pull request what changes for the people who use the platform, and how you checked it.

## Security

Do not open a public issue for a security problem. Write to the maintainers through the contact in the repository's profile, with the steps to reproduce it.

## License of contributions

The project is licensed under the [GNU Affero General Public License v3.0 or later](LICENSE). By sending a contribution you agree that it is distributed under the same license, and you confirm that you have the right to contribute it.

The maintainers may offer the platform under other terms in the future (for example a commercial license or a hosted service). Before that, contributors would be asked for their agreement; contributions already accepted stay available under the AGPL.
