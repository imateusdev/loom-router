import { render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import type { Provider } from '@/types'

const apiMocks = vi.hoisted(() => ({
  getConfig: vi.fn(async () => ({
    port: 4180,
    providers: {},
    side_call_fallback: null,
    native_slug_mode: false,
    onboarding_completed: true,
  })),
  validateProvider: vi.fn(async () => ['claude-opus-5', 'claude-sonnet-4-6']),
  saveProvider: vi.fn(async (_provider: Provider) => {
    void _provider
  }),
  discoverModels: vi.fn(async () => ['claude-opus-5', 'claude-sonnet-4-6']),
  toggleModel: vi.fn(async () => {}),
}))

vi.mock('@/lib/events', () => ({ useBackendState: () => {} }))

vi.mock('@/lib/api', () => ({
  isTauri: false,
  api: {
    getConfig: apiMocks.getConfig,
    contextWindows: () => Promise.resolve({}),
    claudeAuthStatus: () =>
      Promise.resolve({
        logged_in: true,
        auth_method: 'claude.ai',
        subscription_type: 'max',
        email: 'test@example.com',
        plan: 'Max',
        error: null,
      }),
    validateProvider: apiMocks.validateProvider,
    saveProvider: apiMocks.saveProvider,
    discoverModels: apiMocks.discoverModels,
    toggleModel: apiMocks.toggleModel,
    setProviderEnabled: () => Promise.resolve(),
    setProviderRotation: () => Promise.resolve(),
  },
}))

import ProvidersPage from './Providers'

describe('Provider add flow', () => {
  it('auto-fetches models right after saving a new provider', async () => {
    const user = userEvent.setup()
    render(<ProvidersPage />)

    await user.click(await screen.findByRole('button', { name: /add provider/i }))
    await user.click(screen.getByRole('button', { name: /^save$/i }))

    await waitFor(() => {
      expect(apiMocks.saveProvider).toHaveBeenCalled()
      expect(apiMocks.discoverModels).toHaveBeenCalledWith('claude-code')
    })
  })

  it('keeps the add dialog open when save anyway fails and never calls discovery or onSaved', async () => {
    apiMocks.saveProvider.mockClear()
    apiMocks.discoverModels.mockClear()
    apiMocks.getConfig.mockClear()
    apiMocks.validateProvider.mockClear()

    const user = userEvent.setup()
    render(<ProvidersPage />)

    await user.click(await screen.findByRole('button', { name: /add provider/i }))

    apiMocks.validateProvider.mockRejectedValueOnce(new Error('bad key'))
    await user.click(screen.getByRole('button', { name: /^save$/i }))

    expect(await screen.findByText(/bad key/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /save anyway/i })).toBeInTheDocument()

    const getConfigCalls = apiMocks.getConfig.mock.calls.length
    apiMocks.saveProvider.mockRejectedValueOnce(new Error('disk full'))
    await user.click(screen.getByRole('button', { name: /save anyway/i }))

    expect(await screen.findByText(/disk full/)).toBeInTheDocument()
    expect(apiMocks.saveProvider).toHaveBeenCalledTimes(1)
    expect(apiMocks.discoverModels).not.toHaveBeenCalled()
    expect(apiMocks.getConfig.mock.calls.length).toBe(getConfigCalls)
    expect(screen.getByRole('button', { name: /save anyway/i })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /^save$/i })).toBeInTheDocument()
  })
})

