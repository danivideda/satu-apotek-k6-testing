/**
 * Satu Apotek — k6 load test
 *
 * Goal:
 *   - 5 pharmacies active in parallel
 *   - 2 users per pharmacy (10 concurrent VUs)
 *   - Multiple owners login in setup → collect pharmacies + create codes
 *   - Each VU: pharmacy connect → user login → realistic GET loop
 *
 * Usage:
 *   k6 run script.js
 *   k6 run -e BASE_URL=http://localhost:8080 script.js
 *
 * Prerequisites:
 *   - Backend running
 *   - DB seeded (just seed)
 *   - Owners (default): seed1@gmail.com, seed2@gmail.com / password123
 *   - Users per pharmacy: password 123456
 */

import http from 'k6/http';
import { check, sleep, group, fail } from 'k6';
import { Trend, Rate, Counter } from 'k6/metrics';

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const BASE_URL = __ENV.BASE_URL || 'http://localhost:8080';
const USER_PASSWORD = __ENV.USER_PASSWORD || '123456';
const TARGET_PHARMACIES = Number(__ENV.TARGET_PHARMACIES || 5);
const USERS_PER_PHARMACY = 2; // fixed by seed data (user1 + user2)

/**
 * Owners used during setup to collect pharmacies.
 * Default: both seed owners from `just seed`.
 *
 * Override via env (JSON array):
 *   -e OWNERS='[{"email":"seed1@gmail.com","password":"password123"},{"email":"seed2@gmail.com","password":"password123"}]'
 */
function loadOwners() {
  if (__ENV.OWNERS) {
    try {
      const parsed = JSON.parse(__ENV.OWNERS);
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    } catch (e) {
      console.warn('Invalid OWNERS env JSON, falling back to defaults:', e);
    }
  }
  return [
    { email: 'seed1@gmail.com', password: 'password123' },
    { email: 'seed2@gmail.com', password: 'password123' },
  ];
}

const OWNERS = loadOwners();


// Custom metrics
const productsListDuration = new Trend('products_list_duration', true);
const productDetailDuration = new Trend('product_detail_duration', true);
const loginErrors = new Rate('login_errors');
const httpErrors = new Counter('http_errors');

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

