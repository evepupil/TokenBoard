import { beforeEach, describe, expect, test, vi } from 'vitest'
import { createAuth } from './auth'
import { ensureProfile, getOptionalUser, requireUser, verifyUploadToken } from './middleware'

vi.mock('./auth', () => ({
  createAuth: vi.fn()
}))

const mockedCreateAuth = vi.mocked(createAuth)

describe('getOptionalUser', () => {
  beforeEach(() => {
    mockedCreateAuth.mockReset()
  })

  test('does not initialize auth when no session cookie is present', async () => {
    const user = await getOptionalUser({
      env: {
        DB: {
          prepare() {
            throw new Error('DB should not be queried')
          }
        }
      },
      req: {
        header(name: string) {
          expect(name).toBe('cookie')
          return 'theme=dark'
        },
        raw: new Request('http://127.0.0.1/leaderboards')
      }
    } as never)

    expect(user).toBeNull()
    expect(mockedCreateAuth).not.toHaveBeenCalled()
  })

  test.each(['better-auth-session_token=abc', '__Secure-better-auth-session_token=abc'])(
    'preserves Better Auth hyphenated session cookie lookup for %s',
    async (cookieHeader) => {
      const getSession = vi.fn(async () => ({
        user: {
          id: 'user_123',
          email: 'user@example.com',
          name: 'Token User',
          image: null
        }
      }))
      mockedCreateAuth.mockReturnValue({
        api: { getSession }
      } as never)

      const raw = new Request('http://127.0.0.1/dashboard', {
        headers: { cookie: cookieHeader }
      })
      const user = await getOptionalUser({
        env: {},
        req: {
          header(name: string) {
            expect(name).toBe('cookie')
            return raw.headers.get('cookie')
          },
          raw
        }
      } as never)

      expect(user).toEqual({
        id: 'user_123',
        email: 'user@example.com',
        name: 'Token User',
        image: null
      })
      expect(getSession).toHaveBeenCalledWith({ headers: raw.headers })
    }
  )
})

describe('requireUser', () => {
  beforeEach(() => {
    mockedCreateAuth.mockReset()
  })

  test('creates a missing profile with the browser timezone cookie', async () => {
    const bindings: unknown[][] = []
    mockedCreateAuth.mockReturnValue({
      api: {
        getSession: vi.fn(async () => ({
          user: {
            id: 'user_12345678',
            email: 'user@example.com',
            name: 'Token User',
            image: null
          }
        }))
      }
    } as never)

    const raw = new Request('https://tokenboard.example/dashboard', {
      headers: {
        cookie: 'better-auth-session_token=abc; tokenboard-timezone=Asia%2FShanghai'
      }
    })

    await requireUser({
      env: {
        DB: {
          prepare(sql: string) {
            return {
              bind(...values: unknown[]) {
                bindings.push(values)
                return {
                  async first() {
                    // The creating upsert ends in RETURNING; for a fresh profile it stores and
                    // returns the row bound by this request.
                    if (sql.includes('INSERT INTO profiles')) {
                      return { timezone: values[3], displayName: values[2] }
                    }
                    return null
                  },
                  async run() {
                    return { success: true }
                  }
                }
              }
            }
          }
        }
      },
      req: {
        header(name: string) {
          expect(name).toBe('cookie')
          return raw.headers.get('cookie')
        },
        raw
      },
      header() {}
    } as never)

    expect(bindings.at(-1)?.[3]).toBe('Asia/Shanghai')
  })
})

