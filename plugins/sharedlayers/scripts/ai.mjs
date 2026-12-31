#!/usr/bin/env node
/**
 * SharedLayers AI layer helper, for an AI agent working in this project.
 *
 * The SharedLayers extension writes this file into .sharedlayers/ beside an AI
 * layer and keeps it up to date; changes made here by hand are written over.
 * AI.md, next to it, says how an agent uses it. The SharedLayers plugin for
 * Claude Code carries the same file, and its hooks run `wake` (and through it
 * `serve`) with every session.
 *
 *   node .sharedlayers/ai.mjs listen           one line per new request, until stopped
 *   node .sharedlayers/ai.mjs show <id>        a request in full, as JSON
 *   node .sharedlayers/ai.mjs working <id>     tell the person you have started on it
 *   node .sharedlayers/ai.mjs done <id> <text> say what you changed; the person checks it
 *   node .sharedlayers/ai.mjs ask <id> <text>  ask the person something before going on
 *   node ai.mjs serve [project]                the plugin's: listen, and let the extension
 *                                              read and write .sharedlayers over a local port
 *   node ai.mjs wake [project]                 the plugin's hooks: keep the session's serve
 *                                              running, and wake Claude with its requests
 *   node ai.mjs note [project]                 the plugin's hooks: what the session is doing,
 *                                              and the person writing in it (prompt)
 *   node ai.mjs codex [project]                serve, and run Codex on each request as it comes
 *   node ai.mjs copilot [project]              the same with GitHub Copilot
 *   node ai.mjs cursor [project]               the same with Cursor
 *
 * Needs Node 18 or later and nothing else. Every write replaces a file in one
 * step (a new file renamed over the old), so the extension never reads half
 * of one.
 */