export const options = {
  scenarios: {
    pharmacy_users: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '15s', target: 10 }, // ramp-up to 10 VUs (5 pharmacies × 2 users)
        { duration: '3m', target: 10 },  // steady state 3 minutes
        { duration: '15s', target: 0 },  // ramp-down
      ],
      gracefulRampDown: '10s',
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.02'], // allow a little more room during ramp
    http_req_duration: ['p(95)<800', 'p(99)<1500'],
    login_errors: ['rate<0.05'],
  },
  // Keep cookies per VU
  noConnectionReuse: false,
};

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function jsonHeaders(extra = {}) {
  return Object.assign(
    {
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    extra
  );
}

function getCookie(jar, name) {
  // k6: cookiesForURL → { cookieName: [value, ...] } or sometimes objects
  const cookies = jar.cookiesForURL(BASE_URL);
  if (!cookies || !cookies[name] || cookies[name].length === 0) {
    return null;
  }
  const raw = cookies[name][0];
  // value may be a string or an object with .value
  if (typeof raw === 'string') return raw;
  if (raw && typeof raw === 'object' && raw.value) return raw.value;
  return String(raw);
}

function csrfHeader(jar, csrfCookieName) {
  const token = getCookie(jar, csrfCookieName);
  if (!token) {
    console.warn(`CSRF cookie "${csrfCookieName}" not found in jar`);
    return {};
  }
  return { 'X-CSRF-Token': token };
}


function assertOk(res, name, expectedStatus = 200) {
  const ok = check(res, {
    [`${name} status is ${expectedStatus}`]: (r) => r.status === expectedStatus,
  });
  if (!ok) {
    httpErrors.add(1);
    console.error(`[${name}] unexpected status=${res.status} body=${String(res.body).slice(0, 300)}`);
  }
  return ok;
}

/**
 * API responses are enveloped as { "data": ... } (and optionally "meta").
 * Returns the inner data, or the raw value if already unwrapped / non-object.
 */
function unwrapData(body) {
  if (body == null || body === '') return null;
  let parsed = body;
  if (typeof body === 'string') {
    try {
      parsed = JSON.parse(body);
    } catch (e) {
      return null;
    }
  }
  if (parsed && typeof parsed === 'object' && Object.prototype.hasOwnProperty.call(parsed, 'data')) {
    return parsed.data;
  }
  return parsed;
}


// ---------------------------------------------------------------------------
// setup() — runs once
// For each owner: login → list pharmacies → create codes → collect users
// Stops once we have TARGET_PHARMACIES usable pharmacies
// ---------------------------------------------------------------------------

export function setup() {
  const pharmacyData = [];
  const seenAppIds = {};

  console.log(`Setup: ${OWNERS.length} owner(s), target ${TARGET_PHARMACIES} pharmacies`);

  for (const owner of OWNERS) {
    if (pharmacyData.length >= TARGET_PHARMACIES) break;

    // Fresh jar per owner (own session + CSRF)
    const jar = http.cookieJar();

    // 1. Owner login
    const loginRes = http.post(
      `${BASE_URL}/v1/auth/owners/login`,
      JSON.stringify({
        email: owner.email,
        password: owner.password,
      }),
      {
        headers: jsonHeaders(),
        jar,
        tags: { name: 'owner_login' },
      }
    );

    if (!assertOk(loginRes, 'owner_login', 204)) {
      console.warn(`Owner login failed for ${owner.email}: ${loginRes.status}`);
      continue;
    }
    console.log(`Owner logged in: ${owner.email}`);

    // 2. List pharmacies for this owner
    const listRes = http.get(`${BASE_URL}/v1/owner/pharmacies/`, {
      headers: jsonHeaders(),
      jar,
      tags: { name: 'owner_list_pharmacies' },
    });

    if (!assertOk(listRes, 'owner_list_pharmacies', 200)) {
      console.warn(`List pharmacies failed for ${owner.email}`);
      continue;
    }

    // Responses are { "data": [...] }
    const pharmacies = unwrapData(listRes.body);
    if (!Array.isArray(pharmacies) || pharmacies.length === 0) {
      console.warn(`No pharmacies for ${owner.email} (raw body: ${String(listRes.body).slice(0, 200)})`);
      continue;
    }

    console.log(`  ${owner.email} has ${pharmacies.length} pharmacy(ies)`);

    for (const p of pharmacies) {
      if (pharmacyData.length >= TARGET_PHARMACIES) break;

      const appID = p.app_id;
      if (!appID) {
        console.warn('Pharmacy missing app_id, skipping', p);
        continue;
      }
      if (seenAppIds[appID]) continue; // already collected from another owner
      seenAppIds[appID] = true;

      // 3. Get detail (includes users) — { "data": { app_id, name, users: [...] } }
      const detailRes = http.get(`${BASE_URL}/v1/owner/pharmacies/${appID}/`, {
        headers: jsonHeaders(),
        jar,
        tags: { name: 'owner_pharmacy_detail' },
      });

      if (!assertOk(detailRes, 'owner_pharmacy_detail', 200)) {
        console.warn(`Skip pharmacy ${appID}: detail failed`);
        continue;
      }

      const detail = unwrapData(detailRes.body);
      if (!detail || typeof detail !== 'object') {
        console.warn(`Skip pharmacy ${appID}: bad detail payload`);
        continue;
      }

      const users = (detail.users || []).filter((u) => u && u.id != null);
      if (users.length < USERS_PER_PHARMACY) {
        console.warn(
          `Pharmacy ${appID} has only ${users.length} users (need ${USERS_PER_PHARMACY}), skipping`
        );
        continue;
      }

      // 4. Create apotek code (POST needs CSRF) — empty body, not null
      const csrf = csrfHeader(jar, 'owner_csrf');
      const codeRes = http.post(
        `${BASE_URL}/v1/owner/pharmacies/${appID}/code/create`,
        '{}',
        {
          headers: jsonHeaders(csrf),
          jar,
          tags: { name: 'owner_create_code' },
        }
      );

      if (!assertOk(codeRes, 'owner_create_code', 201)) {
        console.warn(
          `Skip pharmacy ${appID}: create code failed (${codeRes.status}) body=${String(codeRes.body).slice(0, 200)}`
        );
        continue;
      }

      // { "data": { "code": "...", "expires_at": "..." } }
      const codePayload = unwrapData(codeRes.body);
      const code = codePayload && codePayload.code;
      if (!code || typeof code !== 'string' || code.length !== 6) {
        console.warn(`Skip pharmacy ${appID}: invalid code payload ${JSON.stringify(codePayload)}`);
        continue;
      }

      pharmacyData.push({
        app_id: appID,
        name: detail.name || p.name || appID,
        code,
        owner_email: owner.email,
        users: users.slice(0, USERS_PER_PHARMACY).map((u) => ({
          id: u.id,
          username: u.username || String(u.id),
        })),
      });

      console.log(
        `  + Pharmacy ${appID} (${detail.name || ''}) owner=${owner.email} code=${code} users=${users
          .slice(0, 2)
          .map((u) => u.id)
          .join(',')}`
      );
    }
  }

  if (pharmacyData.length === 0) {
    fail(
      'Setup produced zero usable pharmacies. Check seed data and owner credentials (OWNERS env).'
    );
  }

  if (pharmacyData.length < TARGET_PHARMACIES) {
    console.warn(
      `Only ${pharmacyData.length}/${TARGET_PHARMACIES} pharmacies ready — test will still run with available ones`
    );
  } else {
    console.log(`Setup complete: ${pharmacyData.length} pharmacies ready`);
  }

  return {
    pharmacies: pharmacyData,
    baseUrl: BASE_URL,
  };
}


// ---------------------------------------------------------------------------
// default function — one VU = one (pharmacy, user) pair
// ---------------------------------------------------------------------------

export default function (data) {
  const pharmacies = data.pharmacies;
  if (!pharmacies || pharmacies.length === 0) {
    fail('No pharmacy data from setup');
  }

  // Map VU to pharmacy + user index
  // VU 0,1 → pharmacy 0 (user 0 / user 1)
  // VU 2,3 → pharmacy 1
  // ...
  const vuId = __VU - 1; // 0-based
  const pharmacyIndex = Math.floor(vuId / USERS_PER_PHARMACY) % pharmacies.length;
  const userIndex = vuId % USERS_PER_PHARMACY;

  const pharmacy = pharmacies[pharmacyIndex];
  const user = pharmacy.users[userIndex];

  const jar = http.cookieJar();

  // -----------------------------------------------------------------------
  // 1. Pharmacy Connect
  // -----------------------------------------------------------------------
  group('pharmacy_connect', () => {
    const res = http.post(
      `${BASE_URL}/v1/auth/pharmacies/connect`,
      JSON.stringify({ code: pharmacy.code }),
      {
        headers: jsonHeaders(),
        jar,
        tags: { name: 'pharmacy_connect' },
      }
    );

    const ok = assertOk(res, 'pharmacy_connect', 204);
    loginErrors.add(ok ? 0 : 1);
    if (!ok) {
      // No point continuing this VU iteration
      sleep(2);
      return;
    }
  });

  // -----------------------------------------------------------------------
  // 2. Landing (optional, gives users list — we already have ids)
  // -----------------------------------------------------------------------
  group('pharmacy_landing', () => {
    const res = http.get(`${BASE_URL}/v1/pharmacy/landing`, {
      headers: jsonHeaders(),
      jar,
      tags: { name: 'pharmacy_landing' },
    });
    assertOk(res, 'pharmacy_landing', 200);
  });

  // -----------------------------------------------------------------------
  // 3. User Login
  // -----------------------------------------------------------------------
  group('user_login', () => {
    const res = http.post(
      `${BASE_URL}/v1/auth/users/login`,
      JSON.stringify({
        user_id: user.id,
        password: USER_PASSWORD,
      }),
      {
        headers: jsonHeaders(),
        jar,
        tags: { name: 'user_login' },
      }
    );

    const ok = assertOk(res, 'user_login', 204);
    loginErrors.add(ok ? 0 : 1);
    if (!ok) {
      sleep(2);
      return;
    }
  });

  // -----------------------------------------------------------------------
  // 4. Steady-state GET loop (runs until the scenario ends)
  // -----------------------------------------------------------------------
  // Because the scenario is time-based, we just keep looping while the VU is alive.
  // Each iteration does a realistic set of reads with think time.

  let productIds = [];

  while (true) {
    // User check
    group('user_check', () => {
      const res = http.get(`${BASE_URL}/v1/auth/users/check`, {
        headers: jsonHeaders(),
        jar,
        tags: { name: 'user_check' },
      });
      assertOk(res, 'user_check', 204);
    });
    sleep(randomThink(0.5, 1.5));

    // Products list (paginated)
    group('products_list', () => {
      const page = 1;
      const size = 20;
      const res = http.get(
        `${BASE_URL}/v1/user/products/?page=${page}&size=${size}`,
        {
          headers: jsonHeaders(),
          jar,
          tags: { name: 'products_list' },
        }
      );
      productsListDuration.add(res.timings.duration);
      if (assertOk(res, 'products_list', 200)) {
        const list = unwrapData(res.body);
        if (Array.isArray(list)) {
          productIds = list
            .map((p) => p.id || p.product_id)
            .filter((id) => id != null);
        }
      }
    });
    sleep(randomThink(1, 2.5));

    // Product detail (if we have ids)
    if (productIds.length > 0) {
      group('product_detail', () => {
        const id = productIds[Math.floor(Math.random() * productIds.length)];
        const res = http.get(`${BASE_URL}/v1/user/products/${id}/`, {
          headers: jsonHeaders(),
          jar,
          tags: { name: 'product_detail' },
        });
        productDetailDuration.add(res.timings.duration);
        assertOk(res, 'product_detail', 200);
      });
      sleep(randomThink(0.8, 2));
    }

    // Units
    group('units_list', () => {
      const res = http.get(`${BASE_URL}/v1/user/products/units/`, {
        headers: jsonHeaders(),
        jar,
        tags: { name: 'units_list' },
      });
      assertOk(res, 'units_list', 200);
    });
    sleep(randomThink(0.5, 1.5));

    // Profile
    group('user_profile', () => {
      const res = http.get(`${BASE_URL}/v1/user/users/profile`, {
        headers: jsonHeaders(),
        jar,
        tags: { name: 'user_profile' },
      });
      assertOk(res, 'user_profile', 200);
    });
    sleep(randomThink(1, 3));
  }
}

// ---------------------------------------------------------------------------
// Utils
// ---------------------------------------------------------------------------

function randomThink(minSec, maxSec) {
  return minSec + Math.random() * (maxSec - minSec);
}
