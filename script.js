/**
 * Satu Apotek — k6 load test
 *
 * Goal:
 *   - 25 pharmacies active in parallel (5 owners × 5 pharmacies)
 *   - 5 users per pharmacy → 125 concurrent VUs
 *   - Each VU creates its own apotek code (codes are single-use on connect)
 *   - Pharmacy connect → user login → realistic GET loop
 *
 * Usage:
 *   k6 run script.js
 *   k6 run -e BASE_URL=http://localhost:8080 script.js
 *
 * Prerequisites:
 *   - Backend running
 *   - DB seeded (just seed) — 5 owners, 5 pharmacies/owner, 5 users/pharmacy
 *   - Owners (default): seed1..seed5@gmail.com / password123
 *   - Users per pharmacy: password 123456
 *
 * Important:
 *   Pharmacy codes are ONE-TIME USE (deleted after successful connect).
 *   Each VU therefore creates a fresh code before connect, with retries
 *   when racing another VU on the same pharmacy.
 */

import http from 'k6/http';
import { check, sleep, group, fail } from 'k6';
import { Trend, Rate, Counter } from 'k6/metrics';

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const BASE_URL = __ENV.BASE_URL || 'http://localhost:8080';
const USER_PASSWORD = __ENV.USER_PASSWORD || '123456';
const TARGET_VUS = Number(__ENV.TARGET_VUS || 125);
const USERS_PER_PHARMACY = Number(__ENV.USERS_PER_PHARMACY || 5); // seed: user1..user5
const TARGET_PHARMACIES = Number(
  __ENV.TARGET_PHARMACIES || Math.ceil(TARGET_VUS / USERS_PER_PHARMACY)
); // default 25
const CONNECT_MAX_RETRIES = Number(__ENV.CONNECT_MAX_RETRIES || 8);

/**
 * Owners used during setup to collect pharmacies.
 * Default: seed1..seed5 from `just seed` (PR #12 scale).
 *
 * Override via env (JSON array):
 *   -e OWNERS='[{"email":"seed1@gmail.com","password":"password123"},...]'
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
    { email: 'seed3@gmail.com', password: 'password123' },
    { email: 'seed4@gmail.com', password: 'password123' },
    { email: 'seed5@gmail.com', password: 'password123' },
  ];
}

const OWNERS = loadOwners();

// Custom metrics
const productsListDuration = new Trend('products_list_duration', true);
const productDetailDuration = new Trend('product_detail_duration', true);
const loginErrors = new Rate('login_errors');
const httpErrors = new Counter('http_errors');
const connectRetries = new Counter('connect_retries');

// ---------------------------------------------------------------------------
// Options
// ---------------------------------------------------------------------------

export const options = {
  scenarios: {
    pharmacy_users: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '1m', target: TARGET_VUS }, // ramp-up to 125 VUs
        { duration: '10m', target: TARGET_VUS }, // steady state 10 minutes
        { duration: '1m', target: 0 }, // ramp-down
      ],
      gracefulRampDown: '30s',
    },
  },
  thresholds: {
    http_req_failed: ['rate<0.05'], // allow some race retries during connect
    http_req_duration: ['p(95)<800', 'p(99)<1500'],
    login_errors: ['rate<0.05'],
  },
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
  const cookies = jar.cookiesForURL(BASE_URL);
  if (!cookies || !cookies[name] || cookies[name].length === 0) {
    return null;
  }
  const raw = cookies[name][0];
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
    console.error(
      `[${name}] unexpected status=${res.status} body=${String(res.body).slice(0, 300)}`
    );
  }
  return ok;
}

/**
 * API responses are enveloped as { "data": ... } (and optionally "meta").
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
  if (
    parsed &&
    typeof parsed === 'object' &&
    Object.prototype.hasOwnProperty.call(parsed, 'data')
  ) {
    return parsed.data;
  }
  return parsed;
}

function randomThink(minSec, maxSec) {
  return minSec + Math.random() * (maxSec - minSec);
}

/**
 * Full flow: owner login with password → create code for pharmacy.
 * Returns { ok, code }.
 */
function createCodeForPharmacy(appID, ownerEmail, ownerPassword) {
  const jar = http.cookieJar();

  const loginRes = http.post(
    `${BASE_URL}/v1/auth/owners/login`,
    JSON.stringify({
      email: ownerEmail,
      password: ownerPassword,
    }),
    {
      headers: jsonHeaders(),
      jar,
      tags: { name: 'owner_login' },
    }
  );

  if (loginRes.status !== 204) {
    console.error(
      `owner login failed for ${ownerEmail}: ${loginRes.status} ${String(loginRes.body).slice(0, 150)}`
    );
    return { ok: false, code: null };
  }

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

  if (codeRes.status !== 201) {
    console.error(
      `create code failed for ${appID}: ${codeRes.status} ${String(codeRes.body).slice(0, 150)}`
    );
    return { ok: false, code: null };
  }

  const payload = unwrapData(codeRes.body);
  const code = payload && payload.code;
  if (!code || typeof code !== 'string' || code.length !== 6) {
    console.error(`invalid code payload for ${appID}: ${JSON.stringify(payload)}`);
    return { ok: false, code: null };
  }

  return { ok: true, code };
}