import { createHash, randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promises as fs, appendFileSync, openSync, closeSync, writeSync, readFileSync, readdirSync, readSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import { basename, dirname, join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/** A path as the disk names it (/tmp and /private/tmp are one folder on a Mac). */
function real(path) {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** The .sharedlayers folder this works on, and the project it is in. */
let ROOT = process.env.SHAREDLAYERS_DIR || dirname(fileURLToPath(import.meta.url));
let PROJECT = real(dirname(ROOT));
let LAYERS = join(ROOT, 'layers');
/** Read by the extension, to show the person whether anyone is listening. */
let AGENT = join(ROOT, 'agent.json');

function useProject(project) {
  PROJECT = real(project);
  ROOT = join(project, '.sharedlayers');
  LAYERS = join(ROOT, 'layers');
  AGENT = join(ROOT, 'agent.json');
}

/**
 * The app answering, as its replies are marked. `codex` and `copilot` set it
 * for themselves and the commands their AI runs; Codex's sandbox says itself
 * otherwise.
 */
let VIA = process.env.SHAREDLAYERS_VIA || (process.env.CODEX_SANDBOX ? 'Codex' : 'Claude');

const LOOK_MS = Number(process.env.SHAREDLAYERS_LOOK_MS) || 1000;
const BEAT_MS = Number(process.env.SHAREDLAYERS_BEAT_MS) || 3000;
/** How often a session's listener checks its Claude Code is still there, and its wake hook looks for lines. */
const OWNER_LOOK_MS = Number(process.env.SHAREDLAYERS_OWNER_MS) || 5000;
const WAKE_LOOK_MS = Number(process.env.SHAREDLAYERS_WAKE_MS) || 500;
/**
 * A pid file its process has not touched for this long names a process that
 * is gone, whatever that pid is now: Windows hands pids out again within
 * minutes, and a listener ended there is ended outright, files and all. The
 * lock and a session's listener file are touched every beat; a waiting hook's
 * file every look, so it goes stale sooner.
 */
const STALE_MS = Number(process.env.SHAREDLAYERS_STALE_MS) || 20_000;
const WAITER_STALE_MS = Math.max(5000, WAKE_LOOK_MS * 10);
/** How often a session's listener looks for the project's other worktrees with an AI layer. */
const FOLLOW_MS = Number(process.env.SHAREDLAYERS_FOLLOW_MS) || 15_000;
/**
 * The page picture and attached images are saved a moment after the comment.
 * A new request is passed on once its picture is there, or after this long
 * without one (pictures can be off); a reply after a second.
 */
const SETTLE_MS = Number(process.env.SHAREDLAYERS_SETTLE_MS ?? 4000);
const REPLY_SETTLE_MS = Math.min(SETTLE_MS, 1000);
/** How much of a request one line carries; `show` has the rest. */
const LINE_TEXT = 280;

/* ------------------------------------------------------------------ */
/* Layer files                                                         */
/* ------------------------------------------------------------------ */

async function readJson(path) {
  try {
    return JSON.parse(await fs.readFile(path, 'utf8'));
  } catch {
    return null;
  }
}

/** Every layer in the folder, with its file's id. */
async function allLayers() {
  let names = [];
  try {
    names = await fs.readdir(LAYERS);
  } catch {
    return [];
  }
  const layers = [];
  for (const name of names.sort()) {
    if (!name.endsWith('.json')) continue;
    const layer = await readJson(join(LAYERS, name));
    if (layer && Array.isArray(layer.comments)) {
      layers.push({ id: name.slice(0, -'.json'.length), layer });
    }
  }
  return layers;
}

/** Every AI layer in the folder, with its file's id. */
async function aiLayers() {
  return (await allLayers()).filter(({ layer }) => layer.workflow_type === 'ai');
}

/** Writes a file whole: a new one beside it, renamed over it. */
async function replaceFile(path, data) {
  const temp = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  await fs.writeFile(temp, data);
  await fs.rename(temp, path);
}

async function writeLayer(id, layer) {
  await replaceFile(join(LAYERS, `${id}.json`), `${JSON.stringify(layer, null, 2)}\n`);
}

/** The AI layer holding a comment, found by its id or the start of it. */
async function findRequest(ref) {
  if (!ref) fail('Say which request: its id, as listen printed it.');
  const hits = [];
  for (const { id, layer } of await aiLayers()) {
    for (const comment of layer.comments) {
      if (typeof comment?.id === 'string' && comment.id.startsWith(ref)) hits.push({ id, layer, comment });
    }
  }
  if (hits.length === 0) fail(`No request ${ref} in an AI layer in ${ROOT}.`);
  if (hits.length > 1) fail(`${ref} matches ${hits.length} requests; give more of the id.`);
  return hits[0];
}

/**
 * Reads a layer again just before changing it, so a comment the person posted
 * a moment ago is not written over, and writes it back.
 */
async function changeRequest(ref, change) {
  const { id, comment: { id: commentId } } = await findRequest(ref);
  const layer = await readJson(join(LAYERS, `${id}.json`));
  const comment = layer?.comments?.find((c) => c?.id === commentId);
  if (!comment) fail(`Request ${ref} was deleted.`);
  change(comment);
  await writeLayer(id, layer);
  return comment;
}

/* ------------------------------------------------------------------ */
/* What a request is                                                   */
/* ------------------------------------------------------------------ */

/** Where a request stands: sent (waiting for you), working, question or done. */
function statusOf(comment) {
  if (comment.is_resolved) return 'resolved';
  return ['working', 'question', 'done'].includes(comment.ai_status) ? comment.ai_status : 'sent';
}

/** The person's words after the agent's last say: the newest reply, or the comment itself. */
function latestWord(comment) {
  const replies = Array.isArray(comment.replies) ? comment.replies : [];
  const last = replies[replies.length - 1];
  return last && !last.via ? { text: last.body, reply: true } : { text: comment.body, reply: replies.some((r) => !r.via) };
}

function oneLine(text, max) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

/** What `listen` prints for one request: enough to start, in one line. */
function requestLine(comment, status) {
  const { text, reply } = latestWord(comment);
  // The label names the element as the widget does: <h1#title> "Book a lesson".
  const where = [comment.page_url || '/', comment.anchor_element_label ? oneLine(comment.anchor_element_label, 80) : null]
    .filter(Boolean).join(' ');
  const what = oneLine(text, LINE_TEXT) || '(an image; run show)';
  const kind = status === 'working' ? 'Unfinished request' : reply ? 'New reply on request' : 'New request';
  return `${kind} ${comment.id} on ${where}: ${what}`;
}

/**
 * What makes a request news: its id and the person's latest reply. A reply
 * after the agent's answer sends it back (the extension marks it sent again),
 * and is news of its own.
 */
function newsKey(comment) {
  const mine = personReplies(comment);
  return `${comment.id}:${mine.length ? mine[mine.length - 1].id : ''}`;
}

function personReplies(comment) {
  return (Array.isArray(comment.replies) ? comment.replies : []).filter((r) => r && !r.via);
}

/** Whether what the person wrote last has had time to bring its picture and images along. */
function settled(comment, now = Date.now()) {
  const mine = personReplies(comment);
  const last = mine[mine.length - 1];
  if (last) return now - Date.parse(last.created_at) >= REPLY_SETTLE_MS || Number.isNaN(Date.parse(last.created_at));
  if (comment.snapshot_path) return true;
  const age = now - Date.parse(comment.created_at);
  return Number.isNaN(age) || age >= SETTLE_MS;
}

/* ------------------------------------------------------------------ */
/* One listener per project                                            */
/* ------------------------------------------------------------------ */

/**
 * A lock file outside the project, named after it, holding the pid of the
 * process passing its requests on. Two Claude Code sessions in one project, or
 * the plugin and a hand-started listen, would otherwise both take every request.
 */
function projectKey(project = PROJECT) {
  return createHash('sha1').update(project).digest('hex').slice(0, 16);
}

function lockPath() {
  return lockPathOf(PROJECT);
}

/** Another folder's lock (followWorktrees). */
function lockPathOf(project) {
  return join(os.tmpdir(), `sharedlayers-${projectKey(project)}.lock`);
}

/**
 * A Claude Code session's own files beside the lock: its listener's pid
 * (serve), its waiting hook's (waiter), the lines queued for it (queue) and how
 * much of them it has been handed (offset).
 */
function sessionFile(session, kind) {
  return join(os.tmpdir(), `sharedlayers-${projectKey()}-${session}.${kind}`);
}

/** The pid written in a file, or 0. */
function readPid(path) {
  try {
    return Number(readFileSync(path, 'utf8')) || 0;
  } catch {
    return 0;
  }
}

function alive(pid) {
  // 0 would ask about this whole process group, and a negative pid about another one.
  if (!(pid > 0)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/** How long ago a file was written or touched, in ms; Infinity when it is not there. */
function age(path) {
  try {
    return Date.now() - statSync(path).mtimeMs;
  } catch {
    return Infinity;
  }
}

/** Keeps a pid file of this process fresh (STALE_MS), while it still names this process. */
function keepFresh(path, every = BEAT_MS) {
  return setInterval(() => {
    if (readPid(path) !== process.pid) return;
    const now = new Date();
    try {
      utimesSync(path, now, now);
    } catch { /* gone: nothing to keep */ }
  }, every);
}

/** The pid a pid file names, while that process is alive and keeps the file fresh; else 0. */
function liveHolder(path, within = STALE_MS) {
  const pid = readPid(path);
  return pid && alive(pid) && age(path) < within ? pid : 0;
}

function touchedAt(path) {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * liveHolder, for deciding that a holder is gone. A file not touched for a
 * while may name a process that only slept with the rest of the computer: a
 * Mac's timers stop while it sleeps (Power Nap wakes it every quarter of an
 * hour or so) and its clock does not, so for a moment after every wake each
 * holder's file looks stale, until its next beat. A stale file naming a
 * living process is looked at again after two beats, which any holder still
 * running touches it in. Taken on the first look, listeners piled up night
 * after night on Jacek's Mac (2026-11-19): two holding one project, and 19 of
 * the 20 ports taken.
 */
async function holderOf(path, { within = STALE_MS, beat = BEAT_MS } = {}) {
  const pid = readPid(path);
  if (!pid || !alive(pid)) return 0;
  if (age(path) < within) return pid;
  const seen = touchedAt(path);
  await new Promise((r) => setTimeout(r, beat * 2 + 250));
  const now = readPid(path);
  if (now !== pid) return now && alive(now) ? now : 0;
  return alive(pid) && (touchedAt(path) !== seen || age(path) < within) ? pid : 0;
}

/** The pid holding the project's lock, other than this one, or null. */
function lockHolder() {
  const pid = liveHolder(lockPath());
  return pid && pid !== process.pid ? pid : null;
}

let keepingLock = null;

/** Takes the lock when nobody alive holds it, and keeps it fresh while this runs. */
async function takeLock() {
  const holder = await holderOf(lockPath());
  if (holder && holder !== process.pid) return false;
  try {
    const fd = openSync(lockPath(), 'w');
    writeSync(fd, String(process.pid));
    closeSync(fd);
  } catch {
    return false;
  }
  // Another process may have written in the same moment: the last write wins.
  if (lockHolder()) return false;
  keepingLock ??= keepFresh(lockPath());
  return true;
}

/**
 * Whether another living process holds the lock now. A holder looks every
 * second, and gives the project up when it finds one: two of them would each
 * pass every request on. A lock gone or naming a dead process is written
 * again, as this one still holds the project.
 */
function lockLost() {
  const pid = readPid(lockPath());
  if (pid === process.pid) return false;
  if (pid && alive(pid)) return true;
  try {
    writeFileSync(lockPath(), String(process.pid));
  } catch { /* the next look tries again */ }
  return false;
}

/**
 * A listener waiting for its own project leaves this beside the lock, so a
 * listener holding the project as another worktree's guest (followWorktrees)
 * gives it up to the session working in it.
 */
function wantPath() {
  return join(os.tmpdir(), `sharedlayers-${projectKey()}.want`);
}

function wantProject() {
  try {
    writeFileSync(wantPath(), String(process.pid));
  } catch { /* a guest keeps it a little longer */ }
}

function projectWanted() {
  return liveHolder(wantPath(), Math.max(BEAT_MS, Number(process.env.SHAREDLAYERS_LOCK_MS) || 5000) * 3) > 0;
}

function releaseLock() {
  try {
    if (Number(readFileSync(lockPath(), 'utf8')) === process.pid) rmSync(lockPath(), { force: true });
  } catch { /* gone already */ }
}

/* ------------------------------------------------------------------ */
/* Which session gets the requests                                     */
/* ------------------------------------------------------------------ */

/**
 * One session of a project holds it at a time (the lock above). Until
 * 2026-12-21 that was whichever session came first, and stayed so: on
 * Jacek's Mac the comments on Booknow went to a side session four days old
 * while he wrote in another, and nothing said so anywhere. Now the project
 * goes to the session the person turned to:
 *
 *   - the one they picked last: in the browser's bar (listen.json in the
 *     folder, written by the bar; a followed worktree's guest passes the
 *     pick in its folder on, relayPick) or by typing /sharedlayers in it
 *     (the pick beside the lock). A pick stays until the next one: he works
 *     in several sessions of one folder at once, and a question asked in a
 *     new one (2026-12-22, a timesheet) took the comments from the session
 *     running the app;
 *   - until anything is picked, or while the one picked is gone, the one
 *     they last wrote in (the UserPromptSubmit hook, `note`);
 *   - never one that cannot be reached while another can: a session whose
 *     turn they interrupted has no hook waiting to wake it (away).
 *
 * The sessions compete across the project's group (groupFolders): the
 * project and the other worktrees of its repository with an AI layer, which
 * the holder follows (followWorktrees). On Booknow the app's comments land in
 * booknow-prototypes while the sessions work in marketing; a side session the
 * desktop app had resumed in booknow-prototypes (2026-12-22) held that folder
 * by itself, and the person could neither see nor pick past it. Now only the
 * group's best session holds its folder, and its guests cover the others.
 *
 * The holder looks every ROUTE_MS and gives the project up to a session
 * ranked above it; the waiting listeners take it only in that order. What
 * each session is doing, and its name, is kept beside the lock by its hooks
 * (info), for the bar to name the session and the pins to say why a request
 * waits.
 */
const ROUTE_MS = Number(process.env.SHAREDLAYERS_ROUTE_MS) || 1000;

/** The bar's pick, in the folder of the app it is on: { session, at }. */
const CHOICE_FILE = 'listen.json';

/** A session's id as the hooks are given it, safe in a file name. */
function sessionIdOf(data) {
  return String(data?.session_id || 'session').replace(/[^\w-]/g, '').slice(0, 64) || 'session';
}

/** What a hook was given on stdin: the hook's input as JSON, or nothing (run by hand). */
async function hookInput() {
  try {
    const chunks = [];
    for await (const c of process.stdin) chunks.push(c);
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    return {};
  }
}

/**
 * A session's info, beside its other files: { transcript, state, state_at,
 * prompt_at }. state is working (a turn going on), blocked (waiting for the
 * person's OK, a permission prompt) or idle (its turn ended). `project` is
 * the session's own: a guest's session is in another folder (HOST).
 */
function infoPath(session, project = PROJECT) {
  return join(os.tmpdir(), `sharedlayers-${projectKey(project)}-${session}.info`);
}

function readInfo(session, project = PROJECT) {
  try {
    return JSON.parse(readFileSync(infoPath(session, project), 'utf8'));
  } catch {
    return null;
  }
}

function writeInfo(session, change, project = PROJECT) {
  const next = { ...(readInfo(session, project) || {}), ...change };
  const temp = `${infoPath(session, project)}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(next));
    renameSync(temp, infoPath(session, project));
  } catch {
    rmSync(temp, { force: true });
  }
  return next;
}

/** A session's listener: alive and keeping its file fresh. */
function sessionListening(session, project = PROJECT) {
  return liveHolder(join(os.tmpdir(), `sharedlayers-${projectKey(project)}-${session}.serve`)) > 0;
}

/**
 * The folders whose sessions compete for this project's requests: the
 * project, the host a guest serves for, and the repository's other worktrees
 * with an AI layer. Looked up by the serve (lookGroup) and kept here, since
 * routing looks every second and git is too slow for that.
 */
let GROUP = null;

function groupFolders() {
  return GROUP ?? [PROJECT, ...(HOST && HOST !== PROJECT ? [HOST] : [])];
}

async function lookGroup() {
  const found = [PROJECT];
  if (HOST && HOST !== PROJECT) found.push(HOST);
  for (const dir of await gitWorktrees()) {
    if (!found.includes(dir) && await hasAiLayer(dir)) found.push(dir);
  }
  GROUP = found;
}

/** The sessions with a listener in any folder of the group: [{ session, project }]. */
function groupSessions() {
  const seen = new Set();
  const all = [];
  for (const project of groupFolders()) {
    for (const session of projectSessions(project)) {
      if (seen.has(session)) continue;
      seen.add(session);
      all.push({ session, project });
    }
  }
  return all;
}

/** The sessions with a listener in a project now, by id. */
function projectSessions(project = PROJECT) {
  const prefix = `sharedlayers-${projectKey(project)}-`;
  let names = [];
  try {
    names = readdirSync(os.tmpdir());
  } catch { /* none */ }
  return names
    .filter((n) => n.startsWith(prefix) && n.endsWith('.serve'))
    .map((n) => n.slice(prefix.length, -'.serve'.length))
    .filter((s) => liveHolder(join(os.tmpdir(), `${prefix}${s}.serve`)));
}

/** The last bytes of a file, as text, or ''. */
function tailOf(path, bytes) {
  let fd;
  try {
    fd = openSync(path, 'r');
    const size = statSync(path).size;
    const from = Math.max(0, size - bytes);
    const buf = Buffer.alloc(size - from);
    readSync(fd, buf, 0, buf.length, from);
    return buf.toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

function headOf(path, bytes) {
  let fd;
  try {
    fd = openSync(path, 'r');
    const buf = Buffer.alloc(bytes);
    const read = readSync(fd, buf, 0, bytes, 0);
    return buf.subarray(0, read).toString('utf8');
  } catch {
    return '';
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** The JSON lines of a piece of a transcript, the cut first one left out. */
function entriesOf(text) {
  const out = [];
  for (const line of text.split('\n')) {
    if (!line.startsWith('{')) continue;
    try {
      out.push(JSON.parse(line));
    } catch { /* cut */ }
  }
  return out;
}

/** The words of a transcript entry's message. */
function wordsOf(entry) {
  const content = entry?.message?.content;
  if (typeof content === 'string') return content;
  return Array.isArray(content) ? content.filter((c) => c?.type === 'text').map((c) => c.text).join(' ') : '';
}

/**
 * Prompts the person did not type: a side session's brief from the session
 * that started it, and the desktop app's own events, which come as tags.
 */
function typedByPerson(prompt) {
  const text = String(prompt ?? '').trimStart();
  return !!text && !text.startsWith('<') && !text.startsWith('Task (from the session that started this one)');
}

/**
 * A session's name: its title as the Claude desktop app shows it, which the
 * app keeps in the transcript (custom-title), so the bar and the app's
 * sidebar say the same; else the first thing the person wrote in it.
 * Looked at again after a while, as titles change.
 */
const sessionNames = new Map();
function nameOf(session, info) {
  const known = sessionNames.get(session);
  // Only a name is kept: a session is first seen before its first prompt, and
  // "none yet" kept as long left it unnamed in the bar for 15 seconds after.
  if (known?.name && Date.now() - known.at < 15_000) return known.name;
  let name = null;
  const transcript = info?.transcript;
  if (transcript) {
    const titles = entriesOf(tailOf(transcript, 256 * 1024)).filter((e) => e.type === 'custom-title' && e.customTitle);
    name = titles.length ? titles[titles.length - 1].customTitle : null;
    if (!name) {
      const first = entriesOf(headOf(transcript, 128 * 1024)).find((e) => e.type === 'user' && !e.isMeta && typedByPerson(wordsOf(e)));
      if (first) name = oneLine(wordsOf(first), 60);
    }
  }
  name ||= known?.name ?? null;
  sessionNames.set(session, { name, at: Date.now() });
  return name;
}

/**
 * Whether a session cannot be woken now: its turn was stopped by the person
 * (Claude Code runs no Stop hook then, so no wait was started after it) and
 * no wait of its hooks is running. Its transcript ends with the interruption.
 */
const aways = new Map();
function isAway(session, info, project = PROJECT) {
  if (info?.state !== 'working') return false;
  if (liveHolder(join(os.tmpdir(), `sharedlayers-${projectKey(project)}-${session}.waiter`), WAITER_STALE_MS)) return false;
  const known = aways.get(session);
  if (known && Date.now() - known.at < 3000) return known.away;
  let away = false;
  if (info.transcript) {
    const turns = entriesOf(tailOf(info.transcript, 64 * 1024)).filter((e) => e.type === 'user' || e.type === 'assistant');
    const last = turns[turns.length - 1];
    away = !!last && last.type === 'user' && /^\[Request interrupted by user/.test(wordsOf(last).trim());
  }
  aways.set(session, { away, at: Date.now() });
  return away;
}

/** What a session is doing, as the bar says it: working, blocked, idle or away. */
function stateOf(session, info, project = PROJECT) {
  if (isAway(session, info, project)) return 'away';
  return ['working', 'blocked', 'idle'].includes(info?.state) ? info.state : 'idle';
}

/** A pick as the bar or /sharedlayers writes it, when it names a session: { session, at }. */
function readPick(path) {
  try {
    const data = JSON.parse(readFileSync(path, 'utf8'));
    const at = Date.parse(data?.at);
    return typeof data?.session === 'string' && Number.isFinite(at) ? { session: data.session, at } : null;
  } catch {
    return null;
  }
}

/**
 * The project's picks made outside its folder, beside its lock: /sharedlayers
 * typed in a session, and the bar's on an app served from a followed
 * worktree, passed on by that worktree's guest.
 */
function pickPath(project = PROJECT) {
  return join(os.tmpdir(), `sharedlayers-${projectKey(project)}.pick`);
}

function writePick(session, at, project = PROJECT) {
  const temp = `${pickPath(project)}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify({ session, at: new Date(at).toISOString() }));
    renameSync(temp, pickPath(project));
  } catch {
    rmSync(temp, { force: true });
  }
}

/** The person's last pick for this project's group, wherever they made it. */
function currentPick() {
  const picks = groupFolders()
    .flatMap((dir) => [readPick(join(dir, FOLDER, CHOICE_FILE)), readPick(pickPath(dir))])
    .filter(Boolean);
  return picks.sort((a, b) => b.at - a.at)[0] ?? null;
}

/** A guest passes the bar's pick in its folder on to its host's project. */
function relayPick(host) {
  const here = readPick(join(ROOT, CHOICE_FILE));
  if (here && here.at > (readPick(pickPath(host))?.at ?? 0)) writePick(here.session, here.at, host);
}

/** Above any time a session was written in: the one picked outranks them all. */
const PICKED = 1e15;

/**
 * The sessions of this project in the order they should hold it: the best
 * reachable one, and where `mine` stands. A session's rank is when the
 * person last wrote in it; the one they picked last ranks above all.
 */
function routeNow(mine) {
  const pick = currentPick();
  const all = groupSessions().map(({ session, project }) => {
    const info = readInfo(session, project) || {};
    const rank = pick?.session === session ? PICKED + pick.at : Date.parse(info.prompt_at) || 0;
    return { session, rank, away: isAway(session, info, project) };
  });
  const best = all.filter((s) => !s.away).sort((a, b) => b.rank - a.rank)[0] ?? null;
  return { best, mine: all.find((s) => s.session === mine) ?? { session: mine, rank: 0, away: false } };
}

/** Whether a holding session should give the project up now. */
function shouldHandOver({ best, mine }) {
  return !!best && best.session !== mine.session && (mine.away || best.rank > mine.rank);
}

/** Whether a waiting session may take the project when it is free. */
function mayTake({ best, mine }) {
  return !best || best.session === mine.session || (!mine.away && best.rank <= mine.rank);
}

/**
 * Which session each request went to: { [comment id]: { session, key, at } },
 * beside the lock. A request already handed to a session that is still
 * there stays with it when another takes the project, and is passed on
 * again only if that session goes; the bar shows whom it waits for.
 */
function handedPath(project = PROJECT) {
  return join(os.tmpdir(), `sharedlayers-${projectKey(project)}.handed`);
}

function readHanded(project = PROJECT) {
  try {
    return JSON.parse(readFileSync(handedPath(project), 'utf8')) || {};
  } catch {
    return {};
  }
}

function writeHanded(all, project = PROJECT) {
  const week = Date.now() - 7 * 24 * 3600_000;
  for (const [id, h] of Object.entries(all)) if (!(Date.parse(h?.at) > week)) delete all[id];
  const temp = `${handedPath(project)}.${process.pid}.tmp`;
  try {
    writeFileSync(temp, JSON.stringify(all));
    renameSync(temp, handedPath(project));
  } catch {
    rmSync(temp, { force: true });
  }
}

function markHanded(id, key, session, project = PROJECT) {
  const all = readHanded();
  all[id] = { session, ...(project !== PROJECT ? { project } : {}), key, at: new Date().toISOString() };
  writeHanded(all);
}

/**
 * The lines this session's hook has not handed to Claude yet, taken back
 * when it gives the project up: the next holder passes those requests on.
 * Their keys leave `said`, so this one passes them on again if it holds the
 * project again. Lines its followed worktrees queued are taken back too.
 */
function takeBackUndelivered(session, said, folders = []) {
  const queue = sessionFile(session, 'queue');
  const offsetFile = sessionFile(session, 'offset');
  let all;
  try {
    all = readFileSync(queue);
  } catch {
    return [];
  }
  let from = 0;
  try {
    from = Number(readFileSync(offsetFile, 'utf8')) || 0;
  } catch { /* none handed over yet */ }
  if (all.length <= from) return [];
  writeFileSync(offsetFile, String(all.length));
  const ids = [...all.subarray(from).toString('utf8').matchAll(/request (\S+) on /g)].map((m) => m[1]);
  for (const key of [...said]) if (ids.some((id) => key.startsWith(`${id}:`))) said.delete(key);
  for (const project of [PROJECT, ...folders]) {
    const handed = readHanded(project);
    let changed = false;
    for (const id of ids) {
      if (handed[id]?.session === session) {
        delete handed[id];
        changed = true;
      }
    }
    if (changed) writeHanded(handed, project);
  }
  return ids;
}

/* ------------------------------------------------------------------ */
/* Passing requests on                                                 */
/* ------------------------------------------------------------------ */

/**
 * Looks at the AI layers every second and prints each request that is news
 * (through `emit`, `serve`'s for a Claude Code session), or hands it to
 * `onNews` (`codex`, `copilot`) instead.
 *
 * With `session` (serve's), a request already handed to another session
 * that is still there is that session's (handed); one handed to a session
 * that is gone is taken over, as unfinished.
 */
async function watch({
  hint = null, note = null, announce = true, onNews = null, said = new Set(), until = null,
  emit = (text) => process.stdout.write(text), session = null,
} = {}) {
  let first = true;
  let hinted = false;
  for (;;) {
    // Given up (serve, once another holds the project): what was said stays said.
    if (until?.()) return;
    const handed = session ? readHanded() : null;
    const elsewhere = (h) => !!h && h.session !== session && sessionListening(h.session, h.project);
    const orphaned = (h) => !!h && h.session !== session && !sessionListening(h.session, h.project);
    for (const { layer } of await aiLayers()) {
      for (const comment of layer.comments) {
        if (typeof comment?.id !== 'string') continue;
        const status = statusOf(comment);
        const key = newsKey(comment);
        const h = handed?.[comment.id];
        // Taken already, by you or another listener, is news only the first
        // time round: something left unfinished when the last listener
        // stopped. Or, with sessions, when the session it was handed to is gone.
        let news = status === 'sent' || (first && status === 'working');
        if (handed) {
          if (status === 'working') news = !elsewhere(h) && (first || orphaned(h));
          else if (status === 'sent' && elsewhere(h) && h.key === key) news = false;
        }
        if (!news || said.has(key) || !settled(comment)) continue;
        said.add(key);
        if (onNews) {
          onNews(comment.id);
          continue;
        }
        const line = requestLine(comment, status);
        emit(`${line}${note ? ` ${note}` : ''}${hint && !hinted ? ` ${hint}` : ''}\n`, comment, key);
        hinted = true;
      }
    }
    if (first) {
      first = false;
      if (announce) process.stdout.write(`Listening for AI requests in ${ROOT}.\n`);
    }
    await new Promise((r) => setTimeout(r, LOOK_MS));
  }
}

/**
 * agent.json, every few seconds while this holds the project. With
 * `sessions` (serve's), also which session the requests go to, the
 * project's other sessions to pick from, and the open requests by session.
 */
async function beat(sessions = null) {
  const now = new Date().toISOString();
  const held = (await readJson(AGENT)) || {};
  const mine = held.pid === process.pid;
  await fs.writeFile(AGENT, `${JSON.stringify({
    app: VIA,
    pid: process.pid,
    started_at: mine ? held.started_at : now,
    seen_at: now,
    ...(sessions ? sessions() : {}),
  }, null, 2)}\n`).catch(() => {});
}

/**
 * What the bar is told about the sessions (beat): `session`, the one
 * holding the project; `sessions`, each of the project's with its name and
 * what it is doing, the holder first, then the most recently busy;
 * `requests`, the session each open request went to.
 */
function sessionsNow(holder, holderProject, others) {
  const byId = new Map([[holder, holderProject], ...others.map(({ session, project }) => [session, project])]);
  const list = [...byId].filter(([id]) => id).map(([id, project]) => {
    const info = readInfo(id, project) || {};
    return {
      id,
      name: nameOf(id, info),
      state: stateOf(id, info, project),
      active_at: info.prompt_at || info.state_at || null,
    };
  });
  // The one listening first, then the one the person was busy with last.
  list.sort((a, b) => (a.id === holder ? -1 : b.id === holder ? 1 : String(b.active_at || '').localeCompare(String(a.active_at || ''))));
  const requests = {};
  for (const [id, h] of Object.entries(readHanded())) requests[id] = h.session;
  return { session: holder, sessions: list, requests };
}

/** Shells a hook's command may run through on its way from Claude Code. */
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'cmd', 'powershell', 'pwsh']);

/**
 * Every process's parent and name: from ps, or on Windows from PowerShell
 * (wmic is gone from current Windows). Null when neither answers.
 */
function processTable() {
  const [file, args] = process.platform === 'win32'
    ? ['powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.Name)" }']]
    : ['ps', ['-A', '-o', 'pid=,ppid=,comm=']];
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 20_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (err, out) => {
      if (err && !out) return resolve(null);
      const table = new Map();
      for (const line of String(out).split(/\r?\n/)) {
        const m = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
        if (!m) continue;
        const name = m[3].split(/[\\/]/).pop().replace(/^-/, '').replace(/\.exe$/i, '').toLowerCase();
        table.set(Number(m[1]), { ppid: Number(m[2]), name });
      }
      resolve(table.size ? table : null);
    });
  });
}

