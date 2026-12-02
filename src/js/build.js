import { spawnSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');

function run(cmd, args, env = process.env) {
  const r = spawnSync(cmd, args, { cwd: ROOT, env, stdio: 'inherit' });
  if (r.error || r.status !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} failed: ${r.error?.message ?? `exit ${r.status}`}`);
  }
}

run('dotnet', ['build', resolve(ROOT, 'src/csharp/LambdaRay.Observe/LambdaRay.Observe.csproj'), '-c', 'Release', '--nologo', '-v', 'q'], {
  ...process.env,
  NUGET_PACKAGES: resolve(ROOT, 'src/.cache/nuget'),
});
run('cargo', ['build', '--release', '--manifest-path', resolve(ROOT, 'src/rust/Cargo.toml'), '--quiet']);
