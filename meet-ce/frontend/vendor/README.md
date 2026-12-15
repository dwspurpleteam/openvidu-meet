# Frontend SDK

The workspace override and frontend dependency use the same shared SDK archive. The actual file is specified in package.json and the lockfile. The archive comes from GitHub Packages and contains no credentials.

When upgrading the SDK, update the dependency and lockfile together. Published package versions are immutable.

[SDK API and tests](https://github.com/dwspurpleteam/frontend-sdk/blob/HEAD/README.md), [host integration](../../../docs/plugin-integration.md).