/**
 * Connect pharmacy with code. Codes are single-use.
 */
function pharmacyConnect(jar, code) {
  const res = http.post(
    `${BASE_URL}/v1/auth/pharmacies/connect`,
    JSON.stringify({ code }),
    {
      headers: jsonHeaders(),
      jar,
      tags: { name: 'pharmacy_connect' },
    }
  );
  return res.status === 204;
}

/**
 * Retry: create code + connect until success or max retries.
 * Needed because two VUs on the same pharmacy race on a single one-time code.
 */
function connectWithFreshCode(pharmacyJar, pharmacy) {
  for (let attempt = 1; attempt <= CONNECT_MAX_RETRIES; attempt++) {
    const created = createCodeForPharmacy(
      pharmacy.app_id,
      pharmacy.owner_email,
      pharmacy.owner_password
    );
    if (!created.ok) {
      connectRetries.add(1);
      sleep(0.3 + Math.random() * 0.5);
      continue;
    }

    const connected = pharmacyConnect(pharmacyJar, created.code);
    if (connected) {
      return true;
    }

    // 400 = code already consumed by another VU (or expired)
    connectRetries.add(1);
    console.warn(
      `VU ${__VU} connect attempt ${attempt}/${CONNECT_MAX_RETRIES} failed for ${pharmacy.app_id} code=${created.code}`
    );
    sleep(0.2 + Math.random() * 0.6);
  }
  return false;
}

// ---------------------------------------------------------------------------
// setup() — collect pharmacies + users only (no codes; codes are per-VU)
// ---------------------------------------------------------------------------

export function setup() {
  const pharmacyData = [];
  const seenAppIds = {};

  console.log(`Setup: ${OWNERS.length} owner(s), target ${TARGET_PHARMACIES} pharmacies`);

  for (const owner of OWNERS) {
    if (pharmacyData.length >= TARGET_PHARMACIES) break;

    const jar = http.cookieJar();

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

    const listRes = http.get(`${BASE_URL}/v1/owner/pharmacies/`, {
      headers: jsonHeaders(),
      jar,
      tags: { name: 'owner_list_pharmacies' },
    });

    if (!assertOk(listRes, 'owner_list_pharmacies', 200)) {
      console.warn(`List pharmacies failed for ${owner.email}`);
      continue;
    }

    const pharmacies = unwrapData(listRes.body);
    if (!Array.isArray(pharmacies) || pharmacies.length === 0) {
      console.warn(
        `No pharmacies for ${owner.email} (raw body: ${String(listRes.body).slice(0, 200)})`
      );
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
      if (seenAppIds[appID]) continue;
      seenAppIds[appID] = true;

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

      pharmacyData.push({
        app_id: appID,
        name: detail.name || p.name || appID,
        owner_email: owner.email,
        owner_password: owner.password,
        users: users.slice(0, USERS_PER_PHARMACY).map((u) => ({
          id: u.id,
          username: u.username || String(u.id),
        })),
      });

      console.log(
        `  + Pharmacy ${appID} (${detail.name || ''}) owner=${owner.email} users=${users
          .slice(0, USERS_PER_PHARMACY)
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
  // VU 0..4 → pharmacy 0 (user 0..4)
  // VU 5..9 → pharmacy 1
  const vuId = __VU - 1; // 0-based
  const pharmacyIndex = Math.floor(vuId / USERS_PER_PHARMACY) % pharmacies.length;
  const userIndex = vuId % USERS_PER_PHARMACY;

  const pharmacy = pharmacies[pharmacyIndex];
  const user = pharmacy.users[userIndex];

  const jar = http.cookieJar();

  // Stagger concurrent VUs on the same pharmacy slightly to reduce code races
  sleep(userIndex * 0.4 + Math.random() * 0.3);

  // -----------------------------------------------------------------------
  // 1. Create one-time apotek code + Pharmacy Connect (with retries)
  // -----------------------------------------------------------------------
  let connected = false;
  group('pharmacy_connect', () => {
    connected = connectWithFreshCode(jar, pharmacy);
    loginErrors.add(connected ? 0 : 1);
    check(null, {
      'pharmacy_connect succeeded': () => connected,
    });
  });

  if (!connected) {
    console.error(
      `VU ${__VU} failed to connect pharmacy ${pharmacy.app_id} after ${CONNECT_MAX_RETRIES} retries`
    );
    sleep(2);
    return;
  }

  // -----------------------------------------------------------------------
  // 2. Landing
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
  // 4. Steady-state GET loop
  // -----------------------------------------------------------------------
  let productIds = [];

  while (true) {
    group('user_check', () => {
      const res = http.get(`${BASE_URL}/v1/auth/users/check`, {
        headers: jsonHeaders(),
        jar,
        tags: { name: 'user_check' },
      });
      assertOk(res, 'user_check', 204);
    });
    sleep(randomThink(0.5, 1.5));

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

    group('units_list', () => {
      const res = http.get(`${BASE_URL}/v1/user/products/units/`, {
        headers: jsonHeaders(),
        jar,
        tags: { name: 'units_list' },
      });
      assertOk(res, 'units_list', 200);
    });
    sleep(randomThink(0.5, 1.5));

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
