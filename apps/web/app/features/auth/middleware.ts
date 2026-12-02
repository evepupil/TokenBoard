import type { Context } from 'hono'
import { ApiError } from '../../lib/errors'
import type { Bindings } from '../../lib/db'
import { sha256Hex } from '../../lib/crypto'
import { defaultTimezone, normalizeTimezone, parseTimezone, readTimezoneCookie } from '../../lib/timezone'
import { createAuth } from './auth'

export type SessionUser = {
  id: string
  email: string
  name: string
  image?: string | null
}

export type AuthenticatedUser = {
  id: string
  uploadTokenHash: string
  deviceId: string | null
  installationId: string | null
}

export type ProfileSummary = {
  timezone: string
  displayName: string
}

export type SessionUserWithProfile = {
  user: SessionUser
  profile: ProfileSummary
}

export async function requireUser(c: Context): Promise<SessionUser> {
  const { user } = await requireUserWithProfile(c)
  return user
}

/**
 * The same session boundary as `requireUser`, plus the profile it just loaded. Pages that
 * render the profile (the dashboard shows its display name and attributes "today" by its
 * timezone) would otherwise re-read the same row, spending a second round trip on data the
 * boundary already has.
 */
export async function requireUserWithProfile(c: Context): Promise<SessionUserWithProfile> {
  // Set at the auth boundary rather than per route. Every page behind this renders the signed-in
  // user's email in the nav, and a browser may keep a heuristically-cached copy or restore one
  // from the back/forward cache — on a shared machine that shows the previous user's account
  // after they sign out. Five authenticated pages had each forgotten the header while the routes
  // that remembered carried a comment claiming the rest of the app set it too. One boundary is
  // what makes that true: a new page behind `requireUser` cannot ship without it.
  c.header('Cache-Control', 'no-store')

  const session = await requireSessionUser(c)

  const profile = await ensureProfile(c.env.DB, session, readTimezoneCookie(c.req.header('cookie')))
  return { user: session, profile }
}

export async function requireSessionUser(c: Context): Promise<SessionUser> {
  const session = await getOptionalUser(c)
  if (!session) {
    throw new ApiError('UNAUTHORIZED', 'Authentication required', 401)
  }

  return session
}

export async function getOptionalUser(c: Context): Promise<SessionUser | null> {
  if (!hasBetterAuthSessionCookie(c.req.header('cookie'))) {
    return null
  }

  const session = await createAuth(c.env as Bindings, c.req.raw).api.getSession({
    headers: c.req.raw.headers
  })

  if (!session?.user) {
    return null
  }

  return {
    id: session.user.id,
    email: session.user.email,
    name: session.user.name,
    image: session.user.image
  }
}

export async function verifyUploadToken(
  env: Pick<Bindings, 'DB'>,
  authorization: string | null,
  hash: (value: string) => Promise<string> = sha256Hex
): Promise<AuthenticatedUser> {
  if (!authorization) {
    throw new ApiError('UNAUTHORIZED', 'Missing upload token', 401)
  }

  const token = parseBearerToken(authorization)
  if (!token) {
    throw new ApiError('UNAUTHORIZED', 'Invalid upload token format', 401)
  }

  const tokenHash = await hash(token)
  const row = await env.DB.prepare(
    `
        SELECT
          user_id as userId,
          device_id as deviceId,
          installation_id as installationId
        FROM upload_tokens
        WHERE token_hash = ?
          AND revoked_at IS NULL
        LIMIT 1
      `
  )
    .bind(tokenHash)
    .first<{ userId: string; deviceId: string | null; installationId: string | null }>()

  if (row) {
    return {
      id: row.userId,
      uploadTokenHash: tokenHash,
      deviceId: row.deviceId ?? null,
      installationId: row.installationId ?? null
    }
  }

  throw new ApiError('UNAUTHORIZED', 'Invalid upload token', 401)
}

