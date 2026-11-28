# Contributing

Thanks for looking at Agent Hub.

## Issues

Bugs and ideas are welcome as [issues](https://github.com/division-software/theagenthub/issues/new/choose). For a bug, say what you ran, what happened and what you expected, which harness you use, and what `agenthub --version` prints.

Security problems don't go in issues: report them privately, as [SECURITY.md](SECURITY.md) says.

## Pull requests

We don't accept pull requests from outside the team yet. If you send one, we'll close it and point you to an issue, where we can talk about the change. That may open up later.

## Running it locally

```sh
npm ci
npm run typecheck
npm test
```

The Postgres tests run when `AGENTHUB_TEST_DATABASE_URL` points at an empty database you don't mind losing (the tests create and drop schemas), for example `postgres://postgres:postgres@localhost:5432/agenthub_test`. The README's **Development** section shows how to run a hub locally.

## License

The repo is under the [PolyForm Shield License 1.0.0](LICENSE); the plugins in `plugins/` (except `plugins/cli/`) are [MIT](plugins/LICENSE).
