/**
 * Google Identity Services, loaded from Google as Google requires
 * (https://accounts.google.com/gsi/client; self-hosting it is unsupported).
 * Only the sign-in button is used, in popup mode with a JavaScript callback.
 * No One Tap prompt, no automatic sign-in, no OAuth scopes beyond sign-in.
 */

export const GIS_SCRIPT = 'https://accounts.google.com/gsi/client';

export interface CredentialResponse {
  credential?: string;
  select_by?: string;
}

export interface GsiButtonOptions {
  type: 'standard';
  theme: 'outline' | 'filled_blue' | 'filled_black';
  size: 'large' | 'medium' | 'small';
  text: 'continue_with' | 'signin_with';
  shape: 'pill' | 'rectangular';
  logo_alignment: 'left' | 'center';
  width?: number;
}

export interface GsiId {
  initialize(config: {
    client_id: string;
    callback: (response: CredentialResponse) => void;
    nonce: string;
    ux_mode: 'popup';
    auto_select: boolean;
    cancel_on_tap_outside: boolean;
    context: 'signin' | 'signup' | 'use';
    itp_support: boolean;
  }): void;
  renderButton(parent: HTMLElement, options: GsiButtonOptions): void;
  disableAutoSelect(): void;
}

declare global {
  interface Window {
    google?: { accounts?: { id?: GsiId } };
  }
}

let loading: Promise<GsiId> | null = null;

/** Load the library once. Rejects (and allows a retry) when it is blocked or offline. */
export function loadGoogleIdentity(timeoutMs = 15_000): Promise<GsiId> {
  const ready = window.google?.accounts?.id;
  if (ready) return Promise.resolve(ready);
  loading ??= new Promise<GsiId>((resolve, reject) => {
    const script = document.createElement('script');
    script.src = GIS_SCRIPT;
    script.async = true;
    script.dataset.coldoutbox = 'gis';
    const timer = window.setTimeout(() => {
      fail();
    }, timeoutMs);
    function fail() {
      window.clearTimeout(timer);
      script.remove();
      loading = null;
      reject(new Error('Google sign-in could not be loaded.'));
    }
    script.onerror = fail;
    script.onload = () => {
      window.clearTimeout(timer);
      const id = window.google?.accounts?.id;
      if (id) resolve(id);
      else fail();
    };
    document.head.appendChild(script);
  });
  return loading;
}