/**
 * The Claude Code process a hook belongs to: the first process above any
 * shells. On a Mac or Linux the shell running a hook's command hands its
 * process over to node, so the hook's parent is Claude Code itself. On
 * Windows it cannot: the shell (Git Bash or PowerShell) stays in between and
 * ends with the hook, which ended the session's listener with each request
 * it woke Claude for, and the bar said Connect while Claude worked
 * (2026-10-30). The hook's own parent when the table cannot be had.
 */
async function sessionOwner(pid = process.ppid) {
  const table = await processTable();
  let at = pid;
  for (let i = 0; table && i < 8; i++) {
    const p = table.get(at);
    if (!p || !SHELLS.has(p.name) || !(p.ppid > 1)) break;
    at = p.ppid;
  }
  return at;
}

let stopping = false;

/**
 * Ends this process as a stop signal would, its cleanup and all. A signal
 * sent to itself would do that on a Mac, but on Windows it ends the process
 * outright, leaving its lock and files behind.
 */
function stopNow() {
  if (stopping) return;
  stopping = true;
  if (process.listenerCount('SIGTERM')) process.emit('SIGTERM', 'SIGTERM');
  else process.exit(0);
}

/** What to do before this process stops, once each; the returned call takes it back. */
const cleanups = new Set();
let stopHooked = false;
function onStop(cleanup) {
  cleanups.add(cleanup);
  if (!stopHooked) {
    stopHooked = true;
    const stop = async () => {
      for (const c of cleanups) await c().catch(() => {});
      releaseLock();
      process.exit(0);
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    process.on('SIGHUP', stop);
    process.on('exit', releaseLock);
  }
  return () => cleanups.delete(cleanup);
}

/**
 * The Claude Code plugin's mark in the project's .sharedlayers, left by its
 * listener and kept when Claude Code closes, as agent.json is not: the bar's
 * setup reads it to tell the plugin is installed, and then only says to open
 * Claude Code, not how to install it. agent.json says it is listening now;
 * this, that it has run here.
 */
let marked = false;
async function markPlugin() {
  if (marked) return;
  // Only where there is a folder already: none is made for this.
  try {
    await fs.stat(ROOT);
  } catch {
    return;
  }
  marked = true;
  let version = null;
  try {
    const manifest = join(dirname(fileURLToPath(import.meta.url)), '..', '.claude-plugin', 'plugin.json');
    version = JSON.parse(readFileSync(manifest, 'utf8')).version ?? null;
  } catch { /* not run from the plugin */ }
  await fs.writeFile(join(ROOT, 'plugin.json'), `${JSON.stringify({
    plugin: 'sharedlayers',
    version,
    last_run: new Date().toISOString(),
  }, null, 2)}\n`).catch(() => { marked = false; });
}

async function dropBeat() {
  const held = await readJson(AGENT);
  if (held?.pid === process.pid) await fs.rm(AGENT, { force: true });
}

/** By hand, from .sharedlayers: prints requests until stopped. */
async function listen() {
  if (!(await takeLock())) {
    process.stdout.write('SharedLayers is already listening in this project (the Claude Code plugin, or another session). Nothing to start.\n');
    return;
  }
  let lastBeat = beat();
  onStop(async () => {
    await lastBeat;
    await dropBeat();
  });
  await lastBeat;
  setInterval(() => { lastBeat = beat(); }, BEAT_MS);
  await watch();
}

/* ------------------------------------------------------------------ */
/* serve: the plugin's listener                                        */
/* ------------------------------------------------------------------ */

/**
 * The SharedLayers extension: the Chrome Web Store's, and the one built for
 * testing with the manifest's key. Nothing else may read or write through the
 * port: a page could otherwise hand Claude instructions.
 */
const EXTENSIONS = new Set([
  'aenobkpkjgdjollnmafnnadpbjcdbgei',
  'joecoihhimdjimenbcbkondieippnpaa',
  ...(process.env.SHAREDLAYERS_EXTENSION_IDS || '').split(',').map((s) => s.trim()).filter(Boolean),
]);

/** Where the extension looks for listeners (AGENT_PORTS in src/local/agent-link.ts): the first free one is taken. */
const PORTS = Array.from({ length: 20 }, (_, i) => 47820 + i);
const MAX_BODY = 25 * 1024 * 1024;
const FOLDER = '.sharedlayers';

/**
 * The extension's worker names itself in x-sharedlayers, a header a page can
 * only send to another address after a preflight this never approves (and an
 * img or a script cannot send at all). Chrome adds Origin to the worker's POST,
 * PUT and DELETE but not its GET, so Origin, when there, must be the same
 * extension; and a request Chrome made for a web page says so in
 * sec-fetch-site, which a page cannot set.
 */
function fromExtension(req) {
  const id = String(req.headers['x-sharedlayers'] || '');
  if (!EXTENSIONS.has(id)) return false;
  if (req.headers.origin !== undefined && req.headers.origin !== `chrome-extension://${id}`) return false;
  const site = req.headers['sec-fetch-site'];
  if (site !== undefined && site !== 'none') return false;
  // A page that points its own name at 127.0.0.1 still says its own name here.
  const host = String(req.headers.host || '').replace(/:\d+$/, '');
  return host === '127.0.0.1' || host === 'localhost';
}

/** A path the extension names, inside .sharedlayers and nowhere else. */
function inFolder(rel) {
  if (typeof rel !== 'string') return null;
  const parts = rel.split('/');
  if (parts[0] !== FOLDER) return null;
  if (parts.some((p) => !p || p === '.' || p === '..' || p.includes('\\') || p.includes('\0'))) return null;
  return join(PROJECT, ...parts);
}

/**
 * Every local port a program listens on, with the folders those programs run
 * in (lsof). Null where that cannot be told: Windows, or no lsof. Looked at
 * again once older than `maxAge`; lookups at the same time share one look.
 */
let listenCache = { at: 0, folders: null, pending: null };
function listening(maxAge) {
  if (process.platform === 'win32') return Promise.resolve(null);
  if (listenCache.at && Date.now() - listenCache.at < maxAge) return Promise.resolve(listenCache.folders);
  if (listenCache.pending) return listenCache.pending;
  const run = (args) => new Promise((resolve) => {
    execFile('lsof', args, { timeout: 3000, maxBuffer: 4 * 1024 * 1024 }, (err, out) => resolve(err && !out ? null : String(out)));
  });
  listenCache.pending = (async () => {
    const sockets = await run(['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpn']);
    if (sockets === null) return null;
    const portsByPid = new Map();
    let pid = 0;
    for (const line of sockets.split('\n')) {
      if (line.startsWith('p')) pid = Number(line.slice(1));
      else if (line.startsWith('n') && pid !== process.pid) {
        const port = Number(line.slice(line.lastIndexOf(':') + 1));
        if (port) portsByPid.set(pid, [...(portsByPid.get(pid) || []), port]);
      }
    }
    const folders = new Map();
    if (portsByPid.size) {
      const cwds = await run(['-a', '-p', [...portsByPid.keys()].join(','), '-d', 'cwd', '-Fpn']);
      for (const line of (cwds || '').split('\n')) {
        if (line.startsWith('p')) pid = Number(line.slice(1));
        else if (line.startsWith('n')) {
          const cwd = line.slice(1);
          for (const port of portsByPid.get(pid) || []) {
            const at = folders.get(port) || [];
            if (!at.includes(cwd)) folders.set(port, [...at, cwd].sort());
          }
        }
      }
    }
    return folders;
  })().then((folders) => {
    listenCache = { at: Date.now(), folders, pending: null };
    return folders;
  }, () => {
    listenCache = { at: Date.now(), folders: null, pending: null };
    return null;
  });
  return listenCache.pending;
}

/**
 * A guest listener's host: the project of the session that started it, when
 * that is inside this folder (a session in a worktree nested in the checkout
 * it follows). Its apps are that session's own listener's to answer for, so
 * the extension finds one listener serving a page, not two.
 */
let HOST = null;

const inProject = (dir) => (dir === PROJECT || dir.startsWith(PROJECT + sep))
  && !(HOST && (dir === HOST || dir.startsWith(HOST + sep)));

/** The local ports served by programs started in this project: its dev server. */
async function servedPorts() {
  if (process.env.SHAREDLAYERS_SERVES !== undefined) {
    return process.env.SHAREDLAYERS_SERVES.split(',').map(Number).filter(Boolean);
  }
  const folders = await listening(15_000);
  if (!folders) return [];
  return [...folders].filter(([, dirs]) => dirs.some(inProject)).map(([port]) => port).sort((a, b) => a - b);
}

/**
 * The folders of the programs serving `port`, the page the extension asks
 * for: whose app it is, so a project this address was paired with before is
 * not taken for it once another app took the port. Looked at freshly, as an
 * app may have just changed. Undefined when that cannot be told.
 */
async function portFolders(port) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return undefined;
  const folders = await listening(5_000);
  return folders ? folders.get(port) || [] : undefined;
}

