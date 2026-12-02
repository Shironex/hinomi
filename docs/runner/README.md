# Hinomi fix runner

`hinomi-fix.yml` here is the caller workflow each repo adds to `.github/workflows/`. It calls the reusable workflow [`.github/workflows/fix.yml`](../../.github/workflows/fix.yml), which runs the action in [`actions/fix-runner`](../../actions/fix-runner). Setup steps and the credential's permissions are in [docs/github.md](../github.md#fix-runner); the design and its decisions in [docs/design/fix-runner.md](../design/fix-runner.md).

## Pinning

Callers pin `fix.yml` by full commit SHA. `fix.yml` takes the action with `uses: $/actions/fix-runner`, the self repository reference, which resolves to the same commit as the workflow. One pin therefore fixes both, and no release step has to write an action SHA into the workflow.

Hinomi suggests the commit of the latest release: at run time it reads `GET /repos/Shironex/hinomi/releases/latest`, the commit that tag points at, and checks `fix.yml` exists there (cached for 6 hours, retried after 30 minutes on failure). When that fails it uses `LATEST_FIX_WORKFLOW` in `packages/shared/src/runner-setup.ts`.

Release step: nothing is required, the tag is the record. Optionally, when cutting a release, set `LATEST_FIX_WORKFLOW` to the previous release's tag commit and version, so instances without access to api.github.com still suggest a known good pin. Turn on immutable releases so a tag cannot move under people who pin it.

## What runs where

| Job | Token | Steps |
|---|---|---|
| `apply` | `contents: read`, no secrets | checkout (no persisted credentials); `detect` (validates the plan, names every toolchain); setup of Node, pnpm, yarn, bun, Rust, Go and PHP with composer as needed (the [`actions/fix-toolchain`](../../actions/fix-toolchain) composite); `apply` (manifest edits and lockfile only installs, no install scripts; sets `base_sha`, `patch_sha256` and `patch_files` as job outputs); `check` (full install and the repo's checks, full mode only); upload of `.hinomi/` as `hinomi-fix-<run_id>`, kept 7 days |
| `publish` | `contents: write` | only when there is a patch: checkout of the base commit; download of the artifact; `publish` (hash and file list against the apply job outputs, the dependency file allowlist, no renames, deletions, mode changes or symlinks), commit as `github-actions[bot]` with `fix(deps): apply hinomi fix plan <id>`, force push of `hinomi/fix-plan`. It never opens the PR. |
| `majors` (optional) | `contents: read`, plus the caller's `ANTHROPIC_API_KEY` | only in a majors run (a separate dispatch whose plan carries only major upgrades, with the agent on): checkout; `detect` with `scope: majors`; toolchain setup; `agent` (the coding agent preset on the checkout, `.git` parked away, then the patch capture with the majors allowlist and caps; sets the same job outputs); upload as `hinomi-majors-<run_id>` |
| `majors-publish` (optional) | `contents: write` | only when the agent left a patch: as `publish`, with `scope: majors` (the wider allowlist, no binaries, at most 200 files and 1 MB), force push of `hinomi/majors`. Hinomi opens the PR as a draft. |

Runs are serialized per repo (`hinomi-fix-<owner/repo>`, never cancelled halfway). No step saves a cache. Every third party action is pinned by commit SHA.

**Mixed ecosystems.** A plan whose steps span several lockfiles (a pnpm app and a Rust crate, say) gets every package manager set up; each project is then applied on its own. A project whose lockfile does not match the plan fails its own steps with the reason and the others go on.

**Ecosystems.** npm, pnpm, yarn, bun, Cargo, Go modules (go.mod and go.sum), requirements.txt pins and composer (composer.lock). Every lockfile step runs no package code: lockfile only installs for the npm family, `cargo update`, `go get` with `GOTOOLCHAIN=local`, a text edit for requirements.txt and `composer update --no-install --no-scripts --no-plugins`. uv.lock, poetry.lock and Gemfile.lock are read but never updated, and Hinomi lists their steps for a person with the reason: uv.lock fixes are not supported yet ([#206](https://github.com/Shironex/hinomi/issues/206)), and poetry and bundler run package code while they lock and cannot be told not to ([design, section 22](../design/fix-runner.md#22-170-the-lockfile-update-ecosystems)). A runner from before these ecosystems refuses a dispatch that names them, so Hinomi sends go, pip and composer steps only when the caller is pinned to the latest release and that release is v0.4.0 or later (`NEWER_PACKAGE_MANAGERS_RELEASE`), or to the local runner; otherwise it leaves them out and the npm and Cargo steps still go. A requirements.txt package pinned under several environment markers, and a composer project with a vcs, path or artifact repository, `config.bump-after-update` set to anything but `false` (it would rewrite composer.json, which the patch leaves out) or a `require.php` no PHP from 7.2 on satisfies are listed for a person with the reason.

## Self test

[`.github/workflows/fix-selftest.yml`](../../.github/workflows/fix-selftest.yml) runs `fix.yml` on pull requests that touch it or the action (and by hand): a plan in `actions/fix-runner/fixtures/selftest-dispatch.json` bumps a real package in an npm and a pnpm fixture project inside this repo, and the publish job runs with `dry_run: true`, so the patch is verified, applied and committed but never pushed. A second call runs a majors dispatch (`selftest-majors-dispatch.json`) with the `stub` agent preset, which calls no model and needs no secret, and expects an unpushed `hinomi/majors` commit.

## Linting

`.github/scripts/lint-workflows.sh` downloads pinned actionlint and zizmor (checked by SHA-256) and lints every workflow, the `actions/fix-toolchain` composite and this template with a dummy SHA. CI runs it in the "Workflow lint" job.
