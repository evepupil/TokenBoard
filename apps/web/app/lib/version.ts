// The worker and the collector ship on different clocks, so they carry different version
// numbers. This file is the single source for both; the footer and `/api/public/version`
// read them from here so the two surfaces cannot drift apart.
//
// - `serverVersion` is this Worker's version. Every production deploy that changes
//   behaviour bumps it (patch for fixes, minor for new surface). It starts at 0.1.0
//   because the web app never had a version before this file existed.
// - `clientVersion` is the newest TokenBoard client (collector) release — the build a
//   user can download today, or (for the minutes between the release-cut deploy and the
//   Release publishing) the one that tag is about to publish; if the release fails, roll
//   this back or re-cut at once. It tracks the release channel's `gh release list`: the
//   footer says "客户端 v0.4.0" only while v0.4.0 is the newest non-draft release. It
//   moves in the commit that cuts a release — landed before the tag so the tag's tree
//   already reports the new version — never in an ordinary Worker deploy. The default
//   release channel is upstream
//   `evepupil/TokenBoard`, whose first release (v0.3.0, 2026-11-24) superseded the fork
//   channel's v0.2.0; the constant follows whichever channel the skill's default feed
//   points at. (A locally built client newer than the published one is a per-user state;
//   it shows on the devices page, not here.)
//
// Both are displayed to users and served over HTTP, so treat them as public: never put a
// deployment identifier, commit hash or anything environment-specific here. A per-device
// client version (what a user actually has installed) comes from `device_installations`,
// not from this constant.
export const serverVersion = '0.2.11'
export const clientVersion = '0.6.0'
