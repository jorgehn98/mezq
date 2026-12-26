# Contributing

Issues and pull requests are welcome. Mezq is a prototype maintained by one person, so an answer can take a while.

## Before you start

- Security problems go through [SECURITY.md](SECURITY.md), never a public issue.
- For anything larger than a small fix, open an issue first. Each domain ("core") owns its rules and its data, and the reasons are recorded in [`docs/decisions/`](docs/decisions/README.md) (in Spanish).
- Use synthetic data only. Never paste real deviations, documents, names or keys, in an issue or in a test.

## Making a change

1. Set the project up as the [README](README.md#run-it-locally) says.
2. Keep the change about one thing. [`AGENTS.md`](AGENTS.md) has the rules on code, boundaries and security, and [`DESIGN.md`](DESIGN.md) those of the interface. Interface text exists in Spanish and English.
3. Add or update the tests of the behaviour you change. Do not add dependencies without agreeing on it first.
4. Run `pnpm check`. CI runs it too, with the production image and the end-to-end suite.
5. Write commit messages as [Conventional Commits](https://www.conventionalcommits.org/).

## License

Mezq is licensed under the [AGPL-3.0](LICENSE). By submitting a contribution you agree that it is licensed under the same terms.
