import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as worker from './worker.ts'

test('worker migrates legacy manifest settings losslessly into powertoolsPrefs.v2', async () => {
  const host = mockHost({
    settings: {
      autoExpandReasoning: true,
      translateConsent: true,
      targetLang: 'en',
      proxyMode: 'direct',
      reviewModel: 'gpt-5.3-codex'
    }
  })
  const w = await mountWorker(worker, { host })
  const snap = await w.request('overview.getState')
  assert.equal(snap.settings.autoExpandReasoning, true)
  assert.equal(snap.settings.translateConsent, true)
  assert.equal(snap.settings.targetLang, 'en')
  assert.equal(Object.hasOwn(snap.settings, 'reviewDiffModel'), false)
  assert.equal(snap.roles?.roles['diff-review'].model, 'gpt-5.3-codex')
  const stored = host.data().storage['powertoolsPrefs.v2'] as Record<string, unknown>
  assert.equal(stored.migratedManifestV1, true)
  assert.equal(Object.hasOwn(stored, 'reviewDiffModel'), false)
  await w.deactivate()
})
