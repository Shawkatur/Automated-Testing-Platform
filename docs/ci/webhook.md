# Triggering runs via webhook

Any system that can send an HTTP request can trigger QualityHub. Create an API token in **Settings → API tokens**.

```bash
curl -X POST "$QA_SERVER_URL/api/ci/trigger" \
  -H "Authorization: Bearer $QA_API_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{
        "suites": ["Demo API - Todos Service"],     # suite names or ids (optional)
        "categories": ["e2e"],                       # and/or whole categories (optional)
        "environment": "Local Demo",                 # environment name or id (optional, defaults to the first)
        "meta": { "commit": "abc123", "branch": "main" }
      }'
# → 202 { "runs": [{ "id": "…", "suite": "…", "status": "queued" }] }
```

Poll `GET /api/ci/runs/:id` until `status` is one of `passed | failed | error | cancelled`;
the response includes a `failures` array. `GET /api/runs/:id/report.junit.xml` returns JUnit XML.
The bundled CLI (`node cli/qa.mjs run …`) wraps all of this and exits `1` when a run fails.
