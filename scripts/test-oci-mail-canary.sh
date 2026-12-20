#!/usr/bin/env bash
# Explicitly authorized internal email canary. Uses an isolated copy of the website
# and the existing protected service environment; never writes production enquiries.
set -euo pipefail
if [ "${1:-}" != "--send-internal-test" ]; then
  echo 'This sends two real internal test emails, one to the configured admin inbox and one to info@racforge.com.'
  echo 'Run with --send-internal-test only when ready to verify those mailboxes.'
  exit 2
fi
cd "$(dirname "$0")/.."
test -f dist/server.cjs
test "$(id -u)" != 0
PORT=3901
BASE="http://127.0.0.1:$PORT"
if ss -lntH "( sport = :$PORT )" | grep -q .; then
  echo 'Canary port is already in use; aborting.' >&2
  exit 1
fi
sudo test -s /etc/racforge-website/mail.env
STORAGE=$(mktemp -d /tmp/racforge-website-mail-canary.XXXXXX)
chmod 700 "$STORAGE"
UNIT="racforge-website-mail-canary-$$"
cleanup() {
  sudo systemctl stop "$UNIT.service" >/dev/null 2>&1 || true
  echo "CANARY_STORAGE=$STORAGE (synthetic record only)"
}
trap cleanup EXIT
sudo systemd-run --quiet --collect --unit="$UNIT" \
  --property="User=$(id -un)" --property="Group=$(id -gn)" \
  --property="WorkingDirectory=$PWD" \
  --property="EnvironmentFile=/etc/racforge-website/mail.env" \
  --property="RuntimeMaxSec=120" --property="NoNewPrivileges=yes" \
  --setenv=NODE_ENV=production --setenv=HOST=127.0.0.1 --setenv=PORT="$PORT" \
  --setenv=RACFORGE_WEBSITE_DATA_DIR="$STORAGE" \
  --setenv=RACFORGE_DISABLE_FIREBASE=true --setenv=RACFORGE_PUBLIC_AI_ENABLED=false \
  --setenv=RACFORGE_DEPLOYMENT=mail-canary \
  /usr/bin/node "$PWD/dist/server.cjs"
READY=0
for i in $(seq 1 25); do
  if curl -fsS --max-time 2 "$BASE/api/health" >"$STORAGE/health.json" 2>/dev/null &&
     python3 -c 'import json,sys; assert json.load(sys.stdin)["deployment"]=="mail-canary"' <"$STORAGE/health.json"; then
    READY=1
    break
  fi
  sleep 1
done
test "$READY" = 1
TAG="OCI-MAIL-CANARY-$(date -u +%Y%m%dT%H%M%SZ)"
PAYLOAD=$(python3 - "$TAG" <<'PYTHON'
import json, sys
print(json.dumps({"firstName":"RAC Forge","lastName":"Internal Test","email":"info@racforge.com","phoneNumber":"0000000000","subject":sys.argv[1],"message":"Controlled internal OCI migration test. No customer enquiry; no action required."}))
PYTHON
)
HTTP_CODE=$(curl --max-time 55 -sS -o "$STORAGE/first.json" -w '%{http_code}' \
  -X POST "$BASE/api/contact" -H 'Content-Type: application/json' --data "$PAYLOAD")
echo "CANARY_SUBJECT=$TAG"
echo "CANARY_HTTP=$HTTP_CODE"
python3 - "$STORAGE" <<'PYTHON'
import json,sys
from pathlib import Path
p=Path(sys.argv[1])
r=json.loads((p/'first.json').read_text())
assert r.get('storedLocally') and r.get('receiptId'), 'No durable receipt'
for key in ['receiptId','adminEmailSent','userEmailSent','deliveryStatus']:
    print(f'{key}={r.get(key)}')
PYTHON
# Same exact payload must return the same receipt without sending again.
REPEAT_CODE=$(curl --max-time 10 -sS -o "$STORAGE/repeat.json" -w '%{http_code}' \
  -X POST "$BASE/api/contact" -H 'Content-Type: application/json' --data "$PAYLOAD")
echo "REPEAT_HTTP=$REPEAT_CODE"
python3 - "$STORAGE" <<'PYTHON'
import json,sys
from pathlib import Path
p=Path(sys.argv[1])
a=json.loads((p/'first.json').read_text())
b=json.loads((p/'repeat.json').read_text())
records=json.loads((p/'contactInquiries.json').read_text())
assert b.get('duplicate') is True and a.get('receiptId')==b.get('receiptId')
assert len(records)==1
print('CANARY_DUPLICATE_SUPPRESSED')
if records[0]['delivery'] == {'admin':'accepted','user':'accepted'}:
    print('MAIL_BRIDGE_ACCEPTANCE_PASSED')
else:
    print('MAIL_BRIDGE_RECONCILIATION_REQUIRED')
    sys.exit(1)
PYTHON
