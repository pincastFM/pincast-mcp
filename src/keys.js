// Which key a keyed tool uses, and the refusals. The server holds no key of its own: a key comes
// from the X-Pincast-Key header the client was configured with, or from the tool's key argument
// (an agent that made its test app during the run). Every key sent must be a test key, one whose
// app id starts test-, or the call is refused before anything is sent. No refusal repeats the key
// or any part of it.
import { keyInfo } from '@pincast/api'

export const MAKE_A_TEST_APP = 'To make a test app and its key, run npm create pincast my-app on your own machine, or call POST /test-apps as https://docs.pincast.fm/api-reference/test-apps/make-a-test-app-with-no-account shows.'

const where = (from) => (from === 'header' ? 'in the X-Pincast-Key header' : 'as the key argument')

// { key } to use, or { refusal: { code, message, fix } }. When both a header and an argument
// carry a test key, the argument is used: it is the key the agent was just handed.
export function chooseKey(tool, { header, argument }) {
  const sent = []
  if (argument != null && argument !== '') sent.push({ from: 'argument', key: argument })
  if (header != null && header !== '') sent.push({ from: 'header', key: header })
  if (!sent.length) {
    return {
      refusal: {
        code: 'key_missing',
        message: `${tool} needs a test key, and none came. Send it in the X-Pincast-Key header or as the key argument.`,
        fix: `Send a test key, which starts pck_test-. ${MAKE_A_TEST_APP}`,
      },
    }
  }
  for (const { from, key } of sent) {
    const info = typeof key === 'string' ? keyInfo(key) : null
    if (!info) {
      return {
        refusal: {
          code: 'key_invalid',
          message: `The key sent ${where(from)} doesn't read as a Pincast key, so nothing was sent to Pincast.`,
          fix: 'Send the test key whole: pck_, the app id (test- and 10 letters or digits), an underscore, then its secret.',
        },
      }
    }
    if (!info.test) {
      return {
        refusal: {
          code: 'live_key_refused',
          message: `This server takes test keys only, and the key sent ${where(from)} is not one: its app id doesn't start test-. Nothing was sent to Pincast.`,
          fix: `Keep a live key on your own server, with @pincast/api or the pincast command, and send this server a test key (pck_test-...). ${MAKE_A_TEST_APP}`,
        },
      }
    }
  }
  return { key: sent[0].key }
}
