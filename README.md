# XDab: badminton stroke and movement coach

A phone web app that watches a badminton court through the camera, recognises
each player's strokes and movement, and gives technique feedback. It runs
entirely on the phone: no video leaves the device and no cloud AI is involved.

## How it works

1. **Pose tracking.** An on-device pose model (MediaPipe Pose Landmarker) turns
   each video frame into body joints for every person in view. This is the only
   learned component.
2. **Court mapping.** You drag four dots onto the court corners once. From then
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
session is saved on the phone first and uploaded when the server is reachable.

Server API (`server/src/index.ts`):

| Request | Purpose |
| --- | --- |
| `GET /api/health` | liveness check |
| `GET /api/sessions` | list of sessions, newest first |
| `GET /api/sessions/:id` | one full session |
| `PUT /api/sessions/:id` | store a session (safe to repeat) |

Sessions are stored as one JSON file each under `server/data/` (set `DATA_DIR`
to move it). There are no user accounts yet: anyone who can reach the server
can read and add sessions.

## Running it

```
npm install
npm run build   # builds the app and the server
npm start       # serves both on http://localhost:3000 (set PORT to change)
npm test        # rule-engine tests on synthetic swings
```

For development run `npm run dev:server` and `npm run dev` side by side.

Phone cameras only work over HTTPS (or on localhost), so to use it at a court
the server must be hosted behind HTTPS. "Analyse a video" runs the same
analysis on a recorded clip.

## Known limits

- The shuttle is not tracked, so the app cannot tell where a shot landed or who
  won the rally; the point winner is a one-tap input.
- Stroke types are inferred from the body alone. Smash vs clear vs drop is the
  least certain distinction.
- Far-side players are small in the picture and tracked less reliably.
- In doubles, two partners crossing close together can swap identities.
