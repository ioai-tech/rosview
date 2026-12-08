import { describe, expect, it } from 'vitest';
import { themeTokenProperties } from './themeTokens';

describe('themeTokenProperties', () => {
  it('maps light base tokens to CSS properties', () => {
    expect(
      themeTokenProperties(
        {
          primary: '#16a34a',
          primaryForeground: '#ffffff',
          radius: '6px',
          fontFamily: 'Inter, sans-serif',
        },
        'light',
      ),
    ).toEqual({
      '--primary': '#16a34a',
      '--primary-foreground': '#ffffff',
      '--radius': '6px',
      'font-family': 'Inter, sans-serif',
    });
  });

  it('overlays dark overrides in dark scheme while preserving base tokens', () => {
    expect(
      themeTokenProperties(
        {
          primary: '#16a34a',
          radius: '6px',
          dark: {
            primary: '#22c55e',
          },
        },
        'dark',
      ),
    ).toEqual({
      '--primary': '#22c55e',
      '--radius': '6px',
    });
  });

  it('ignores empty or undefined tokens', () => {
    expect(themeTokenProperties(undefined, 'dark')).toEqual({});
    expect(themeTokenProperties({ primary: '   ' }, 'light')).toEqual({});
  });
});
