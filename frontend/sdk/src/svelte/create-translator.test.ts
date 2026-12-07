import {get} from 'svelte/store';
import {Observable} from 'rxjs';
import {describe, expect, it, vi} from 'vitest';
import {createTestI18n} from '../testing/i18n.js';
import {createTranslator} from './create-translator.js';

describe('createTranslator', () => {
  it('publishes a translator snapshot after locale changes', () => {
    const i18n = createTestI18n({message: 'Hello'}, 'en');
    const store = createTranslator(i18n);
    const values: string[] = [];
    const unsubscribe = store.subscribe((translator) => {
      values.push(`${translator.locale}:${translator.t('message')}`);
    });

    i18n.setLocale('ru', {message: 'Привет'});

    expect(values).toEqual(['en:Hello', 'ru:Привет']);
    expect(get(store).formatNumber(1234.5)).toBe(i18n.formatNumber(1234.5));
    unsubscribe();
  });

  it('formats durations and sizes in the locale of the latest snapshot', () => {
    const i18n = createTestI18n({}, 'en');
    const store = createTranslator(i18n);
    const unsubscribe = store.subscribe(() => {});

    expect(get(store).formatDuration(1672, {style: 'long'})).toBe('27 minutes, 52 seconds');
    expect(get(store).formatBytes(1500)).toBe('1.5 kB');
    expect(get(store).formatSpeed(1500)).toBe('1.5 Kb/s');

    i18n.setLocale('ru', {});

    expect(get(store).formatDuration(1672, {style: 'long'})).toBe('27 минут 52 секунды');
    expect(get(store).formatBytes(1500)).toBe('1,5 кБ');
    expect(get(store).formatSpeed(1500)).toBe('1,5 кбит/с');
    unsubscribe();
  });

  it('registers lazily and removes the host callback after the last unsubscribe', () => {
    const source = createTestI18n({message: 'Hello'});
    const subscribe = vi.fn();
    const locale$ = new Observable<string>((subscriber) => {
      subscribe();

      const subscription = source.locale$.subscribe(subscriber);

      return () => subscription.unsubscribe();
    });
    const i18n = {...source, locale$};
    const store = createTranslator(i18n);

    expect(subscribe).not.toHaveBeenCalled();

    const first = store.subscribe(() => {});
    const second = store.subscribe(() => {});

    expect(subscribe).toHaveBeenCalledTimes(1);
    first();
    expect(subscribe).toHaveBeenCalledTimes(1);
    second();
  });
});
