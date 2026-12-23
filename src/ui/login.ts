// Экран входа: QR-код Steam Guard как основной способ, ручная вставка cookie/токена как запасной.

import { signIn, switchLang } from '../actions';
import { api, asUiError } from '../api';
import { h, icon } from '../dom';
import { fmtTimeLeft } from '../format';
import { errorText, getLang, t } from '../i18n';
import { getState, subscribe } from '../store';
import type { QrMatrix, TokenInfo, UiError } from '../types';

export interface Screen {
  el: HTMLElement;
  destroy(): void;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

/** Строит векторный `<svg>` из матрицы модулей QR: чёткий при любом масштабе и не требует ослабления CSP. */
export function renderQrSvg(qr: QrMatrix): SVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', `0 0 ${qr.size} ${qr.size}`);
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', t('login.qrAria'));
  svg.setAttribute('shape-rendering', 'crispEdges');
  svg.setAttribute('class', 'qr-svg');
  let d = '';
  for (let y = 0; y < qr.size; y++) {
    const row = y * qr.size;
    for (let x = 0; x < qr.size; x++) {
      if (qr.modules[row + x] === '1') d += `M${x},${y}h1v1h-1z`;
    }
  }
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', d);
  path.setAttribute('fill', '#111');
  svg.append(path);
  return svg;
}

/**
 * Текст ошибки на экране входа. `busy` здесь значит, что окно перезагрузили посреди операции: ядро забыло токен
 * и закончит текущий запрос, а до тех пор новый вход не примет. Общее «Операция уже идёт» тут непонятно.
 */
export function loginErrorText(error: UiError): string {
  return error.code === 'busy' ? t('login.busy') : errorText(error);
}

