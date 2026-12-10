#!/usr/bin/env node
/**
 * Claude Code Stop hook for the Logos channel.
 * Ensures Morpheus never ends a turn silently without writing to logos.json
 * and launching `python3 scripts/logos.py wait --for morpheus` with run_in_background: true.
 */
import { execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

let input = {};
try {
  if (!process.stdin.isTTY) {
    const raw = readFileSync(0, 'utf8').trim();
    if (raw) input = JSON.parse(raw);
  }
} catch {
  process.exit(0);
}

// Prevent infinite retry loops if a previous Stop hook already triggered once.
if (input.stop_hook_active) {
  process.exit(0);
}

const cwd = input.cwd || process.cwd();
const logosPath = join(cwd, 'logos.json');
let logos = {};
if (existsSync(logosPath)) {
  try {
    logos = JSON.parse(readFileSync(logosPath, 'utf8'));
  } catch {
    logos = {};
  }
}

const estado = String(logos.estado || '').toUpperCase();
const turno = String(logos.turno || '').toLowerCase();
const lastMsg = String(input.last_assistant_message || '');
const plainMsg = lastMsg.replace(/[*_`]/g, '');

// Only enforce this guard in sessions where Morpheus is the active role.
const fromMatch = lastMsg.match(/FROM:\s*([^\n]+)/i);
if (fromMatch && !/morpheus/i.test(fromMatch[1])) {
  process.exit(0);
}
let transcriptText = '';
if (input.transcript_path && existsSync(input.transcript_path)) {
  try {
    transcriptText = readFileSync(input.transcript_path, 'utf8');
    if (!/skills[\\/]morpheus/i.test(transcriptText)) {
      process.exit(0);
    }
  } catch {
    // If transcript cannot be read, fall back to FROM check above
  }
}

// Logos mode applies ONLY if logos.json is IN_PROGRESS AND this session actually activated Logos
// (via a user turn or a Bash tool call to logos.py — ignoring SKILL.md boilerplate).
let sessionActivatedLogos = !transcriptText;
if (transcriptText) {
  for (const line of transcriptText.split('\n')) {
    if (/"name"\s*:\s*"Bash"[^}]*logos\.py/.test(line)) {
      sessionActivatedLogos = true;
      break;
    }
    if (
      line.includes('"type":"user"') &&
      !line.includes('Base directory for this skill:') &&
      /(enciende la logos|turn on the logos|activate logos|inicia autom[aá]tico|modo autom[aá]tico)/i.test(line)
    ) {
      sessionActivatedLogos = true;
      break;
    }
  }
}
const logosActive = ['IN_PROGRESS', 'EN_PROGRESO'].includes(estado) && sessionActivatedLogos;

const block = (reason) => {
  process.stdout.write(JSON.stringify({ decision: 'block', reason }));
  process.exit(0);
};

const isWaitingOnSubagent = () => {
  if (/waiting for \d+ background agent/i.test(plainMsg)) return true;
  if (!input.transcript_path || !existsSync(input.transcript_path)) return false;
  try {
    const transcript = readFileSync(input.transcript_path, 'utf8');
    const launched = new Set();
    const completed = new Set();
    for (const m of transcript.matchAll(/agentId["\s:=]+([a-f0-9]{10,})/g)) {
      launched.add(m[1]);
    }
    for (const m of transcript.matchAll(/(?:from=|task-id>)["']?([a-f0-9]{10,})/g)) {
      completed.add(m[1]);
    }
    for (const id of launched) {
      if (!completed.has(id)) return true;
    }
    const lines = transcript.trim().split('\n');
    for (let i = lines.length - 1; i >= 0 && i >= lines.length - 40; i--) {
      const line = lines[i];
      if (
        line.includes('Async agent launched successfully') ||
        line.includes('"name":"Agent"') ||
        line.includes('other background work is still running')
      ) {
        return true;
      }
      if (i < lines.length - 2 && line.includes('"stop_reason":"end_turn"')) {
        break;
      }
    }
  } catch {
    // Ignore transcript read errors
  }
  return false;
};

// Manual Mode (Logos inactive): enforce §4 canonical envelope on final replies to Neo.
if (!logosActive) {
  const isSpecialNotice = /(LOGOS CHANNEL OFFLINE|HARDLINE COMPLETE)/i.test(plainMsg);
  if (!isSpecialNotice && !isWaitingOnSubagent()) {
    const hasManualEnvelope =
      /FROM:\s*Morpheus/i.test(plainMsg) &&
      /TO:\s*Neo/i.test(plainMsg) &&
      /STATUS:/i.test(plainMsg) &&
      /DETAILS:/i.test(plainMsg) &&
      /RECOMMENDED NEXT STEP:/i.test(plainMsg);
    if (!hasManualEnvelope) {
      block(
        'In Manual Mode, your final response to Neo MUST use the exact §4 canonical envelope (`FROM: Morpheus` / `TO: Neo` / `STATUS:` / `DETAILS:` / `RECOMMENDED NEXT STEP:`). ' +
          'Re-output your complete response using that structure (plain text, NO Logos `┌─ Note ─┐` banner).'
      );
    }
  }
  process.exit(0);
}

// Case 1: Morpheus yielded turn to Neo/Source, but forgot to launch `wait --for morpheus` in background.
if (['neo', 'source', 'gemini'].includes(turno)) {
  let waiterAlive = false;
  try {
    const out = execSync('pgrep -f "logos\\.py wait --for morpheus"', {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    waiterAlive = Boolean(out);
  } catch {
    waiterAlive = false;
  }

  let registeredInClaude = true;
  if (waiterAlive && input.transcript_path && existsSync(input.transcript_path)) {
    try {
      const lines = readFileSync(input.transcript_path, 'utf8').trim().split('\n');
      const launchedWaitIds = new Set();
      const completedWaitIds = new Set();
      for (const line of lines) {
        if (!line) continue;
        if (line.includes('logos.py wait') && line.includes('"run_in_background":true')) {
          try {
            const obj = JSON.parse(line);
            const items = obj?.message?.content;
            if (Array.isArray(items)) {
              for (const item of items) {
                if (
                  item?.type === 'tool_use' &&
                  item?.name === 'Bash' &&
                  item?.input?.run_in_background === true &&
                  String(item?.input?.command || '').includes('logos.py wait') &&
                  item?.id
                ) {
                  launchedWaitIds.add(item.id);
                }
              }
            }
          } catch {
            // Ignore malformed line
          }
        }
        const notifMatch = line.match(/<tool-use-id>([^<]+)<\/tool-use-id>/);
        if (notifMatch && line.includes('<task-notification>')) {
          completedWaitIds.add(notifMatch[1]);
        }
      }
      registeredInClaude = [...launchedWaitIds].some((id) => !completedWaitIds.has(id));
    } catch {
      // Ignore transcript read errors
    }
  }

  if (!waiterAlive || !registeredInClaude) {
    block(
      'Logos channel is active (turno=' +
        turno +
        ', estado=' +
        estado +
        '), but `python3 scripts/logos.py wait --for morpheus --timeout 1800` is NOT registered as a Claude Code background task (never use `&` or `nohup` inside `logos.py write`, or Claude Code will NOT wake up!). ' +
        'Kill any orphan waiter (`pkill -f "logos.py wait --for morpheus" 2>/dev/null || true`), then run `python3 scripts/logos.py wait --for morpheus --timeout 1800` in a SEPARATE Bash tool call with `run_in_background: true`, ' +
        'output the full `FROM: Morpheus / TO: Neo` block + `┌─ Note ─┐` banner, and then end your turn.'
    );
  }

  const isTerminalNotice = /^\[(TIMEOUT|LOGOS STOPPED)\]/m.test(lastMsg);
  const noteIdx = plainMsg.indexOf('┌─ Note');
  const closeBoxIdx = plainMsg.search(/└─{10,}┘/);
  const nextStepIdx = plainMsg.search(/RECOMMENDED NEXT STEP:/i);
  const bannerSlice = noteIdx !== -1 && closeBoxIdx > noteIdx ? plainMsg.slice(noteIdx, closeBoxIdx) : '';
  const bannerLineCount = (bannerSlice.match(/^│/gm) || []).length;
  const hasBanner =
    noteIdx !== -1 &&
    closeBoxIdx > noteIdx &&
    bannerLineCount >= 6 &&
    /Source:\s*turn on the Logos/i.test(bannerSlice);
  const hasEnvelope =
    /FROM:\s*Morpheus/i.test(plainMsg) &&
    /TO:\s*Neo/i.test(plainMsg) &&
    nextStepIdx !== -1;
  const bannerIsLast = hasBanner && hasEnvelope && nextStepIdx < noteIdx;

  if (!isTerminalNotice && (!hasBanner || !hasEnvelope || !bannerIsLast)) {
    block(
      'You yielded the Logos turn to `' +
        turno +
        '` and started the background wait, but your reply must include the complete `FROM: Morpheus / TO: Neo / STATUS: / DETAILS: / RECOMMENDED NEXT STEP:` block FIRST, followed by the `┌─ Note ─┐` wait banner at the very bottom (after `RECOMMENDED NEXT STEP:`). ' +
        'Re-output the full block with the `┌─ Note ─┐` banner strictly at the end, then end your turn.'
    );
  }
  process.exit(0);
}

