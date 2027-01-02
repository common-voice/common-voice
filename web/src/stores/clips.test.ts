import { Clips } from './clips'

class FakeAudio {
  private listeners: Record<string, Array<() => void>> = {}

  addEventListener(event: string, callback: () => void) {
    this.listeners[event] = [...(this.listeners[event] || []), callback]
  }

  load() {
    setTimeout(() => (this.listeners.canplay || []).forEach(cb => cb()), 0)
  }
}

const makeClip = (text: string) => ({
  id: 'clip-1',
  glob: 'client/clip-1',
  audioSrc: 'https://example.com/clip-1.mp3',
  sentence: { id: 'sentence-1', text },
})

const runRefill = async (clipText: string) => {
  const fetchRandomClips = jest.fn().mockResolvedValue([makeClip(clipText)])
  const dispatched: any[] = []
  const state: any = {
    locale: 'it',
    languages: { contributableLocales: ['it'] },
    clips: {},
    api: { fetchRandomClips },
  }
  const dispatch = jest.fn((action: any) => {
    dispatched.push(action)
  }) as any
  await Clips.actions.refillCache()(dispatch, () => state)
  return dispatched.find(a => a.type === 'REFILL_CLIPS_CACHE')
}

describe('Clips.actions.refillCache', () => {
  const originalAudio = global.Audio

  beforeEach(() => {
    ;(global as any).Audio = FakeAudio
    jest.spyOn(console, 'error').mockImplementation(() => undefined)
  })

  afterEach(() => {
    ;(global as any).Audio = originalAudio
    jest.restoreAllMocks()
  })

  it.each([
    'Circa il 33% degli immobili è destinato a finalità sociali.',
    'Progress is 50%20done today.',
  ])('keeps the sentence text as sent by the server: %s', async text => {
    const action = await runRefill(text)

    expect(action.clips).toHaveLength(1)
    expect(action.clips[0].sentence.text).toBe(text)
  })
})
