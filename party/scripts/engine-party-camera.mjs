// engine-party-camera.mjs - the party camera rules through a REAL engine: while the hog is idle the
// player's cursor steers the whole camera around the map (free look), selecting a weapon or moving,
// jumping or aiming with the hog snaps the camera back to it, and a fired projectile is followed until
// it explodes.
//   HWENGINE=<hwengine> HWPREFIX=<Data dir> node scripts/engine-party-camera.mjs
// env: PORT (IPC port, default 18677)   MODE=stream also passes --stream-video-port (the stream host's
//      engine config: the camera re-attaches to the hog by itself after a shot); the default party config
//      runs the Qt host's. The hint tap is observed in both modes.
//      DEBUG=<dir> writes hints.json and engine.log there.
import net from "node:net";
import { spawn } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ENGINE = process.env.HWENGINE;
const PREFIX = process.env.HWPREFIX;
const PORT = Number(process.env.PORT || 18677);
const HINT_PORT = PORT + 1;
const VIDEO_PORT = PORT + 2;
const STREAM = process.env.MODE === "stream";
const DEBUG = process.env.DEBUG;
const W = 1280, H = 720;

if (!ENGINE || !PREFIX) {
  console.error("usage: HWENGINE=<path to hwengine> HWPREFIX=<Data dir> node scripts/engine-party-camera.mjs");
  process.exit(2);
}

const AMMO_QT = "939192942219912103223511100120000000021110010101111100010001";
const AMMO_PROB = "040504054160065554655446477657666666615551010111541111111073";
const AMMO_DELAY = "000000000000020550000004000700400000000022000000060002000000";
const AMMO_CRATE = "131111031211111112311411111111111111121111111111111111111111";
const AM_GRENADE = "\x01";

