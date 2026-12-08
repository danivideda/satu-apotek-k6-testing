# Satu Apotek — k6 Load Test

Simulates **5 pharmacies × 2 concurrent users** (10 VUs) doing realistic read flows.

## What it does

1. **setup()** (once)
   - Login **multiple owners** (default: `seed1@gmail.com` + `seed2@gmail.com`)
   - For each owner: list pharmacies → fetch detail (users)
   - Collect until **5 pharmacies** (or whatever `TARGET_PHARMACIES` is)
2. **Each VU**
   - Owner login → create one-time apotek code → Pharmacy Connect (retries on race)
   - User Login (`user_id` + `123456`)
   - Loop of GETs: user check → products list → product detail → units → profile
     (with 0.5–3 s think time)

Steady state: **3 minutes** at 10 VUs.

## Important: one-time apotek codes

Backend **deletes** the apotek code after a successful `POST /v1/auth/pharmacies/connect`.

So each VU creates its own code (owner login → create code → connect), with retries when two VUs race on the same pharmacy.

## Prerequisites

- Backend running (default `http://localhost:8080`)
- Database seeded:

```bash
just seed
```

- k6 installed: https://k6.io/docs/get-started/installation/

## Run

```bash
# Default (localhost:8080, both seed owners)
k6 run script.js

# Custom base URL
k6 run -e BASE_URL=http://localhost:8080 script.js

# Override owners (JSON array) + other knobs
k6 run \
  -e BASE_URL=http://localhost:8080 \
  -e OWNERS='[{"email":"seed1@gmail.com","password":"password123"},{"email":"seed2@gmail.com","password":"password123"}]' \
  -e USER_PASSWORD=123456 \
  -e TARGET_PHARMACIES=5 \
  -e CONNECT_MAX_RETRIES=5 \
  script.js
```

## Useful flags

```bash
k6 run --http-debug=full script.js
k6 run --out json=results.json script.js
```

## Thresholds (initial)

- `http_req_failed` < 5% (retries during connect race are expected)
- `http_req_duration` p95 < 800 ms, p99 < 1500 ms
- `login_errors` < 5%

## Notes

- Only **GETs** + required writes (create apotek code) are used.
- Cookies handled per VU via the cookie jar.
- CSRF header sent for owner `code/create` POST.
- Setup walks all owners until it has enough pharmacies with ≥2 users.
