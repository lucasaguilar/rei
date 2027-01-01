import { describe, it, expect } from "vitest";
import { describeDestructive, describeGitMutant } from "./command-gates.js";

const risk = (cmd: string) =>
  [describeDestructive(cmd), describeGitMutant(cmd)].filter(Boolean).join(" + ") || null;

describe("gates judge each step, not the whole string", () => {
  // Text that merely MENTIONS a command. Each of these used to prompt.
  for (const cmd of [
    'echo "now git merge x"',
    "echo now git merge x; git status",
    "echo '=== rm old files ===' && ls",
    "echo 'then git push' 2>/dev/null | cat",
    "grep -rn 'then git push' src | head -5",
    "git log --grep 'before git rebase' -5",
  ]) {
    it(`does not confirm: ${cmd}`, () => expect(risk(cmd)).toBeNull());
  }

  it("reads a commit message as text, but still confirms the commit", () => {
    expect(risk("git commit -m 'stop using rm here; git push later'")).toBe("create a commit");
  });

  // Global options sit between `git` and the subcommand, so these ran without any confirm.
  for (const [cmd, why] of [
    ["git -C ../other push", /push/],
    ["git -C '../my repo' push origin main", /push/],
    ["git --no-pager -C ../other commit -m x", /commit/],
    ["git -c user.name=x commit -m y", /commit/],
    ["git --git-dir=../o/.git merge x", /merge/],
    ["git -C ../other reset --hard", /discard ALL/],
    ["git -C ../other push --force", /force push/],
    ["git -C $(pwd) push", /push/],
  ] as Array<[string, RegExp]>) {
    it(`confirms: ${cmd}`, () => expect(risk(cmd)).toMatch(why));
  }

  // The dangerous direction: text that DOES get executed must never be waved through as text.
  for (const [cmd, why] of [
    ['echo "git merge x" && git merge x', /merge/],
    ["echo hi\ngit push", /push/],
    ["echo hi & rm a.txt", /delete/],
    ['bash -c "cd x && rm a.txt"', /delete/],
    ['echo "x; rm a.txt" | sh', /delete/],
    ['echo "x; rm a.txt" | cat | bash', /delete/],
    ['echo "x; rm a.txt" >> run.sh; sh run.sh', /delete/],
    ['echo "$(cd x; rm a.txt)"', /delete/],
    ['echo "`cd x; rm a.txt`"', /delete/],
    ["echo it\\'s; rm a.txt; echo it\\'s", /delete/],
    ["echo a # it's\nrm a.txt # it's", /delete/],
    ["echo $'it\\'s'; rm a.txt; echo 'x'", /delete/],
    ["cat <<EOF\nit's\nEOF\nrm a.txt", /delete/],
    ["echo 'unclosed; rm a.txt", /delete/],
    ["echo hi > src/a.ts", /overwrite/],
    ["echo hi &> 'src/a.ts'", /overwrite/],
    ["npm test 2>&1 | tail -5; git push", /push/],
  ] as Array<[string, RegExp]>) {
    it(`still confirms: ${JSON.stringify(cmd)}`, () => expect(risk(cmd)).toMatch(why));
  }

  // Glued to `(` or a backtick, a command still runs: these went through without a confirm.
  for (const [cmd, why] of [
    ["(rm a.txt)", /delete/],
    ["(git push)", /push/],
    ["(git -C ../other push)", /push/],
    ["(git commit -m x)", /commit/],
    ["cd x && (git merge y)", /merge/],
    ["((rm a.txt))", /delete/],
    ["echo $(rm a.txt)", /delete/],
    ['echo "$(git push)"', /push/],
    ["echo `rm a.txt`", /delete/],
    ["(find . -name '*.log' -delete)", /delete/],
    ["(npm publish)", /publish/],
    ["(docker rm -f web)", /docker/],
    ["(kubectl delete pod x)", /kubectl/],
    ['(psql -c "DROP TABLE users")', /SQL/],
  ] as Array<[string, RegExp]>) {
    it(`confirms: ${cmd}`, () => expect(risk(cmd)).toMatch(why));
  }

  for (const cmd of ["(git status)", "(cd x && ls)", "echo $(git merge-base a b)", "(docker ps)", "echo '(rm x)'"]) {
    it(`does not confirm: ${cmd}`, () => expect(risk(cmd)).toBeNull());
  }

  it("names docker, not files, for a parenthesized docker rm", () => {
    expect(risk("(docker rm -f web)")).not.toMatch(/file/);
  });
});