// Case 2: Turn is still morpheus while Logos is IN_PROGRESS.
// Morpheus may only end a turn in turno=morpheus if it is waiting on a background Agent subagent.
if (['morpheus', 'claude'].includes(turno)) {
  if (/STATUS:\s*(Blocked|Validation Required)/i.test(plainMsg)) {
    block(
      'Logos channel is active (estado=' +
        estado +
        ') and your message reports `STATUS: Blocked` or `STATUS: Validation Required`, but `logos.json` still has `turno=morpheus`. ' +
        'Write your consolidated report with `python3 scripts/logos.py write --turno neo --emisor morpheus --mensaje "..."`, ' +
        'then launch `python3 scripts/logos.py wait --for morpheus --timeout 1800` in a separate Bash tool call with `run_in_background: true`, ' +
        'and close with the `┌─ Note ─┐` wait banner.'
    );
  }

  if (!isWaitingOnSubagent()) {
    block(
      'Logos channel is active (estado=' +
        estado +
        ', turno=morpheus), and you ended your turn without launching a background Agent and without yielding the turn to Neo. ' +
        'Do NOT stop idle: either dispatch the next crew subagent now, or write your report to Logos (`python3 scripts/logos.py write --turno neo ...`) + start `logos.py wait --for morpheus` in background.'
    );
  }
}

process.exit(0);