function send(res, status, body, headers = {}) {
  const json = typeof body === 'object' && !(body instanceof Buffer);
  res.writeHead(status, { 'content-type': json ? 'application/json' : 'application/octet-stream', ...headers });
  res.end(json ? JSON.stringify(body) : body);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('Too large'), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function statOf(path) {
  const s = await fs.stat(path);
  return { kind: s.isDirectory() ? 'directory' : 'file', size: s.size, lastModified: Math.round(s.mtimeMs) };
}

/** The extension's calls: who is listening, and the folder's files. */
function handler() {
  return async (req, res) => {
    if (!fromExtension(req)) return send(res, 403, { error: 'Only the SharedLayers extension may use this port.' });
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = url.searchParams.get('path');
    try {
      if (req.method === 'GET' && url.pathname === '/hello') {
        return send(res, 200, {
          app: VIA,
          version: 1,
          project: basename(PROJECT),
          path: PROJECT,
          serves: await servedPorts(),
          // Asked with ?port= by the extension for the page it is on.
          portFolders: url.searchParams.has('port') ? await portFolders(Number(url.searchParams.get('port'))) : undefined,
        });
      }
      if (!url.pathname.startsWith('/fs/')) return send(res, 404, { error: 'Not found' });
      const at = inFolder(path);
      if (!at) return send(res, 400, { error: `Not a path inside ${FOLDER}: ${path}` });

      if (req.method === 'GET' && url.pathname === '/fs/stat') {
        return send(res, 200, await statOf(at));
      }
      if (req.method === 'GET' && url.pathname === '/fs/list') {
        const entries = await fs.readdir(at, { withFileTypes: true });
        return send(res, 200, entries
          .filter((e) => !e.name.endsWith('.tmp'))
          .map((e) => ({ name: e.name, kind: e.isDirectory() ? 'directory' : 'file' })));
      }
      if (req.method === 'GET' && url.pathname === '/fs/file') {
        const s = await statOf(at);
        if (s.kind !== 'file') return send(res, 409, { error: 'Not a file' });
        return send(res, 200, await fs.readFile(at), { 'x-last-modified': String(s.lastModified) });
      }
      if (req.method === 'POST' && url.pathname === '/fs/dir') {
        await fs.mkdir(at, { recursive: true });
        return send(res, 200, await statOf(at));
      }
      if (req.method === 'PUT' && url.pathname === '/fs/file') {
        const body = await readBody(req);
        await fs.mkdir(dirname(at), { recursive: true });
        await replaceFile(at, body);
        return send(res, 200, await statOf(at));
      }
      if (req.method === 'DELETE' && url.pathname === '/fs/entry') {
        await fs.rm(at, { recursive: url.searchParams.get('recursive') === '1' });
        return send(res, 200, { removed: true });
      }
      return send(res, 405, { error: 'Not allowed' });
    } catch (err) {
      if (err?.code === 'ENOENT') return send(res, 404, { error: 'Not found' });
      if (err?.code === 'ENOTEMPTY' || err?.code === 'EISDIR' || err?.code === 'ENOTDIR') return send(res, 409, { error: err.code });
      return send(res, err?.status || 500, { error: String(err?.message || err) });
    }
  };
}

/** Listens on the first free port of PORTS, or null when all are taken. */
async function openPort(server) {
  for (const port of PORTS) {
    const ok = await new Promise((resolve) => {
      server.once('error', () => resolve(false));
      server.listen(port, '127.0.0.1', () => resolve(true));
    });
    if (ok) return port;
  }
  return null;
}

/**
 * The plugin's listener, one with every Claude Code session in its project,
 * started by `wake`. Silent until there is a request: a session in a project
 * without SharedLayers never hears from it. Waits, quietly, while another
 * listener holds the project, and takes over when that one stops; gives the
 * project up, and waits again, if another listener took it meanwhile.
 *
 * With `owner` (the Claude Code process) it ends when the session does, and
 * with `session` it writes each request line to that session's queue, which
 * the session's `wake` hook hands to Claude. While it holds the project it
 * also listens in the project's other worktrees that have an AI layer
 * (followWorktrees), each through a `guest` listener of its own.
 */
async function serve(project, { owner = null, session = null, guest = null, host = null, queue: given = null } = {}) {
  // The plugin passes the project (a hook's command is given
  // ${CLAUDE_PROJECT_DIR}); by hand, it is where this runs.
  useProject(project || process.env.SHAREDLAYERS_PROJECT || process.cwd());
  HOST = host ? real(host) : null;
  if (owner) {
    setInterval(() => {
      if (!alive(owner)) stopNow();
    }, OWNER_LOOK_MS);
  }
  // A guest goes with the listener that started it.
  if (guest) {
    setInterval(() => {
      if (!alive(guest)) stopNow();
    }, OWNER_LOOK_MS);
  }
  const queue = given || (session ? sessionFile(session, 'queue') : null);
  if (session && !guest) {
    // The session's wake hook starts another listener only when this one is
    // gone from it: alive, and its file fresh (holderOf).
    const mine = sessionFile(session, 'serve');
    keepFresh(mine);
    // One listener a session. One started while this one looked gone is
    // named in the file now, and this one makes way for it.
    setInterval(() => {
      const named = readPid(mine);
      if (named && named !== process.pid && alive(named)) stopNow();
    }, BEAT_MS);
    process.on('exit', () => {
      const named = readPid(mine);
      if (named && named !== process.pid && alive(named)) return;
      for (const kind of ['queue', 'offset', 'folders', 'info']) rmSync(sessionFile(session, kind), { force: true });
      if (named === process.pid) rmSync(mine, { force: true });
    });
  }
  // The plugin's mark, as soon as the project has its folder (markPlugin).
  void markPlugin();
  setInterval(() => void markPlugin(), BEAT_MS);
  const said = new Set();
  // A guest's lines say where the request is: Claude works in another folder.
  const note = guest
    ? `(in ${PROJECT}, another worktree of this project: change the code there, and answer with node "${join(ROOT, 'ai.mjs')}" working, show, done or ask)`
    : null;
  const hint = `(SharedLayers: how to handle it is in ${guest ? join(ROOT, 'AI.md') : '.sharedlayers/AI.md'})`;

  // Which of the project's sessions should hold it (routeNow), looked at
  // again every ROUTE_MS. A guest is its session's in another folder, and
  // gives way to any session opened there (projectWanted) instead.
  const own = Boolean(session) && !guest;
  if (session) {
    await lookGroup().catch(() => {});
    setInterval(() => { lookGroup().catch(() => {}); }, FOLLOW_MS);
  }
  let route = { best: null, mine: { session, rank: 0, away: false } };
  const lookRoute = () => {
    try {
      route = routeNow(session);
    } catch { /* the next look */ }
  };
  if (own) {
    lookRoute();
    setInterval(lookRoute, ROUTE_MS);
  } else if (guest && HOST) {
    setInterval(() => {
      try {
        relayPick(HOST);
      } catch { /* the next look */ }
    }, ROUTE_MS);
  }
  const handOver = () => own && shouldHandOver(route);
  // A guest's session is its host's, kept beside the host's project.
  const sessionHome = guest && HOST ? HOST : PROJECT;
  // A guest's bar lists its host's sessions: the person picks among those.
  const describe = session ? () => sessionsNow(session, sessionHome, groupSessions()) : null;

  for (;;) {
    const held = await hold({ guest: Boolean(guest), mayTake: own ? () => mayTake(route) : null, describe });
    const unfollow = own && queue ? followWorktrees({ owner, session, queue }) : null;
    await watch({
      hint,
      note,
      said,
      session,
      announce: false,
      until: () => lockLost() || (Boolean(guest) && projectWanted()) || handOver(),
      emit: (text, comment, key) => {
        process.stdout.write(text);
        if (queue) appendFileSync(queue, text);
        if (session && comment) markHanded(comment.id, key, session, sessionHome);
      },
    });
    // Given up to a session the person turned to since: what this one's
    // hook has not handed to Claude yet goes there instead.
    if (handOver()) {
      let folders = [];
      try {
        folders = JSON.parse(readFileSync(sessionFile(session, 'folders'), 'utf8'));
      } catch { /* none followed */ }
      takeBackUndelivered(session, said, Array.isArray(folders) ? folders : []);
    }
    unfollow?.();
    await held.release();
    // A guest gives the folder up for good: to the session working in it.
    if (guest) process.exit(0);
  }
}

/** Whether `dir` is `root` or inside it. */
function within(dir, root) {
  return dir === root || dir.startsWith(root + sep);
}

/** The folders of a git repository's worktrees, the project's own among them; none outside git. */
function gitWorktrees() {
  return new Promise((resolve) => {
    execFile('git', ['-C', PROJECT, 'worktree', 'list', '--porcelain'], { timeout: 5000, windowsHide: true }, (err, out) => {
      if (err) return resolve([]);
      resolve(String(out).split(/\r?\n/).filter((l) => l.startsWith('worktree ')).map((l) => real(l.slice(9).trim())));
    });
  });
}

async function hasAiLayer(dir) {
  const layers = join(dir, FOLDER, 'layers');
  let names = [];
  try {
    names = await fs.readdir(layers);
  } catch {
    return false;
  }
  for (const name of names.filter((n) => n.endsWith('.json'))) {
    try {
      if (JSON.parse(await fs.readFile(join(layers, name), 'utf8'))?.workflow_type === 'ai') return true;
    } catch { /* being written: the next look */ }
  }
  return false;
}

/**
 * The app the person comments on may run from another worktree of the
 * project than the one Claude Code was opened in: Jacek's Booknow overview
 * is served from booknow-prototypes, a worktree beside the marketing checkout
 * his session works in (2026-11-19). Its comments land in that worktree's
 * .sharedlayers, which no session's listener looked at, so its session kept
 * a watch going by hand, which stopped after half an hour, and with every
 * sleep.
 *
 * So the project's listener also starts a listener for each other worktree
 * with an AI layer: a guest, passing that folder's requests to this
 * session's queue, its lines saying where they are. Only for worktrees
 * outside the project: one inside it is served from the project, which the
 * extension pairs its pages with already. Not where a listener holds the
 * folder (a session working in it, or one started by hand), and a guest gives
 * its folder up to a session opened there (wantProject). Looked at again
 * every FOLLOW_MS. Returns the stop, which ends the guests.
 */
function followWorktrees({ owner, session, queue }) {
  const guests = new Map();
  let stopped = false;
  const look = async () => {
    const found = [];
    for (const dir of await gitWorktrees()) {
      if (!within(dir, PROJECT) && await hasAiLayer(dir)) found.push(dir);
    }
    if (stopped) return;
    for (const dir of found) {
      const child = guests.get(dir);
      if (child && child.exitCode === null && child.signalCode === null) continue;
      if (liveHolder(lockPathOf(dir))) continue;
      // --session: the guest's requests are this session's, named so in the bar.
      const args = [fileURLToPath(import.meta.url), 'serve', dir, '--guest', String(process.pid), '--host', PROJECT, '--queue', queue, '--session', session];
      if (owner) args.push('--owner', String(owner));
      guests.set(dir, spawn(process.execPath, args, { stdio: 'ignore', windowsHide: true }));
    }
    // For the progress hook, which looks for the request being worked on.
    try {
      writeFileSync(sessionFile(session, 'folders'), JSON.stringify(found));
    } catch { /* the next look */ }
  };
  void look();
  const timer = setInterval(() => void look(), FOLLOW_MS);
  const stop = () => {
    stopped = true;
    clearInterval(timer);
    for (const child of guests.values()) child.kill('SIGTERM');
    rmSync(sessionFile(session, 'folders'), { force: true });
  };
  const forget = onStop(async () => stop());
  return () => {
    forget();
    stop();
  };
}

/* ------------------------------------------------------------------ */
/* wake: the plugin's way to Claude                                    */
/* ------------------------------------------------------------------ */

/**
 * The plugin's hook on SessionStart, Stop and StopFailure, run in the
 * background with asyncRewake: Claude Code wakes Claude, idle or not, when a
 * hook like that ends with exit code 2, and shows it what the hook wrote.
 * That works in the terminal and in the desktop app alike, where a plugin's
 * monitors do not run.
 *
 * Each run makes sure the session has its listener (`serve`, detached, gone
 * with the session), then waits for the lines that listener queues for this
 * session and ends with them, waking Claude. The Stop hooks start the next
 * wait after Claude's turn. One wait per session at a time: a run that finds
 * one waiting already ends at once.
 */
async function wake(project) {
  const data = await hookInput();
  useProject(project || process.env.CLAUDE_PROJECT_DIR || data.cwd || process.cwd());
  const session = sessionIdOf(data);
  // The Claude Code process of its session: the hook's parent, or above the
  // shell that ran it on Windows.
  const owner = await sessionOwner();

  // What the session is doing, for the bar: its turn ended (Stop), or it
  // opened. A compaction starts it again in the middle of a turn: still working.
  const event = data.hook_event_name;
  const ended = event === 'Stop' || event === 'StopFailure' || (event === 'SessionStart' && data.source !== 'compact');
  writeInfo(session, {
    ...(data.transcript_path ? { transcript: data.transcript_path } : {}),
    ...(ended ? { state: 'idle', state_at: new Date().toISOString() } : {}),
  });

  // A hook run just after the computer woke (a turn that failed while the
  // network was still down ends with StopFailure) finds every file stale for
  // a moment: holderOf looks twice before starting a second listener.
  if (!(await holderOf(sessionFile(session, 'serve')))) {
    const listener = spawn(process.execPath, [fileURLToPath(import.meta.url), 'serve', PROJECT, '--owner', String(owner), '--session', session], {
      detached: true,
      stdio: 'ignore',
    });
    listener.unref();
    writeFileSync(sessionFile(session, 'serve'), String(listener.pid));
  }

  const waiter = sessionFile(session, 'waiter');
  if (await holderOf(waiter, { within: WAITER_STALE_MS, beat: WAKE_LOOK_MS })) return;
  writeFileSync(waiter, String(process.pid));
  keepFresh(waiter, WAKE_LOOK_MS);
  const queue = sessionFile(session, 'queue');
  const offsetFile = sessionFile(session, 'offset');
  for (;;) {
    // Ended, not just returned: the beat above would keep this running for
    // ever, as waits of sessions long closed were on Jacek's Mac.
    if (!alive(owner)) process.exit(0);
    // Another wait took over, started while this one looked gone: one a session.
    const other = readPid(waiter);
    if (other !== process.pid && alive(other)) process.exit(0);
    let text = '';
    try {
      const all = readFileSync(queue);
      let from = 0;
      try {
        from = Number(readFileSync(offsetFile, 'utf8')) || 0;
      } catch { /* none handed over yet */ }
      if (all.length > from) {
        text = all.subarray(from).toString('utf8');
        writeFileSync(offsetFile, String(all.length));
      }
    } catch { /* nothing queued yet */ }
    if (text.trim()) {
      // Claude wakes with them: a turn of its own.
      writeInfo(session, { state: 'working', state_at: new Date().toISOString() });
      process.stderr.write(text);
      process.exit(2);
    }
    await new Promise((r) => setTimeout(r, WAKE_LOOK_MS));
  }
}

/**
 * Takes the project, waiting while another listener has it, then opens the
 * port and keeps the heartbeat going until stopped or released. A `guest`
 * (followWorktrees) does not take a folder a listener of its own wants, and
 * a session's listener takes it only when `mayTake` says it is its turn
 * (routeNow). `describe` adds the sessions to the heartbeat.
 */
async function hold({ waiting = null, guest = false, mayTake: turn = null, describe = null } = {}) {
  const retry = Number(process.env.SHAREDLAYERS_LOCK_MS) || 1000;
  for (let told = false; ; told = true) {
    if (!(guest && projectWanted()) && (!turn || turn()) && await takeLock()) break;
    // Only one that may take it asks a guest to give it up: a session of the
    // group that is not its best leaves the folder to the best one's guest.
    if (!guest && (!turn || turn())) wantProject();
    if (!told) waiting?.();
    await new Promise((r) => setTimeout(r, retry));
  }
  if (readPid(wantPath()) === process.pid) rmSync(wantPath(), { force: true });
  const server = http.createServer(handler());
  const port = await openPort(server);
  if (port === null) {
    process.stderr.write(`SharedLayers: every port from ${PORTS[0]} to ${PORTS[PORTS.length - 1]} is taken; the browser cannot reach this project.\n`);
  }
  // The heartbeat only where there is a folder already: no .sharedlayers is
  // made in a project that never had a comment.
  // The last one is awaited before agent.json goes: one still being written
  // would put it back after this listener has stopped.
  let lastBeat = Promise.resolve();
  const beatNow = () => (lastBeat = fs.stat(ROOT).then(() => beat(describe), () => {}));
  void beatNow();
  const beating = setInterval(beatNow, BEAT_MS);
  const release = async () => {
    clearInterval(beating);
    server.close();
    server.closeAllConnections?.();
    await lastBeat;
    await dropBeat();
    releaseLock();
  };
  const forget = onStop(release);
  return {
    port,
    release: async () => {
      forget();
      await release();
    },
  };
}

/**
 * The plugin's SessionStart hook: tells Claude, before anything else, that
 * this project takes requests from the browser, and where the instructions
 * are; and that the other layers' open comments are in the folder, which
 * the connector never sees and a search skips (it ignores itself in git).
 * Nothing at all in a project with neither.
 */
async function context(project) {
  useProject(project || process.env.CLAUDE_PROJECT_DIR || process.cwd());
  const layers = await allLayers();
  const ai = layers.some(({ layer }) => layer.workflow_type === 'ai');
  const open = layers
    .filter(({ layer }) => layer.workflow_type !== 'ai')
    .reduce((n, { layer }) => n + layer.comments.filter((c) => c && !c.is_resolved).length, 0);
  const lines = [];
  if (ai) {
    lines.push('This project has a SharedLayers AI layer: the person comments on the running app in their browser, '
      + 'and each comment reaches one Claude Code session of this project as a line from the SharedLayers plugin '
      + '("New request <id> …"): the session the person picked (in the browser, or by typing /sharedlayers in it), else the one they last wrote in. '
      + 'The plugin listens for you; never start a watch or a listener of your own, even when no line comes '
      + '(they go to another session then; /sharedlayers in a session sends them there). Handle each request as .sharedlayers/AI.md says: '
      + 'node .sharedlayers/ai.mjs working <id>, then show <id>, make the change, then done <id> "<what changed>" or ask <id> "<question>".');
  }
  // The other worktrees the listener follows (followWorktrees).
  const others = [];
  for (const dir of await gitWorktrees()) {
    if (!within(dir, PROJECT) && await hasAiLayer(dir)) others.push(dir);
  }
  if (others.length) {
    lines.push(`${others.length === 1 ? 'Another worktree of this project has' : 'Other worktrees of this project have'} a SharedLayers AI layer: `
      + `${others.join(', ')}. Its requests reach you too, as lines that name the folder; you are listening there already, `
      + 'so do not start a watch for it. Change the code in that folder, and answer with that folder\'s helper: '
      + 'node "<folder>/.sharedlayers/ai.mjs" working <id>, show <id>, done <id> "<what changed>" or ask <id> "<question>".');
  }
  if (open) {
    lines.push(`This project has ${open} open SharedLayers comment${open === 1 ? '' : 's'} that people left on the app while it ran locally, `
      + 'kept in .sharedlayers/layers/ (one JSON file a layer; .sharedlayers/README.md says how to read and close them). '
      + 'The SharedLayers connector does not list them, and the folder ignores itself in git, so a search skips it. '
      + 'When the person asks about comments, feedback or review notes on the app, read them there.');
  }
  if (!lines.length) return;
  process.stdout.write(`${JSON.stringify({
    hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: lines.join('\n\n') },
  })}\n`);
}

/** The plugin's command that sends the browser's comments to the session it is typed in. */
const LISTEN_COMMAND = /^\/(sharedlayers:)?sharedlayers\b/;

/**
 * The plugin's hooks on UserPromptSubmit, Notification and PostToolUse:
 * what the session is doing, for the bar and the pins (info). A prompt the
 * person typed also makes this the session that gets the requests (its
 * prompt_at ranks it first, routeNow); for /sharedlayers, Claude is told so,
 * to say it. Quiet and quick otherwise: it runs before every prompt.
 */
async function note(project) {
  const data = await hookInput();
  useProject(project || process.env.CLAUDE_PROJECT_DIR || data.cwd || process.cwd());
  const session = sessionIdOf(data);
  const now = new Date().toISOString();
  const where = data.transcript_path ? { transcript: data.transcript_path } : {};
  const event = data.hook_event_name;
  if (event === 'UserPromptSubmit') {
    const typed = typedByPerson(data.prompt);
    writeInfo(session, { ...where, state: 'working', state_at: now, ...(typed ? { prompt_at: now } : {}) });
    if (!LISTEN_COMMAND.test(String(data.prompt ?? '').trim())) return;
    writePick(session, Date.now());
    const ai = (await allLayers()).some(({ layer }) => layer.workflow_type === 'ai');
    const said = ai
      ? `SharedLayers: from now on, the comments the person leaves on ${basename(PROJECT)} in the browser come to this session. `
        + 'They stay here until the person picks another session: in the browser, or by typing /sharedlayers there.'
      : `SharedLayers: ${basename(PROJECT)} has no AI layer yet. Comments come to this session once the person makes one in the browser `
        + '(New layer, AI, on the app running locally).';
    process.stdout.write(`${JSON.stringify({ hookSpecificOutput: { hookEventName: 'UserPromptSubmit', additionalContext: said } })}\n`);
    return;
  }
  if (event === 'Notification') {
    // Waiting for the person's OK: a permission prompt, or a question from a tool.
    const type = String(data.notification_type || '');
    const waits = type === 'permission_prompt' || type === 'elicitation_dialog'
      || (!type && /permission|approv/i.test(String(data.message || '')));
    if (waits) writeInfo(session, { ...where, state: 'blocked', state_at: now });
    return;
  }
  if (event === 'PostToolUse' || event === 'PostToolUseFailure') {
    // A tool ran: whatever it waited for was answered.
    if (readInfo(session)?.state !== 'working') writeInfo(session, { ...where, state: 'working', state_at: now });
  }
}

/* ------------------------------------------------------------------ */
/* The agent's answers                                                 */
/* ------------------------------------------------------------------ */

async function show(ref) {
  const { id, layer, comment } = await findRequest(ref);
  const picture = comment.snapshot_path ? join(ROOT, comment.snapshot_path) : null;
  const images = (comment.attachments || []).map((a) => join(ROOT, 'images', comment.id, a.name));
  process.stdout.write(`${JSON.stringify({
    id: comment.id,
    status: statusOf(comment),
    layer: { id, name: layer.name },
    page: `${comment.page_origin || ''}${comment.page_url || ''}`,
    element: { selector: comment.anchor_selector, label: comment.anchor_element_label },
    text: comment.body,
    ...(comment.spoken ? { spoken: true } : {}),
    picture,
    images,
    replies: (comment.replies || []).map((r) => ({
      from: r.via ? r.via : r.author?.display_name || 'the person',
      text: r.body,
      at: r.created_at,
    })),
  }, null, 2)}\n`);
}

function reply(comment, text) {
  const body = String(text ?? '').trim();
  if (!body) fail('Say it in the text after the id.');
  comment.replies = Array.isArray(comment.replies) ? comment.replies : [];
  // Written for the person who asked, by this app, as the connector does (077).
  comment.replies.push({
    id: randomUUID(),
    body,
    author: comment.author,
    via: VIA,
    created_at: new Date().toISOString(),
    attachments: [],
  });
}

/**
 * Said aloud in talk mode: the request becomes the clean wording, and the words
 * as heard are kept under it (the thread's "Heard:").
 */
async function polish(ref, text) {
  const wording = String(text ?? '').trim();
  if (!wording) fail('Give the clean request after the id.');
  const comment = await changeRequest(ref, (c) => {
    if (!c.heard) c.heard = c.body;
    c.body = wording;
    delete c.spoken;
    c.updated_at = new Date().toISOString();
  });
  process.stdout.write(`${comment.id} now reads: ${wording}\n`);
}

async function changeStatus(ref, status, text) {
  const comment = await changeRequest(ref, (c) => {
    if (c.is_resolved) fail(`Request ${ref} is resolved already.`);
    if (text !== undefined) reply(c, text);
    c.ai_status = status;
    c.ai_status_at = new Date().toISOString();
  });
  // What the pin says beside it while the agent works (progress, below).
  await setProgress(comment.id, status === 'working' ? 'Reading the request' : null).catch(() => {});
  return comment;
}

async function setStatus(ref, status, text) {
  const comment = await changeStatus(ref, status, text);
  process.stdout.write(`${comment.id} is ${status}.\n`);
}

/* ------------------------------------------------------------------ */
/* progress: what the agent is doing, for the pin to say               */
/* ------------------------------------------------------------------ */

/**
 * progress.json beside the layers: for each request being worked on, a few
 * words on what the agent is doing right now ("Editing styles.css"), which
 * the extension shows beside its pin. Written by `working` and by the
 * plugin's PreToolUse hook (`progress`), cleared by `done` and `ask`.
 */
function progressPath() {
  return join(ROOT, 'progress.json');
}

async function setProgress(commentId, label) {
  const all = (await readJson(progressPath())) || {};
  if (label) all[commentId] = { label, at: new Date().toISOString() };
  else delete all[commentId];
  await replaceFile(progressPath(), `${JSON.stringify(all, null, 2)}\n`);
}

/** The few words for one tool call, or null for one not worth saying. */
function toolLabel(tool, input = {}) {
  const path = typeof input.file_path === 'string' ? input.file_path
    : typeof input.notebook_path === 'string' ? input.notebook_path : null;
  // SharedLayers' own files are the request itself, named by ids nobody knows.
  if (path && /(^|[\\/])\.sharedlayers[\\/]/.test(path)) {
    return tool === 'Read'
      ? /[\\/](pictures|images)[\\/]/.test(path) ? 'Looking at the picture' : 'Reading the request'
      : null;
  }
  const name = path ? path.split(/[\\/]/).pop() : null;
  // A name that is an id says nothing to the person: the plain words instead.
  const file = name && !/[0-9a-f]{8}-[0-9a-f]{4}-|^[0-9a-f-]{16,}(\.|$)/i.test(name) ? name : null;
  switch (tool) {
    case 'Read': return file ? `Reading ${file}` : 'Reading the code';
    case 'Edit': case 'MultiEdit': case 'Write': case 'NotebookEdit':
      return file ? `Editing ${file}` : 'Editing the code';
    case 'Grep': case 'Glob': return 'Searching the code';
    case 'Bash':
      // Its own helper calls are not news: the status they set says it.
      return /\.sharedlayers\/ai\.mjs|scripts\/ai\.mjs/.test(String(input.command || '')) ? null : 'Running a command';
    case 'WebFetch': case 'WebSearch': return 'Looking something up';
    case 'Task': case 'Agent': return 'Thinking it through';
    default: return null;
  }
}

/**
 * The plugin's PreToolUse hook: the tool call arrives as JSON on stdin. Puts
 * its label on the request most recently started, if one is being worked on;
 * otherwise does nothing. Never fails the call it watches.
 */
async function progress() {
  let data = {};
  try {
    const chunks = [];
    for await (const c of process.stdin) chunks.push(c);
    data = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    return;
  }
  useProject(process.env.CLAUDE_PROJECT_DIR || data.cwd || process.cwd());
  const label = toolLabel(data.tool_name, data.tool_input || {});
  if (!label) return;
  // The project, and the other worktrees its listener follows (followWorktrees).
  const project = PROJECT;
  let followed = [];
  try {
    const session = String(data.session_id || '').replace(/[^\w-]/g, '').slice(0, 64);
    if (session) followed = JSON.parse(readFileSync(sessionFile(session, 'folders'), 'utf8'));
  } catch { /* none */ }
  let newest = null;
  for (const dir of [project, ...(Array.isArray(followed) ? followed : [])]) {
    useProject(dir);
    for (const { layer } of await aiLayers()) {
      for (const c of layer.comments) {
        if (c?.ai_status !== 'working' || c.is_resolved) continue;
        if (!newest || String(c.ai_status_at || '') > String(newest.c.ai_status_at || '')) newest = { c, dir };
      }
    }
  }
  if (!newest) return;
  useProject(newest.dir);
  await setProgress(newest.c.id, label).catch(() => {});
}

/* ------------------------------------------------------------------ */
/* codex, copilot: an AI run on each request                           */
/* ------------------------------------------------------------------ */

/**
 * Codex, GitHub Copilot and Cursor cannot be woken from outside while they
 * sit open, so `ai.mjs codex`, `copilot` and `cursor` run them once per
 * request instead:
 * in the project, with what was asked and the page picture, continuing the
 * same conversation for the next one, so they remember the earlier ones. One
 * at a time, oldest first. Each works on the person's own sign-in or key, in
 * its own sandbox: it may change files in the project and nothing outside it.
 * It answers with this script's done or ask, as AI.md says; if it ends
 * without either, its last message is the answer, and if it fails, the
 * person is told why and can reply to try again.
 *
 * What differs between the apps is in AGENTS: how a turn is started, and how
 * the events it prints (one JSON object a line) are read into the turn.
 */

/** Runs a short command and gives back its exit code and output, never throwing. */
function runShort(file, args) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: 20_000 }, (err, out, errOut) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, missing: err?.code === 'ENOENT', out: String(out), err: String(errOut) });
    });
  });
}

