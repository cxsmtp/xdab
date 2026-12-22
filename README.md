# XDab: badminton stroke and movement coach

A phone web app that watches a badminton court through the camera, recognises
each player's strokes and movement, and gives technique feedback. It runs
entirely on the phone: no video leaves the device and no cloud AI is involved.

## How it works

1. **Pose tracking.** An on-device pose model (MediaPipe Pose Landmarker) turns
   each video frame into body joints for every person in view. This is the only
   learned component.
2. **Court mapping.** The app finds the nearest court's floor lines in the
   camera picture by itself (`shared/src/vision/courtDetect.ts`, classical
   line detection, no learned model) and, on phones with several rear lenses,
   tries each to find the view that shows most of the court. A partly visible
   court is fine. Corners can still be dragged by hand as a fallback. From then
   on every player's feet are mapped to real court metres, which tells the app
   who is on which side, which zone they are in, and how far they move.
3. **Stroke detection** (`src/analysis/playerAnalyzer.ts`). A stroke is a burst
   of racket-hand speed. Its type (serve, clear, smash, drop, drive, block, net
   shot, net kill, lift; forehand or backhand) follows from fixed rules: hand
   height at contact, swing speed, court zone and follow-through.
4. **Coaching rules** (`src/analysis/rules.ts`). Each stroke is checked against
   a rule book of joint-angle and timing checks: arm extension, elbow
   preparation, non-racket arm, body rotation, lunge depth, upright back, stepping to the shuttle, arriving balanced, racket foot leading, low
   stance, serve height. Movement checks tie your player to the opponent's hit:
   ready position, split step, reaction time, recovery to base.
5. **Rallies and scoring.** Strokes are grouped into rallies automatically. In
   match mode the app prompts for who won each rally and keeps the score with
   full rules (21 points, two clear, cap at 30, best of three, service court and
   doubles server rotation, change of ends).

The side nearest the camera is the side being coached; the far side is the
opposition, tracked so the app knows when they hit. Singles and doubles are
both supported.

All thresholds are in `src/config.ts`. They are first estimates and need tuning
against real footage.

## Structure

```
shared/   the rule engine: stroke detection, coaching rules, rallies, scoring,
          court geometry and the data types. No browser or server code, so
          both sides can use it and it is tested on its own.
client/   the phone app: camera, pose model, court marking, live view, summary.
server/   serves the built app and stores every finished session, so the
          history is kept in one place and visible from any device.
```

The phone does all the analysis and works with no connection. Each finished
session is saved on the phone first and uploaded when the player is signed in
and the server is reachable. No video is stored: a session is its summary plus
one compact row per stroke (time, player, stroke, zone, speed, position, rules
passed and failed).

### Accounts, coaches and notes

- Anyone can register with an email address; a 6-digit code sent by email
  signs them in (no passwords). The profile holds a name and an "I am a coach"
  switch.
- A player can choose one coach. That coach can read the player's sessions and
  add notes to them; nobody else can. Removing the coach removes the access.
- Notes are voice recordings or text, attached to a session. They can be
  recorded on the player's phone during or after a session (the coach speaks
  into it), or added by the coach from their own account. Recordings are kept
  on the phone until they have been uploaded.

Server API (`server/src/index.ts`), all under `/api`, JSON unless noted:

| Request | Purpose |
| --- | --- |
| `POST auth/request`, `POST auth/verify`, `POST auth/logout` | sign in by emailed code |
| `GET me`, `PATCH me` | profile: name, coach switch, chosen coach |
| `GET coaches?q=` | coaches to choose from (names only) |
| `GET players` | a coach's players |
| `GET sessions[?player=]`, `GET/PUT/DELETE sessions/:id` | sessions |
| `GET sessions/:id/notes`, `PUT sessions/:id/notes/:noteId` | notes |
| `PUT/GET notes/:id/audio`, `DELETE notes/:id` | a note's recording (binary) |

Data is one SQLite file plus the audio files, under `server/data/` (set
`DATA_DIR` to move it). Sign-in emails go through the Hostinger Mail API and
need `MAIL_API_TOKEN` and `MAIL_MAILBOX_ID`; for local development set
`DEV_SHOW_CODE=1` and the code is filled in for you.

