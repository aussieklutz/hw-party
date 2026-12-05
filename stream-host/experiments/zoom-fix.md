# zoom-fix: player-steerable close-up view

Plan for the `zoom-fix` branch (off `master` at a03cdece1).

## Today's behaviour

The close-up (the small picture on the active player's phone) is cut by the
agent from the engine's video frame, centred on a hint the engine sends over
`--stream-hint-port` (20 bytes: flags, hog x/y, cursor x/y, about 20 a second):

- a targeting weapon is selected (`isCursorVisible`) -> the view follows the
  aiming cursor;
- otherwise -> the view follows the active hog, and the engine camera is
  pinned to the hog anyway (`InitCameraBorders` keeps it centred), so the
  player cannot look anywhere else.

The player cannot pan the view; the pointer pad only moves the engine cursor,
which the camera ignores while no targeting weapon is selected.

## Goal

- At the start of a turn and whenever a weapon is selected, the cursor (and so
  the view) snaps back to the active hedgehog.
- The rest of the time the player can move the view anywhere: the pointer pad
  or a drag on the close-up pans the camera across the map.
- When a projectile weapon (Bazooka, Grenade, ...) or a self-moving gear
  (Birthday Cake, ...) has been fired, the view follows that gear.
- If the player moves, jumps or aims, the view snaps back to the hedgehog.
- The close-up shows twice as much of the game: the window grows from
  320x216 to 640x432 of a 1080-line frame (a 2x zoom-out, i.e. four times the
  area; the phone scales it down to the same size on screen).
- The same cursor/weapon/camera behaviour must work for party mode (Qt host);
  the stream worker and the party worker both serve it.

## Design

The engine stays the single source of truth: the agent still centres the crop
on whatever the engine hints, so no per-player state lives in the worker and
`room.ts` does not change at all (it stays byte-identical between the two
workers).

### Engine (hedgewars/*.pas, gated on isPartyMode)

1. `PartyRecentreCursor` (uWorld.pas) is generalised: instead of parking the
   cursor at the screen centre it computes the active hog's current screen
   position, puts the cursor there and syncs `prevPoint`, then re-attaches
   `FollowGear` to the hog. Turn start keeps calling it; weapon selection is
   the new second caller.
2. Weapon selection recentres: wherever a weapon switch is applied
   (uAmmos.pas, the `setweap` command path and `ApplyAmmoChanges`), party mode
   recentres the cursor to the hog first. Selecting a targeting weapon then
   starts aiming from the hog, as players expect.
3. Free look: in party mode, cursor deltas while no targeting weapon is
   selected (and nothing else holds the camera) put the engine into a
   free-look state: the camera pans with the cursor the same way the edge-pan
   band works while targeting, and the auto re-attach of `FollowGear` to the
   hog is suppressed while free-looking, so the player can look anywhere.
4. Snap back: the free look ends (and `FollowGear` re-attaches to the hog)
   when the active hog moves, jumps, aims or attacks, when a weapon is
   selected, when the turn changes, or when a followed gear (projectile)
   takes over.
5. Projectile follow: the engine's own camera already follows fired gears;
   verify it is set for projectiles and self-moving gears in party mode and
   add it where it is missing, so the view follows the projectile.
6. Hint extension (uFrameTap.pas `SendHint`): the record grows from 20 to
   28 bytes (7 little-endian ints): `flags, hogX, hogY, cursorX, cursorY,
   focusX, focusY` with two new flag bits - bit 4: a followed gear other than
   the hog is on screen (projectile in flight), bit 8: the active hog is
   moving/jumping/aiming. The cursor (bit 2) is also reported while free
   looking. ArgParsers help text updated to match.

### Agent (stream-host/agent/)

- composite.mjs parses the 28-byte hints and exposes `target` (cursor in use
  or free look), `focus` (projectile position) and `hogMoving`.
- hogview.mjs picks the crop centre each frame, in priority order:
  1. followed projectile (flag 4) -> centre on it, fast follow;
  2. cursor (flag 2, targeting or free look) -> centre on it;
  3. hog moving/jumping/aiming (flag 8) -> snap to the hog;
  4. otherwise the hog.
  A new turn or a hint that leaves a mode resets the smoothing so each
  handover snaps as designed.
- The window defaults grow to HOG_VIEW_W=640, HOG_VIEW_H=432.

### Phone page (stream-host/worker/public/index.html)

- Dragging on the close-up canvas sends `{type:"cursor"}` deltas (converted
  from canvas pixels to engine cursor units with the frame/zoom scale), the
  same message the pointer pad already sends - so no new message type and no
  change to `room.ts` in either worker.
- The party page needs no change: its pointer pad already moves the cursor,
  and party mode has no close-up to drag.

### Workers

`room.ts` is unchanged, so the byte-identity test keeps passing; both workers
are redeployed with the new stream page (party page ships unchanged but is
redeployed all the same).

## Tests

- hogview-crop.mjs: new hint format, the priority order above, the 640x432
  window.
- hogview-e2e.mjs: a drag on the close-up moves the view (headless Chrome).
- hogview-real.mjs: real engine - free look pans the hint position, firing
  makes the view follow the projectile.
- worker-sync.mjs, queued-admit.mjs: regression.
- Engine builds in the podman image and `ctest` passes (except the known
  gravity_get_set.lua failure that fails on pristine upstream too).

## Ship

Windows engine rebuilt in the podman Wine image, then the desktop bundles and
the live host refreshed; `hwstream` and the party worker redeployed.
