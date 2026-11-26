# Educatia public chatbot (Gemini + Pinecone)

The public widget calls `POST /api/v1/chatbot/chat`. Gemini and Pinecone credentials stay in this backend's `.env`; the widget sends only the user message and recent conversation history.

## Configuration

Copy `.env.example` values into the backend `.env`, then fill in the Gemini and Pinecone credentials. Pinecone serverless deployment defaults to AWS `us-east-1` and can be changed with `PINECONE_CLOUD` and `PINECONE_REGION`. The admin portal can explicitly initialize a Pinecone **dense vector** index using the configured name, dimension (`EMBEDDING_DIMENSIONS`, 768 by default), and cosine metric. It does not overwrite or recreate an existing index.

## Indexing

After setting backend credentials, open **AI Management → Chatbot Management** in the Admin Portal. Use **Initialize Pinecone Index** to create the configured index if it is missing; the backend verifies an existing index and refuses to overwrite an incompatible one. Then use one of:

- `POST /api/v1/chatbot/index/full` to embed and upsert the current public catalog from scratch.
- `POST /api/v1/chatbot/index/sync` to upsert changed public records and remove vectors for deleted or deactivated records.

The portal sends its existing admin JWT as `Authorization: Bearer <token>`. The first indexing run creates `chatbot_vector_sync_state` and `chatbot_indexing_runs` automatically. Their DDL is also in `chatbot_vector_sync_migration.sql` for manual deployment. The sync state stores IDs and hashes only. The activity view reports completed counts and current operation state; the existing indexer does not provide live percentage progress.

Embedding calls (including question embeddings) share one backend limiter. Defaults are 80 inputs per minute, concurrency 1, and an 800 ms minimum spacing; each embedded text counts as one input. HTTP 429 and temporary 5xx failures use provider retry delays when supplied, otherwise exponential backoff with jitter. Configure this with `GEMINI_EMBEDDING_MAX_REQUESTS_PER_MINUTE`, `GEMINI_EMBEDDING_CONCURRENCY`, `GEMINI_EMBEDDING_MIN_INTERVAL_MS`, and `GEMINI_EMBEDDING_RETRY_ATTEMPTS`. The indexer saves deterministic vector checkpoints after successful Pinecone uploads. Start Full Indexing again after a failure, or Resume after pausing: unchanged checkpointed records are skipped, and the failed/current record is retried. A full run only deletes obsolete vectors after it has scanned the complete catalog. The admin dashboard polls per-record progress and shows embedding rate, retries, vector uploads, and the latest checkpoint.

The chatbot uses `gemini-3.5-flash-lite` by default for low-latency responses. Gemini SDK automatic retries are disabled so requests do not sit through several long hidden backoffs; indexing embeddings instead use the explicit limiter/retry policy above. `GEMINI_HTTP_TIMEOUT_MS` defaults to 10 seconds per Gemini request.

## Data scope

Only active, non-deleted rows from `countries`, `cities`, `universities`, and selected public option types in `config_values` are indexed. Student, lead, application, payment, and document rows are excluded. The inspected MySQL schema has no program, scholarship, tuition, admission-requirement, or pathway tables, so the assistant will say those details are not present in the catalog.

Country and city questions are resolved directly from the same active MySQL catalog before semantic RAG. Country lists use active `countries`; UK is resolved through the active country row's `GB` code, and answers use its stored country name. City lists and single-city lookups use active `cities` joined to active countries. Combined lists are grouped by country, and a country-only prompt such as `UK` includes that country's cities. Recent conversation history is used for concise city/country follow-ups. Pinecone remains the semantic path for broader university and study questions.

The widget contact request uses the existing MySQL-backed `POST /api/v1/public/queries` endpoint. Local chat history remains in browser storage.

## Application enquiries

The five-step chatbot assessment loads unique active destination IDs and names from the public, read-only `GET /api/v1/chatbot/catalog/countries` endpoint. It reuses `POST /api/v1/public/queries`. Current city, destination, course, education, and English test map to the existing online query fields. An additive `preferred_country_id` field preserves a selected catalog ID on `online_queries`; apply the corresponding SQL in `online_queries_migration.sql` before deploying this backend change to an existing database. The existing leads schema stores the converted destination as text, so the ID remains associated with the online enquiry after conversion.

The public widget detects clear application or counselling intent in English and Roman Urdu and starts a structured, refresh-persistent form. Catalog details mentioned in the conversation are prefilled when available. Name, email, and phone are required; the student must confirm before submitting. During capture, the widget also accepts these details conversationally and validates them. A successful submission creates an `online_queries` row with source `Chatbot`; this endpoint does not create a `leads` row. An administrator can review the enquiry in Online Queries and convert it to a lead using the existing workflow. A matching chatbot retry within 24 hours returns the existing enquiry reference to prevent another review item being created.
