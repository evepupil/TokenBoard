#!/bin/sh
# GoReleaser `before.hooks` runs this from the repository root before any
# archive is assembled. The nested tarball is the skill orchestration layer a
# binary client installs with `tokenboard self-update skill`; the Go client's
# checksum verification treats it like any other release asset.
set -eu
rm -f skills-archive.tar.gz
# Stage only the published files. A staging directory keeps the archive paths
# `tokenboard/...` on both BSD and GNU tar without --transform, and excludes
# local node_modules and test fixtures that may sit beside the skill.
stage=$(mktemp -d "${TMPDIR:-/tmp}/tokenboard-skills.XXXXXX")
trap 'rm -rf "$stage"' EXIT
mkdir -p "$stage/tokenboard"
cp skills/tokenboard/SKILL.md "$stage/tokenboard/"
cp -R skills/tokenboard/agents "$stage/tokenboard/"
mkdir -p "$stage/tokenboard/scripts"
for file in skills/tokenboard/scripts/*.mjs; do
  case "$file" in *.test.mjs|*.test-helpers.mjs) continue ;; esac
  cp "$file" "$stage/tokenboard/scripts/"
done
tar -czf skills-archive.tar.gz -C "$stage" tokenboard