describe('verifyUploadToken', () => {
  test('returns token owner from upload_tokens when bearer token is stored in D1', async () => {
    const user = await verifyUploadToken(
      {
        DB: {
          prepare(sql: string) {
            expect(sql).toContain('FROM upload_tokens')
            expect(sql).toContain('device_id as deviceId')
            expect(sql).toContain('installation_id as installationId')
            // The only thing that makes revocation effective: without this
            // predicate a revoked token keeps full write access forever.
            expect(sql).toContain('revoked_at IS NULL')
            return {
              bind(value: string) {
                expect(value).toBe('hash:tok')
                return {
                  async first() {
                    return {
                      userId: 'paired-user',
                      deviceId: 'dev_123',
                      installationId: 'inst_123'
                    }
                  }
                }
              }
            }
          }
        } as unknown as D1Database
      },
      'Bearer tok',
      async (value) => `hash:${value}`
    )

    expect(user).toEqual({
      id: 'paired-user',
      uploadTokenHash: 'hash:tok',
      deviceId: 'dev_123',
      installationId: 'inst_123'
    })
  })

  test('rejects a bearer token that is not stored', async () => {
    await expect(
      verifyUploadToken(
        {
          DB: {
            prepare() {
              return {
                bind() {
                  return {
                    async first() {
                      return null
                    }
                  }
                }
              }
            }
          } as unknown as D1Database
        },
        'Bearer bad-token',
        async (value) => `hash:${value}`
      )
    ).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      status: 401
    })
  })

  test('rejects missing or malformed bearer tokens', async () => {
    const env = {
      DB: {
        prepare() {
          throw new Error('DB should not be queried')
        }
      } as unknown as D1Database
    }

    await expect(verifyUploadToken(env, null)).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
    await expect(verifyUploadToken(env, 'Token abc')).rejects.toMatchObject({
      code: 'UNAUTHORIZED'
    })
  })
})