let failures = 0;
function check(name, cond, detail = "") {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${detail ? "  -- " + detail : ""}`);
  if (!cond) failures++;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function frame(text) {
  const b = Buffer.from(text, "utf8");
  if (b.length > 255) throw new Error("frame too long");
  return Buffer.concat([Buffer.from([b.length]), b]);
}

// the phone's relative cursor deltas: 'P' + two big endian int32, exactly what the frontend streams
function cursorFrame(x, y) {
  const b = Buffer.alloc(10);
  b[0] = 9;
  b[1] = 0x50; // 'P'
  b.writeInt32BE(x, 2);
  b.writeInt32BE(y, 6);
  return b;
}

function makeTeam(name, color, hash) {
  const lines = [
    `eammloadt ${AMMO_QT}`,
    `eammprob ${AMMO_PROB}`,
    `eammdelay ${AMMO_DELAY}`,
    `eammreinf ${AMMO_CRATE}`,
    "eammstore",
    `eaddteam ${hash} ${color} ${name}`,
    "egrave Statue",
    "efort Plane",
    "evoicepack Default",
    "eflag hedgewars",
  ];
  for (let i = 0; i < 4; i++) {
    lines.push(`eaddhh 0 100 ${name}Hog${i + 1}`);
    lines.push("ehat NoHat");
  }
  return lines;
}

const engineMessages = [];
const hints = [];   // { flags, hx, hy, tx, ty, fx, fy, at }
const engineConsole = [];
const t0 = Date.now();
let sock = null;
let configSent = false;

const engineLogRaw = (...a) => {
  const line = a.join(" ");
  engineConsole.push(line);
  process.stderr.write(`[engine] ${line}\n`);
};

function waitFor(predicate, timeoutMs, label) {
  return new Promise((resolve, reject) => {
    const existing = engineMessages.find(predicate);
    if (existing !== undefined) return resolve(existing);
    const timer = setTimeout(() => {
      clearInterval(poll);
      reject(new Error(`timeout waiting for ${label}`));
    }, timeoutMs);
    const poll = setInterval(() => {
      const hit = engineMessages.find(predicate);
      if (hit !== undefined) {
        clearTimeout(timer);
        clearInterval(poll);
        resolve(hit);
      }
    }, 50);
  });
}

const server = net.createServer((socket) => {
  sock = socket;
  let buf = Buffer.alloc(0);
  socket.on("data", (data) => {
    buf = Buffer.concat([buf, data]);
    for (;;) {
      if (buf.length < 1) break;
      const len = buf[0];
      if (buf.length < len + 1) break;
      const payload = buf.subarray(1, len + 1);
      buf = buf.subarray(len + 1);
      engineMessages.push(payload.toString("utf8"));
      if (payload[0] === 0x43 /* 'C' */ && !configSent) {
        configSent = true;
        const config = [
          frame("TL"),
          frame("e$mapgen 0"),
          frame("e$template_filter 0"),
          frame("e$feature_size 24"),
          frame("eseed cameratest"),
          frame("etheme Nature"),
          frame("e$turntime 9999000"),
          frame("e$ready 0"),
          frame("e$inithealth 100"),
          frame("eparty 1"),
          ...makeTeam("Alpha", 16711680, "0".repeat(32)).map(frame),
          ...makeTeam("Bravo", 255, "1".repeat(32)).map(frame),
          frame("!"),
        ];
        socket.write(Buffer.concat(config));
      }
      if (payload[0] === 0x3f /* '?' */) socket.write(frame("!"));
    }
  });
});
server.listen(PORT, "127.0.0.1");

// the hint tap: 28 bytes, seven LE int32 (flags, hog x, hog y, cursor x, cursor y, gear x, gear y)
const hintSrv = net.createServer((s) => {
  let held = Buffer.alloc(0);
  s.on("data", (c) => {
    held = Buffer.concat([held, c]);
    while (held.length >= 28) {
      hints.push({
        flags: held.readInt32LE(0), hx: held.readInt32LE(4), hy: held.readInt32LE(8),
        tx: held.readInt32LE(12), ty: held.readInt32LE(16),
        fx: held.readInt32LE(20), fy: held.readInt32LE(24), at: Date.now(),
      });
      held = held.subarray(28);
    }
  });
  s.on("error", () => {});
});
hintSrv.listen(HINT_PORT, "127.0.0.1");

// in stream mode the engine also pushes frames to the video tap; they are discarded here
const videoSrv = net.createServer((s) => { s.on("data", () => {}); s.on("error", () => {}); });
if (STREAM) videoSrv.listen(VIDEO_PORT, "127.0.0.1");

const userDir = mkdtempSync(join(tmpdir(), "hwcam-"));
const args = [
  "--internal", "--port", String(PORT),
  "--hidden", "--nosound", "--nomusic",
  "--width", String(W), "--height", String(H), "--zoom", "100",
  "--stream-hint-port", String(HINT_PORT),
  ...(STREAM ? ["--stream-video-port", String(VIDEO_PORT)] : []),
  "--prefix", PREFIX, "--user-prefix", userDir,
];
const engine = spawn(ENGINE, args, { stdio: ["ignore", "pipe", "pipe"] });
engine.stderr.on("data", (d) => engineLogRaw(String(d).trim()));
engine.stdout.on("data", (d) => engineLogRaw(String(d).trim()));
engine.on("exit", (code) => engineLogRaw("exited code=" + code));

const since = (t) => hints.filter((h) => h.at >= t);
const hogXs = (list) => list.filter((h) => h.flags & 1).map((h) => h.hx);
const mean = (a) => (a.length ? a.reduce((s, v) => s + v, 0) / a.length : null);
// the hog x averaged over the hints in the window [now - ms, now]
const hogX = (ms) => { const a = hogXs(since(Date.now() - ms)); return a.length ? mean(a) : null; };

// cursor deltas with the pointer pad for ms, then let the camera settle
async function freeLook(ms) {
  for (let i = 0; i < Math.ceil(ms / 25); i++) { sock.write(cursorFrame(30, 0)); await sleep(25); }
  await sleep(800);
}
// walk the hog with the cursor keys and wait until it stands still again
async function walk(ms) {
  const t = Date.now();
  sock.write(frame("e+right"));
  await sleep(ms);
  sock.write(frame("e-right"));
  await sleep(2500);
  return t;
}

try {
  await waitFor((m) => m.startsWith("eproto"), 30000, "eproto");
  check("engine handshake (eproto)", true);

  await waitFor((m) => m.startsWith("xAlpha"), 60000, "turn notice Alpha");
  const turnStart = Date.now();
  await sleep(2500);   // let the camera settle on the hog

  const base = hogX(2000);
  check("turn start: the camera sits on the hog", base !== null, `no hog hints; ${hints.length} hints total`);
  const base2 = hogX(800);
  check("turn start: the camera is steady on the hog", base !== null && base2 !== null && Math.abs(base - base2) < 30, `hog x ${base?.toFixed(0)} -> ${base2?.toFixed(0)}`);

  // free look: the phone streams cursor deltas while the hog is idle, and the camera follows them
  const t1 = Date.now();
  await freeLook(1000);
  const panned = hogX(800);
  check("free look: the camera pans with the cursor", base !== null && panned !== null && Math.abs(panned - base) > 150, `hog x ${base?.toFixed(0)} -> ${panned?.toFixed(0)}`);
  check("free look: the cursor is reported to the close-up", since(t1).some((h) => h.flags & 2), "");

  // selecting a weapon puts the camera and cursor back on the hog
  sock.write(frame("esetweap " + AM_GRENADE));
  await sleep(3000);
  const recentred = hogX(1500);
  check("weapon selected: the camera recentres on the hog", base !== null && recentred !== null && Math.abs(recentred - base) < 130, `hog x ${base?.toFixed(0)} -> ${recentred?.toFixed(0)}`);
  check("weapon selected: free look is over (no cursor hint)", !since(Date.now() - 1200).some((h) => h.flags & 2), "");

  // moving the hog snaps the camera back to it and keeps it there
  const beforeWalk = hogX(800);
  sock.write(cursorFrame(30, 0)); sock.write(cursorFrame(30, 0));
  await sleep(400);
  const walkStart = await walk(1000);
  const during = hogX(1000);
  check("the hog moving is reported to the close-up", since(walkStart).some((h) => h.flags & 8), "");
  check("hog moving: the camera snapped back to it", beforeWalk !== null && during !== null && Math.abs(during - beforeWalk) < 170, `hog x ${beforeWalk?.toFixed(0)} -> ${during?.toFixed(0)}`);

  // firing the grenade: the camera follows the projectile until it explodes
  const fireAt = Date.now();
  sock.write(frame("e+attack"));
  await sleep(1200);
  sock.write(frame("e-attack"));
  const flying = await new Promise((res) => {
    const end = Date.now() + 5000;
    const p = setInterval(() => {
      if (since(fireAt).some((h) => h.flags & 4)) { clearInterval(p); res(true); }
      else if (Date.now() > end) { clearInterval(p); res(false); }
    }, 50);
  });
  check("a projectile in flight is reported (focus)", flying, "");
  const focus = since(fireAt).filter((h) => h.flags & 4);
  if (focus.length > 3) {
    const span = Math.max(...focus.map((h) => h.fx)) - Math.min(...focus.map((h) => h.fx));
    check("the focus tracks the flying projectile", span > 40, `focus x span ${span.toFixed(0)} px over ${focus.length} hints`);
  }
  // the grenade explodes: the focus goes away
  const endFlight = await new Promise((res) => {
    const end = Date.now() + 15000;
    const p = setInterval(() => {
      const recent = since(Date.now() - 1500);
      if (recent.length && !recent.some((h) => h.flags & 4)) { clearInterval(p); res(Date.now()); }
      else if (Date.now() > end) { clearInterval(p); res(null); }
    }, 100);
  });
  check("the projectile exploded and the focus went away", endFlight !== null, "");

  if (STREAM) {
    // the stream host's engine re-attaches the camera to the hog after a shot on its own
    await sleep(4000);
    const back = hogX(2000);
    check("stream: the camera re-attached to the hog after the shot", beforeWalk !== null && back !== null && Math.abs(back - beforeWalk) < 180, `hog x ${beforeWalk?.toFixed(0)} -> ${back?.toFixed(0)}`);
  }

  check("no fatal 'E' from the engine", !engineMessages.some((m) => m.startsWith("E")), "");
  check("the hint tap sent records", hints.length > 50, `${hints.length} hints`);
} catch (err) {
  console.log(`FAIL  ${err.message}`);
  failures++;
} finally {
  try { if (sock) sock.write(frame("eforcequit")); } catch {}
  await new Promise((r) => setTimeout(r, 1500));
  engine.kill("SIGKILL");
  server.close();
  hintSrv.close();
  videoSrv.close();
  if (DEBUG) {
    mkdirSync(DEBUG, { recursive: true });
    writeFileSync(join(DEBUG, "hints.json"), JSON.stringify(hints.map((h) => ({ t: Math.round(h.at - t0), ...h }))));
    writeFileSync(join(DEBUG, "engine.log"), engineMessages.join("\n"));
    writeFileSync(join(DEBUG, "engine-console.log"), engineConsole.join("\n"));
  }
}

console.log(failures === 0 ? "\nENGINE CAMERA TEST: ALL PASS" : `\n${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
