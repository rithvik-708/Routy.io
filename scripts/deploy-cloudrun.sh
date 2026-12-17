#!/usr/bin/env bash
# Build the gateway image and deploy it to Cloud Run as routy-gateway. docs/CLOUD.md has the one-time
# setup (APIs, Artifact Registry, secrets, service account) this expects.
#
#   PROJECT_ID=my-project ROUTY_DASHBOARD_URL=https://app.example.com scripts/deploy-cloudrun.sh
#
# Environment:
#   PROJECT_ID            required
#   ROUTY_DASHBOARD_URL   required: the dashboard's origin, used in error messages
#   REGION                asia-south1
#   IMAGE                 $REGION-docker.pkg.dev/$PROJECT_ID/routy/gateway:<git commit>
#   MAX_INSTANCES         2 (Supabase Free); 3 on Supabase Pro (connection budget, contract C4.1)
#   SERVICE_ACCOUNT       routy-gateway@$PROJECT_ID.iam.gserviceaccount.com
#   CREDENTIAL_KEYS       "1": versions of ROUTY_CREDENTIALS_KEY_V* to load, e.g. "1 2" while rotating
#   SKIP_BUILD=1          deploy an image that is already pushed (IMAGE)
#   NO_TRAFFIC=1          deploy without sending it traffic, to try it on its own URL first
set -euo pipefail
cd "$(dirname "$0")/.."

: "${PROJECT_ID:?Set PROJECT_ID to the Google Cloud project}"
: "${ROUTY_DASHBOARD_URL:?Set ROUTY_DASHBOARD_URL to the origin of the dashboard, e.g. https://app.example.com}"
REGION="${REGION:-asia-south1}"
MAX_INSTANCES="${MAX_INSTANCES:-2}"
SERVICE_ACCOUNT="${SERVICE_ACCOUNT:-routy-gateway@${PROJECT_ID}.iam.gserviceaccount.com}"
CREDENTIAL_KEYS="${CREDENTIAL_KEYS:-1}"

if [ -z "${IMAGE:-}" ]; then
  if [ "${SKIP_BUILD:-}" = "1" ]; then
    echo "SKIP_BUILD=1 needs IMAGE: the image to deploy." >&2
    exit 1
  fi
  if [ -n "$(git status --porcelain)" ]; then
    echo "The working tree has uncommitted changes, and the image is tagged with the commit. Commit them, or set IMAGE." >&2
    exit 1
  fi
  IMAGE="${REGION}-docker.pkg.dev/${PROJECT_ID}/routy/gateway:$(git rev-parse --short=12 HEAD)"
fi

# Secret Manager names; only their names appear here, never values.
secrets="DATABASE_URL=routy-gateway-database-url:latest,ROUTY_INTERNAL_TOKEN=routy-internal-token:latest"
for v in $CREDENTIAL_KEYS; do
  secrets="${secrets},ROUTY_CREDENTIALS_KEY_V${v}=routy-credentials-key-v${v}:latest"
done

if [ "${SKIP_BUILD:-}" != "1" ]; then
  # Cloud Build, so the image is always linux/amd64 and no local Docker is needed.
  gcloud builds submit --project "$PROJECT_ID" --tag "$IMAGE" .
fi

# --no-cpu-throttling: usage flushes, LISTEN and retention run between requests.
# --allow-unauthenticated: the gateway authenticates customers itself (their Routy keys).
args=(
  --project "$PROJECT_ID"
  --region "$REGION"
  --image "$IMAGE"
  --service-account "$SERVICE_ACCOUNT"
  --min-instances 1
  --max-instances "$MAX_INSTANCES"
  --concurrency 250
  --no-cpu-throttling
  --cpu 1
  --memory 1Gi
  --timeout 3600
  --port 8080
  --allow-unauthenticated
  --set-secrets "$secrets"
  --set-env-vars "ROUTY_MODE=cloud,NODE_ENV=production,DATABASE_SCHEMA=telemetry,ROUTY_DASHBOARD_URL=${ROUTY_DASHBOARD_URL}"
)
if [ "${NO_TRAFFIC:-}" = "1" ]; then args+=(--no-traffic --tag candidate); fi

gcloud run deploy routy-gateway "${args[@]}"
echo "Deployed ${IMAGE}. Check it: curl \$(gcloud run services describe routy-gateway --project ${PROJECT_ID} --region ${REGION} --format 'value(status.url)')/health"