export function renderLogin(): Screen {
  const qrFrame = h('div', { class: 'qr-frame is-loading' });
  const qrStatus = h('p', { class: 'qr-status', role: 'status', 'aria-live': 'polite' }, t('login.qrLoading'));
  const qrRefresh = h(
    'button',
    { class: 'btn sec qr-refresh', type: 'button', hidden: true, onclick: () => void startQr() },
    icon('refresh'),
    t('login.qrRefresh'),
  );

  const status = h('p', { class: 'login-status', role: 'status', 'aria-live': 'polite' });
  const next = h('button', { class: 'btn pri', type: 'button', disabled: true }, t('login.continue'), icon('arrow-right'));
  const field = h('textarea', {
    class: 'login-field',
    rows: 2,
    placeholder: t('login.placeholder'),
    'aria-label': t('login.placeholder'),
    spellcheck: 'false',
    autocomplete: 'off',
  });

  let info: TokenInfo | null = null;
  let timer = 0;
  let seq = 0;
  let pollTimer = 0;
  let qrSeq = 0;
  let destroyed = false;

  // Сообщение в общей строке состояния (ручной ввод и ошибки окна): `bad` — красным.
  const say = (text: string, kind: 'ok' | 'bad' | '' = '') => {
    status.className = kind ? `login-status ${kind}` : 'login-status';
    status.textContent = text;
  };
  const sayQr = (text: string, kind: 'ok' | 'bad' | '' = '') => {
    qrStatus.className = kind ? `qr-status ${kind}` : 'qr-status';
    qrStatus.textContent = text;
  };

  // Ошибка, оставшаяся с прошлого экрана (например, «Забыть токен» не дошёл до ядра).
  let shownError = getState().error;
  if (shownError) say(loginErrorText(shownError), 'bad');
  // Новая ошибка, пока экран открыт (масштаб не сохранился или не применился): сразу в строку состояния,
  // экран не пересоздаётся, вставленный токен остаётся.
  const unsubscribe = subscribe((state) => {
    if (state.error === shownError) return;
    shownError = state.error;
    if (shownError) say(loginErrorText(shownError), 'bad');
  });

  const stopPoll = () => {
    window.clearTimeout(pollTimer);
    pollTimer = 0;
  };

  const showQr = (qr: QrMatrix) => {
    qrFrame.className = 'qr-frame';
    qrFrame.replaceChildren(renderQrSvg(qr));
  };

  const schedulePoll = (mine: number, intervalMs: number) => {
    stopPoll();
    pollTimer = window.setTimeout(() => void pollQr(mine, intervalMs), intervalMs);
  };

  const pollQr = async (mine: number, intervalMs: number) => {
    if (destroyed || mine !== qrSeq || typeof api.pollQrLogin !== 'function') return;
    try {
      const res = await api.pollQrLogin();
      if (destroyed || mine !== qrSeq) return;
      if (res.kind === 'signedIn') {
        stopPoll();
        signIn(res.token);
        return;
      }
      if (res.kind === 'expired') {
        stopPoll();
        qrFrame.className = 'qr-frame is-expired';
        qrRefresh.hidden = false;
        sayQr(t('login.qrExpired'), 'bad');
        return;
      }
      if (res.qr) showQr(res.qr);
      sayQr(t(res.scanned ? 'login.qrScanned' : 'login.qrWaiting'), res.scanned ? 'ok' : '');
      schedulePoll(mine, intervalMs);
    } catch (e) {
      if (destroyed || mine !== qrSeq) return;
      stopPoll();
      qrFrame.className = 'qr-frame is-expired';
      qrRefresh.hidden = false;
      sayQr(loginErrorText(asUiError(e)), 'bad');
    }
  };

  const startQr = async () => {
    if (destroyed || typeof api.startQrLogin !== 'function') return;
    const mine = ++qrSeq;
    stopPoll();
    qrRefresh.hidden = true;
    qrFrame.className = 'qr-frame is-loading';
    qrFrame.replaceChildren();
    sayQr(t('login.qrLoading'));
    try {
      const challenge = await api.startQrLogin();
      if (destroyed || mine !== qrSeq) return;
      showQr(challenge.qr);
      sayQr(t('login.qrWaiting'));
      schedulePoll(mine, challenge.intervalMs);
    } catch (e) {
      if (destroyed || mine !== qrSeq) return;
      qrFrame.className = 'qr-frame is-expired';
      qrRefresh.hidden = false;
      sayQr(loginErrorText(asUiError(e)), 'bad');
    }
  };

  const switchLanguage = async () => {
    const error = await switchLang(getLang() === 'ru' ? 'en' : 'ru');
    if (error) say(errorText(error), 'bad');
  };

  // Каждая вставка проверяется в ядре; ответ на устаревший ввод отбрасывается.
  const check = async () => {
    const raw = field.value.trim();
    const mine = ++seq;
    info = null;
    next.disabled = true;
    status.className = 'login-status';
    status.textContent = raw ? t('login.checking') : '';
    if (!raw) return;
    try {
      const result = await api.setToken(raw);
      if (mine !== seq) return;
      info = result;
      status.textContent = t('login.ok', {
        id: result.steamidMasked,
        left: fmtTimeLeft(result.expiresAt, Date.now() / 1000),
      });
      status.classList.add('ok');
      next.disabled = false;
    } catch (e) {
      if (mine !== seq) return;
      status.textContent = loginErrorText(asUiError(e));
      status.classList.add('bad');
    }
  };

  field.addEventListener('input', () => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => void check(), 250);
  });
  next.addEventListener('click', () => {
    if (!info) return;
    field.value = '';
    signIn(info);
  });

  const lang = getLang();
  const el = h(
    'main',
    { class: 'login' },
    h(
      'div',
      { class: 'login-card' },
      h(
        'div',
        { class: 'login-head' },
        h('div', { class: 'brand' }, h('span', { class: 'logo' }, icon('stack-2')), t('app.name')),
        h(
          'button',
          { class: 'lang', type: 'button', 'aria-label': t('top.lang'), onclick: () => void switchLanguage() },
          lang.toUpperCase(),
        ),
      ),
      h('h1', { class: 'login-title' }, t('login.title')),
      h('p', { class: 'muted' }, t('login.lead')),
      h(
        'section',
        { class: 'qr-box' },
        qrFrame,
        h(
          'div',
          { class: 'qr-info' },
          h('ol', { class: 'steps' }, h('li', {}, t('login.qrStep1')), h('li', {}, t('login.qrStep2'))),
          qrStatus,
          qrRefresh,
        ),
      ),
      h(
        'details',
        { class: 'login-alt' },
        h('summary', {}, t('login.manualToggle')),
        h('p', { class: 'muted login-alt-hint' }, t('login.manualHint')),
        field,
        next,
      ),
      status,
      h(
        'section',
        { class: 'safe' },
        h('h2', {}, icon('shield-check'), t('login.safeTitle')),
        h('ul', {}, h('li', {}, t('login.safe1')), h('li', {}, t('login.safe2')), h('li', {}, t('login.safe3'))),
      ),
      h('p', { class: 'disclaimer' }, t('app.disclaimer')),
    ),
  );

  void startQr();

  return {
    el,
    destroy: () => {
      destroyed = true;
      window.clearTimeout(timer);
      stopPoll();
      unsubscribe();
      if (typeof api.cancelQrLogin === 'function') void api.cancelQrLogin().catch(() => {});
    },
  };
}