describe('ensureProfile', () => {
  function profileDb(existing: { timezone: string; timezoneSource: string; displayName: string | null } | null) {
    const statements: string[] = []
    const bindings: unknown[][] = []
    let writes = 0
    const db = {
      prepare(sql: string) {
        statements.push(sql)
        return {
          bind(...values: unknown[]) {
            bindings.push(values)
            return {
              async first() {
                // The creating upsert ends in RETURNING, so the row it returns is the one it
                // stored: the timezone and display name this request bound.
                if (sql.includes('INSERT INTO profiles')) {
                  return { timezone: values[3], displayName: values[2] }
                }
                return existing
              },
              async run() {
                writes += 1
                return { success: true }
              }
            }
          }
        }
      }
    } as unknown as D1Database
    return { db, statements, bindings, writes: () => writes }
  }

  test('creates new profiles as private by default', async () => {
    const { db, statements, bindings } = profileDb(null)

    await ensureProfile(db, {
      id: 'USER123456789',
      email: 'eve@example.com',
      name: 'Eve',
      image: null
    })

    const insert = statements.find((sql) => sql.includes('INSERT INTO profiles'))
    expect(insert).toContain('VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?)')
    expect(insert).toContain("WHERE profiles.timezone_source = 'default'")
    expect(insert).toContain("excluded.timezone_source = 'browser'")
    expect(bindings.at(-1)).toEqual([
      'USER123456789',
      'eve-user1234',
      'Eve',
      'UTC',
      'default',
      expect.any(String),
      expect.any(String)
    ])
  })

  test('uses a valid browser timezone when creating a profile', async () => {
    const { db, bindings } = profileDb(null)

    await ensureProfile(
      db,
      {
        id: 'USER123456789',
        email: 'eve@example.com',
        name: 'Eve',
        image: null
      },
      'Asia/Shanghai'
    )

    expect(bindings.at(-1)).toEqual([
      'USER123456789',
      'eve-user1234',
      'Eve',
      'Asia/Shanghai',
      'browser',
      expect.any(String),
      expect.any(String)
    ])
  })

  // GitHub accounts without a display name reach the session with an empty `name`. Falling
  // back to the full address wrote the user's email into `display_name`, which the public
  // profile JSON and SVG card serve verbatim the moment the profile is made public — a leak
  // the user never chose. The email's local part is the same fallback the slug already uses.
  test('falls back to the email local part, never the full address, for the display name', async () => {
    const { db, bindings } = profileDb(null)

    await ensureProfile(db, {
      id: 'USER123456789',
      email: 'eve@example.com',
      name: '',
      image: null
    })

    expect(bindings.at(-1)).toEqual([
      'USER123456789',
      'eve-user1234',
      'eve',
      'UTC',
      'default',
      expect.any(String),
      expect.any(String)
    ])
    expect(JSON.stringify(bindings.at(-1))).not.toContain('eve@example.com')
  })

  // The upsert used to run on every authenticated page load; once the row has settled it
  // changed nothing and still cost a D1 write per request. Reading first means a settled
  // profile costs one read and no write, and a hand-picked zone is never overwritten.
  test('does not write when the profile already exists', async () => {
    const { db, statements, writes } = profileDb({
      timezone: 'Asia/Shanghai',
      timezoneSource: 'browser',
      displayName: 'Eve'
    })

    const profile = await ensureProfile(
      db,
      { id: 'USER123456789', email: 'eve@example.com', name: 'Eve', image: null },
      'America/New_York'
    )

    expect(writes()).toBe(0)
    expect(statements.some((sql) => sql.includes('INSERT INTO profiles') || sql.includes('UPDATE profiles'))).toBe(
      false
    )
    expect(profile).toEqual({ timezone: 'Asia/Shanghai', displayName: 'Eve' })
  })

  // Rows written before timezone validation (or repaired by hand) can hold a value Intl
  // rejects; the dashboard feeds this return straight into the date formatter, so it is
  // normalized on the way out the same way the settings surface normalizes it.
  test('normalizes a stored timezone before returning it', async () => {
    const { db } = profileDb({
      timezone: 'Asia/Shanghai ',
      timezoneSource: 'browser',
      displayName: 'Eve'
    })

    const profile = await ensureProfile(db, {
      id: 'USER123456789',
      email: 'eve@example.com',
      name: 'Eve',
      image: null
    })

    expect(profile.timezone).toBe('Asia/Shanghai')
  })

  // A settled row whose display name was cleared (or never set) falls back to the session name
  // instead of rendering an empty label.
  test('falls back to the session name when the stored display name is blank', async () => {
    const { db } = profileDb({
      timezone: 'Asia/Shanghai',
      timezoneSource: 'browser',
      displayName: '   '
    })

    const profile = await ensureProfile(db, {
      id: 'USER123456789',
      email: 'eve@example.com',
      name: 'Eve',
      image: null
    })

    expect(profile.displayName).toBe('Eve')
  })

  // A manual save that lands between the read and the sync update wins the WHERE clause and
  // changes no row. The page must render the zone that actually stored, not the cookie's.
  test('keeps the stored zone when a manual change wins the race', async () => {
    const rows = [
      { timezone: 'UTC', timezoneSource: 'default', displayName: 'Eve' },
      // The manual save writes the display name too; the rerender must use both new values.
      { timezone: 'Asia/Tokyo', timezoneSource: 'user', displayName: 'Evelyn' }
    ]
    const db = {
      prepare() {
        return {
          bind() {
            return {
              async first() {
                return rows.shift() ?? null
              },
              async run() {
                return { success: true, meta: { changes: 0 } }
              }
            }
          }
        }
      }
    } as unknown as D1Database

    const profile = await ensureProfile(
      db,
      { id: 'USER123456789', email: 'eve@example.com', name: 'Eve', image: null },
      'Asia/Shanghai'
    )

    expect(profile).toEqual({ timezone: 'Asia/Tokyo', displayName: 'Evelyn' })
  })

  // The same race when the row cannot be re-read after the skipped update (e.g. it is gone):
  // the page falls back to this request's own zone instead of failing.
  test('falls back to the cookie zone when the manual-save race cannot be re-read', async () => {
    const rows = [{ timezone: 'UTC', timezoneSource: 'default', displayName: 'Eve' }, null]
    const db = {
      prepare() {
        return {
          bind() {
            return {
              async first() {
                return rows.shift() ?? null
              },
              async run() {
                return { success: true, meta: { changes: 0 } }
              }
            }
          }
        }
      }
    } as unknown as D1Database

    const profile = await ensureProfile(
      db,
      { id: 'USER123456789', email: 'eve@example.com', name: 'Eve', image: null },
      'Asia/Shanghai'
    )

    expect(profile).toEqual({ timezone: 'Asia/Shanghai', displayName: 'Eve' })
  })

  // Two first requests can both see no profile. The first one's insert wins; the second one's
  // guarded DO UPDATE changes nothing, so RETURNING yields no row. The page must then render
  // the zone that stored, not the zone its own cookie carried — normalized, and with the
  // display-name fallback when the stored name is blank.
  test('returns the stored zone when a first visit loses the creation race', async () => {
    const rows = [null, { timezone: ' Asia/Tokyo ', timezoneSource: 'browser', displayName: null }]
    const db = {
      prepare(sql: string) {
        return {
          bind() {
            return {
              async first() {
                if (sql.includes('INSERT INTO profiles')) return null
                return rows.shift() ?? null
              },
              async run() {
                return { success: true }
              }
            }
          }
        }
      }
    } as unknown as D1Database

    const profile = await ensureProfile(
      db,
      { id: 'USER123456789', email: 'eve@example.com', name: 'Eve', image: null },
      'America/New_York'
    )

    expect(profile).toEqual({ timezone: 'Asia/Tokyo', displayName: 'Eve' })
  })

  // The creating upsert's RETURNING row is the contract: whatever it stored is what the page
  // renders (here a zone the request's cookie did not carry), with the display-name fallback
  // applied when the stored name is empty.
  test('renders the row the creating upsert returned', async () => {
    const db = {
      prepare(sql: string) {
        return {
          bind() {
            return {
              async first() {
                if (sql.includes('INSERT INTO profiles')) {
                  return { timezone: ' Asia/Tokyo ', displayName: null }
                }
                return null
              },
              async run() {
                return { success: true }
              }
            }
          }
        }
      }
    } as unknown as D1Database

    const profile = await ensureProfile(
      db,
      { id: 'USER123456789', email: 'eve@example.com', name: 'Eve', image: null },
      'America/New_York'
    )

    expect(profile).toEqual({ timezone: 'Asia/Tokyo', displayName: 'Eve' })
  })

  // Unreachable through the real tables (nothing deletes profiles), but the fallback must not
  // throw or render nothing if the row cannot be re-read after a skipped update.
  test('falls back to the computed zone when the create race cannot be re-read', async () => {
    const db = {
      prepare(sql: string) {
        return {
          bind() {
            return {
              async first() {
                if (sql.includes('INSERT INTO profiles')) return null
                return null
              },
              async run() {
                return { success: true }
              }
            }
          }
        }
      }
    } as unknown as D1Database

    const profile = await ensureProfile(
      db,
      { id: 'USER123456789', email: 'eve@example.com', name: 'Eve', image: null },
      'America/New_York'
    )

    expect(profile).toEqual({ timezone: 'America/New_York', displayName: 'Eve' })
  })

  test('syncs a default-sourced timezone from the browser cookie once', async () => {
    const { db, statements, bindings, writes } = profileDb({
      timezone: 'UTC',
      timezoneSource: 'default',
      displayName: 'Eve'
    })

    const profile = await ensureProfile(
      db,
      { id: 'USER123456789', email: 'eve@example.com', name: 'Eve', image: null },
      'Asia/Shanghai'
    )

    expect(writes()).toBe(1)
    expect(statements.at(-1)).toContain('UPDATE profiles')
    expect(bindings.at(-1)).toEqual(['Asia/Shanghai', expect.any(String), 'USER123456789'])
    expect(profile).toEqual({ timezone: 'Asia/Shanghai', displayName: 'Eve' })
  })
})

