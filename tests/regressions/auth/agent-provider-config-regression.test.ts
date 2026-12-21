import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createChromeMock } from '../../helpers/chrome-mock';
import { DEEPSEEK_API_ORIGIN, MINIMAX_API_ORIGIN, MINIMAX_CN_API_ORIGIN } from '@/agent-harness/models';

const deepseek = {
  provider: 'deepseek',
  baseUrl: null,
  protocol: null,
  model: 'deepseek-v4-pro',
} as const;
const custom = {
  provider: 'custom-openai-compatible',
  baseUrl: `${DEEPSEEK_API_ORIGIN}/v1`,
  protocol: 'chat-completions',
  model: deepseek.model,
} as const;
const minimax = { provider: 'minimax', baseUrl: null, protocol: null, model: 'MiniMax-M4' } as const;
const minimaxCn = { ...minimax, provider: 'minimax-cn' } as const;

describe('Agent settings and provider identity', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.stubGlobal('chrome', createChromeMock().api);
  });
  afterEach(() => vi.unstubAllGlobals());

  it('uses the selected provider default when a stored model is missing and preserves explicit models', async () => {
    const { authStore, CONFIG_STORAGE_KEY } = await import('@/auth/auth-store');
    const { agentProvider: defaults } = await authStore.getConfig();
    expect(defaults).toMatchObject({ provider: 'openai', model: 'gpt-5.4' });
    for (const service of [deepseek, minimax, minimaxCn]) {
      await chrome.storage.local.set({ [CONFIG_STORAGE_KEY]: { agentProvider: { provider: service.provider } } });
      expect((await authStore.getConfig()).agentProvider).toMatchObject(service);
    }
    await authStore.updateAgentProviderConfig({ ...deepseek, model: 'deepseek-flash', apiKey: 'synthetic-key' });
    expect(await authStore.getAgentProviderCredentialSnapshot()).toMatchObject({
      provider: 'deepseek', model: 'deepseek-flash', apiKey: 'synthetic-key',
    });
  });

  it.each([
    { source: deepseek, target: custom, origin: DEEPSEEK_API_ORIGIN },
    { source: custom, target: deepseek, origin: DEEPSEEK_API_ORIGIN },
    { source: minimaxCn, target: minimax, origin: MINIMAX_CN_API_ORIGIN },
    { source: minimax, target: minimaxCn, origin: MINIMAX_API_ORIGIN },
  ])('restores $source.provider and isolates credentials and consent when switching to $target.provider',
    async ({ source, target, origin }) => {
      const { authStore } = await import('@/auth/auth-store');
      const declaredContextWindow = source.provider === 'custom-openai-compatible' ? 65_536 : null;
      await authStore.updateAgentProviderConfig({ ...source, declaredContextWindow, apiKey: 'synthetic-key' });
      await authStore.acceptAgentDataDisclosure({ ...source, acceptedAt: 1 });
      const { credentialRevision } = (await authStore.getConfig()).agentProvider;
      expect(await authStore.recordAgentProviderCapability({
        ...source, declaredContextWindow, credentialSource: 'saved', credentialRevision, verifiedAt: 2,
      })).toBe(true);

      vi.resetModules();
      const { authStore: restored } = await import('@/auth/auth-store');
      const config = await restored.getConfig();
      expect(config.agentProvider).toMatchObject({
        ...source, declaredContextWindow, credentialRevision,
        credentialScope: { provider: source.provider, origin },
      });
      expect(JSON.stringify(config)).not.toContain('synthetic-key');
      expect(await restored.isAgentDataDisclosureAccepted()).toBe(true);
      const snapshot = await restored.getAgentProviderCredentialSnapshot();
      expect(snapshot).toMatchObject({
        provider: source.provider, apiKey: 'synthetic-key', capabilityReady: true,
        completionEndpoint: `${origin}/v1/chat/completions`,
        protocol: 'chat-completions',
      });
      expect(await restored.getAgentProviderCredentialSnapshot(target)).toBeNull();
      expect(await restored.isAgentDataDisclosureAccepted(target)).toBe(false);

      await restored.updateAgentProviderConfig(target);
      expect(await restored.validateAgentProviderCredentialSnapshot(snapshot!)).toBe(false);
      expect((await restored.getConfig()).agentProvider).toMatchObject({
        ...target, apiKeyEncrypted: null, credentialScope: null, credentialRevision: null, capability: null,
      });
      expect((await restored.getConfig()).agentDataDisclosureAcceptance).toBeNull();
    });
});
