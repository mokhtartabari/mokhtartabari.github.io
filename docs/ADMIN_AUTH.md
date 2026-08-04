# /admin authentication

`/admin` is a published static page again. It is safe to publish **only** because
access is enforced by Supabase — not by anything in the page.

- **Before:** a passcode compared in client-side JS, and every query authenticated
  with the anon key. The passcode was readable in the bundle, and the data was
  only as private as the RLS policies (which, until 2026-08-04, let anyone read
  `subscribers` and `feedback`).
- **Now:** sign in with email + password → Supabase returns a JWT for the
  `authenticated` role → PostgREST enforces owner-scoped RLS against that JWT.
  The anon key stays public and grants nothing on these tables.

## The trap

Do **not** write policies as plain `to authenticated`. If email signups are
enabled, anyone can create an account and become `authenticated` — which would
hand them exactly the data we just closed off. Both of these are required:

1. Policies scoped to the owner's email (below).
2. Public signups disabled: **Authentication → Providers → Email →
   "Allow new users to sign up" → off**.

## One-time setup

**1. Create the owner account.** Authentication → Users → Add user → set an
email and password, and tick "Auto Confirm User".

**2. Disable signups.** As above. Do this *after* creating the account.

**3. Apply the policies.** Replace `OWNER_EMAIL` with the address from step 1:

```sql
-- Reads the dashboard needs
create policy "owner reads" on public.subscribers
  for select to authenticated using ((auth.jwt() ->> 'email') = 'OWNER_EMAIL');
create policy "owner reads" on public.feedback
  for select to authenticated using ((auth.jwt() ->> 'email') = 'OWNER_EMAIL');
create policy "owner reads" on public.chart_events
  for select to authenticated using ((auth.jwt() ->> 'email') = 'OWNER_EMAIL');
create policy "owner reads" on public.content_drafts
  for select to authenticated using ((auth.jwt() ->> 'email') = 'OWNER_EMAIL');
create policy "owner reads" on public.pipeline_logs
  for select to authenticated using ((auth.jwt() ->> 'email') = 'OWNER_EMAIL');

-- Writes the dashboard performs
create policy "owner deletes" on public.subscribers
  for delete to authenticated using ((auth.jwt() ->> 'email') = 'OWNER_EMAIL');
create policy "owner deletes" on public.feedback
  for delete to authenticated using ((auth.jwt() ->> 'email') = 'OWNER_EMAIL');
create policy "owner updates" on public.content_drafts
  for update to authenticated
  using ((auth.jwt() ->> 'email') = 'OWNER_EMAIL')
  with check ((auth.jwt() ->> 'email') = 'OWNER_EMAIL');
```

`chart_reactions` is deliberately absent: nothing reads it, since reactions only
ever go through the `security definer` RPC. Eight policies total.

`chart_stats` needs nothing extra — its existing public SELECT already covers
the authenticated role, and the public chart pages depend on it.

## What must stay true

The anon key must never regain read access to these tables. The current
anon-role baseline is INSERT-only on `subscribers`, `feedback`, `chart_events`
and `pipeline_logs`, SELECT on `chart_stats`, and EXECUTE on the two
`security definer` RPCs. `content_drafts` is written by
`content-machine-orchestrator` with `service_role`, which bypasses RLS.

CI enforces the page side: `.github/workflows/ci.yml` fails the build if a
passcode or the old `admin_authorized` gate reappears in `dist/`.

## Applied state (2026-08-04)

Owner account created, public signups disabled, and all eight policies applied.
Verified afterwards: the anon key reads 0 rows from `subscribers`, `feedback`,
`chart_events`, `content_drafts` and `pipeline_logs`; `chart_stats` still
returns rows for the public chart pages; `/auth/v1/signup` returns
`422 signup_disabled`; a wrong password returns `400 invalid_credentials`.

## Verifying

```sql
select tablename, policyname, cmd, roles from pg_policies
where schemaname = 'public' order by tablename, cmd;
```

Then, signed out, confirm the anon key still reads nothing:

```bash
curl -s "$PUBLIC_SUPABASE_URL/rest/v1/subscribers?select=*&limit=1" \
  -H "apikey: $PUBLIC_SUPABASE_ANON_KEY" \
  -H "Authorization: Bearer $PUBLIC_SUPABASE_ANON_KEY"
# expect: []
```
