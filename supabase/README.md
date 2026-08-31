# Supabase Setup

1. Create or open a Supabase project.
2. Copy the project URL from Project Settings > API.
3. Put it in `.env` as `SUPABASE_URL=https://...supabase.co`.
4. Run `supabase/schema.sql` once in the SQL editor.
5. Run `supabase/skill_vfx_schema.sql` to enable the VFX Skills tab.
6. Restart the local app with `npm start`.

The backend uses `SUPABASE_SECRET_KEY` only on the Node server. Do not expose it in browser code.

Data goes into Postgres tables. Image files, previews and references go into the `sprite-pipeline` Storage bucket.

## What Lives In Supabase

- Character catalog and production status: `characters`, `states`.
- Generated assets and runtime exports: `assets` plus Storage objects under `assets/` and `exports/`.
- Style/reference gallery: `references_gallery` plus Storage objects under `references/`.
- Correction chat and generation history: `messages`, `jobs`.
- Skill VFX catalog and generation history: `skill_vfx`, `skill_vfx_jobs`.
- Validation/contact/preview outputs: Storage objects under `previews/` and `reports/`.

## Local Cache

The Node app still creates temporary files under `.cache/` while preparing and validating generated images, because the current Python validation scripts operate on local files. These files are not the canonical source in Supabase mode and are ignored by Git.
