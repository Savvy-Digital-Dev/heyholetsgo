# Video Instructions staging

The HoHo branch exposes **Explain with video** for assignments where a superuser or a direct manager can assign the task. Staff use the video link on the task card. **Video yang dikirim** shows progress to the sender. Completion means 95% of the timeline has played. HoHo tracks player events and resume position, not attention or comprehension.

## Setup

1. Use a **separate staging Supabase project** with the existing HoHo schema and test accounts. Apply [video-instructions.sql](../supabase/video-instructions.sql) to staging. Use the staging URL and publishable key in the staging site's `assets/js/config/env.js`.
2. Create a dedicated folder on the external SSD for staging video, separate from the Phase 1 dummy. Ensure Node can read and write to that folder after the Mac restarts. The API checks that the storage device and directory have not changed since startup.
3. Run `node video-server/server.mjs` with Node 22+, FFmpeg (libx264), and ffprobe. Configure the environment below using a private service configuration.
4. Set staging's `VIDEO_INSTRUCTIONS_URL` to the server's HTTPS origin after its external route is verified. For local testing, serve the staging site at `http://localhost:8000` and set the API origin to `http://127.0.0.1:43972`.

| Server setting | Value |
| --- | --- |
| `VIDEO_ROOT` | Existing absolute directory on the external SSD |
| `HOHO_ORIGIN` | Exact staging site origin, no trailing slash |
| `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY` | Staging project settings |
| `SUPABASE_SERVICE_ROLE_KEY` | Staging legacy service-role JWT, server only |
| `VIDEO_SIGNING_KEY` | Random secret of at least 32 characters, server only |
| `VIDEO_PORT` | Optional, defaults to 43972 on loopback |
| `VIDEO_STORAGE_RESERVE_BYTES` | Optional free-space reserve, defaults to 5 GiB |
| `FFMPEG`, `FFPROBE` | Optional executable paths |

The server writes WebM upload chunks to disk, converts one video at a time, and discards the source after a successful MP4 conversion. For video scrubbing, the MP4 endpoint supports byte ranges. HoHo authorizes the grant through Supabase and the grant expires after 15 minutes. Treat a playback URL as a temporary credential. Keep logs free of signed query strings. Changes to a recipient's permissions can take up to the grant lifetime to affect an already-issued URL.

## Staging checks

Run `node --test tests/*.test.js` and `HOHO_TEST_VIDEO=1 node --test tests/video-server.test.mjs` from the repository root. The video test starts temporary loopback servers and uses FFmpeg to produce a small synthetic file.

On Chrome desktop, use staging accounts for the superuser, a manager, their direct report, and an unrelated staff member. Record a screen, window, and tab, and try each camera and mic combination. Test a long recording with Chrome backgrounded and a connection interruption. Verify preview, assignment, the staff badge without page reload, resume, and a seek near the end leaving skipped portions uncounted. Repeat playback from outside the office and test three concurrent viewers. Confirm the unrelated account cannot access the task or request a playback grant.

The recorder retries failed chunks during the open session. If the backlog exceeds 64 MiB, capture stops and the remaining upload can be retried in the same session. Reloading or closing that session loses the in-memory backlog. Discarded drafts can be removed from HoHo while still open. Abandoned sessions and video files whose tasks were deleted require storage cleanup before rolling out to staff.

The frontend is inactive while `VIDEO_INSTRUCTIONS_URL` is empty. Keep production on its current branch and schema when testing this work.

## Vercel Preview

Set these variables in the Vercel project under **Preview**, scoped to `feature/video-instructions`, then redeploy that Preview.

- `HOHO_PREVIEW_SUPABASE_URL` is the staging Supabase HTTPS origin.
- `HOHO_PREVIEW_SUPABASE_PUBLISHABLE_KEY` is the staging publishable or anon key.
- `HOHO_PREVIEW_VIDEO_URL` is the verified public HTTPS origin for the Mac mini video API.

Configure the video API's `HOHO_ORIGIN` to match the exact Preview hostname testers will use, preferably the stable branch URL. Keep the service role key and signing key in the Mac mini service environment. The Preview build requires all three variables together, rejects the existing production Supabase URL, and exposes only static frontend assets.
