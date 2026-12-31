#!/usr/bin/env node
import {
  defaultProfileDir, ensureConfig, loadConfig, loadState, saveState,
  ensureGuestState, beginClaim, confirmClaim, unbind, summarizeState, KNOCK_INTERVAL_MS,
} from './core.mjs';

function usage() {
  console.error('Usage: node guest/control.mjs <init|status|claim-begin|confirm-claim|enable|disable|master-on|master-off|heartbeat-now|unbind> [guestId=xiaozhou] [--dir <profileDir>]');
}

const argv = process.argv.slice(2);
let dir = process.env.DSH_GUEST_DIR || defaultProfileDir();
const dirIdx = argv.indexOf('--dir');
if (dirIdx >= 0) {
  dir = argv[dirIdx + 1];
  argv.splice(dirIdx, 2);
}
const command = argv[0];
const guestId = argv[1] || 'xiaozhou';
if (!command) { usage(); process.exit(2); }

function out(value) {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n');
}

if (command === 'init') {
  const config = ensureConfig(dir);
  saveState(dir, loadState(dir));
  out({ ok: true, configFile: 'dsh-guest-bots.config.json', stateFile: 'dsh-guest-bots.state.json', guests: Object.keys(config.guests) });
  process.exit(0);
}

const config = loadConfig(dir);
if (!config) { console.error('config_missing: run init first'); process.exit(2); }
const state = loadState(dir);
const gs = ensureGuestState(state, config, guestId);

switch (command) {
  case 'status':
    out(summarizeState(config, state));
    break;
  case 'claim-begin': {
    const claim = beginClaim(state, config, guestId);
    saveState(dir, state);
    out({ ok: true, guestId, code: claim.code, expiresAt: new Date(claim.expiresAt).toISOString(), how: '@bot /claim <code>' });
    break;
  }
  case 'confirm-claim': {
    const binding = confirmClaim(state, config, guestId);
    saveState(dir, state);
    out({ ok: true, guestId, binding });
    break;
  }
  case 'unbind': {
    unbind(state, config, guestId);
    saveState(dir, state);
    out({ ok: true, guestId, binding: null });
    break;
  }
  case 'enable':
  case 'disable': {
    if (!gs.binding) throw new Error('guest_not_bound');
    gs.enabled = command === 'enable';
    saveState(dir, state);
    out({ ok: true, guestId, enabled: gs.enabled });
    break;
  }
  case 'master-on':
  case 'master-off': {
    state.masterEnabled = command === 'master-on';
    saveState(dir, state);
    out({ ok: true, masterEnabled: state.masterEnabled });
    break;
  }
  case 'heartbeat-now': {
    if (!gs.binding) throw new Error('guest_not_bound');
    const now = Date.now();
    if (!gs.heartbeat || typeof gs.heartbeat !== 'object') {
      gs.heartbeat = {
        enabled: true, nextDueAt: now, lastBeatAt: null,
        lastDecisionAt: null, lastResult: null, lastKnockAt: null, beats: 0,
        intervalMs: KNOCK_INTERVAL_MS,
      };
    } else {
      gs.heartbeat.enabled = true;
      gs.heartbeat.nextDueAt = now;
      gs.heartbeat.intervalMs = KNOCK_INTERVAL_MS;
    }
    saveState(dir, state);
    out({ ok: true, guestId, heartbeat: gs.heartbeat, note: 'live bridge picks this up on its next heartbeat check (within 15s)' });
    break;
  }
  default:
    usage();
    process.exit(2);
}
