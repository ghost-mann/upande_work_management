#!/usr/bin/env bash
# Give the commit just tested a version number and a tag.
#
# A number set by hand (1.1.0, 2.0.0) is tagged as it is. Otherwise the last
# number goes up by one and that change is committed as ghost-mann. Pushes made
# with the workflow's own token start no new run, so this cannot loop.
set -euo pipefail
FILE=work_management/__init__.py

git fetch -q --tags origin master
if [ "$(git rev-parse HEAD)" != "$(git rev-parse origin/master)" ]; then
  echo "A newer push is on master; its own run gives the version."
  exit 0
fi

current=$(sed -nE 's/^__version__ = "([0-9]+\.[0-9]+\.[0-9]+)"$/\1/p' "$FILE")
[ -n "$current" ] || { echo "No version like 1.2.3 in $FILE"; exit 1; }
export GIT_AUTHOR_NAME=ghost-mann GIT_COMMITTER_NAME=ghost-mann
export GIT_AUTHOR_EMAIL=iamaob8@protonmail.com GIT_COMMITTER_EMAIL=iamaob8@protonmail.com

next=$current
if [ -n "$(git tag -l "v$current")" ]; then
  if [ "$(git rev-parse "v$current^{commit}")" = "$(git rev-parse HEAD)" ]; then
    echo "Already v$current"
    exit 0
  fi
  while [ -n "$(git tag -l "v$next")" ]; do next="${next%.*}.$((${next##*.} + 1))"; done
  sed -i "s/^__version__ = .*/__version__ = \"$next\"/" "$FILE"
  git commit -qm "Version $next" "$FILE"
fi
git tag "v$next"
git push -q --atomic origin HEAD:master "v$next"
echo "Tagged v$next"
