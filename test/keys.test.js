// Which key a keyed tool uses, and that every refusal leaves the key out.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chooseKey } from '../src/keys.js'
import { ALL_SECRETS, KEYS } from './helpers.js'

const clean = (r) => { for (const s of ALL_SECRETS) assert.ok(!JSON.stringify(r).includes(s), 'a key or its secret part appears') }

test('a test key from the header or the argument is used', () => {
  assert.deepEqual(chooseKey('get_set', { header: KEYS.test }), { key: KEYS.test })
  assert.deepEqual(chooseKey('get_set', { argument: KEYS.test }), { key: KEYS.test })
  assert.deepEqual(chooseKey('get_set', { header: KEYS.test, argument: KEYS.test2 }), { key: KEYS.test2 })
})

test('no key, an empty key: key_missing', () => {
  for (const sent of [{}, { header: '' }, { argument: '' }, { header: null, argument: null }]) {
    const r = chooseKey('get_collects', sent)
    assert.equal(r.refusal.code, 'key_missing')
    assert.match(r.refusal.message, /^get_collects needs a test key/)
    assert.match(r.refusal.fix, /pck_test-/)
  }
})

test('a live-shaped key, from either place: live_key_refused, without the key', () => {
  for (const sent of [{ header: KEYS.live }, { argument: KEYS.live }, { header: KEYS.live, argument: KEYS.test }, { header: KEYS.test, argument: KEYS.live }]) {
    const r = chooseKey('get_set', sent)
    assert.equal(r.refusal.code, 'live_key_refused')
    assert.match(r.refusal.message, /takes test keys only/)
    clean(r)
  }
  const restricted = chooseKey('get_set', { header: 'pck_myapp_rk_abcdefghijklmnopqrstuvwx' })
  assert.equal(restricted.refusal.code, 'live_key_refused')
})

test('a malformed key, or one that is not a string: key_invalid, without the key', () => {
  for (const key of [KEYS.malformed, 'pck_test-k3f7x2m4qa_short', 'sk_live_mockNotPincast00000000', 42, {}]) {
    const r = chooseKey('get_set', { argument: key })
    assert.equal(r.refusal.code, 'key_invalid')
    assert.match(r.refusal.message, /as the key argument/)
    clean(r)
  }
  const h = chooseKey('get_set', { header: KEYS.malformed })
  assert.match(h.refusal.message, /in the X-Pincast-Key header/)
  clean(h)
})

test('HTTP refusal messages stay unchanged by default', () => {
  assert.equal(
    chooseKey('get_set', {}).refusal.message,
    'get_set needs a test key, and none came. Send it in the X-Pincast-Key header or as the key argument.',
  )
  assert.equal(
    chooseKey('get_set', { header: KEYS.malformed }).refusal.message,
    "The key sent in the X-Pincast-Key header doesn't read as a Pincast key, so nothing was sent to Pincast.",
  )
  assert.equal(
    chooseKey('get_set', { argument: KEYS.malformed }).refusal.message,
    "The key sent as the key argument doesn't read as a Pincast key, so nothing was sent to Pincast.",
  )
  assert.equal(
    chooseKey('get_set', { header: KEYS.live }).refusal.message,
    "This server takes test keys only, and the key sent in the X-Pincast-Key header is not one: its app id doesn't start test-. Nothing was sent to Pincast.",
  )
  assert.equal(
    chooseKey('get_set', { argument: KEYS.live }).refusal.message,
    "This server takes test keys only, and the key sent as the key argument is not one: its app id doesn't start test-. Nothing was sent to Pincast.",
  )
})

test('source env uses PINCAST_KEY wording, prefers argument over env, and repeats no key', () => {
  assert.deepEqual(chooseKey('put_set', { header: KEYS.test, source: 'env' }), { key: KEYS.test })
  assert.deepEqual(chooseKey('put_set', { header: KEYS.test, argument: KEYS.test2, source: 'env' }), { key: KEYS.test2 })

  const missing = chooseKey('put_set', { source: 'env' })
  assert.equal(missing.refusal.code, 'key_missing')
  assert.match(missing.refusal.message, /PINCAST_KEY/)
  assert.doesNotMatch(missing.refusal.message, /X-Pincast-Key/)

  for (const sent of [
    { header: KEYS.live, source: 'env' },
    { header: KEYS.live, argument: KEYS.test, source: 'env' },
  ]) {
    const r = chooseKey('put_set', sent)
    assert.equal(r.refusal.code, 'live_key_refused')
    assert.match(r.refusal.message, /in the PINCAST_KEY environment variable/)
    assert.doesNotMatch(r.refusal.message, /X-Pincast-Key/)
    clean(r)
  }

  const liveArg = chooseKey('put_set', { header: KEYS.test, argument: KEYS.live, source: 'env' })
  assert.equal(liveArg.refusal.code, 'live_key_refused')
  assert.match(liveArg.refusal.message, /as the key argument/)
  clean(liveArg)

  const badEnv = chooseKey('put_set', { header: KEYS.malformed, source: 'env' })
  assert.equal(badEnv.refusal.code, 'key_invalid')
  assert.match(badEnv.refusal.message, /in the PINCAST_KEY environment variable/)
  assert.doesNotMatch(badEnv.refusal.message, /X-Pincast-Key/)
  clean(badEnv)
})
