// Rulare manuala: `npm run health`, cu `.env.health` local (rol Neon read-only + cheie PostHog query:read).
import { neon } from "@neondatabase/serverless";

import { type LoginSession, summarizeLogin } from "./health.lib";

const DAYS = 7;

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`Lipseste ${name} in .env.health`);
    process.exit(1);
  }
  return value;
}

const databaseUrl = requireEnv("HEALTH_DATABASE_URL");
const posthogKey = requireEnv("POSTHOG_PERSONAL_API_KEY");
const posthogEnvId = requireEnv("POSTHOG_ENV_ID");

// Dupa /verify, PostHog porneste o sesiune noua (alt session_id/device_id), deci pagina in care
// ajunge userul se leaga de /verify ca prima pagina a unei sesiuni noi, din acelasi browser+OS+oras,
// in primele 5 secunde.
const LOGIN_SESSIONS_QUERY = `
  WITH
    v AS (
      SELECT $session_id AS sid, timestamp AS vt, properties.$browser AS br, properties.$os AS os,
        properties.$geoip_city_name AS city, properties.$geoip_country_code AS country
      FROM events
      WHERE event = '$pageview'
        AND timestamp >= now() - INTERVAL ${DAYS} DAY
        AND properties.$host IN ('detalia.ro', 'www.detalia.ro')
        AND properties.$pathname = '/verify'
    ),
    p AS (
      SELECT $session_id AS sid, timestamp AS t, properties.$browser AS br, properties.$os AS os,
        properties.$geoip_city_name AS city, properties.$pathname AS path, properties.$current_url AS url,
        timestamp = min(timestamp) OVER (PARTITION BY $session_id) AS is_first
      FROM events
      WHERE event = '$pageview'
        AND timestamp >= now() - INTERVAL ${DAYS} DAY
        AND properties.$host IN ('detalia.ro', 'www.detalia.ro')
    )
  SELECT
    any(v.country) AS country,
    countIf(p.path = '/login' AND p.url LIKE '%error=Verification%') AS fail_views,
    countIf(
      p.path NOT IN ('/', '/login', '/verify', '/verify-request', '/signup')
      AND NOT startsWith(p.path, '/api/')
    ) AS app_views
  FROM v
  INNER JOIN p ON p.br = v.br AND p.os = v.os
  WHERE p.sid = v.sid
    OR (
      p.is_first AND ifNull(p.city, '') = ifNull(v.city, '')
      AND p.t > v.vt AND p.t <= v.vt + INTERVAL 5 SECOND
    )
  GROUP BY v.sid
  LIMIT 10000
`;

async function loadLoginSessions(): Promise<LoginSession[]> {
  const res = await fetch(`https://eu.posthog.com/api/projects/${posthogEnvId}/query/`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${posthogKey}` },
    body: JSON.stringify({ query: { kind: "HogQLQuery", query: LOGIN_SESSIONS_QUERY }, name: "detalia health login" }),
  });
  if (!res.ok) throw new Error(`PostHog query: HTTP ${res.status}`);
  const { results } = (await res.json()) as { results: [string | null, number, number][] };
  return results.map(([country, failViews, appViews]) => ({ country, failViews, appViews }));
}

async function main() {
  const sql = neon(databaseUrl);
  const [login, sketchesByStatus, [lastPublished], [users]] = await Promise.all([
    loadLoginSessions(),
    sql`
      SELECT status, count(*)::int AS n FROM sketches
      WHERE is_annotation = false AND created_at >= now() - make_interval(days => ${DAYS})
      GROUP BY status ORDER BY status`,
    sql`SELECT max(updated_at) AS at FROM sketches WHERE status = 'PUBLISHED' AND is_annotation = false`,
    sql`
      SELECT
        count(*) FILTER (WHERE u.status = 'ACTIVE' AND r.id IS NULL)::int AS without_role,
        count(*) FILTER (WHERE u.created_at >= now() - make_interval(days => ${DAYS}))::int AS new_users
      FROM users u LEFT JOIN roles r ON r.user_id = u.id`,
  ]);

  const l = summarizeLogin(login);
  console.log(`DETALIA health — ultimele ${DAYS} zile`);
  console.log(
    `Login: ${l.ok} ok, ${l.recovered} reusit la reincercare, ${l.blocked} blocati, ` +
      `${l.noOutcome} fara rezultat (${l.scanners} scanere de email excluse)`,
  );
  console.log(`Schite create: ${sketchesByStatus.map((r) => `${r.status} ${r.n}`).join(", ") || "niciuna"}`);
  console.log(`Ultima schita publicata (updated_at): ${lastPublished.at ? new Date(lastPublished.at).toISOString() : "niciuna"}`);
  console.log(`Useri noi: ${users.new_users}; useri activi fara rol: ${users.without_role}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
