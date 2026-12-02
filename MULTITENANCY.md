# Database per tenant rollout

## Database layout

Configure `MASTER_DB_*` to a dedicated central database containing only the
`companies` tenant registry in the `masterdb` database. Run `tenant_multitenancy_schema.sql` there. Each
registry row points to a separate company database. Company databases must
already have the current application schema and their own users/roles.

The backend's `DB_*` setting is no longer used for MySQL. Set the master and
tenant connections explicitly. Give the master account read access to
`companies`; use a least-privileged account per tenant database for the tenant
credentials stored there.

## Tenant database passwords

`companies.db_password` may be left `NULL` for a MySQL account with no
password, stored as a plain password, or stored in the optional encrypted
`enc:v1:<iv>:<tag>:<ciphertext>` format. Plain values work without an
encryption key, but are visible to anyone who can read the central database
and its backups. Restrict access to `masterdb` and its backups accordingly.

To use encrypted values, create a stable 32-byte key and keep it in a secret
manager as `TENANT_DB_ENCRYPTION_KEY`:

```sh
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

Encrypt a tenant MySQL password without adding it to shell history where
possible, then place the resulting encrypted string in `companies.db_password`:

```sh
Get-Content -Raw .\tenant-password.txt | node src/utils/encryptTenantPassword.js
```

Never return `companies.db_password` from an API. Changing the encryption key
requires re-encrypting every encrypted tenant password before deploying the
new key.

For a MySQL account with no password, leave `companies.db_password` as `NULL`
or an empty string; the tenant connection will use a blank password. Prefer a
password-protected, least-privileged account in production.

## Login and request routing

The login form sends company code, email, and password. The backend looks up
the active company in the master DB, opens/reuses its bounded pool, verifies
the account in that company's `users` table, and issues a JWT with `tenantId`
and `companyCode`. Protected routes validate the JWT, re-check that tenant is
active, attach `req.tenantDB`, and route the existing query/model layer through
that pool using request-scoped async context. Tenant IDs and DB names sent by
clients are never used as selectors.

Public lead/query forms should send the company's code in `x-company-code`.
For a single-company public website, `PUBLIC_TENANT_CODE` can provide the
server-side default.

## Migration notes

- Run the current application schema migrations against every tenant database
  before enabling their company codes.
- The legacy shared MySQL database is not automatically split into tenant
  databases; provision each company DB and copy only that company's records.
- Existing chat records were not imported into MySQL. The new chat schema
  requires `tenant_id`; migrate records only after confirming which tenant
  owns each record.
- Chatbot vectors use a tenant-specific Pinecone namespace. Run a full index
  for each tenant after provisioning. Existing vectors in the default namespace
  are not copied or deleted automatically; remove them only after verifying
  that no old application deployment still reads that namespace.
- Scheduled work and any code executed outside an authenticated HTTP request
  must explicitly run inside a tenant context before using the MySQL query
  facade. Run chatbot indexing separately for every tenant; each tenant's
  progress and vectors are stored in its own database and Pinecone namespace.
- Existing JWTs without tenant claims require a new sign-in.

## Live verification still required

Before production traffic, configure the central DB and encryption key, register
at least two active companies with separate databases, and copy each company's
data into its database. Then verify login, API reads/writes, chatbot vectors,
chat, notifications, sockets, and uploads while alternating between the two
companies. This workspace has no central tenant registry or tenant database
credentials, so that live isolation check cannot be run here.
