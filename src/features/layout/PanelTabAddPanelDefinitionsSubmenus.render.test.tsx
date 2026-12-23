/**
 * @vitest-environment happy-dom
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { IntlProvider } from 'react-intl';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getRosViewMessages } from '@/shared/intl/loadRosViewMessages';
import { DropdownMenu, DropdownMenuContent } from '@/shared/ui/dropdown-menu';
import { PanelTabAddPanelDefinitionsSubmenus } from './PanelTabAddPanelDefinitionsSubmenus';
import type { PanelDefinition } from '../panels/framework';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('PanelTabAddPanelDefinitionsSubmenus', () => {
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

  it('sizes SubTrigger trailing chevron icons to match submenu icons (size-3.5)', async () => {
    const definitions = [
      { type: 'RawMessages', defaultTitle: 'Raw' },
      { type: 'Image', defaultTitle: 'Image' },
    ] as PanelDefinition<unknown>[];

    await act(async () => {
      root.render(
        <IntlProvider locale="en" messages={getRosViewMessages('en')}>
          <DropdownMenu open>
            <DropdownMenuContent>
              <PanelTabAddPanelDefinitionsSubmenus
                definitions={definitions}
                formatMessage={(d) =>
                  typeof d.defaultMessage === 'string' ? d.defaultMessage : String(d.id)
                }
                onPlacement={vi.fn()}
              />
            </DropdownMenuContent>
          </DropdownMenu>
        </IntlProvider>,
      );
    });

    const trigger = document.querySelector('[data-testid="panel-tab-add-type-Image"]');
    expect(trigger).not.toBeNull();

    const svgs = trigger!.querySelectorAll('svg');
    expect(svgs).toHaveLength(2);
    const [leadingIcon, trailingChevron] = svgs;

    expect(leadingIcon.getAttribute('class')).toContain('h-3.5');
    expect(leadingIcon.getAttribute('class')).toContain('w-3.5');
    expect(trailingChevron.getAttribute('class')).toContain('size-3.5');
    expect(trailingChevron.getAttribute('class')).toContain('shrink-0');
  });
});
