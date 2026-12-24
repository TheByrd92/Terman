'use strict';

/**
 * Pasting a clipboard image into a program on another machine.
 *
 * The problem it solves: Claude Code reads the clipboard of the machine it runs on, so
 * over ssh Alt+V looks at the remote box's clipboard, which is empty. A terminal is a
 * text pipe and has no way to carry an image. So the image goes around it: a second,
 * short-lived ssh to the same host writes the PNG to a file, and what gets pasted into
 * the terminal is that file's path -- which Claude Code turns into an attachment.
 *
 * Most of this file is working out where a tab is actually connected. An ssh profile
 * says so in its args; an `ssh` typed by hand into a local shell has to be found.
 */

const { spawn } = require('child_process');
const path = require('path');
const { findBin } = require('./ssh-agent');
const { TMUX_PATH } = require('./tmux');

const POSIX_SHELLS = ['bash', 'sh', 'zsh'];

function exeName(exe) {
  return path.win32.basename(String(exe || '')).toLowerCase().replace(/\.exe$/, '');
}

/** Run a process to completion. Never rejects and never throws: a stray stream error
 *  here would reach the uncaughtException handler, which takes every terminal down. */
function run(exe, args, { input, env, cwd, timeout = 10000 } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(exe, args, { env, cwd, windowsHide: true, stdio: 'pipe' });
    } catch (err) {
      resolve({ ok: false, out: '', err: err.message });
      return;
    }
    const out = [];
    const err = [];
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeout);
    const finish = (ok, extra) => {
      clearTimeout(timer);
      resolve({
        ok: ok && !timedOut,
        out: Buffer.concat(out).toString('utf8'),
        err: timedOut ? 'timed out' : (extra || Buffer.concat(err).toString('utf8').trim()),
      });
    };
    child.on('error', (e) => finish(false, e.message));
    child.on('close', (code) => finish(code === 0));
    child.stdout.on('data', (d) => out.push(d));
    child.stderr.on('data', (d) => err.push(d));
    child.stdin.on('error', () => { /* exited before reading it all; the code says why */ });
    child.stdin.end(input);
  });
}

// ---------------------------------------------------------------- ssh arguments

const SSH_VALUE_FLAGS = 'BbcDEeFIiJLlmOoPpQRSWw';
/** Meaningful to the interactive session only: ttys, forwards, stdin, logging. */
const SSH_DROP = 'tTnfNsMvqEeLRDwWOQGVgXYyx';
/** An ssh carrying one of these is a tunnel or a query, not something you type into. */
const SSH_NOT_INTERACTIVE = 'NfWOQGV';

/**
 * Pull the destination and the options needed to reach it out of an ssh argv.
 * Returns null when there is no destination or it isn't an interactive session.
 */
function parseSshArgs(argv) {
  const opts = [];
  let dest = null;
  for (let i = 0; i < argv.length; i++) {
    const a = String(argv[i]);
    if (a === '--') {
      if (dest === null && argv[i + 1]) dest = String(argv[i + 1]);
      break;
    }
    if (!a.startsWith('-') || a === '-') {
      if (dest !== null) break;   // the remote command starts here
      dest = a;                   // ssh accepts more options after the host
      continue;
    }
    for (let j = 1; j < a.length; j++) {
      const f = a[j];
      if (SSH_NOT_INTERACTIVE.includes(f)) return null;
      if (SSH_VALUE_FLAGS.includes(f)) {
        // The value is the rest of this argument, or the whole of the next one.
        const value = j + 1 < a.length ? a.slice(j + 1) : argv[++i];
        if (!SSH_DROP.includes(f) && value !== undefined) opts.push(`-${f}`, String(value));
        break;
      }
      if (!SSH_DROP.includes(f)) opts.push(`-${f}`);
    }
  }
  return dest ? { opts, dest } : null;
}

/**
 * ssh takes the first value it sees for an option, so these lead and win over the
 * profile's own. BatchMode matters most: there is no terminal to prompt on, so ssh has
 * to fail rather than wait forever for a password.
 */
