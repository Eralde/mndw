const COUNTDOWN_SECONDS = 30;
const RETRY_MS = 1500;

type DemoLocale = 'en' | 'ru';

/**
 * A plugin gets this from its translator (`t('stale.message', {time})` from `ctx.i18n`); the demo keeps a tiny
 * catalog so the page can show the same notice in two languages.
 */
const CATALOG = {
  en: {
    stale: (time: string, attempt: number): string =>
      attempt === 0
        ? `Showing data from ${time}. The device did not answer.`
        : `Showing data from ${time}. The device still did not answer (attempt ${attempt}).`,
    updated: (time: string): string => `Updated at ${time}.`,
    next: (seconds: string): string[] => ['Next attempt in ', seconds, ' s'],
    retry: 'Retry now',
    other: 'Русский',
  },
  ru: {
    stale: (time: string, attempt: number): string =>
      attempt === 0
        ? `Показаны данные на ${time}. Устройство не ответило.`
        : `Показаны данные на ${time}. Устройство снова не ответило (попытка ${attempt}).`,
    updated: (time: string): string => `Обновлено в ${time}.`,
    next: (seconds: string): string[] => ['Следующая попытка через ', seconds, ' с'],
    retry: 'Повторить',
    other: 'English',
  },
} as const;

function initialLocale(): DemoLocale {
  return document.documentElement.lang.toLowerCase().startsWith('ru') ? 'ru' : 'en';
}

/**
 * The caller owns everything that changes: the locale, the timestamp, the countdown, the retry and its busy state.
 * The notice only presents them. The message is announced when it changes; the countdown in `details` is not.
 * Retry alternates between a failed attempt (warning, message changes) and a success (info, message changes).
 */
export function mount(root: HTMLElement): () => void {
  const switcher = document.createElement('mndw-button');
  const notice = document.createElement('mndw-status-notice');
  const message = document.createElement('span');
  const details = document.createElement('span');
  const retry = document.createElement('mndw-button');
  let locale = initialLocale();
  let remaining = COUNTDOWN_SECONDS;
  let lastSuccess = new Date();
  let attempt = 0;
  let succeeded = false;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;

  const formatTime = (date: Date): string =>
    date.toLocaleTimeString(locale, {hour: '2-digit', minute: '2-digit', second: '2-digit'});

  const showMessage = (): void => {
    message.textContent = succeeded
      ? CATALOG[locale].updated(formatTime(lastSuccess))
      : CATALOG[locale].stale(formatTime(lastSuccess), attempt);
    notice.tone = succeeded ? 'info' : 'warning';
  };

  const showCountdown = (): void => {
    details.replaceChildren(...CATALOG[locale].next(String(remaining)));
  };

  const showLocale = (): void => {
    showMessage();
    showCountdown();

    retry.textContent = CATALOG[locale].retry;
    switcher.textContent = CATALOG[locale].other;
    switcher.lang = locale === 'en' ? 'ru' : 'en';
  };

  switcher.size = 'sm';
  switcher.variant = 'ghost';
  details.slot = 'details';
  retry.slot = 'actions';
  retry.size = 'sm';
  retry.variant = 'ghost';

  showLocale();
  notice.append(message, details, retry);
  root.append(switcher, notice);

  const tick = setInterval(
    () => {
      remaining = remaining > 0 ? remaining - 1 : COUNTDOWN_SECONDS;

      showCountdown();
    },
    1000,
  );

  switcher.addEventListener(
    'click',
    () => {
      locale = locale === 'en' ? 'ru' : 'en';

      showLocale();
    },
  );

  retry.addEventListener(
    'click',
    () => {
      retry.disabled = true;

      retry.setAttribute('aria-busy', 'true');
      clearTimeout(retryTimer);

      retryTimer = setTimeout(
        () => {
          succeeded = !succeeded;
          attempt = succeeded ? 0 : attempt + 1;

          if (succeeded) {
            lastSuccess = new Date();
          }

          remaining = COUNTDOWN_SECONDS;

          showMessage();
          showCountdown();

          retry.disabled = false;

          retry.removeAttribute('aria-busy');
        },
        RETRY_MS,
      );
    },
  );

  return () => {
    clearInterval(tick);
    clearTimeout(retryTimer);
  };
}
