# Email Campaigns deployment

Campaign tables are created inside each tenant database. The Express process runs the campaign worker every 15 seconds; multiple PM2 instances can share the worker because recipient claims use MySQL row locks and a unique campaign/step/recipient key.

## Environment

Add these values to the backend environment (do not commit the generated encryption key):

```dotenv
CAMPAIGN_EMAIL_ENCRYPTION_KEY=<base64-encoded-random-32-byte-key>
APP_PUBLIC_BASE_URL=https://portal.educatia.pk
```

Generate a key on the server with:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

Keep the same key across backend instances and backups. Losing it makes saved SMTP passwords unreadable. `JWT_SECRET` must also be configured because marketing unsubscribe and click links are signed with it.

## Database migration

Back up each tenant database, then run the migration against every active tenant database. The migration is repeatable and adds nullable consent fields to `leads` and `online_queries` when missing.

```bash
mysql --defaults-extra-file=/secure/path/mysql-client.cnf TENANT_DATABASE < migrations/20270101_email_campaigns.sql
```

Repeat the command with each tenant database name. Do not run this against the master database.

For databases that already applied the original campaign migration, apply the attachment table migration too:

```bash
mysql --defaults-extra-file=/secure/path/mysql-client.cnf TENANT_DATABASE < migrations/20270101_email_campaign_attachments.sql
```

Repeat it for every active tenant database. New installations can apply the main migration, which also creates this table.

The visual template editor stores personalization fallbacks and branding with each business template. Apply this migration to every tenant database before deploying the visual template editor:

```bash
mysql --defaults-extra-file=/secure/path/mysql-client.cnf TENANT_DATABASE < migrations/20270102_email_template_visual_metadata.sql
```

The migration is repeatable and preserves existing templates. Run it separately for every active tenant database.

## Release steps

1. Configure `CAMPAIGN_EMAIL_ENCRYPTION_KEY` and `APP_PUBLIC_BASE_URL` in the backend service environment. Use the public CRM origin for `APP_PUBLIC_BASE_URL`.
2. Apply the campaign/attachment migrations required by the tenant and apply `20270102_email_template_visual_metadata.sql` to every active tenant database.
3. Deploy the backend branch and restart the PM2 backend process. The worker starts with the Express service; no separate worker process is required.
4. Build and deploy the frontend. Existing Vercel static hosting is sufficient for the UI; the worker runs on the backend host.
5. As an admin, open **Configuration → Connect Email**, connect a Gmail app password or public custom SMTP host, and use the signed-in mailbox for the test message. The account is stored only after SMTP verification and the test send succeed.
6. Create a small test campaign and send only to a mailbox controlled by the operator. Confirm send, click, unsubscribe, pause/resume, and reports before using a larger audience.

The backend blocks localhost/private SMTP addresses. Local fake SMTP is allowed only in `NODE_ENV=test` with `CAMPAIGN_TEST_SMTP_ALLOW_LOCALHOST=1`; production never enables that test exception.
