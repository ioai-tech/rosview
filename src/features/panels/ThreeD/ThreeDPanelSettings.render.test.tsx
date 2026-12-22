/**
 * @vitest-environment happy-dom
 */
import React, { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { IntlProvider } from 'react-intl';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getRosViewMessages } from '@/shared/intl/loadRosViewMessages';
import { UrdfMeshBaseProvider } from '@/shared/ros/urdfMeshBase';
import { defaultThreeDConfig, type ThreeDConfig } from './defaults';
import { ThreeDPanelSettings } from './ThreeDPanelSettings';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

describe('ThreeDPanelSettings URDF mesh base URL', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
  });

  it('allows entering, validating, applying, and clearing a custom mesh base URL', () => {
    let latestConfig = defaultThreeDConfig();

    const Harness: React.FC<{ hostBaseUrl?: string }> = ({ hostBaseUrl }) => {
      const [config, setConfig] = useState<ThreeDConfig>(() => defaultThreeDConfig());
      const handleSetConfig = (next: ThreeDConfig) => {
        latestConfig = next;
        setConfig(next);
      };
      return (
        <UrdfMeshBaseProvider baseUrl={hostBaseUrl}>
          <IntlProvider locale="en" defaultLocale="en" messages={getRosViewMessages('en')}>
            <ThreeDPanelSettings
              panelId="3D!1"
              config={config}
              setConfig={handleSetConfig}
              topics={[]}
            />
          </IntlProvider>
        </UrdfMeshBaseProvider>
      );
    };

    act(() => {
      root.render(<Harness hostBaseUrl="https://host.example.com/resources/" />);
    });

    // Shows inherited host default when per-panel meshBaseUrl is empty
    expect(container.textContent).toContain('Using host/environment default: https://host.example.com/resources');

    const input = container.querySelector<HTMLInputElement>('input[aria-label="Mesh base URL"]');
    expect(input).not.toBeNull();
    const findButton = (label: string) =>
      Array.from(container.querySelectorAll('button')).find((btn) => btn.textContent?.trim() === label);

    // Rejects invalid scheme without mutating config
    act(() => {
      setInputValue(input!, 'ftp://invalid.example.com/meshes');
    });
    act(() => {
      findButton('Apply')?.click();
    });
    expect(latestConfig.urdf.meshBaseUrl).toBe('');
    expect(container.textContent).toContain('Enter a valid http://, https://, or /path base URL.');

    // Applies valid URL (stripped of trailing slash) and hides inherited hint
    act(() => {
      setInputValue(input!, 'https://custom.local/urdf/');
    });
    act(() => {
      findButton('Apply')?.click();
    });
    expect(latestConfig.urdf.meshBaseUrl).toBe('https://custom.local/urdf');
    expect(container.textContent).not.toContain('Using host/environment default:');

    // Clears back to empty
    act(() => {
      findButton('Clear')?.click();
    });
    expect(latestConfig.urdf.meshBaseUrl).toBe('');
    expect(input!.value).toBe('');
  });
});