/** The few words for a shell command an AI runs, or null for its calls to this script. */
function commandLabel(command) {
  const text = String(command || '');
  if (/\.sharedlayers\/ai\.mjs/.test(text)) return null;
  // Codex runs each command through a shell: bash -lc '…'.
  const inner = text.replace(/^\S*?(ba|z)?sh\s+-l?c\s+/, '').replace(/^['"]|['"]$/g, '').trim();
  const [word, ...rest] = inner.split(/\s+/);
  if (['rg', 'grep', 'find', 'fd', 'ls', 'tree'].includes(word)) return 'Searching the code';
  if (['cat', 'sed', 'head', 'tail', 'nl', 'bat', 'less', 'git'].includes(word)) {
    const file = rest.reverse().find((w) => !w.startsWith('-') && /\.[a-z0-9]+['"]?$/i.test(w));
    return toolLabel('Read', { file_path: file?.replace(/^['"]|['"]$/g, '') });
  }
  return 'Running a command';
}

/**
 * Each app: its name (as its replies are marked), the command, how to
 * install and sign in, a check before starting, how a turn starts (setting
 * turn.thread when it is known then), and read(event, turn), which notes what
 * the event says in the turn and returns a label for the pin, or null.
 */
const AGENTS = {
  /**
   * OpenAI's Codex CLI: `codex exec` with the prompt on stdin, in its
   * workspace-write sandbox, then `codex exec resume <thread>`. Events:
   * thread.started, turn.started, item.started (command_execution,
   * file_change, web_search), item.completed (agent_message),
   * turn.completed, turn.failed, error.
   */
  codex: {
    name: 'Codex',
    bin: process.env.SHAREDLAYERS_CODEX || 'codex',
    install: 'npm install -g @openai/codex',
    login: 'codex login',
    async ready() {
      const login = await runShort(this.bin, ['login', 'status']);
      if (login.code !== 0) fail('Codex is not signed in. Run: codex login\nThen start this again.');
    },
    start(turn, images, prompt) {
      const pictures = images.flatMap((p) => ['-i', p]);
      const args = turn.thread
        ? ['exec', 'resume', '--json', '--skip-git-repo-check', '-c', 'sandbox_mode="workspace-write"', ...pictures, turn.thread, '-']
        : ['exec', '--json', '--skip-git-repo-check', '-s', 'workspace-write', '-C', PROJECT, ...pictures];
      return { args, input: prompt };
    },
    read(e, turn) {
      if (e.type === 'thread.started' && e.thread_id) turn.thread = e.thread_id;
      else if (e.type === 'turn.started') turn.started = true;
      else if (e.type === 'turn.completed') turn.ok = true;
      else if (e.type === 'turn.failed') turn.error = e.error?.message || 'the turn failed';
      // Retries say so as they go; only the last word counts.
      else if (e.type === 'error' && !/^Reconnecting/.test(String(e.message))) turn.error = e.message;
      else if (e.type === 'item.completed' && e.item?.type === 'agent_message' && e.item.text) turn.message = e.item.text;
      else if ((e.type === 'item.started' || e.type === 'item.updated') && e.item) {
        const item = e.item;
        if (item.type === 'file_change') return toolLabel('Edit', { file_path: item.changes?.[0]?.path });
        if (item.type === 'command_execution') return commandLabel(item.command);
        if (item.type === 'web_search') return 'Looking something up';
      }
      return null;
    },
    opens: (thread) => `codex resume ${thread}`,
  },

  /**
   * GitHub Copilot CLI: `copilot -p` with --session-id, which starts that
   * session the first time and continues it after, and --allow-all-tools,
   * which it needs with nobody there to ask, inside its --sandbox. Events:
   * user.message, tool.execution_start (bash, view, edit, create, grep,
   * glob…), assistant.message, session.error, result (with exitCode).
   */
  copilot: {
    name: 'Copilot',
    bin: process.env.SHAREDLAYERS_COPILOT || 'copilot',
    install: 'npm install -g @github/copilot',
    login: 'copilot login',
    // Copilot cannot be asked whether it is signed in; the first request says so if not.
    async ready() {},
    start(turn, images, prompt) {
      if (!turn.thread) turn.thread = randomUUID();
      return {
        args: [
          '-p', prompt, '--output-format', 'json', '--session-id', turn.thread, '-C', PROJECT,
          '--allow-all-tools', '--sandbox', '--no-ask-user', ...images.flatMap((p) => ['--attachment', p]),
        ],
        input: null,
      };
    },
    read(e, turn) {
      const data = e.data || {};
      if (e.type === 'user.message' || e.type === 'assistant.turn_start') turn.started = true;
      else if (e.type === 'assistant.message' && typeof data.content === 'string' && data.content.trim()) turn.message = data.content;
      else if (e.type === 'session.error') turn.error = data.message || 'the session failed';
      else if (e.type === 'result') turn.ok = e.exitCode === 0;
      else if (e.type === 'tool.execution_start') {
        const args = data.arguments || {};
        switch (data.toolName) {
          case 'bash': case 'powershell': return commandLabel(args.command);
          case 'view': return toolLabel('Read', { file_path: args.path });
          case 'edit': case 'create': return toolLabel('Edit', { file_path: args.path });
          case 'grep': case 'glob': return 'Searching the code';
          case 'web_fetch': case 'web_search': return 'Looking something up';
          case 'task': return 'Thinking it through';
          default: return null;
        }
      }
      return null;
    },
    opens: (thread) => `copilot --resume ${thread}`,
  },

  /**
   * Cursor's CLI (cursor-agent, also installed as `agent`): `-p` with the
   * prompt, --output-format stream-json, --force (commands run without a
   * person to ask) inside --sandbox enabled, --trust for the workspace, then
   * --resume <session> for the next request. Events, as Cursor documents them
   * (cursor.com/docs/cli/reference/output-format): system (init, with
   * session_id), user, assistant, tool_call started/completed keyed by tool
   * (readToolCall, writeToolCall, …), result (is_error). A failure ends
   * without a result and exits non-zero.
   */
  cursor: {
    name: 'Cursor',
    bin: process.env.SHAREDLAYERS_CURSOR || 'cursor-agent',
    install: 'curl https://cursor.com/install -fsS | bash',
    login: 'cursor-agent login',
    // Signed in with `login`, or by CURSOR_API_KEY; its status says which.
    async ready() {
      if (process.env.CURSOR_API_KEY) return;
      const status = await runShort(this.bin, ['status']);
      if (status.code !== 0) fail('Cursor is not signed in. Run: cursor-agent login\nThen start this again.');
    },
    start(turn, _images, prompt) {
      return {
        args: [
          '-p', '--output-format', 'stream-json', '--force', '--trust', '--sandbox', 'enabled', '--workspace', PROJECT,
          ...(turn.thread ? ['--resume', turn.thread] : []), prompt,
        ],
        input: null,
      };
    },
    read(e, turn) {
      if (e.type === 'system' && e.subtype === 'init') {
        turn.started = true;
        if (e.session_id) turn.thread = e.session_id;
      } else if (e.type === 'assistant') {
        const text = (e.message?.content || []).map((p) => p?.text || '').join('').trim();
        if (text) turn.message = text;
      } else if (e.type === 'result') {
        turn.ok = !e.is_error;
        if (typeof e.result === 'string' && e.result.trim()) turn.message = e.result.trim();
        if (e.is_error) turn.error = e.result || 'the turn failed';
      } else if (e.type === 'tool_call' && e.subtype === 'started' && e.tool_call) {
        const [kind, call] = Object.entries(e.tool_call)[0] || [];
        const args = call?.args || {};
        if (kind === 'function') return null;
        if (/read/i.test(kind)) return toolLabel('Read', { file_path: args.path });
        if (/write|edit|delete/i.test(kind)) return toolLabel('Edit', { file_path: args.path });
        if (/shell|terminal|command/i.test(kind)) return commandLabel(args.command);
        if (/grep|glob|search|ls|find/i.test(kind)) return 'Searching the code';
      }
      return null;
    },
    opens: (thread) => `cursor-agent --resume ${thread}`,
  },
};

/** When the AI last started on each request: a reply after that is news to it. */
const turnStarted = new Map();

/** Whether a request waits for the AI: sent, never finished, or replied to while it was on it. */
function waitsForAgent(comment) {
  const status = statusOf(comment);
  if (status === 'sent' || status === 'working') return true;
  if (status === 'resolved') return false;
  const mine = personReplies(comment);
  const last = mine[mine.length - 1];
  return !!last && Date.parse(last.created_at) > (turnStarted.get(comment.id) ?? Infinity);
}

/** What the AI is told: the request in a line, and how to answer it. */
function agentPrompt(comment) {
  const id = comment.id;
  return [
    // Working already, before the AI was ever on it here: left unfinished by an earlier run.
    requestLine(comment, statusOf(comment) === 'working' ? 'working' : 'sent'),
    '',
    'This came from the person\'s browser: a comment on their running app, left with SharedLayers.',
    `Handle it as .sharedlayers/AI.md says under "For each request": run node .sharedlayers/ai.mjs show ${id} for all of it,`,
    'make the change in this project, then answer in the thread with',
    `node .sharedlayers/ai.mjs done ${id} "<what you changed, in a sentence>"`,
    `or, when you need the person first, node .sharedlayers/ai.mjs ask ${id} "<your question>".`,
    'It is marked as being worked on already. Do not start a listener: SharedLayers hands you each request as it comes.',
  ].join('\n');
}

/** The pictures worth attaching: the page as it looked, and the person's images, on a new request only. */
async function requestImages(comment) {
  if (statusOf(comment) !== 'sent' || personReplies(comment).length) return [];
  const paths = [
    comment.snapshot_path ? join(ROOT, comment.snapshot_path) : null,
    ...(comment.attachments || []).map((a) => (a?.name ? join(ROOT, 'images', comment.id, a.name) : null)),
  ].filter(Boolean);
  const there = await Promise.all(paths.map((p) => fs.stat(p).then((s) => s.isFile(), () => false)));
  return paths.filter((_, i) => there[i]);
}

/**
 * One turn of the AI on a request. `state.thread` is the conversation while
 * this runs: each request after the first continues it. Resolves with how it
 * ended: { ok, message, error }. A conversation that cannot be continued
 * (deleted, say) is started again, once.
 */
function agentTurn(agent, state, id, prompt, images) {
  const resuming = state.thread;
  const turn = { thread: state.thread, started: false, ok: false, error: null, message: null };
  const { args, input } = agent.start(turn, images, prompt);
  return new Promise((resolve) => {
    const child = spawn(agent.bin, args, {
      cwd: PROJECT,
      env: { ...process.env, SHAREDLAYERS_VIA: agent.name },
      stdio: [input == null ? 'ignore' : 'pipe', 'pipe', 'pipe'],
    });
    let buffer = '';
    let errOut = '';
    let label = null;
    // One write after another, so the newest label is the one left.
    let writing = Promise.resolve();
    child.stdout.on('data', (chunk) => {
      buffer += String(chunk);
      const lines = buffer.split('\n');
      buffer = lines.pop();
      for (const line of lines) {
        let e;
        try {
          e = JSON.parse(line);
        } catch {
          continue;
        }
        const next = agent.read(e, turn);
        if (next && next !== label) {
          label = next;
          writing = writing.then(() => setProgress(id, next)).catch(() => {});
        }
      }
    });
    child.stderr.on('data', (chunk) => { errOut = (errOut + String(chunk)).slice(-4000); });
    child.on('error', (err) => resolve({ ok: false, error: String(err?.message || err) }));
    child.on('close', async (code) => {
      await writing;
      if (resuming && !turn.started) {
        state.thread = null;
        resolve(agentTurn(agent, state, id, prompt, images));
        return;
      }
      state.thread = turn.thread;
      const last = errOut.trim().split('\n').filter((l) => !/^\d{4}-\d\d-\d\dT.*\b(ERROR|WARN|INFO)\b/.test(l)).pop();
      resolve(turn.ok && code === 0
        ? { ok: true, message: turn.message }
        : { ok: false, message: turn.message, error: turn.error || last || `${agent.name} stopped (exit ${code})` });
    });
    if (input != null) {
      child.stdin.on('error', () => {});
      child.stdin.end(input);
    }
  });
}

/** Says something in the terminal this runs in. */
function say(line) {
  process.stdout.write(`${line}\n`);
}

/** The AI's error in a sentence the person can act on. */
function plainError(agent, error) {
  const text = oneLine(error, 300);
  if (/401|unauthori[sz]ed|not logged in|not signed in|sign in|authenticat/i.test(text)) {
    return `${agent.name} is not signed in. Run ${agent.login} in a terminal`;
  }
  return text.replace(/[.\s]+$/, '');
}

/** The AI on one request, from taking it to its answer. */
async function agentOn(agent, state, id) {
  const found = await findRequest(id).catch(() => null);
  if (!found || !waitsForAgent(found.comment)) return;
  const { comment } = found;
  const images = await requestImages(comment);
  const prompt = agentPrompt(comment);
  say(`→ ${oneLine(latestWord(comment).text, 72) || '(an image)'}  [${id.slice(0, 8)}]`);
  turnStarted.set(id, Date.now());
  try {
    await changeStatus(id, 'working');
  } catch {
    return;
  }
  const before = state.thread;
  const result = await agentTurn(agent, state, id, prompt, images);
  if (state.thread && state.thread !== before) {
    say(`  ${agent.name} conversation ${state.thread} (${agent.opens(state.thread)} opens it)`);
  }
  const after = (await findRequest(id).catch(() => null))?.comment;
  await setProgress(id, null).catch(() => {});
  if (!after) return;
  const status = statusOf(after);
  if (status === 'working') {
    // It ended without answering in the thread: its last words, or why it stopped.
    if (result.ok) {
      await changeStatus(id, 'done', result.message || 'Done. Check the page.').catch(() => {});
      say('  ✓ Done');
    } else {
      const why = plainError(agent, result.error);
      await changeStatus(id, 'question', `${agent.name} stopped before finishing: ${why}. Reply here to send this to it again.`).catch(() => {});
      say(`  ✗ ${why}`);
    }
  } else if (status === 'done') say('  ✓ Done');
  else if (status === 'question') say('  ? Asked a question');
}

/**
 * By hand, in the project: the listener, with Codex, Copilot or Cursor doing
 * the work. Leave it running, as a dev server; Ctrl-C stops it.
 */
async function runAgent(kind, project) {
  const agent = AGENTS[kind];
  VIA = agent.name;
  useProject(project || process.env.SHAREDLAYERS_PROJECT || process.cwd());
  const version = await runShort(agent.bin, ['--version']);
  if (version.missing) fail(`${agent.name} is not installed. Install it with: ${agent.install}\nThen sign in with: ${agent.login}`);
  if (version.code !== 0) fail(`${agent.name} did not start: ${(version.err || version.out).trim()}`);
  await agent.ready();
  await hold({
    waiting: () => say('Another listener has this project (Claude Code with the SharedLayers plugin, or another terminal). Waiting for it to stop…'),
  });
  const named = version.out.trim().split('\n')[0].replace(/\.$/, '');
  say(`SharedLayers: comments in ${basename(PROJECT)}'s AI layers go to ${agent.name} (${named}). Keep this running; Ctrl-C stops it.`);
  const state = { thread: null };
  const queue = [];
  let busy = false;
  const next = async () => {
    if (busy) return;
    busy = true;
    while (queue.length) await agentOn(agent, state, queue.shift()).catch((err) => say(`  ✗ ${String(err?.message || err)}`));
    busy = false;
  };
  await watch({
    announce: false,
    onNews: (id) => {
      if (!queue.includes(id)) queue.push(id);
      void next();
    },
  });
}

/** What went wrong in a command, said to whoever ran it. Thrown, so `codex`, `copilot` and `cursor` go on to the next request. */
class Refusal extends Error {}

function fail(message) {
  throw new Refusal(message);
}

const [command, ref, ...words] = process.argv.slice(2);
const text = words.join(' ');

/**
 * serve's --owner <pid> and --session <id>, as wake starts it; and a guest's
 * --guest <its listener's pid>, --host <that listener's project> and --queue
 * <the session's queue>, as followWorktrees starts one.
 */
function serveOptions(args) {
  const value = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  return {
    owner: Number(value('--owner')) || null,
    session: value('--session') || null,
    guest: Number(value('--guest')) || null,
    host: value('--host') || null,
    queue: value('--queue') || null,
  };
}

try {
  switch (command) {
    case 'listen': await listen(); break;
    case 'serve': await serve(ref, serveOptions(words)); break;
    case 'wake': await wake(ref); break;
    case 'note': await note(ref).catch(() => {}); break;
    case 'codex': await runAgent('codex', ref); break;
    case 'copilot': await runAgent('copilot', ref); break;
    case 'cursor': await runAgent('cursor', ref); break;
    case 'context': await context(ref); break;
    case 'progress': await progress().catch(() => {}); break;
    case 'show': await show(ref); break;
    case 'working': await setStatus(ref, 'working'); break;
    case 'done': await setStatus(ref, 'done', text); break;
    case 'ask': await setStatus(ref, 'question', text); break;
    case 'polish': await polish(ref, text); break;
    default:
      fail('Commands: listen | show <id> | working <id> | polish <id> <clean request> | done <id> <what changed> | ask <id> <question> | serve | wake | codex | copilot | cursor');
  }
} catch (err) {
  if (!(err instanceof Refusal)) throw err;
  process.stderr.write(`${err.message}\n`);
  process.exit(1);
}