describe('provider tabs', () => {
  it('opens Claude Code on models without rendering an empty keys tab', async () => {
    const provider = keyedProvider({
      id: 'claude-code',
      name: 'Claude Code',
      keys: [],
      models: [
        {
          id: 'claude-opus-5',
          label: null,
          context_window: null,
          protocol: null,
          fast_mode: false,
          enabled: true,
          supports_vision: false,
        },
      ],
    })

    await renderKeyedProvider(provider)

    expect(await screen.findByText('claude-opus-5')).toBeVisible()
    expect(screen.queryByRole('tab', { name: /api keys/i })).not.toBeInTheDocument()
  })

  it('shows the Anthropic prompt cache policy when editing a compatible provider', async () => {
    apiMocks.saveProvider.mockClear()
    apiMocks.validateProvider.mockClear()
    const provider = keyedProvider({
      id: 'anthropic',
      name: 'Anthropic',
      protocol: 'anthropic',
      prompt_cache: '5m',
    })
    const user = userEvent.setup()
    await renderKeyedProvider(provider)

    await user.click(await screen.findByTitle('More actions'))
    await user.click(screen.getByRole('button', { name: /^edit$/i }))

    expect(await screen.findByText('Prompt cache')).toBeVisible()
    expect(screen.getByText('5 minutes (recommended)')).toBeVisible()

    await user.click(screen.getByRole('combobox', { name: 'Prompt cache' }))
    await user.click(screen.getByRole('option', { name: '1 hour' }))
    await user.click(screen.getByRole('button', { name: /^save$/i }))

    await waitFor(() => {
      expect(apiMocks.saveProvider).toHaveBeenCalledWith(
        expect.objectContaining({ api_key: '', prompt_cache: '1h' }),
      )
    })
    expect(apiMocks.validateProvider).not.toHaveBeenCalled()
  })

  it.each([
    ['deepseek', 'DeepSeek', 'Automatic by provider'],
    ['nodecode', 'Nodecode', 'Automatic by provider'],
    ['notholy', 'NotHoly', 'Automatic by provider'],
    ['mistral', 'Mistral AI', 'No documented cache control'],
    ['claude-code', 'Claude Code', 'Managed by Claude Code'],
  ])('explains the native cache contract for %s', async (id, name, expected) => {
    const provider = keyedProvider({ id, name, ...(id === 'claude-code' ? { keys: [] } : {}) })
    const user = userEvent.setup()
    await renderKeyedProvider(provider)

    await user.click(await screen.findByTitle('More actions'))
    await user.click(screen.getByRole('button', { name: /^edit$/i }))

    expect(await screen.findByText(expected)).toBeVisible()
    expect(screen.queryByRole('combobox', { name: 'Prompt cache' })).not.toBeInTheDocument()
  })

  it('offers explicit cache lifetimes for TrustedRouter', async () => {
    const user = userEvent.setup()
    await renderKeyedProvider(keyedProvider({ id: 'trustedrouter', name: 'TrustedRouter' }))

    await user.click(await screen.findByTitle('More actions'))
    await user.click(screen.getByRole('button', { name: /^edit$/i }))
    await user.click(await screen.findByRole('combobox', { name: 'Prompt cache' }))

    expect(screen.getByRole('option', { name: '1 hour' })).toBeVisible()
  })

  it('migrates legacy OpenRouter off mode to provider-managed caching', async () => {
    apiMocks.saveProvider.mockClear()
    const provider = keyedProvider({ id: 'openrouter', name: 'OpenRouter', prompt_cache: 'off' })
    const user = userEvent.setup()
    await renderKeyedProvider(provider)

    await user.click(await screen.findByTitle('More actions'))
    await user.click(screen.getByRole('button', { name: /^edit$/i }))

    expect(await screen.findByText('Provider default')).toBeVisible()
    expect(screen.getByText(/unless an explicit TTL is selected/i)).toBeVisible()

    await user.click(screen.getByRole('button', { name: /^save$/i }))
    await waitFor(() => {
      expect(apiMocks.saveProvider).toHaveBeenCalledWith(
        expect.objectContaining({ prompt_cache: null }),
      )
    })
  })
})

const keyedProvider = (over: Partial<Provider> = {}): Provider => ({
  id: 'acme',
  name: 'Acme',
  protocol: 'openai',
  base_url: 'https://api.acme.test/v1',
  api_key: null,
  keys: [
    { id: 'key-a', name: 'Alpha', enabled: true, api_key: null, has_key: true },
    { id: 'key-b', name: 'Beta', enabled: true, api_key: null, has_key: true },
  ],
  rotation_enabled: false,
  has_key: true,
  user_agent: null,
  models: [],
  enabled: true,
  ...over,
})

const renderKeyedProvider = async (provider: Provider) => {
  apiMocks.getConfig.mockResolvedValue({
    port: 4180,
    providers: { [provider.id]: provider },
    side_call_fallback: null,
    native_slug_mode: false,
    onboarding_completed: true,
  })
  render(<ProvidersPage />)
  return await screen.findByText(provider.name)
}

