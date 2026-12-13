// The TypeScript collector was retired in v0.6.0 and removed in v0.7.0.
// This file is a tombstone: it exists only so old callers get migration
// instructions instead of a bare module-not-found error. Keep it free of
// imports — every other source file in this package is gone.

const message = [
  'TokenBoard: the TypeScript collector was retired in v0.6.0 and removed in v0.7.0 (issue #59).',
  '',
  'Migrate to the released Go client:',
  '  node skills/tokenboard/scripts/upgrade.mjs --to-binary',
  '  (from the skill directory: node scripts/upgrade.mjs --to-binary)',
  '',
  'If you staged sources with perSource ts/git entries, remove those entries from the profile-scoped map;',
  'the upgrade command does not rewrite it. Forks and mirrors pass --release-repo/--release-base-url',
  '(and --release-tag to pin) so the binary comes from your release feed.',
  '',
  'The frozen git-mode rollback tree is the upstream branch ts-collector-final (v0.5.0).'
].join('\n')

console.error(message)
process.exitCode = 1