const SSH_OVERRIDES = [
  '-T',
  '-o', 'BatchMode=yes',
  '-o', 'ConnectTimeout=10',
  '-o', 'ClearAllForwardings=yes',
  '-o', 'PermitLocalCommand=no',
  '-o', 'RemoteCommand=none',
  '-o', 'RequestTTY=no',
];

// ---------------------------------------------------------------- finding a typed ssh

/**
 * Lists the ssh processes belonging to one tab, for MSYS2 and WSL shells. Fed to the
 * shell on stdin, so nothing in it has to survive Windows argument quoting.
 *
 * Every tab's environment carries a TERMAN_TAB marker that children inherit. Inside tmux
 * that is no use -- panes inherit from whichever tab started the server -- so there the
 * marker finds this tab's tmux *client*, and the client leads to the pane on screen.
 */
function findSshScript(marker) {
  return `PATH="${TMUX_PATH}:$PATH"
has() { grep -qz "$2" "/proc/$1/environ" 2>/dev/null; }
tty=
# Only ask tmux when one is running: on MSYS2, finding no server takes it two seconds.
clients=
if grep -qs '(tmux' /proc/[0-9]*/stat; then
  clients=$(tmux list-clients -F '#{client_pid}:#{pane_pid}' 2>/dev/null)
fi
for pair in $clients; do
  if has "\${pair%%:*}" '^TERMAN_TAB=${marker}$'; then
    read -r a b c d e f tty rest < "/proc/\${pair#*:}/stat"
  fi
done
for p in /proc/[0-9]*; do
  read -r pid comm state ppid pgrp sid ptty tpgid rest < "$p/stat" || continue
  case "$comm" in '(ssh)'|'(ssh.exe)') ;; *) continue ;; esac
  if [ -n "$tty" ]; then
    [ "$ptty" = "$tty" ] || continue
  else
    has "$pid" '^TERMAN_TAB=${marker}$' || continue
    has "$pid" '^TMUX=' && continue
  fi
  # MSYS2 always reports -1 here; Linux says which job is in the foreground.
  [ "$tpgid" -gt 0 ] && [ "$tpgid" != "$pgrp" ] && continue
  printf '\\001%s\\001' "$pid"
  tr '\\0' '\\n' < "$p/environ" | sed -n 's/^SSH_AUTH_SOCK=//p' | tr -d '\\n'
  printf '\\001'
  cat "$p/cmdline"
done 2>/dev/null
exit 0
`;
}

/** Newest interactive ssh in findSshScript's output. */
function parseFound(out) {
  const parts = out.split('\x01').slice(1);
  let best = null;
  for (let i = 0; i + 2 < parts.length; i += 3) {
    const pid = Number(parts[i]);
    const parsed = parseSshArgs(parts[i + 2].replace(/\0$/, '').split('\0').slice(1));
    if (parsed && (!best || pid > best.pid)) best = { pid, sock: parts[i + 1], ...parsed };
  }
  return best;
}

