# Changelog

## [Unreleased]

- Set `thinking_budget: 0` for Radiance reasoning models when Pi's thinking level is `off`, while preserving explicit budgets and non-reasoning models.

## [0.1.3] - 2026-12-22

- Removed redundant active model name from the footer status (`rad ● loaded · N up/M cold`).
- Added SVG preview image for `README.md` and the Pi package gallery (`pi.image`).
- Added MIT `LICENSE` file.
- Improved installation instructions, `package.json` description, and `README.md` wording.

## [0.1.2] - 2026-12-22

- Show live model status (`● loaded`, `◐ loading`, `○ cold`, etc.) in `/model`.
- Added `notifyOnCatalogChange` option (default `false`) to keep model list diff notifications quiet by default.
- Improved user-facing messages.
- Documented all `pi-radiance.json` options and refreshed `README.md`.

## [0.1.1] - 2026-12-22

- Added `repository`, `homepage`, and `bugs` links to `package.json`.

## [0.1.0] - 2026-12-22

- Initial release of `pi-radiance` extension.
- Dynamic Radiance model catalog registration and periodic residency polling.
- Warm-model startup preference, footer status, transition notifications, automatic `reasoning_effort` mapping and `/radiance` command.
- Reads server connection details from `models.json` and extension options from `pi-radiance.json`.