describe('provider key management', () => {
  it('UT-100 UT-101 E2E-001 adds a named key and keeps the value hidden', async () => {
    const provider = keyedProvider()
    let saved = provider
    apiMocks.saveProvider.mockImplementation(async (next: Provider) => {
      saved = next
      apiMocks.getConfig.mockResolvedValue({
        port: 4180,
        providers: { [saved.id]: saved },
        side_call_fallback: null,
        native_slug_mode: false,
        onboarding_completed: true,
      })
    })
    const user = userEvent.setup()
    await renderKeyedProvider(provider)

    await user.click(await screen.findByRole('button', { name: /add key/i }))
    await user.type(screen.getByPlaceholderText(/key name/i), 'Gamma')
    await user.type(screen.getByPlaceholderText(/API key/i), 'sk-gamma')
    await user.click(screen.getByRole('button', { name: /^save$/i }))

    expect(await screen.findByText('Gamma')).toBeInTheDocument()
    expect(apiMocks.saveProvider).toHaveBeenCalled()
    expect(saved.keys.at(-1)).toMatchObject({ name: 'Gamma', has_key: true })
  })

  it('UT-102 UT-103 blocks empty and duplicate key names', async () => {
    const provider = keyedProvider()
    const user = userEvent.setup()
    await renderKeyedProvider(provider)

    await user.click(await screen.findByRole('button', { name: /add key/i }))
    await user.click(screen.getByRole('button', { name: /^save$/i }))
    expect((await screen.findAllByText(/enter a key name/i)).length).toBeGreaterThan(0)

    await user.type(screen.getByPlaceholderText(/key name/i), 'Alpha')
    await user.type(screen.getByPlaceholderText(/API key/i), 'sk-gamma')
    await user.click(screen.getByRole('button', { name: /^save$/i }))
    expect(await screen.findByText(/already exists/i)).toBeInTheDocument()
  })

  it('UT-107 UT-108 UT-109 renames and validates rename', async () => {
    const provider = keyedProvider()
    const user = userEvent.setup()
    await renderKeyedProvider(provider)

    await user.click(await screen.findByRole('button', { name: 'Rename key Alpha' }))
    const nameInput = screen.getByPlaceholderText(/key name/i)
    await user.clear(nameInput)
    await user.click(screen.getByRole('button', { name: /^save$/i }))
    expect(await screen.findByText(/enter a key name/i)).toBeInTheDocument()

    await user.type(nameInput, 'Beta')
    await user.click(screen.getByRole('button', { name: /^save$/i }))
    expect(await screen.findByText(/already exists/i)).toBeInTheDocument()

    await user.clear(nameInput)
    await user.type(nameInput, 'Primary')
    await user.click(screen.getByRole('button', { name: /^save$/i }))
    expect((await screen.findAllByText('Primary')).length).toBeGreaterThan(0)
  })

  it('UT-112 UT-113 UT-116 warns on last key and supports cancel', async () => {
    const provider = keyedProvider({ keys: [{ id: 'key-a', name: 'Only', enabled: true, api_key: null, has_key: true }] })
    const user = userEvent.setup()
    await renderKeyedProvider(provider)

    await user.click(await screen.findByRole('button', { name: 'Delete key Only' }))
    expect(await screen.findByText(/no stored credential/i)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /cancel/i }))
    expect(screen.getByText('Only')).toBeInTheDocument()
  })

  it('UT-117 UT-119 reorders keys with stable controls', async () => {
    const provider = keyedProvider()
    let saved = provider
    apiMocks.saveProvider.mockImplementation(async (next: Provider) => {
      saved = next
      apiMocks.getConfig.mockResolvedValue({
        port: 4180,
        providers: { [saved.id]: saved },
        side_call_fallback: null,
        native_slug_mode: false,
        onboarding_completed: true,
      })
    })
    const user = userEvent.setup()
    await renderKeyedProvider(provider)

    const up = await screen.findByRole('button', { name: 'Move up Beta' })
    expect(up).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Move up Alpha' })).toBeDisabled()
    await user.click(up)

    expect(await screen.findByText('Beta')).toBeInTheDocument()
    expect(saved.keys.map((key) => key.id)).toEqual(['key-b', 'key-a'])
  })

  it('UT-118 UT-120 disabled key at top is not primary', async () => {
    const provider = keyedProvider({
      keys: [
        { id: 'key-a', name: 'Alpha', enabled: false, api_key: null, has_key: true },
        { id: 'key-b', name: 'Beta', enabled: true, api_key: null, has_key: true },
      ],
    })
    await renderKeyedProvider(provider)

    expect(await screen.findByText('Primary')).toBeInTheDocument()
    expect(screen.getByText('Primary').closest('div')?.textContent).toContain('Beta')
  })

  it('UT-123 UT-124 UT-125 UT-126 disables, shows all-disabled and re-enables', async () => {
    const provider = keyedProvider({
      keys: [{ id: 'key-a', name: 'Only', enabled: true, api_key: null, has_key: true }],
    })
    let saved = provider
    apiMocks.saveProvider.mockImplementation(async (next: Provider) => {
      saved = next
      apiMocks.getConfig.mockResolvedValue({
        port: 4180,
        providers: { [saved.id]: saved },
        side_call_fallback: null,
        native_slug_mode: false,
        onboarding_completed: true,
      })
    })
    const user = userEvent.setup()
    await renderKeyedProvider(provider)

    await user.click(await screen.findByRole('switch', { name: 'Enable key Only' }))
    expect(await screen.findByText('All keys disabled')).toBeInTheDocument()
    expect(saved.keys[0].enabled).toBe(false)

    await user.click(screen.getByRole('switch', { name: 'Enable key Only' }))
    expect(await screen.findByText('Only')).toBeInTheDocument()
    expect(saved.keys[0].enabled).toBe(true)
  })

  it('editing the name keeps the stored keys and rotation', async () => {
    // Editing sent `keys: []` and `rotation_enabled: false`, and the backend
    // replaces the provider wholesale - a rename wiped every stored key.
    const provider = keyedProvider({ rotation_enabled: true })
    apiMocks.saveProvider.mockImplementation(async () => {})
    const user = userEvent.setup()
    await renderKeyedProvider(provider)

    await user.click(await screen.findByRole('button', { name: /more actions/i }))
    await user.click(screen.getByRole('button', { name: /^edit$/i }))
    await user.type(screen.getByPlaceholderText(/^name$/i), ' Renamed')
    await user.click(screen.getByRole('button', { name: /^save$/i }))

    await waitFor(() => expect(apiMocks.saveProvider).toHaveBeenCalled())
    const sent = apiMocks.saveProvider.mock.calls.at(-1)![0]
    expect(sent.name).toBe('Acme Renamed')
    expect(sent.keys.map((key) => key.id)).toEqual(['key-a', 'key-b'])
    expect(sent.rotation_enabled).toBe(true)
  })

  it('UT-129 shows rotation only when keys exist', async () => {
    const provider = keyedProvider()
    await renderKeyedProvider(provider)

    expect(await screen.findByRole('switch', { name: /rotate requests across keys/i })).toBeInTheDocument()
  })
})

