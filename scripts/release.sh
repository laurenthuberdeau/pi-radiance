#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo "Usage: $0 <patch|minor|major|x.y.z> [--publish]" >&2
  exit 1
}

[[ $# -ge 1 && $# -le 2 ]] || usage

BUMP="$1"
PUBLISH=false
if [[ "${2:-}" == "--publish" ]]; then
  PUBLISH=true
elif [[ $# -eq 2 ]]; then
  usage
fi

# Allow a clean tree or uncommitted edits to CHANGELOG.md only.
DIRTY="$(git status --porcelain | grep -vE '^[ M]{2} CHANGELOG\.md$' || true)"
if [[ -n "$DIRTY" ]]; then
  echo "Error: working tree has uncommitted changes (other than CHANGELOG.md):" >&2
  echo "$DIRTY" >&2
  exit 1
fi

# Bump version in package.json without creating a git commit/tag yet.
npm version "$BUMP" --no-git-tag-version >/dev/null
VERSION="$(node -p "require('./package.json').version")"
TAG="v${VERSION}"

if git rev-parse "$TAG" >/dev/null 2>&1; then
  echo "Error: tag $TAG already exists." >&2
  git checkout -- package.json
  exit 1
fi

if ! grep -q "^## \[${VERSION}\]" CHANGELOG.md; then
  echo "Error: CHANGELOG.md is missing a '## [${VERSION}]' section." >&2
  git checkout -- package.json
  exit 1
fi

git add package.json CHANGELOG.md
[[ -f package-lock.json ]] && git add package-lock.json
git commit -m "Release ${TAG}"
git tag -a "$TAG" -m "Release ${TAG}"

git push origin HEAD "$TAG"

echo "Released ${TAG} and pushed to origin."
if [[ "$PUBLISH" == true ]]; then
  npm publish --access public
else
  echo "Run 'npm publish --access public' when ready to publish to npm."
fi