describe('requireUser response caching', () => {
  beforeEach(() => {
    mockedCreateAuth.mockReset()
    mockedCreateAuth.mockReturnValue({
      api: {
        getSession: vi.fn(async () => ({
          user: { id: 'user_12345678', email: 'user@example.com', name: 'Token User', image: null }
        }))
      }
    } as never)
  })

  // Every page behind a session renders the signed-in user's email in the nav, and the browser
  // may keep a heuristically-cached copy or restore one from the back/forward cache. On a shared
  // machine that shows the previous user's account after they sign out. Five authenticated pages
  // — the dashboard, usage details, device details, notifications and profile — were relying on
  // a per-route header that each of them had forgotten, while the routes that remembered said so
  // in a comment claiming the rest of the app did too. Setting it at the auth boundary is what
  // makes that claim true: a new page behind `requireUser` cannot ship without it.
  test('marks a session-gated response uncacheable', async () => {
    const headers = new Map<string, string>()
    const context = {
      env: {
        DB: {
          prepare() {
            return {
              bind() {
                return {
                  async first() {
                    return null
                  },
                  async run() {
                    return { success: true }
                  }
                }
              }
            }
          }
        }
      },
      req: {
        header: (name: string) => (name === 'cookie' ? 'better-auth-session_token=abc' : undefined),
        raw: new Request('https://tokenboard.example/dashboard')
      },
      header: (name: string, value: string) => headers.set(name, value)
    }

    await requireUser(context as never)

    expect(headers.get('Cache-Control')).toBe('no-store')
  })
})
