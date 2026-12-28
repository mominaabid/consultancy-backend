# Local Facebook and Instagram Lead Ads setup

Qubix backend uses Node.js/Express and MySQL tenant pools. In this local setup it runs on **3002** (`PORT=3002`). The React/Vite portal runs on **5173**. Meta connection records, encrypted Page tokens, OAuth states, webhook events, and audit rows live in each tenant database; the master database remains the tenant registry only.

## Requirements and local secrets

1. Create a Meta developer app with Facebook Login for Business and the Marketing API/Lead Ads use case enabled. Add a test user and test Page first.
2. Install ngrok using the official installer, sign in, and configure its auth token as described in ngrok's dashboard.
3. Start the backend from `consultancy-backend` with `npm run dev` (`PORT=3002`). Start the frontend from `portal-educatia-chatbot-merged` with `npm run dev` (Vite is configured for 5173).
4. In another terminal run `ngrok http 3002`. Copy the HTTPS forwarding URL, for example `https://abc123.ngrok-free.app`.
5. Copy the Meta entries from `.env.example` into the backend's local `.env` only. Do not commit `.env` or place any Meta credential in the frontend environment.

Generate the encryption key and a high-entropy verification token locally:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Set the backend values (use the app's actual ID and secret):

```dotenv
META_APP_ID=your_meta_app_id
META_APP_SECRET=your_meta_app_secret
META_WEBHOOK_VERIFY_TOKEN=your_random_verify_token
META_GRAPH_API_VERSION=v27.0
META_TOKEN_ENCRYPTION_KEY=your_base64_32_byte_key
META_OAUTH_REDIRECT_URI=https://YOUR-NGROK-DOMAIN.ngrok-free.app/api/v1/integrations/meta/callback
META_WEBHOOK_CALLBACK_URL=https://YOUR-NGROK-DOMAIN.ngrok-free.app/api/v1/integrations/meta/webhook
META_DEAUTH_CALLBACK_URL=https://YOUR-NGROK-DOMAIN.ngrok-free.app/api/v1/integrations/meta/deauthorize
APP_PUBLIC_BASE_URL=http://localhost:5173
# Optional: set when the Meta Login for Business setup uses a Login Configuration.
META_LOGIN_CONFIG_ID=
```

Restart the backend after changing `.env`. If ngrok assigns a new URL, update both callback variables and the matching Meta dashboard URLs, then restart the backend.

## Apply tenant database migration

Back up databases and apply the migration once to each tenant database that should use Meta:

```powershell
mysql -h YOUR_TENANT_DB_HOST -P 3306 -u YOUR_TENANT_DB_USER -p YOUR_TENANT_DB_NAME < migrations/20261222_meta_lead_ads.sql
```

Do not run this migration in `masterdb`. It does not add foreign keys or a business-user mapping table. It adds integration tables, nullable contact columns for Meta leads whose forms omit those values, and Meta metadata columns plus a business-scoped deduplication index to `online_queries`.

## Configure Meta app and local callbacks

Use these exact callback paths, with your current ngrok host:

| Purpose | Local receiving route |
|---|---|
| OAuth redirect URI | `https://YOUR-NGROK-DOMAIN.ngrok-free.app/api/v1/integrations/meta/callback` |
| Webhook callback URL | `https://YOUR-NGROK-DOMAIN.ngrok-free.app/api/v1/integrations/meta/webhook` |
| Optional user data deletion callback | `https://YOUR-NGROK-DOMAIN.ngrok-free.app/api/v1/integrations/meta/deauthorize` |

In Meta Login for Business settings, enable OAuth login, require web OAuth, and add the exact OAuth redirect URI under valid redirect URIs. In Webhooks, subscribe to the **Page** object and configure the callback URL and the same verify token as `META_WEBHOOK_VERIFY_TOKEN`. Add the `leadgen` field. The OAuth request asks for `leads_retrieval`, `pages_show_list`, `pages_read_engagement`, and `pages_manage_metadata`. Instagram and ad-management permissions are not requested by this Facebook Lead Ads flow. Meta may require App Review and business verification before non-role users can grant the requested permissions.

If the Meta app enables the User Data Deletion callback, configure the optional callback above. Qubix validates Meta's signed request and marks all active Pages connected under that Meta user as disconnected, clearing their stored Page tokens.

## Verify the callback and connect a Page

After starting the backend and ngrok, verify the GET route from PowerShell (replace the token with the local value):

```powershell
Invoke-WebRequest 'https://YOUR-NGROK-DOMAIN.ngrok-free.app/api/v1/integrations/meta/webhook?hub.mode=subscribe&hub.verify_token=YOUR_VERIFY_TOKEN&hub.challenge=local-check'
```

The response body should be exactly `local-check`. An invalid verify token should return HTTP 403.

In Qubix, sign in as the tenant's super admin or business admin, select the business, open **Online Queries → Meta Lead Ads**, and choose **Connect Facebook**. Authorize the Meta user, choose a Page, optionally select lead forms, and connect it. Qubix attempts the Page-level `leadgen` subscription and shows its state; use **Check subscription** or **Retry subscription** if needed.

The OAuth callback exchanges the authorization code on the backend. Its short-lived opaque grant is bound to tenant, selected business, authenticated Qubix user, and the same Qubix session. Page tokens are encrypted at rest and never returned to the browser.

## Send a test lead

1. Use Meta's Lead Ads Testing Tool for a test Page/form after the Page is connected and the subscription is active.
2. Confirm the request reaches the ngrok URL and that the backend acknowledges it with HTTP 200. Invalid signatures return 401; events that cannot be stored return 503 so Meta can retry.
3. The backend persists a deduplicated event before acknowledging it. A worker retrieves full lead data and creates an Online Query in the connected tenant database and business. Check the `Facebook` source and the original field answers in the query's `meta_field_data` metadata.
4. If the lead is missing, inspect `meta_webhook_events.processing_status` and `last_error` in that tenant database. Tokens and lead answers are not written to logs.

## Endpoints

- `POST /api/v1/integrations/meta/connect` (authenticated admin/super admin): starts OAuth and returns an authorization URL.
- `GET /api/v1/integrations/meta/callback` (public OAuth callback): validates one-time state and redirects to the portal.
- `GET /api/v1/integrations/meta/connections`, `/grants/:grantId/pages`, `/grants/:grantId/forms`: authenticated connection and asset management.
- `POST /api/v1/integrations/meta/connections`: connects the selected Page and attempts subscription.
- `GET /api/v1/integrations/meta/connections/:id/subscription`, `POST .../:id/subscribe`, `DELETE /api/v1/integrations/meta/connections/:id`: inspect, retry, and disconnect.
- `GET /api/v1/integrations/meta/webhook`: verifies Meta's challenge.
- `POST /api/v1/integrations/meta/webhook`: validates the raw-body HMAC signature, maps Page ID through active tenant connections, and persists lead events.
- `POST /api/v1/integrations/meta/deauthorize`: validates Meta's signed user deauthorization request and clears matching Page connections and tokens across active tenants.

## Local versus production

This setup keeps the portal and API local; ngrok only forwards the Meta callbacks to port 3002. The temporary ngrok URL is not a production deployment and usually changes between sessions. Do not put production credentials in the local `.env`. Production needs its own HTTPS callback, separate secrets/encryption key, Meta app review/permissions, and per-tenant migration rollout.

## External Meta setup still required

Meta App ID/secret, app mode, Login for Business configuration, allowed test users, permission grants/App Review, Page lead access, and an active public HTTPS ngrok tunnel are external prerequisites. This workspace does not contain Meta credentials, so real OAuth, Page discovery, subscription, Instagram eligibility, and Lead Ads delivery cannot be claimed as live-tested yet.
