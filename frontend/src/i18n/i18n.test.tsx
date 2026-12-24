/**
 * Tests for the react-i18next setup: locale switching, English fallback,
 * the organization-override merge function, reactive RTL `dir`, and keys that
 * the code and the four language files must share.
 */

import * as fs from 'fs';
import * as path from 'path';
import React from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import * as fs from 'fs';
import * as path from 'path';
import { useTranslation } from 'react-i18next';
import i18n, { isRtl, isSupportedLocale, SUPPORTED_LOCALES } from './index';
import { applyOrganizationOverrides } from './organizationOverrides';
import DirectionSync from './DirectionSync';
import { configureBootstrapStylesheets } from './bootstrapStylesheet';
import ar from './locales/ar/translation.json';
import en from './locales/en/translation.json';
import es from './locales/es/translation.json';
import italian from './locales/it/translation.json';

const Probe: React.FC = () => {
  const { t, i18n: instance } = useTranslation();
  return (
    <div>
      <span data-testid="locale">{instance.language}</span>
      <span data-testid="signin">{t('auth.signIn')}</span>
      <span data-testid="missing">{t('this.key.does.not.exist')}</span>
      <button onClick={() => void instance.changeLanguage('it')}>switch-it</button>
      <button onClick={() => void instance.changeLanguage('ar')}>switch-ar</button>
      <button onClick={() => void instance.changeLanguage('es')}>switch-es</button>
      <button onClick={() => void instance.changeLanguage('en')}>switch-en</button>
    </div>
  );
};

describe('isRtl / isSupportedLocale', () => {
  it('flags Arabic as RTL and English/Italian as LTR', () => {
    expect(isRtl('ar')).toBe(true);
    expect(isRtl('en')).toBe(false);
    expect(isRtl('it')).toBe(false);
  });

  it('recognizes only the shipped locales as supported', () => {
    expect(isSupportedLocale('en')).toBe(true);
    expect(isSupportedLocale('it')).toBe(true);
    expect(isSupportedLocale('ar')).toBe(true);
    expect(isSupportedLocale('es')).toBe(true);
    expect(isSupportedLocale('fr')).toBe(false);
  });
});

