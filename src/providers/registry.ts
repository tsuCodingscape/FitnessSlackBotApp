import type { ActivityProvider } from "./types.js";
import type { ProviderKey } from "../shared/types.js";
import {
  createMockProvider,
  mockAppleHealth,
  mockGarmin,
  mockFitbit,
  mockGoogleHealthConnect,
} from "./mock/index.js";

/**
 * Central place the rest of the app looks up "the provider for this key".
 * Today every key maps to a mock (USE_MOCK_PROVIDERS=true, PRD Section 6/31
 * says start here). To wire up a real integration:
 *
 *   1. Implement ActivityProvider for it (e.g. src/providers/real/fitbit.ts)
 *      handling that provider's actual OAuth2 + API calls.
 *   2. Swap its entry in this map behind the USE_MOCK_PROVIDERS flag.
 *
 * Nothing in the game engine, API, or Slack app needs to change.
 */
const registry: Record<ProviderKey, ActivityProvider> = {
  apple_health: mockAppleHealth,
  garmin: mockGarmin,
  fitbit: mockFitbit,
  google_health_connect: mockGoogleHealthConnect,
  // No dedicated mocks yet: reuse the generic simulator, but under each key's
  // own name so records carry the right provider (and dedup priority) and
  // two connections never produce identical sourceIds.
  samsung_health: createMockProvider("samsung_health"),
  oura: createMockProvider("oura"),
  manual: createMockProvider("manual"),
  mock: createMockProvider("mock"),
};

export function getProvider(key: ProviderKey): ActivityProvider {
  const provider = registry[key];
  if (!provider) throw new Error(`No activity provider registered for "${key}"`);
  return provider;
}
