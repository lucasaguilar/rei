/**
 * Syntax-check verify commands for the languages that have no project-wide checker configured
 * (Python without mypy/pyright, PHP, plain JavaScript).
 *
 * Two constraints shape them:
 *   - The model runs this exact text with run_command, which has no shell: no `$(…)`, no xargs
 *     (kept off the allow-list because it runs arbitrary sub-commands). A heredoc fed to the
 *     language's own interpreter works there AND in the real shell of the final verify.
 *   - They check the files git reports as changed or new, because a syntax check is only evidence
 *     about the code the agent touched. The first N files `find` lists are, in a large repo,
 *     untouched files that always pass; the whole tree includes fixtures that are invalid on
 *     purpose and would keep verify red forever. Outside git they fall back to the first N files.
 *
 * Python must stay 3.6-compatible: the SWE-bench images, and older servers, still carry it.
 */

const PYTHON = `python3 - <<'PY'
import os, subprocess, sys
SKIP = {'.rei', '.git', '.venv', 'venv', 'build', 'dist', '__pycache__', 'node_modules', '.tox', '.nox', '.eggs', 'site-packages'}
def git(*a):
    return subprocess.run(('git',) + a, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, universal_newlines=True, check=True).stdout.split('\\0')
listed = os.environ.get('REI_CHANGED_FILES')
try:
    files = listed.split('\\n') if listed is not None else git('diff', '--name-only', '--relative', '-z', 'HEAD') + git('ls-files', '--others', '--exclude-standard', '-z')
except Exception:
    files = []
    for r, d, ns in os.walk('.'):
        d[:] = sorted(x for x in d if x not in SKIP and not os.path.isfile(os.path.join(r, x, 'pyvenv.cfg')))
        files += [os.path.join(r, n) for n in sorted(ns) if n.endswith('.py')]
        if len(files) >= 20:
            break
    files = files[:20]
files = sorted(f for f in set(files) if f.endswith('.py') and os.path.isfile(f) and not f.startswith('.rei'))
bad = 0
for f in files:
    try:
        compile(open(f, 'rb').read(), f, 'exec', dont_inherit=True)
    except (SyntaxError, ValueError) as e:
        bad += 1
        print('%s:%s: %s: %s' % (f, getattr(e, 'lineno', '?'), type(e).__name__, getattr(e, 'msg', e)))
print('%d of %d changed .py file(s) do not parse' % (bad, len(files)) if bad else 'ok: %d changed .py file(s) parse' % len(files))
sys.exit(1 if bad else 0)
PY`;

const PHP = `php <<'PHP'
<?php
$listed = getenv('REI_CHANGED_FILES');
if ($listed !== false) { $r1 = $r2 = 0; $a = explode("\\n", $listed); $b = []; } else {
  exec('git diff --name-only --relative HEAD 2>/dev/null', $a, $r1);
  exec('git ls-files --others --exclude-standard 2>/dev/null', $b, $r2);
}
if ($r1 === 0 && $r2 === 0) { $files = array_merge($a, $b); } else {
  $files = []; $skip = ['.rei', '.git', 'vendor', 'node_modules', 'build', 'dist'];
  $dirs = new RecursiveCallbackFilterIterator(new RecursiveDirectoryIterator('.', FilesystemIterator::SKIP_DOTS),
    function ($c) use ($skip) { return !($c->isDir() && in_array($c->getFilename(), $skip, true)); });
  foreach (new RecursiveIteratorIterator($dirs) as $p) {
    if (substr($p, -4) === '.php') $files[] = (string) $p;
    if (count($files) >= 20) break;
  }
}
$bad = 0; $n = 0;
foreach (array_unique($files) as $f) {
  if (substr($f, -4) !== '.php' || !is_file($f) || strpos($f, '.rei') === 0) continue;
  $n++;
  exec('php -l ' . escapeshellarg($f) . ' 2>&1', $out, $rc);
  if ($rc !== 0) { $bad++; echo implode("\\n", $out), "\\n"; }
  $out = [];
}
echo $bad ? "$bad of $n changed .php file(s) do not parse\\n" : "ok: $n changed .php file(s) parse\\n";
exit($bad ? 1 : 0);
PHP`;

const JAVASCRIPT = `node - <<'JS'
const { spawnSync } = require('child_process'), fs = require('fs'), path = require('path');
const git = (...a) => { const r = spawnSync('git', a, { encoding: 'utf8' }); if (r.status !== 0) throw new Error(); return r.stdout.split('\\0'); };
const skip = (f) => /(^|\\/)(node_modules|\\.rei|dist)\\//.test(f);
const generated = (d) => skip(d) || /(^|\\/)(\\.git|build|out|coverage|\\.next)\\/$/.test(d);
let files;
const listed = process.env.REI_CHANGED_FILES;
try { files = listed !== undefined ? listed.split('\\n') : [...git('diff', '--name-only', '--relative', '-z', 'HEAD'), ...git('ls-files', '--others', '--exclude-standard', '-z')]; }
catch { files = []; (function walk(d) { for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) { const p = path.join(d, e.name); if (files.length >= 50) return; if (e.isDirectory()) { if (!generated(p + '/')) walk(p); } else if (/\\.(c|m)?js$/.test(p)) files.push(p); } })('.'); }
files = [...new Set(files)].filter((f) => /\\.(c|m)?js$/.test(f) && !skip(f) && fs.existsSync(f));
let bad = 0;
for (const f of files) { const r = spawnSync(process.execPath, ['--check', f], { encoding: 'utf8' }); if (r.status !== 0) { bad++; process.stdout.write(r.stderr); } }
console.log(bad ? bad + ' of ' + files.length + ' changed .js file(s) do not parse' : 'ok: ' + files.length + ' changed .js file(s) parse');
process.exit(bad ? 1 : 0);
JS`;

export const PYTHON_CHANGED_FILES_CHECK = PYTHON;
export const PHP_CHANGED_FILES_CHECK = PHP;
export const JAVASCRIPT_CHANGED_FILES_CHECK = JAVASCRIPT;
