# Satu Apotek — k6 Load Test

Simulates **25 pharmacies × 5 concurrent users** (**125 VUs**) doing realistic read flows.

Aligned with seed scale from [satu-apotek-be#12](https://github.com/danivideda/satu-apotek-be/pull/12):
5 owners × 5 pharmacies × 5 users.

## What it does

1. **setup()** (once)
   - Login **5 owners** (`seed1` … `seed5@gmail.com`)
   - For each owner: list pharmacies → fetch detail (users)
   - Collect until **25 pharmacies** (or `TARGET_PHARMACIES`)
2. **Each VU**
   - Owner login → create one-time apotek code → Pharmacy Connect (retries on race)
   - User Login (`user_id` + `123456`)
   - Loop of GETs: user check → products list → product detail → units → profile
     (with 0.5–3 s think time)

Steady state: **10 minutes** at **125 VUs**.

## Important: one-time apotek codes

Backend **deletes** the apotek code after a successful `POST /v1/auth/pharmacies/connect`.

So each VU creates its own code (owner login → create code → connect), with retries when VUs race on the same pharmacy.

## Prerequisites

- Backend running (default `http://localhost:8080`)
- Database seeded (after PR #12 seed scale):

```bash
just seed
```

- k6 installed: https://k6.io/docs/get-started/installation/

## Run

```bash
# Default (localhost:8080, 125 VUs, 10m steady)
k6 run script.js

# Custom base URL
k6 run -e BASE_URL=http://localhost:8080 script.js

# Override scale / owners
k6 run \
  -e BASE_URL=http://localhost:8080 \
  -e TARGET_VUS=125 \
  -e USERS_PER_PHARMACY=5 \
  -e TARGET_PHARMACIES=25 \
  -e CONNECT_MAX_RETRIES=8 \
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
- Setup walks all owners until it has enough pharmacies with ≥5 users.
