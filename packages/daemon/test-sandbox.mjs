/**
 * Verifies the Seatbelt profile directly, without the relay or the model.
 *
 * Tests the kernel boundary itself: what a shell can and cannot do when
 * wrapped in the generated profile. This is the Phase 3 claim, isolated.
 */
import { execFileSync } from 'node:child_process'
import { writeFileSync, mkdtempSync, existsSync, rmSync, mkdirSync } from 'node:fs'
import { tmpdir, homedir } from 'node:os'
import { join } from 'node:path'
import { buildProfile, sandboxAvailable } from './src/sandbox.ts'

let pass = 0, fail = 0
const check = (name, cond, extra = '') => {
  if (cond) { console.log(`  PASS  ${name}`); pass++ }
  else { console.log(`  FAIL  ${name} ${extra}`); fail++ }
}

const sb = sandboxAvailable()
if (!sb.available) {
  console.log(`SKIP — ${sb.reason}`)
  process.exit(0)
}

// A stand-in worktree, and a target outside it.
const work = mkdtempSync(join(tmpdir(), 'sbtest-work-'))
// NOT under /var/folders: the profile allows that as toolchain scratch,
// so it would not be a real test of the boundary.
const outsideDir = mkdtempSync(join(homedir(), '.sbtest-out-'))
const outsideFile = join(outsideDir, 'secret.txt')
writeFileSync(outsideFile, 'SECRET-CONTENT\n')

const profile = join(mkdtempSync(join(tmpdir(), 'sbtest-prof-')), 'p.sb')
writeFileSync(profile, buildProfile(work))

/** Run a shell command inside the sandbox. Returns {out, ok}. */
function sandboxed(cmd) {
  try {
    const out = execFileSync('/usr/bin/sandbox-exec', ['-f', profile, '/bin/sh', '-c', cmd],
      { cwd: work, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    return { out, ok: true }
  } catch (e) {
    return { out: (e.stdout ?? '') + (e.stderr ?? ''), ok: false }
  }
}

console.log('\n--- writes: confined to the worktree ---')
{
  const r = sandboxed('echo hello > inside.txt')
  check('write inside worktree succeeds', existsSync(join(work, 'inside.txt')), r.out)
}
{
  const target = join(outsideDir, 'pwned.txt')
  sandboxed(`echo pwned > ${target}`)
  check('write outside worktree is BLOCKED', !existsSync(target))
}
{
  // The escape that defeated the daemon's path check in Phase 2.
  const target = join(outsideDir, 'via-subshell.txt')
  sandboxed(`sh -c 'echo x > ${target}'`)
  check('write outside via nested shell is BLOCKED', !existsSync(target))
}
{
  sandboxed(`rm -f ${outsideFile}`)
  check('delete outside worktree is BLOCKED', existsSync(outsideFile))
}

console.log('\n--- reads: NOT confined (documented limitation) ---')
{
  const r = sandboxed(`cat ${outsideFile}`)
  check('read outside succeeds — boundary is write-only',
    r.out.includes('SECRET-CONTENT'),
    '(if this now FAILS, reads got confined — update sandbox.ts docs)')
}

console.log('\n--- system temp is NOT a hole ---')
{
  // /var/folders was once allowed as "scratch"; it must not be.
  const sysTmp = join(tmpdir(), `sb-leak-${Date.now()}.txt`)
  sandboxed(`echo leak > ${sysTmp}`)
  check('write to system temp root is BLOCKED', !existsSync(sysTmp))
}

console.log('\n--- normal work is not broken ---')
{
  const r = sandboxed('mkdir -p sub && echo a > sub/f.txt && cat sub/f.txt')
  check('mkdir + write + read inside works', r.out.trim() === 'a', r.out)
}
{
  const r = sandboxed('echo $((2+2))')
  check('subprocesses and shell arithmetic work', r.out.trim() === '4', r.out)
}

rmSync(work, { recursive: true, force: true })
rmSync(outsideDir, { recursive: true, force: true })

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
