# Satu Apotek — k6 Load Test

Simulates **5 pharmacies × 2 concurrent users** (10 VUs) doing realistic read flows.

## What it does

1. **setup()** (once)
   - Login **multiple owners** (default: `seed1@gmail.com` + `seed2@gmail.com`)
   - For each owner: list pharmacies → fetch detail (users) → create apotek code
   - Collect until **5 pharmacies** (or whatever `TARGET_PHARMACIES` is)
2. **Each VU**
   - Pharmacy Connect with the code
   - User Login (`user_id` + `123456`)
   - Loop of GETs: user check → products list → product detail → units → profile  
     (with 0.5–3 s think time)

Steady state: **3 minutes** at 10 VUs.

## Prerequisites

- Backend running (default `http://localhost:8080`)
- Database seeded:

```bash
just seed
```

- k6 installed: https://k6.io/docs/get-started/installation/

## Run

```bash
cd k6   # or wherever this folder is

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
  script.js
```

## Useful flags

```bash
# More verbose
k6 run --http-debug=full script.js

# Export results
k6 run --out json=results.json script.js

# Cloud (if you have k6 cloud account)
k6 cloud script.js
```

## Thresholds (initial)

- `http_req_failed` < 2%
- `http_req_duration` p95 < 800 ms, p99 < 1500 ms
- `login_errors` < 5%

Tune after first runs against your environment.

## Notes

- Only **GETs** + the required **create apotek code** write are used.
- Cookies (owner / pharmacy / user session + CSRF) are handled per VU via the cookie jar.
- CSRF header (`X-CSRF-Token`) is sent automatically for the owner `code/create` POST.
- Setup walks all owners until it has enough pharmacies with ≥2 users.
- If fewer than 5 pharmacies are available, the test still runs with what it found.