describe('translation keys', () => {
  const src = path.join(__dirname, '..');
  const code = fs
    .readdirSync(src, { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.tsx?$/.test(file) && !file.includes('.test.'))
    .map((file) => fs.readFileSync(path.join(src, file), 'utf8'))
    .join('\n');
  /** The keys the code can name: i18next adds the plural form itself. */
  const keysOf = (texts: object) =>
    Array.from(new Set(Object.keys(texts).map((key) => key.replace(/_(zero|one|two|few|many|other)$/, ''))));

  it('are all used by the code', () => {
    const quoted = new Set((code.match(/['"`][\w.-]+['"`]/g) ?? []).map((key) => key.slice(1, -1)));
    // As in `timeOff.types.${type}`: the whole group counts as used.
    const built = (code.match(/`[\w.-]+\.\$\{/g) ?? []).map((start) => start.slice(1, -2));
    const unused = keysOf(en).filter((key) => !quoted.has(key) && !built.some((group) => key.startsWith(group)));
    expect(unused).toEqual([]);
  });

  it('exist when the code asks for them', () => {
    const asked = (code.match(/\bt\(\s*'[^']+'/g) ?? []).map((call) => call.slice(call.indexOf("'") + 1, -1));
    const known = new Set(keysOf(en));
    expect(asked.filter((key) => !known.has(key))).toEqual([]);
  });

  it.each([['it', italian], ['es', es], ['ar', ar]])('are the same in %s as in English', (_locale, texts) => {
    expect(keysOf(texts).sort()).toEqual(keysOf(en).sort());
  });
});

describe('locale switching + fallback', () => {
  afterEach(async () => {
    await i18n.changeLanguage('en');
  });

  it('renders the English string by default', async () => {
    await i18n.changeLanguage('en');
    render(<Probe />);
    expect(screen.getByTestId('signin')).toHaveTextContent('Sign In');
  });

  it('switches locales and updates the rendered text', async () => {
    render(<Probe />);
    await userEvent.click(screen.getByText('switch-it'));
    await waitFor(() => expect(screen.getByTestId('locale')).toHaveTextContent('it'));
    expect(screen.getByTestId('signin')).toHaveTextContent('Accedi');
  });

  it('switches to Spanish and updates the rendered text', async () => {
    render(<Probe />);
    await userEvent.click(screen.getByText('switch-es'));
    await waitFor(() => expect(screen.getByTestId('locale')).toHaveTextContent('es'));
    expect(screen.getByTestId('signin')).toHaveTextContent('Iniciar sesión');
  });

  it('falls back to the key itself when no locale has the key (no Italian override exists)', async () => {
    render(<Probe />);
    expect(screen.getByTestId('missing')).toHaveTextContent('this.key.does.not.exist');
  });
});

describe('the texts the code asks for', () => {
  const src = path.join(__dirname, '..');
  const asked = (fs.readdirSync(src, { recursive: true }) as string[])
    .filter((file) => /\.tsx?$/.test(file) && !/\.test\.|^i18n/.test(file))
    .flatMap((file) => fs.readFileSync(path.join(src, file), 'utf8').match(/(?<=\bt\(\s*')[\w.]+(?=')/g) ?? []);

  it.each(SUPPORTED_LOCALES)('exist in %s', (locale) => {
    // A text with a count is stored once per plural form.
    const texts = Object.keys(i18n.getResourceBundle(locale, 'translation')).flatMap((key) => [key, key.replace(/_[a-z]+$/, '')]);
    const known = new Set(texts);
    expect(asked.length).toBeGreaterThan(1000);
    expect(asked.filter((key) => !known.has(key))).toEqual([]);
  });
});

describe('applyOrganizationOverrides', () => {
  afterEach(() => {
    // Restore the base English catalog so later tests are not affected.
    i18n.addResourceBundle('en', 'translation', { 'auth.signIn': 'Sign In' }, true, true);
  });

  it('is a no-op when overrides is empty or missing', () => {
    const before = i18n.getResource('en', 'translation', 'auth.signIn');
    applyOrganizationOverrides('en', undefined);
    applyOrganizationOverrides('en', {});
    expect(i18n.getResource('en', 'translation', 'auth.signIn')).toBe(before);
  });

  it('overwrites a base key and is reflected by a mounted useTranslation() consumer', async () => {
    render(<Probe />);
    expect(screen.getByTestId('signin')).toHaveTextContent('Sign In');

    applyOrganizationOverrides('en', { 'auth.signIn': 'Log In (Acme Corp)' });

    await waitFor(() =>
      expect(screen.getByTestId('signin')).toHaveTextContent('Log In (Acme Corp)')
    );
  });
});

describe('DirectionSync', () => {
  afterEach(async () => {
    await i18n.changeLanguage('en');
  });

  it('sets dir="ltr" for English', async () => {
    await i18n.changeLanguage('en');
    render(<DirectionSync />);
    await waitFor(() => expect(document.documentElement.getAttribute('dir')).toBe('ltr'));
    expect(document.documentElement.getAttribute('lang')).toBe('en');
  });

  it('reactively sets dir="rtl" when the locale changes to Arabic', async () => {
    render(<DirectionSync />);
    await waitFor(() => expect(document.documentElement.getAttribute('dir')).toBe('ltr'));

    await i18n.changeLanguage('ar');

    await waitFor(() => expect(document.documentElement.getAttribute('dir')).toBe('rtl'));
    expect(document.documentElement.getAttribute('lang')).toBe('ar');
  });

  /**
   * #845: `dir="rtl"` alone does not mirror Bootstrap — its LTR build defines
   * `.ms-*`/`.me-*` as physical margins. The RTL build has to be the one
   * loaded while the document is right-to-left.
   */
  it('swaps in the matching Bootstrap build for the direction', async () => {
    configureBootstrapStylesheets({ ltr: '/bootstrap.ltr.css', rtl: '/bootstrap.rtl.css' });
    const hrefs = () =>
      Array.from(document.head.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')).map((l) =>
        l.getAttribute('href')
      );
    render(<DirectionSync />);
    await waitFor(() => expect(hrefs()).toContain('/bootstrap.ltr.css'));

    await i18n.changeLanguage('ar');

    await waitFor(() => expect(hrefs()).toContain('/bootstrap.rtl.css'));
  });
});
