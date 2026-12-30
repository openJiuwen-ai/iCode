# Source security checks

Run these commands in the repository root with Node 24.14.1 after `npm ci`. Keep reports outside the repository. Do not post findings or dependency details to public PRs.

```sh
(
  set -eu
  out="$(mktemp -d)"
  echo "$out"
  node --import tsx engineering/security/secret-scan.ts --output "$out/secrets.json"
  node --import tsx engineering/security/sast-scan.ts --output "$out/sast.json"
  node --import tsx engineering/security/sbom.ts --all-locks "$out/sbom"
  node --import tsx engineering/security/dependency-audit.ts --run-npm-audit --all-locks --audit-output "$out/audit.json"
)
```

- The secret scanner checks third-party sources. With full Git history, pass `--base <base> --head <head>` to inspect intermediate file versions. Files above 16 MiB, binary files and symlinks block automatic clearance. Review filenames, authors, commit messages and archives separately.
- Review any changes to static analysis baselines and exemptions independently.
- The SBOM directory contains CycloneDX 1.5 inventories for the application and registry and an `index.json`. Check platform packages, install-time downloads and image layers against the shipped artifacts.
- The audit sends package names and versions to the configured npm registry. Counts include development dependencies and may repeat across lockfiles. Critical or high findings and infrastructure failures return a nonzero exit status. Community content and license checks are separate requirements.
