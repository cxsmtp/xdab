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
   preparation, non-racket arm, body rotation, lunge depth, upright back, low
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
- Measured on broadcast clips of elite doubles (`client/eval.html` is the
  frame-by-frame harness used): about half of the detected strokes line up with
  an audible hit, and about half of the audible hits are detected. Swing speed
  alone is not enough for fast, compact doubles strokes; using the sound of the
  hit as the trigger is the planned next step.
- In doubles, two partners crossing close together can swap identities.
