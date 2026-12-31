# Contributing to iCode Teams

## Community contributions

1. Use [GitCode](https://gitcode.com/openJiuwen/iCode/tree/teams) for the `teams` branch. Check the [CLA guide](https://gitcode.com/openJiuwen/community/blob/main/cla/cla使用指南.md) for individual or corporate contributions. Use the email associated with your signature.
2. For non-sensitive changes, describe the problem in an Issue. Report suspected security problems [privately](SECURITY.md).
3. Fork the repository and branch from `teams`. Keep code, documentation and tests together. Use an English Conventional Commit subject and sign off your own commits with `git commit -s`.
4. Target `teams` with your PR. Link the Issue, describe the change, list validation and disclose any coverage gaps. For new dependencies, include the purpose, version, license, maintenance status and alternatives. Retain original notices.
5. Resolve review comments and wait for an independent reviewer and the checks for the latest commit. Use the GitHub mirror for read-only access.

## Local validation

Follow the [installation instructions](README.md#installation) and install Python 3.14. Compare your changes with the target commit of the PR, including callers that depend on the affected contracts. Run the following checks from the repository root.

```sh
npx playwright install chromium
npm run typecheck
npm run lint:ui
python3 engineering/architecture/docs.py
python3 engineering/architecture/source_comments.py
```

Set up [an isolated test instance](docs/en/how-to/run-tests.md) and run its database preflight. Use the project runner for affected tests. For example, run `npm run test:focus -- engineering/tests/unit/security/security-dfx.test.ts` to check the security tooling. For changes to shared contracts or multiple modules, run `npm test` followed by `npm run test:system`. Record the platform, commands, results and any skipped tests in the PR.

See the [test guide](engineering/docs/testing-gates.md) and [security checks](docs/en/reference/security-tools.md). Keep local data, credentials, raw reports and build output out of commits.

## Code and review

- Follow the [architecture](docs/architecture/overview.md) and [plugin contracts](framework/docs/business-plugin.md). Plugins use host storage and the public SDK.
- Keep only tool directives and necessary copyright and license notices in source comments. Use the shared UI tokens and traced request helpers.
- Make failures explicit. [Fallback exceptions](engineering/docs/fallback-policy.md) require maintainer approval and regression tests.
- Check the execution path, permissions, state changes, resource limits, error behavior and observability. See [review guidance](docs/en/reference/review.md).

Contributions are subject to the [Apache License 2.0](LICENSE) and applicable third-party terms.