// A profile is created on the first authenticated page, and its timezone follows the browser
// until the user picks one by hand. This used to run as an upsert on every request — a D1 write
// per page load that changed nothing once the row had settled. It now reads the row once and
// writes only when the profile is missing or a default-sourced zone hears a browser zone for the
// first time, and it returns the row it found so the page does not re-read the same data. The
// creating write returns the row it stored, so a request whose guarded update was skipped
// because another first request created the profile re-reads and renders the zone that won
// instead of the zone its own cookie carried.
export async function ensureProfile(
  db: D1Database,
  user: SessionUser,
  timezoneInput?: string | null
): Promise<ProfileSummary> {
  const now = new Date().toISOString()
  const detectedTimezone = parseTimezone(timezoneInput)
  const timezone = detectedTimezone ?? defaultTimezone
  const timezoneSource = detectedTimezone ? 'browser' : 'default'
  const existing = await readProfileSummary(db, user.id)

  if (existing) {
    const displayName = existing.displayName?.trim() || profileDisplayName(user)
    if (detectedTimezone && existing.timezoneSource === 'default') {
      const updated = await db
        .prepare(
          `
            UPDATE profiles
            SET timezone = ?, timezone_source = 'browser', updated_at = ?
            WHERE user_id = ? AND timezone_source = 'default'
          `
        )
        .bind(detectedTimezone, now, user.id)
        .run()
      // A manual save that landed between the read and this update wins the WHERE clause and
      // changes no row. Returning the cookie zone then would render this one page in a zone the
      // user did not pick, so re-read the row that actually stored — both values, since the same
      // save writes the display name too.
      if ((updated as { meta?: { changes?: number } } | undefined)?.meta?.changes === 0) {
        const raced = await readProfileSummary(db, user.id)
        if (raced) {
          return {
            timezone: normalizeTimezone(raced.timezone),
            displayName: raced.displayName?.trim() || profileDisplayName(user)
          }
        }
      }
      return { timezone: detectedTimezone, displayName }
    }
    // Rows written before timezone validation (or repaired by hand) can hold a value Intl
    // rejects; the settings surface normalizes it on read, and this return feeds the same
    // formatter, so it normalizes the same way.
    return { timezone: normalizeTimezone(existing.timezone), displayName }
  }

  const inserted = await db
    .prepare(
      `
        INSERT INTO profiles (
          user_id,
          slug,
          display_name,
          timezone,
          timezone_source,
          is_public,
          participates_in_leaderboards,
          created_at,
          updated_at
        )
        VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET
          timezone = excluded.timezone,
          timezone_source = excluded.timezone_source,
          updated_at = excluded.updated_at
        WHERE profiles.timezone_source = 'default'
          AND excluded.timezone_source = 'browser'
        RETURNING timezone, display_name as displayName
      `
    )
    .bind(user.id, profileSlug(user), profileDisplayName(user), timezone, timezoneSource, now, now)
    .first<{ timezone: string; displayName: string | null }>()
  if (inserted) {
    // The row this write actually stored — on a first visit that is this request's zone, and
    // on a default→browser sync it is the same. Returning it instead of the computed value
    // keeps the page on the zone that exists in the table.
    return {
      timezone: normalizeTimezone(inserted.timezone),
      displayName: inserted.displayName?.trim() || profileDisplayName(user)
    }
  }

  // The conflicting DO UPDATE was skipped: a concurrent request created the profile between
  // our read and this write, and its zone won. This request's computed zone is not stored, so
  // the page has to render the one that is.
  const raced = await readProfileSummary(db, user.id)
  if (raced) {
    return {
      timezone: normalizeTimezone(raced.timezone),
      displayName: raced.displayName?.trim() || profileDisplayName(user)
    }
  }
  return { timezone, displayName: profileDisplayName(user) }
}

type ProfileSummaryRow = {
  timezone: string
  timezoneSource: string
  displayName: string | null
}

async function readProfileSummary(db: D1Database, userId: string) {
  return db
    .prepare(
      `
        SELECT
          timezone,
          COALESCE(timezone_source, 'default') as timezoneSource,
          display_name as displayName
        FROM profiles
        WHERE user_id = ?
        LIMIT 1
      `
    )
    .bind(userId)
    .first<ProfileSummaryRow>()
}

// GitHub accounts without a display name reach the session with an empty `name`. Falling back
// to the full address wrote the user's email into `display_name`, which the public profile JSON
// and SVG card serve verbatim once the profile is public — a leak the user never chose. The
// email's local part is what the slug already falls back to for the same reason.
function profileDisplayName(user: SessionUser) {
  return user.name || user.email.split('@')[0] || 'user'
}

function profileSlug(user: SessionUser) {
  const base = (user.name || user.email.split('@')[0] || 'user')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24)
  return `${base || 'user'}-${user.id.slice(0, 8).toLowerCase()}`
}

function hasBetterAuthSessionCookie(cookieHeader: string | null | undefined) {
  if (!cookieHeader) return false
  return cookieHeader.split(';').some((cookie) => {
    const name = cookie.split('=', 1)[0]?.trim()
    return [
      'better-auth.session_token',
      'better-auth-session_token',
      '__Secure-better-auth.session_token',
      '__Secure-better-auth-session_token'
    ].includes(name ?? '')
  })
}

function parseBearerToken(authorization: string) {
  const match = /^Bearer\s+(\S+)$/.exec(authorization)
  return match?.[1] ?? null
}