/** Split a Windows command line: quotes group, and \" is a literal quote. */
function splitCommandLine(line) {
  const out = [];
  const re = /(?:"(?:\\"|[^"])*"|[^\s"])+/g;
  for (const [token] of String(line || '').matchAll(re)) {
    out.push(token.replace(/\\"/g, '\x00').replace(/"/g, '').replace(/\x00/g, '"'));
  }
  return out;
}

/** The ssh under a native Windows shell, given every process on the machine. */
function findInTree(procs, rootPid) {
  const under = new Set([rootPid]);
  for (let grew = true; grew;) {
    grew = false;
    for (const p of procs) {
      if (under.has(p.ParentProcessId) && !under.has(p.ProcessId)) {
        under.add(p.ProcessId);
        grew = true;
      }
    }
  }
  for (const p of procs) {
    if (!under.has(p.ProcessId) || exeName(p.Name) !== 'ssh') continue;
    const parsed = parseSshArgs(splitCommandLine(p.CommandLine).slice(1));
    if (parsed) return { exe: p.ExecutablePath || 'ssh.exe', ...parsed };
  }
  return null;
}

// ---------------------------------------------------------------- targets

/** The wsl.exe flags that pick a distro and user, without any command that follows. */
function wslSelector(args) {
  const end = args.findIndex((a) => ['--', '-e', '--exec'].includes(a));
  return end < 0 ? args : args.slice(0, end);
}

/**
 * Where this tab's keystrokes end up. Returns { exe, argv(script), env, cwd, label } for
 * somewhere an image has to be copied to, or null when the tab is local to Windows and
 * the program in it can read the clipboard for itself.
 */
async function resolveTarget(s) {
  const name = exeName(s.exe);
  const base = { env: s.env, cwd: s.cwd };
  const viaSsh = (exe, prefix, { opts, dest }, extra) => ({
    ...base,
    ...extra,
    exe,
    argv: (script) => [...prefix, ...SSH_OVERRIDES, ...opts, dest, `sh -c '${script}'`],
    label: dest,
  });

  if (name === 'ssh') {
    const parsed = parseSshArgs(s.args);
    return parsed && viaSsh(s.exe, [], parsed);
  }

  if (name === 'wsl') {
    // --exec, not `--`: the latter runs through the user's shell, which would expand
    // the script's variables before sh ever saw them.
    const enter = [...wslSelector(s.args), '--exec'];
    const res = await run(s.exe, [...enter, 'sh', '-s'], { ...base, input: findSshScript(s.marker) });
    const found = parseFound(res.out);
    if (found) {
      const sock = found.sock ? ['env', `SSH_AUTH_SOCK=${found.sock}`] : [];
      return viaSsh(s.exe, [...enter, ...sock, 'ssh'], found);
    }
    return { ...base, exe: s.exe, argv: (script) => [...enter, 'sh', '-c', script], label: 'WSL' };
  }

  if (POSIX_SHELLS.includes(name)) {
    const res = await run(s.exe, ['-s'], { ...base, input: findSshScript(s.marker) });
    const found = parseFound(res.out);
    const ssh = found && findBin('ssh', path.dirname(s.exe));
    if (!ssh) return null;
    const env = found.sock ? { ...s.env, SSH_AUTH_SOCK: found.sock } : s.env;
    return viaSsh(ssh, [], found, { env });
  }

  if (process.platform === 'win32') {
    const res = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,ExecutablePath,CommandLine | ConvertTo-Json -Compress',
    ], base);
    let procs = [];
    try { procs = JSON.parse(res.out); } catch { /* treated as nothing found */ }
    const found = findInTree(procs, s.pid);
    if (found) return viaSsh(found.exe, [], found);
  }
  return null;
}

// ---------------------------------------------------------------- upload

/**
 * Writes stdin to a file in our own cache folder and reports the absolute path. Images
 * older than a week are cleared on the way, or every screenshot would stay forever.
 *
 * No quotes or backslashes: this gets nested inside sh -c '...', inside ssh, inside
 * Windows argument quoting. The marker is there because a login profile may print.
 */
function uploadScript(file) {
  return 'umask 077; cd && mkdir -p .cache/terman/images && cd .cache/terman/images'
    + ' && { find . -type f -mtime +7 -exec rm -f {} + ;'
    + ` cat > ${file}; } && echo TERMAN_IMAGE=$PWD/${file}`;
}

function imageName() {
  const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
  return `terman-${stamp}-${Math.random().toString(36).slice(2, 6)}.png`;
}

/**
 * Put `png` wherever the tab is connected. Returns the path to paste, or
 * { native: true } when the program in the tab should read the clipboard itself.
 */
async function send(session, png) {
  const target = await resolveTarget(session);
  if (!target) return { native: true };

  const res = await run(target.exe, target.argv(uploadScript(imageName())), {
    env: target.env, cwd: target.cwd, input: png, timeout: 60000,
  });
  const m = /^TERMAN_IMAGE=(\/.*\.png)\r?$/m.exec(res.out);
  if (res.ok && m) return { path: m[1], label: target.label };

  const why = res.err.split(/\r?\n/).filter(Boolean).pop()?.replace(/[.\s]+$/, '') || 'no path came back';
  const hint = /permission denied/i.test(why)
    ? ' Image paste needs key login: unlock your key with the SSH badge.' : '';
  return { error: `Could not send the image to ${target.label}: ${why}.${hint}` };
}

module.exports = {
  send, resolveTarget, parseSshArgs, parseFound, findSshScript, findInTree, splitCommandLine, uploadScript,
};
