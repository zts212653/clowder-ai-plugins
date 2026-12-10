import { spawn } from 'node:child_process';
import { codexServedModelPrefix, forwardNativeDiagnostics, prepareNativeDiagnostics } from '../native-served-model.mjs';
import { once } from 'node:events';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline';
import { applyLaunchRecipe } from './launch-recipe.mjs';

const { command, args, workspace, startup } = JSON.parse(await readFile(process.env.AGENT_ADAPTER_INPUT_FILE, 'utf8'));
const env = { ...process.env, ...startup.env };
delete env.AGENT_ADAPTER_INPUT_FILE;
for (const [name, slot] of Object.entries(startup.credentialNames)) {
  env[name] = env[slot];
  delete env[slot];
}
const credential = startup.recipe?.kind === 'control' && env.CODEX_API_KEY;
if (credential) delete env.CODEX_API_KEY;
const observe = prepareNativeDiagnostics(env);
const child = spawn(command, [...args, ...applyLaunchRecipe(startup.args, startup.recipe, env)], {
  cwd: workspace, env, windowsHide: true,
});
const closed = once(child, 'close');
child.stdin.on('error', () => {});
const input = credential ? createInterface({ input: process.stdin, crlfDelay: Infinity }) : undefined;
if (input) {
  void (async () => {
    for await (const line of input) {
      const request = JSON.parse(line);
      if (request.method === 'clowder/account/activate') {
        request.method = 'account/login/start';
        request.params = { type: 'apiKey', apiKey: credential };
      }
      if (!child.stdin.write(JSON.stringify(request) + '\n')) await once(child.stdin, 'drain');
    }
    child.stdin.end();
  })().catch(() => child.stdin.destroy());
} else process.stdin.pipe(child.stdin);
// Both producers write complete lines so the scoped observation cannot split a provider frame.
async function writeLine(line) {
  if (!process.stdout.write(line + '\n')) await once(process.stdout, 'drain');
}
const output = (async () => {
  for await (const line of createInterface({ input: child.stdout, crlfDelay: Infinity })) {
    if (!line.startsWith(codexServedModelPrefix)) await writeLine(line);
  }
})();
const diagnostics = forwardNativeDiagnostics(child.stderr, 'app_server', observe, facts =>
  writeLine(codexServedModelPrefix + JSON.stringify(facts)));
void output.catch(() => undefined);
void diagnostics.catch(() => undefined);
const [code] = await closed;
await Promise.all([diagnostics, output]);
input?.close();
process.stdin.pause();
process.exitCode = code ?? 1;