Once the server can send sign-in codes, a profile (email and name) is required
before the app can be used at all. Until then it stays open so it can be tried.

`ADMIN_EMAILS` (comma-separated) names the admins. An admin can create a profile
for anyone (`POST admin/users`), sees every player, and, like a coach with their
own players, can record a session on their own phone for a chosen player. That
player finds the profile and sessions waiting when they sign in with that email.

## Running it

```
npm install
npm run build   # builds the app and the server
npm start       # serves both on http://localhost:3000 (set PORT to change)
npm test        # rule engine, court detection and server API tests
```

For development run `DEV_SHOW_CODE=1 npm run dev:server` and `npm run dev` side by side.

Phone cameras only work over HTTPS (or on localhost), so to use it at a court
the server must be hosted behind HTTPS. "Analyse a video" runs the same
analysis on a recorded clip.

## Known limits

- The shuttle is not tracked, so the app cannot tell where a shot landed or who
  won the rally; the point winner is a one-tap input.
- Stroke types are inferred from the body alone. Smash vs clear vs drop is the
  least certain distinction.
- Players are found by zooming into each court half and then following each
  player with a close crop, so far-side players are tracked too. A player hidden
  behind a partner or lying on the floor is still lost for those frames.
- Strokes are found by sound and by sight together (`shared/src/audio/hits.ts`
  for the sound: a band-pass filter, a running median and a threshold). A clear
  click is credited to the player whose racket hand was moving fastest at that
  moment; a faint click counts only when a swing goes with it; a full swing
  with no sound at all still counts when it is that side's turn. Loudness
  against that side's usual hit separates hard strokes from soft ones. Each
  stroke in the saved log says whether it was heard or only seen.
- The racket hand can be set on a profile and per player (opponents too) at
  set-up; "Auto" works it out from play.
- The shuttle is followed with fixed rules (`shared/src/vision/shuttle.ts`):
  small bright things that are only there for one frame, away from moving
  people, joined into steady paths. A flight says which side hit and when, so
  it confirms a stroke, or finds one that made no sound and showed no clear
  swing; how it flew (high, fast, slow) refines the stroke type. On two phone
  recordings it followed roughly a third of the shots. It adapts to the frame
  rate (a loaded phone may deliver 20 uneven frames a second) and ignores spots
  that keep producing sightings: shuttles lying on the floor, lights. On phones that allow it
  the frames are read in a background worker so none are missed.
- Each session's video is kept on the phone (newest four) and can be downloaded
  with the data as one zip from the summary screen.
- Off by default: with `VIDEO_STORE_GB` set, each session's video is also sent to
  the server (in pieces, resuming after a break) and kept in `DATA_DIR/video` up to that size,
  oldest removed first. The player, their coach and the admin can download it.
- With `FEED_KEY` set (32+ characters), `GET /api/feed` (header `x-feed-key`) lists
  every session, `/api/feed/:id` gives its data and `/api/feed/:id/video` its video
  while one is held; videos older than `VIDEO_KEEP_DAYS` (7) are removed.
- The admin can connect a Google Drive on the profile screen (Google's code
  sign-in, OAuth client of type "TVs and Limited Input devices", scope
  `drive.file`; or by pasting restore details from another portal). Every
  signed-in phone then uploads each session's zip straight to a folder "XDab"
  there: the server only opens the upload, the video never passes through it.
- The summary says whether the session looked like shuttle feeding, one stroke
  repeated, or rallies, and how many pose readings a second the phone managed.
- Measured on one 15-second broadcast clip of elite doubles with clean sound
  (`client/eval.html` is the frame-by-frame harness): 23 hits heard, 17 credited
  to a player. Of 12 checked by eye, 8 went to the right side, 2 were wrong or
  uncredited and 2 were unclear. Stroke types remain the least certain part.
- Sound and picture can be up to about a tenth of a second apart; the rules
  allow for that, but a phone with a large audio delay will credit fewer hits.
- In doubles, two partners crossing close together can swap identities.
