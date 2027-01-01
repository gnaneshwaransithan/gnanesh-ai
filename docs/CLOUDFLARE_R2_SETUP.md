# Cloudflare R2 Persistent File Storage Setup

Gnanesh AI stores all persistent binary assets in a **private Cloudflare R2 bucket** in production via the S3-compatible API (AWS Signature Version 4, implemented natively with Node `crypto` + `fetch` — zero extra npm packages).

## What Is Stored in R2

| Category | Object Key Prefix | DB Reference |
|---|---|---|
| Resume PDFs (manual upload & Google Form sync) | `resumes/<userId>/<candidateId>.pdf` | `shortlist_candidates.resume_storage_path = r2://resumes/...` |
| Uploaded documents | `uploaded-docs/<docId>.<ext>` | Derived from `documents.id` + `file_type` |
| Generated documents (PDF/DOCX/XLSX/CSV/MD/TXT) | `generated-docs/<filename>` | `generated_documents.filename` |
| Chat / uploaded reference images | `generated-images/<filename>` | `generated_images.filename` |

Existing local DB rows referencing local filesystem paths continue working in local development without modification.

## 1. Create a Private R2 Bucket (Cloudflare Dashboard)

1. Open **Cloudflare Dashboard → R2 Object Storage → Create bucket**.
2. Choose a bucket name (e.g., `gnanesh-ai-private-storage`).
3. Leave **Public Access DISABLED** (do **not** enable `r2.dev` or attach a public custom domain).
   - All downloads go through Gnanesh AI's authenticated backend endpoints (or short-lived SigV4 presigned URLs), which enforce session auth, role-based access, and per-user ownership checks.

## 2. Create a Scoped R2 API Token

1. Go to **R2 → Manage R2 API Tokens → Create API token**.
2. Permissions: **Object Read & Write**.
3. Scope: **Apply to specific buckets only** → select your private bucket.
4. Copy the generated:
   - **Access Key ID** → `R2_ACCESS_KEY_ID`
   - **Secret Access Key** → `R2_SECRET_ACCESS_KEY`
   - **Account ID** (shown on R2 overview) → `R2_ACCOUNT_ID`
   *(Optional override: `R2_ENDPOINT=https://<ACCOUNT_ID>.r2.cloudflarestorage.com`)*

## 3. Configure Backend Environment Variables (Render)

Add these **only** in your Render backend environment (never commit real values to Git or `.env.example`):

| Variable | Required | Value |
|---|---|---|
| `STORAGE_PROVIDER` | Yes (prod) | `r2` |
| `R2_ACCOUNT_ID` | Yes (unless `R2_ENDPOINT` set) | Your Cloudflare Account ID |
| `R2_ENDPOINT` | Optional | Defaults to `https://<R2_ACCOUNT_ID>.r2.cloudflarestorage.com` |
| `R2_BUCKET_NAME` | Yes | Private bucket name (e.g., `gnanesh-ai-private-storage`) |
| `R2_ACCESS_KEY_ID` | Yes | Scoped R2 Access Key ID |
| `R2_SECRET_ACCESS_KEY` | Yes | Scoped R2 Secret Access Key |
| `R2_REGION` | Optional | `auto` (default) |
| `R2_SIGNED_URL_TTL_SECONDS` | Optional | `300` (clamped `60–3600`) |
| `ALLOW_EPHEMERAL_STORAGE` | Optional | `false` (default — prod **refuses to start** without R2 unless explicitly overridden) |

## 4. Local Development

No R2 credentials are required locally:
- Keep `STORAGE_PROVIDER=local` (or leave all `R2_*` unset).
- Local files remain stored under `backend/uploads/resumes/`, `backend/data/uploaded-docs/`, `backend/data/generated-docs/`, and `backend/data/generated-images/`.

## 5. Production Startup & Verification Checklist

1. Confirm `/health` returns `status: "ok"`, `dbConnected: true`, and:
   ```json
   "storage": { "provider": "r2", "configured": true, "persistent": true, "bucketConfigured": true }
   ```
2. Smoke-test upload → download → delete for:
   - Manual Resume PDF upload + PDF preview + candidate deletion
   - Document Studio upload + preview + delete
   - Generated PDF/DOCX download
   - Chat image upload + authenticated retrieval
3. Verify a second user **cannot** download User A's resume, document, or image (`404`/`403`).
4. Verify direct unauthenticated `https://<account>.r2.cloudflarestorage.com/<bucket>/<key>` returns `403`.
5. Redeploy Render once and confirm previously uploaded files remain downloadable.

## 6. Security Notes

- Keep the bucket private at all times; never expose `R2_SECRET_ACCESS_KEY` to the frontend.
- Backend download endpoints emit `X-Content-Type-Options: nosniff` and `Cache-Control: private, no-store`.
- Production refuses to silently fall back to Render's ephemeral disk if R2 configuration is missing or incomplete.
- Rotate the R2 API token immediately if compromised and update Render env vars.
