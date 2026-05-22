import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { rejectProvisionalPath } from './state.mjs';
import { progressConfigForState, progressEnvForState } from './progress.mjs';

function shQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`;
}

function shDoubleQuote(value) {
  return String(value)
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('$', '\\$')
    .replaceAll('`', '\\`');
}

function defaultBotName(stateDir, session) {
  const base = basename(stateDir);
  return base.startsWith('discord-') ? base.slice('discord-'.length) : (session || 'thiscodex');
}

export function planBotFiles(state) {
  const repo = rejectProvisionalPath(state.confirmed_repo_root);
  const bot = rejectProvisionalPath(state.confirmed_bot_wd);
  const stateDir = rejectProvisionalPath(state.confirmed_state_dir);
  return {
    run: join(bot, 'run.sh'),
    infra: join(bot, 'infra-launch.sh'),
    repo,
    bot,
    stateDir,
  };
}

export function runScript(state) {
  const plan = planBotFiles(state);
  const env = progressEnvForState(state);
  const session = state.session || 'thiscodex';
  return `#!/usr/bin/env bash
set -euo pipefail
export BOT_WD="${shDoubleQuote(plan.bot)}"
export DISCORD_STATE_DIR="${shDoubleQuote(plan.stateDir)}"
export SESSION="${shDoubleQuote(session)}"
export THISCODEX_PROGRESS_CADENCE="${env.THISCODEX_PROGRESS_CADENCE}"
export THISCODEX_HEARTBEAT_SEC="${env.THISCODEX_HEARTBEAT_SEC}"
export LAUNCH_CMD="${shDoubleQuote(plan.infra)}"
if [ -f "$DISCORD_STATE_DIR/.thiscodex-yolo" ]; then
  export CODEX_RESUME_FLAGS="\${CODEX_RESUME_FLAGS:---sandbox danger-full-access --ask-for-approval never}"
fi
cd "${shDoubleQuote(plan.repo)}"
exec "${shDoubleQuote(plan.repo)}/scripts/launch.sh"
`;
}

export function infraScript(state) {
  const plan = planBotFiles(state);
  const env = progressEnvForState(state);
  const session = state.session || 'thiscodex';
  const botName = defaultBotName(plan.stateDir, session);
  return `#!/usr/bin/env bash
set -euo pipefail

export BOT_WD="${shDoubleQuote(plan.bot)}"
export DISCORD_STATE_DIR="${shDoubleQuote(plan.stateDir)}"
export BOT_NAME="${shDoubleQuote(botName)}"
export CODEX_WS="\${CODEX_WS:-ws://127.0.0.1:4222}"
export THISCODEX_HEARTBEAT_SEC="\${THISCODEX_HEARTBEAT_SEC:-${env.THISCODEX_HEARTBEAT_SEC}}"

REPO_ROOT="${shDoubleQuote(plan.repo)}"
PYTHON="\${PYTHON:-${shDoubleQuote(join(plan.bot, '.venv/bin/python'))}}"
READY_LOG="\${READY_LOG:-/tmp/\${SESSION:-thiscodex}-bridge.log}"

if [ ! -x "$PYTHON" ]; then
  PYTHON="$(command -v python3)"
fi

cd "${shDoubleQuote(plan.bot)}"
mkdir -p "$(dirname "$READY_LOG")"
: > "$READY_LOG"

APP_PID=""
cleanup() {
  if [ -n "$APP_PID" ] && kill -0 "$APP_PID" 2>/dev/null; then
    kill "$APP_PID" 2>/dev/null || true
    wait "$APP_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT INT TERM

codex app-server --listen "$CODEX_WS" >>"$READY_LOG" 2>&1 &
APP_PID="$!"
echo "[thiscodex] app-server pid=$APP_PID ws=$CODEX_WS" | tee -a "$READY_LOG"
READY_URL="$(printf '%s' "$CODEX_WS" | sed 's#^ws://#http://#')/readyz"

ready=0
for _ in $(seq 1 30); do
  if curl -fsS "$READY_URL" >/dev/null 2>&1; then
    echo "[thiscodex] app-server ready" | tee -a "$READY_LOG"
    ready=1
    break
  fi
  if ! kill -0 "$APP_PID" 2>/dev/null; then
    echo "[thiscodex][FATAL] app-server exited before ready" | tee -a "$READY_LOG"
    wait "$APP_PID"
    exit 1
  fi
  sleep 1
done

if [ "$ready" -ne 1 ]; then
  echo "[thiscodex][FATAL] app-server readiness timeout" | tee -a "$READY_LOG"
  exit 1
fi

exec "$PYTHON" "$REPO_ROOT/examples/bot.py" 2>&1 | tee -a "$READY_LOG"
`;
}

export function aliasBlock(state) {
  const repo = rejectProvisionalPath(state.confirmed_repo_root);
  const bot = rejectProvisionalPath(state.confirmed_bot_wd);
  const stateDir = state.confirmed_state_dir ? rejectProvisionalPath(state.confirmed_state_dir) : '';
  const session = state.session || 'thiscodex';
  const yoloFile = stateDir ? `${stateDir}/.thiscodex-yolo` : `${bot}/.thiscodex-yolo`;
  const run = `${bot}/run.sh`;
  return [
    '# Source this block from your shell, or paste it into your own rc file if you want it permanent.',
    `alias thiscodex-start=${shQuote(run)}`,
    `alias thiscodex-attach="tmux attach -t ${session}"`,
    `alias thiscodex-tui="cd ${shQuote(repo)} && BOT_WD=${shQuote(bot)} tmux select-window -t ${session}:codex"`,
    `alias thiscodex-doctor="cd ${shQuote(repo)} && node bin/thiscodex.mjs doctor"`,
    `alias thiscodex-discord=${shQuote(run)}`,
    `alias thiscodex-yolo-on="mkdir -p ${shQuote(stateDir || bot)} && touch ${shQuote(yoloFile)}"`,
    `alias thiscodex-yolo-off="rm -f ${shQuote(yoloFile)}"`,
  ].join('\n') + '\n';
}

export function materializeBotFiles(state) {
  const plan = planBotFiles(state);
  mkdirSync(plan.bot, { recursive: true });
  mkdirSync(plan.stateDir, { recursive: true });
  writeFileSync(join(plan.stateDir, 'progress-reporting.json'), JSON.stringify(progressConfigForState(state), null, 2) + '\n');
  writeFileSync(plan.run, runScript(state));
  writeFileSync(plan.infra, infraScript(state));
  chmodSync(plan.run, 0o755);
  chmodSync(plan.infra, 0o755);
  return plan;
}
