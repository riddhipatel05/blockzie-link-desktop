# Change Log

## v7.0.2

- **New feature**

    1. Tools, firmware and drivers can now be updated from inside the app. When a newer release is
       published on GitHub, Blockzie Link offers to download it and restarts to use it.
    2. External resources, tools, firmware and drivers are checked together at every start, and all
       available updates are offered in a single popup, downloaded with one progress bar and
       installed with one restart. "Check update" in the tray menu does the same check.

- **Changes**

    1. Resources and drivers are now downloaded from the `riddhipatel05` GitHub account. The
       account is set once in package.json, under `blockzie.githubOwner`.
    2. External resources are upgraded from the release's `external-resources.zip` instead of a
       git clone of the repository.
    3. The build records the tools, firmware and drivers versions in `tools/version.json`,
       `firmwares/version.json` and `drivers/version.json`.

- **Fixes**

    1. Blockzie Link no longer fails to start because `src/external-resources.js` was missing.
    2. An incomplete copy of the external resources is detected and copied again at startup.

## v1.0.0

- **New feature**

    1. Update a large number of APIs and software frameworks to adapt to the latest version of the openblock online web page.
    2. Add language switch option.
    3. Add install driver function.
    4. Add clear cache function.
    5. Add the function of automatically updating external resource files.

## v0.2.1-beta
