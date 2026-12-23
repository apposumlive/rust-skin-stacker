import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setUiScale } from '../actions';
import { useApi, type Api } from '../api';
import { errorText, setLang, t } from '../i18n';
import { defaultFilter } from '../model';
import { getState, initState, setState } from '../store';
import { byClass, byTag, FakeEl, fakeDocument } from './fake-dom';
import { loginErrorText, renderLogin, renderQrSvg } from './login';

afterEach(() => setLang('en'));

describe('login error text', () => {
  it('explains busy after a reload during a run instead of «an operation is already running»', () => {
    for (const lang of ['en', 'ru'] as const) {
      setLang(lang);
      const text = loginErrorText({ code: 'busy', status: null });
      expect(text).toBe(t('login.busy'));
      expect(text).not.toBe(errorText({ code: 'busy', status: null }));
    }
  });

  it('uses the usual text for every other error', () => {
    expect(loginErrorText({ code: 'tokenNotFound', status: null })).toBe(errorText({ code: 'tokenNotFound', status: null }));
    expect(loginErrorText({ code: 'http', status: 502 })).toBe(errorText({ code: 'http', status: 502 }));
  });
});

describe('login screen', () => {
  beforeEach(() => {
    setLang('en');
    vi.stubGlobal('document', fakeDocument);
    vi.stubGlobal('HTMLElement', FakeEl);
    vi.stubGlobal('window', { setTimeout, clearTimeout });
    initState({
      screen: 'login',
      lang: 'en',
      settings: { language: null, delayMs: 1500, uiScale: 0 },
      token: null,
      inventory: null,
      loading: false,
      loadWaitUntil: null,
      loadProgress: null,
      loadStopping: false,
      error: null,
      tokenExpired: false,
      filter: defaultFilter(),
      selected: [],
      anchor: null,
      panel: { kind: 'selection' },
      menuOpen: false,
      settingsOpen: false,
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const parts = (el: unknown) => ({ status: byClass(el, 'login-status')[0], field: byTag(el, 'textarea')[0] });

  it('shows an error that comes while it is open and keeps the pasted token', async () => {
    useApi({ saveSettings: () => Promise.reject({ code: 'settingsNotSaved' }) } as unknown as Api);
    const screen = renderLogin();
    const { status, field } = parts(screen.el);
    field.value = 'pasted';
    // Ctrl+= на экране входа: масштаб не сохранился.
    await setUiScale(110);
    expect(status.textContent).toBe(t('error.settingsNotSaved'));
    expect(status.classes.has('bad')).toBe(true);
    expect(field.value).toBe('pasted');
    expect(parts(screen.el).field).toBe(field);
    screen.destroy();
  });

  it('does not bring an old error back on other changes', () => {
    setState({ error: { code: 'settingsNotSaved', status: null } });
    const screen = renderLogin();
    const { status } = parts(screen.el);
    expect(status.textContent).toBe(t('error.settingsNotSaved'));
    status.textContent = 'typing';
    setState({ loading: true });
    expect(status.textContent).toBe('typing');
    screen.destroy();
  });

  it('stops listening when it is closed', () => {
    const screen = renderLogin();
    const { status } = parts(screen.el);
    screen.destroy();
    setState({ error: { code: 'zoomFailed', status: null } });
    expect(getState().error).not.toBeNull();
    expect(status.textContent).toBe('');
  });

  it('renders QR svg and signs in when polling completes', async () => {
    const qr = { size: 3, modules: '101010101' };
    const svg = renderQrSvg(qr) as unknown as FakeEl;
    expect(svg.attrs.get('viewBox')).toBe('0 0 3 3');
    expect((svg.children[0] as FakeEl).attrs.get('d')).toContain('M0,0h1v1h-1z');

    const startQrLogin = vi.fn().mockResolvedValue({ qr, intervalMs: 10 });
    const pollQrLogin = vi
      .fn()
      .mockResolvedValueOnce({ kind: 'pending', scanned: true })
      .mockResolvedValueOnce({ kind: 'signedIn', token: { steamidMasked: '7656…0001', expiresAt: 9999999999 } });
    const cancelQrLogin = vi.fn().mockResolvedValue(undefined);
    useApi({ startQrLogin, pollQrLogin, cancelQrLogin } as unknown as Api);

    const screen = renderLogin();
    await new Promise((r) => setTimeout(r, 60));
    expect(startQrLogin).toHaveBeenCalledTimes(1);
    expect(pollQrLogin).toHaveBeenCalledTimes(2);
    expect(getState().screen).toBe('main');
    expect(getState().token?.steamidMasked).toBe('7656…0001');
    screen.destroy();
    expect(cancelQrLogin).toHaveBeenCalledTimes(1);
  });
});
