import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'

// useActiveBranches() returns the array of branch names itself. Destructuring
// `{ branchNames }` from it gives undefined and crashed the Settings page.
function sourceFiles(dir) {
  return readdirSync(dir).flatMap(name => {
    const path = join(dir, name)
    if (statSync(path).isDirectory()) return sourceFiles(path)
    return /\.(jsx?|tsx?)$/.test(name) ? [path] : []
  })
}

test('useActiveBranches is used as an array, never destructured as an object', () => {
  const hook = readFileSync('frontend/src/hooks/useActiveBranches.js', 'utf8')
  assert.match(hook, /return branchNames\s*\n\}/)
  const offenders = sourceFiles('frontend/src')
    .filter(file => /const\s*\{[^}]*\}\s*=\s*useActiveBranches\(/.test(readFileSync(file, 'utf8')))
  assert.deepEqual(offenders, [])
})
