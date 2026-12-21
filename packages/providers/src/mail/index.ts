import type { MailboxSettings } from '@coldoutbox/runtime';
import {
  GOOGLE_ENDPOINTS,
  createGoogleOAuth,
  openGmailSession,
  simulatedGoogleEndpoints,
  type GoogleEndpoints,
} from './google.ts';
import {
  MICROSOFT_ENDPOINTS,
  createMicrosoftOAuth,
  openGraphSession,
  simulatedMicrosoftEndpoints,
  type MicrosoftEndpoints,
} from './microsoft.ts';
import { MailProviderError, type MailProviders } from './types.ts';

export * from './types.ts';
export { GMAIL_READONLY, classifyGoogleError, gmailBody, normalizeGmailMessage } from './google.ts';
export { GRAPH_SCOPES, classifyMsalError, isConsumerTenant, normalizeGraphMessage } from './microsoft.ts';

/**
 * The mailbox providers this configuration enables, or null when mailbox
 * connections are off. Live and simulated modes run the same adapter code;
 * simulated mode only points it at the local provider double.
 */
export function createMailProviders(settings: MailboxSettings): MailProviders | null {
  if (settings.mode === 'off') return null;
  const simulated = settings.mode === 'simulated' && settings.simulatorUrl;
  const google: GoogleEndpoints = simulated ? simulatedGoogleEndpoints(settings.simulatorUrl ?? '') : GOOGLE_ENDPOINTS;
  const microsoft: MicrosoftEndpoints = simulated
    ? simulatedMicrosoftEndpoints(settings.simulatorUrl ?? '')
    : MICROSOFT_ENDPOINTS;
  const googleClient = settings.google;
  const microsoftClient = settings.microsoft;
  return {
    mode: simulated ? 'simulated' : 'live',
    oauth: {
      ...(googleClient ? { google: createGoogleOAuth(googleClient, google) } : {}),
      ...(microsoftClient ? { microsoft: createMicrosoftOAuth(microsoftClient, microsoft) } : {}),
    },
    openGmail(credential) {
      if (!googleClient) throw new MailProviderError('unexpected');
      return openGmailSession(googleClient, google, credential);
    },
    openGraph(credential) {
      if (!microsoftClient) throw new MailProviderError('unexpected');
      return openGraphSession(microsoftClient, microsoft, credential);
    },
  };
}