describe('provider tabs', () => {
  it('shows API keys by default and switches to models', async () => {
    const provider = keyedProvider({
      models: [{ id: 'opus', enabled: true, supports_vision: true }],
    })
    const user = userEvent.setup()
    await renderKeyedProvider(provider)

    expect(screen.getByRole('button', { name: /add key/i })).toBeInTheDocument()
    expect(screen.queryByText('opus')).not.toBeInTheDocument()

    await user.click(screen.getByRole('tab', { name: 'Models' }))

    expect(await screen.findByText('opus')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /add key/i })).not.toBeInTheDocument()
  })
})

describe('Model toggle failures', () => {
  // Enabling a model is validated upstream, so the backend can refuse for
  // reasons the user can act on: a gateway that wants a header, an exhausted
  // quota, a model the provider does not actually serve. The page used to
  // roll the switch back and say nothing, which is indistinguishable from a
  // switch that does not work, and there is no other surface in the app where
  // the reason would turn up.
  const providerWithOneDisabledModel = {
    port: 4180,
    providers: {
      'claude-code': {
        id: 'claude-code',
        name: 'Claude Code',
        protocol: 'anthropic' as const,
        base_url: 'local',
        keys: [],
        rotation_enabled: false,
        has_key: true,
        models: [
          { id: 'kimi-k3', enabled: false, supports_vision: false, fast_mode: false },
        ],
        enabled: true,
      },
    },
    side_call_fallback: null,
    native_slug_mode: false,
    onboarding_completed: true,
  }

  it('reports the backend reason and leaves the switch off', async () => {
    apiMocks.getConfig.mockResolvedValue(providerWithOneDisabledModel)
    apiMocks.toggleModel.mockRejectedValueOnce(
      new Error(
        "no upstream wire dialect accepted model 'kimi-k3' " +
          '(chat/completions 400: Request is missing x-opencode-session)',
      ),
    )

    const user = userEvent.setup()
    render(<ProvidersPage />)

    const row = (await screen.findByText('kimi-k3')).closest('label')
    await user.click(within(row as HTMLElement).getByRole('switch'))

    // The upstream's own sentence has to survive to the screen: the status
    // alone does not tell the user whether to retry or to stop.
    expect(await screen.findByText(/Could not enable kimi-k3/)).toBeInTheDocument()
    expect(screen.getByText(/missing x-opencode-session/)).toBeInTheDocument()

    // Backend truth wins over the optimistic tick, because the model really
    // is not enabled.
    await waitFor(() => {
      const current = (screen.getByText('kimi-k3')).closest('label')
      expect(within(current as HTMLElement).getByRole('switch')).toHaveAttribute(
        'aria-checked',
        'false',
      )
    })
  })

  it('clears a previous failure once a toggle succeeds', async () => {
    apiMocks.getConfig.mockResolvedValue(providerWithOneDisabledModel)
    apiMocks.toggleModel.mockRejectedValueOnce(new Error('upstream said no'))

    const user = userEvent.setup()
    render(<ProvidersPage />)

    const row = (await screen.findByText('kimi-k3')).closest('label')
    await user.click(within(row as HTMLElement).getByRole('switch'))
    expect(await screen.findByText(/upstream said no/)).toBeInTheDocument()

    await user.click(within(row as HTMLElement).getByRole('switch'))
    await waitFor(() => {
      expect(screen.queryByText(/upstream said no/)).not.toBeInTheDocument()
    })
  })
})
