#!/usr/bin/env bash
# Run from the website checkout after npm run build. Never targets the live website.
set -euo pipefail
cd "$(dirname "$0")/.."
PORT=3900
BASE="http://127.0.0.1:$PORT"
test -f dist/server.cjs
if ss -lntH "( sport = :$PORT )" | grep -q .; then
  echo 'Test port is already in use; refusing to run.' >&2
  exit 1
fi
storage=$(mktemp -d /tmp/racforge-website-guard.XXXXXX)
chmod 700 "$storage"
printf 'invalid-json\n' > "$storage/contactInquiries.json"
pid=''
cleanup() {
  if [ -n "$pid" ]; then
    kill "$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
  fi
  rm -rf -- "$storage"
}
trap cleanup EXIT

NODE_ENV=production HOST=127.0.0.1 PORT="$PORT" \
  RACFORGE_WEBSITE_DATA_DIR="$storage" RACFORGE_DEPLOYMENT=isolated-test \
  MAIL_BRIDGE_URL='' MAIL_RELAY_SECRET='' BOT_SECRET_TOKEN='' GEMINI_API_KEY='' \
  RACFORGE_PUBLIC_AI_ENABLED=false RACFORGE_DISABLE_FIREBASE=true \
  node dist/server.cjs > "$storage/server.log" 2>&1 &
pid=$!

ready=0
for i in $(seq 1 30); do
  if ! kill -0 "$pid" 2>/dev/null; then
    echo 'Isolated instance terminated; aborting.' >&2
    exit 1
  fi
  if curl -fsS --max-time 2 "$BASE/api/health" > "$storage/health.json" 2>/dev/null &&
     python3 -c 'import json,sys; assert json.load(sys.stdin)["deployment"]=="isolated-test"' < "$storage/health.json"; then
    ready=1
    break
  fi
  sleep 1
done
test "$ready" = 1

check() {
  local name="$1" expected="$2"
  shift 2
  local code
  code=$(curl --max-time 10 -sS -o "$storage/response" -w '%{http_code}' "$@")
  printf '%s: %s\n' "$name" "$code"
  test "$code" = "$expected"
}

check HOME 200 "$BASE/"
check SITEMAP 200 "$BASE/sitemap.xml"
check SERVER_BUNDLE_PRIVATE 404 "$BASE/server.cjs"
check SOURCE_MAP_PRIVATE 404 "$BASE/server.cjs.map"
check DOCUMENT_CACHE_PRIVATE 404 "$BASE/documents_cache.json"
check ENCODED_CACHE_PRIVATE 404 "$BASE/%64ocuments_cache.json"
check ENQUIRIES_PRIVATE 404 "$BASE/contactInquiries.json"
check UNKNOWN_API 404 "$BASE/api/nonexistent"
check BOT_DISABLED_WITHOUT_SECRET 503 -X POST "$BASE/api/posts" -H 'Content-Type: application/json' -d '{}'
check PUBLIC_UPLOAD_BLOCKED 403 -X POST "$BASE/api/upload"
check IMAGE_GENERATION_DISABLED 503 -X POST "$BASE/api/generate-image"
check INVALID_CHAT_REJECTED 400 -X POST "$BASE/api/chat" -H 'Content-Type: application/json' -d '{}'
check LOCAL_CHAT_FALLBACK 200 -X POST "$BASE/api/chat" -H 'Content-Type: application/json' -d '{"userMessage":"Hello","messages":[]}'
python3 -c 'import json,sys; assert json.load(sys.stdin)["isFallback"] is True' < "$storage/response"

check INVALID_STORAGE 503 -X POST "$BASE/api/contact" -H 'Content-Type: application/json' \
  -d '{"firstName":"Test","lastName":"Storage","email":"test@example.invalid","phoneNumber":"0000000000","subject":"Storage guard","message":"Synthetic test only"}'
python3 -c 'import json,sys; d=json.load(sys.stdin); assert d["success"] is False and d["emailSent"] is False and "safely save" in d["error"]' < "$storage/response"
grep -qx 'invalid-json' "$storage/contactInquiries.json"

printf '[]\n' > "$storage/contactInquiries.json"
payload='{"firstName":"Synthetic","lastName":"Retry","email":"test@example.invalid","phoneNumber":"0000000000","subject":"Retry guard","message":"Synthetic test only"}'
check SAVED_WITHOUT_MAIL 202 -X POST "$BASE/api/contact" -H 'Content-Type: application/json' -d "$payload"
python3 -c 'import json,sys; d=json.load(sys.stdin); assert d["success"] and d["storedLocally"] and not d["emailSent"] and not d["duplicate"]' < "$storage/response"
cp "$storage/response" "$storage/first.json"
check DUPLICATE_RECEIPT 202 -X POST "$BASE/api/contact" -H 'Content-Type: application/json' -d "$payload"
python3 - "$storage" <<'PYTHON'
import json, sys
from pathlib import Path
p = Path(sys.argv[1])
first = json.loads((p / 'first.json').read_text())
repeat = json.loads((p / 'response').read_text())
records = json.loads((p / 'contactInquiries.json').read_text())
assert repeat['duplicate'] and repeat['receiptId'] == first['receiptId']
assert len(records) == 1
assert records[0]['delivery'] == {'admin': 'uncertain', 'user': 'uncertain'}
print('RETRY_GUARD_PASSED')
PYTHON

headers=$(curl --max-time 10 -sS -D - -o /dev/null -H 'Origin: https://untrusted.example.invalid' "$BASE/api/health")
if printf '%s\n' "$headers" | grep -qi '^access-control-allow-origin:'; then
  echo 'Unexpected CORS allow header' >&2
  exit 1
fi
echo 'CORS_UNTRUSTED_ORIGIN_BLOCKED'
echo 'WEBSITE_PUBLIC_GUARDS_PASSED'
