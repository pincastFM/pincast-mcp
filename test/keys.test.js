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
