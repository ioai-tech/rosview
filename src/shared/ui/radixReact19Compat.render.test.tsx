/**
 * @vitest-environment happy-dom
 */
import { Activity, memo, Profiler, StrictMode, useEffect, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { Presence } from '@radix-ui/react-presence';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from './collapsible';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from './dropdown-menu';
import {
  Menubar,
  MenubarContent,
  MenubarItem,
  MenubarMenu,
  MenubarTrigger,
} from './menubar';
import { Popover, PopoverContent, PopoverTrigger } from './popover';
import { Tabs, TabsContent, TabsList, TabsTrigger } from './tabs';
import { RosViewProvider } from '@/features/viewer/RosViewProvider';

async function waitForCondition(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe('Radix primitives React 19 commit-phase stability (issue #126)', () => {
  let container: HTMLDivElement;
  let root: Root;
  let uncaughtErrors: Error[];

  beforeEach(() => {
    container = document.createElement('div');
    container.id = 'rosview-root';
    document.body.appendChild(container);
    uncaughtErrors = [];
    root = createRoot(container, {
      onUncaughtError(err) {
        uncaughtErrors.push(err instanceof Error ? err : new Error(String(err)));
      },
    });
  });

  afterEach(async () => {
    root.unmount();
    await new Promise((resolve) => setTimeout(resolve, 0));
    container.remove();
    vi.restoreAllMocks();
  });

  it('mounts closed Menubar, Tabs, DropdownMenu, Popover, and Collapsible in a single commit', async () => {
    let menubarCommits = 0;
    let tabsCommits = 0;
    let dropdownCommits = 0;
    let popoverCommits = 0;
    let collapsibleCommits = 0;

    root.render(
      <div>
        <Profiler
          id="menubar"
          onRender={() => {
            menubarCommits += 1;
          }}
        >
          <Menubar data-testid="single-commit-menubar">
            <MenubarMenu value="file">
              <MenubarTrigger type="button">File</MenubarTrigger>
              <MenubarContent>
                <MenubarItem>Open</MenubarItem>
              </MenubarContent>
            </MenubarMenu>
          </Menubar>
        </Profiler>

        <Menubar data-testid="disabled-menubar">
          <MenubarMenu value="disabled">
            <MenubarTrigger type="button" disabled>
              Disabled
            </MenubarTrigger>
            <MenubarContent>
              <MenubarItem>Nope</MenubarItem>
            </MenubarContent>
          </MenubarMenu>
        </Menubar>

        <Profiler
          id="tabs"
          onRender={() => {
            tabsCommits += 1;
          }}
        >
          <Tabs defaultValue="a">
            <TabsList data-testid="single-commit-tablist">
              <TabsTrigger value="a">Tab A</TabsTrigger>
              <TabsTrigger value="b">Tab B</TabsTrigger>
            </TabsList>
            <TabsContent value="a">Panel A</TabsContent>
          </Tabs>
        </Profiler>

        <Profiler
          id="dropdown"
          onRender={() => {
            dropdownCommits += 1;
          }}
        >
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button type="button" data-testid="closed-dropdown-trigger">
                Open dropdown
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem>Action</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </Profiler>

        <Profiler
          id="popover"
          onRender={() => {
            popoverCommits += 1;
          }}
        >
          <Popover>
            <PopoverTrigger asChild>
              <button type="button">Open popover</button>
            </PopoverTrigger>
            <PopoverContent>Details</PopoverContent>
          </Popover>
        </Profiler>

        <Profiler
          id="collapsible"
          onRender={() => {
            collapsibleCommits += 1;
          }}
        >
          <Collapsible open={false}>
            <CollapsibleTrigger asChild>
              <button type="button">Toggle</button>
            </CollapsibleTrigger>
            <CollapsibleContent>Hidden content</CollapsibleContent>
          </Collapsible>
        </Profiler>
      </div>,
    );

    await waitForCondition(() => container.querySelector('[data-testid="closed-dropdown-trigger"]') !== null);
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(uncaughtErrors).toEqual([]);
    // RovingFocusGroup still syncs DOM tabIndex without scheduling a second commit.
    expect(container.querySelector<HTMLElement>('[data-testid="single-commit-menubar"]')?.tabIndex).toBe(0);
    expect(container.querySelector<HTMLElement>('[data-testid="disabled-menubar"]')?.tabIndex).toBe(-1);
    expect(container.querySelector<HTMLElement>('[data-testid="single-commit-tablist"]')?.tabIndex).toBe(0);
    // React's non-profiling production build skips Profiler.onRender (0 calls);
    // in dev/profiling builds each closed primitive must mount in exactly 1 commit.
    if (process.env.NODE_ENV !== 'production') {
      expect(menubarCommits).toBe(1);
      expect(tabsCommits).toBe(1);
      expect(dropdownCommits).toBe(1);
      expect(popoverCommits).toBe(1);
      expect(collapsibleCommits).toBe(1);
    }
  });

  it('does not hit React 19 nested update limit (#185) when mounting 80 Menubar menus from effects', async () => {
    const MemoMenubarItem = memo(function MemoMenubarItem({ index }: { index: number }) {
      return (
        <MenubarMenu value={`menu-${index}`}>
          <MenubarTrigger type="button">Menu {index}</MenubarTrigger>
          <MenubarContent>
            <MenubarItem>Item {index}</MenubarItem>
          </MenubarContent>
        </MenubarMenu>
      );
    });

    function GrowingMenubar({ total }: { total: number }) {
      const [count, setCount] = useState(1);
      useEffect(() => {
        if (count < total) {
          setCount((prev) => prev + 1);
        }
      }, [count, total]);

      return (
        <Menubar>
          {Array.from({ length: count }, (_, index) => (
            <MemoMenubarItem key={index} index={index} />
          ))}
        </Menubar>
      );
    }

    root.render(<GrowingMenubar total={80} />);
    await waitForCondition(
      () => uncaughtErrors.length > 0 || container.querySelectorAll('button[role="menuitem"]').length === 80,
    );

    expect(uncaughtErrors).toEqual([]);
    expect(container.querySelectorAll('button[role="menuitem"]')).toHaveLength(80);
  }, 15_000);

  it('does not hit React 19 nested update limit (#185) when mounting 80 DropdownMenu rows from effects', async () => {
    const MemoTopicMenuRow = memo(function MemoTopicMenuRow({ index }: { index: number }) {
      return (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <button type="button" data-testid="topic-menu-btn">
              Topic {index}
            </button>
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem>Copy topic {index}</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      );
    });

    function GrowingTopicMenus({ total }: { total: number }) {
      const [count, setCount] = useState(1);
      useEffect(() => {
        if (count < total) {
          setCount((prev) => prev + 1);
        }
      }, [count, total]);

      return (
        <div>
          {Array.from({ length: count }, (_, index) => (
            <MemoTopicMenuRow key={index} index={index} />
          ))}
        </div>
      );
    }

    root.render(<GrowingTopicMenus total={80} />);
    await waitForCondition(
      () => uncaughtErrors.length > 0 || container.querySelectorAll('[data-testid="topic-menu-btn"]').length === 80,
    );

    expect(uncaughtErrors).toEqual([]);
    expect(container.querySelectorAll('[data-testid="topic-menu-btn"]')).toHaveLength(80);
  }, 15_000);

  it('does not hit React 19 nested update limit (#185) when mounting 80 Collapsibles from effects', async () => {
    const MemoCollapsibleRow = memo(function MemoCollapsibleRow({ index }: { index: number }) {
      return (
        <Collapsible open={false}>
          <CollapsibleTrigger asChild>
            <button type="button" data-testid="collapsible-btn">
              Section {index}
            </button>
          </CollapsibleTrigger>
          <CollapsibleContent>Body {index}</CollapsibleContent>
        </Collapsible>
      );
    });

    function GrowingCollapsibles({ total }: { total: number }) {
      const [count, setCount] = useState(1);
      useEffect(() => {
        if (count < total) {
          setCount((prev) => prev + 1);
        }
      }, [count, total]);

      return (
        <div>
          {Array.from({ length: count }, (_, index) => (
            <MemoCollapsibleRow key={index} index={index} />
          ))}
        </div>
      );
    }

    root.render(<GrowingCollapsibles total={80} />);
    await waitForCondition(
      () => uncaughtErrors.length > 0 || container.querySelectorAll('[data-testid="collapsible-btn"]').length === 80,
    );

    expect(uncaughtErrors).toEqual([]);
    expect(container.querySelectorAll('[data-testid="collapsible-btn"]')).toHaveLength(80);
  }, 15_000);

  it('still anchors and renders MenubarContent and DropdownMenuContent when opened after closed mount', async () => {
    function ControlledMenus({ open }: { open: boolean }) {
      return (
        <div>
          <Menubar value={open ? 'file' : ''}>
            <MenubarMenu value="file">
              <MenubarTrigger type="button" data-testid="menubar-trigger">
                File
              </MenubarTrigger>
              <MenubarContent>
                <MenubarItem>Open recording</MenubarItem>
              </MenubarContent>
            </MenubarMenu>
          </Menubar>

          <DropdownMenu open={open}>
            <DropdownMenuTrigger asChild>
              <button type="button" data-testid="dropdown-trigger">
                Topic actions
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem>Copy topic name</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      );
    }

    root.render(<ControlledMenus open={false} />);
    await waitForCondition(() => container.querySelector('[data-testid="menubar-trigger"]') !== null);

    const menubarTrigger = container.querySelector<HTMLButtonElement>('[data-testid="menubar-trigger"]');
    const dropdownTrigger = container.querySelector<HTMLButtonElement>('[data-testid="dropdown-trigger"]');
    expect(menubarTrigger).not.toBeNull();
    expect(dropdownTrigger).not.toBeNull();

    const menubarRectSpy = vi.spyOn(menubarTrigger!, 'getBoundingClientRect');
    const dropdownRectSpy = vi.spyOn(dropdownTrigger!, 'getBoundingClientRect');

    root.render(<ControlledMenus open={true} />);
    await waitForCondition(
      () =>
        container.textContent.includes('Open recording') &&
        container.textContent.includes('Copy topic name'),
    );

    expect(uncaughtErrors).toEqual([]);
    expect(menubarRectSpy).toHaveBeenCalled();
    expect(dropdownRectSpy).toHaveBeenCalled();
  });

  it('does not hit React 19 nested update limit (#185) when mounting 80 separate Menubar or Tabs instances', async () => {
    const MemoGroupRow = memo(function MemoGroupRow({ index }: { index: number }) {
      return (
        <div>
          <Menubar data-testid="sep-menubar">
            <MenubarMenu value={`m-${index}`}>
              <MenubarTrigger type="button">Bar {index}</MenubarTrigger>
              <MenubarContent>
                <MenubarItem>Action {index}</MenubarItem>
              </MenubarContent>
            </MenubarMenu>
          </Menubar>
          <Tabs defaultValue="a" data-testid="sep-tabs">
            <TabsList>
              <TabsTrigger value="a">A</TabsTrigger>
            </TabsList>
            <TabsContent value="a">Body</TabsContent>
          </Tabs>
        </div>
      );
    });

    function GrowingGroups({ total }: { total: number }) {
      const [count, setCount] = useState(1);
      useEffect(() => {
        if (count < total) {
          setCount((prev) => prev + 1);
        }
      }, [count, total]);

      return (
        <div>
          {Array.from({ length: count }, (_, index) => (
            <MemoGroupRow key={index} index={index} />
          ))}
        </div>
      );
    }

    root.render(<GrowingGroups total={80} />);
    await waitForCondition(
      () => uncaughtErrors.length > 0 || container.querySelectorAll('[data-testid="sep-menubar"]').length === 80,
    );

    expect(uncaughtErrors).toEqual([]);
    expect(container.querySelectorAll('[data-testid="sep-menubar"]')).toHaveLength(80);
    expect(container.querySelectorAll('[data-testid="sep-tabs"]')).toHaveLength(80);
  }, 15_000);

  it('does not loop when triggers receive unstable inline ref callbacks while closed or open', async () => {
    let latestMenubarButton: HTMLButtonElement | null = null;
    let latestDropdownButton: HTMLButtonElement | null = null;

    function ReRenderingHost({ open, total }: { open: boolean; total: number }) {
      const [tick, setTick] = useState(0);
      useEffect(() => {
        if (tick < total) {
          setTick((prev) => prev + 1);
        }
      }, [tick, total]);

      return (
        <div data-tick={tick}>
          <Menubar value={open ? 'file' : ''}>
            <MenubarMenu value="file">
              <MenubarTrigger
                type="button"
                ref={(el) => {
                  latestMenubarButton = el;
                }}
              >
                File {tick}
              </MenubarTrigger>
              <MenubarContent>
                <MenubarItem>Open</MenubarItem>
              </MenubarContent>
            </MenubarMenu>
          </Menubar>

          <DropdownMenu open={open}>
            <DropdownMenuTrigger asChild>
              <button
                type="button"
                ref={(el) => {
                  latestDropdownButton = el;
                }}
              >
                Actions {tick}
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem>Copy</DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      );
    }

    root.render(<ReRenderingHost open={false} total={70} />);
    await waitForCondition(
      () => uncaughtErrors.length > 0 || container.querySelector('[data-tick="70"]') !== null,
    );
    expect(uncaughtErrors).toEqual([]);
    expect(latestMenubarButton).not.toBeNull();
    expect(latestDropdownButton).not.toBeNull();

    root.render(<ReRenderingHost open={true} total={140} />);
    await waitForCondition(
      () => uncaughtErrors.length > 0 || container.querySelector('[data-tick="140"]') !== null,
    );
    expect(uncaughtErrors).toEqual([]);
  });

  it('preserves Presence CSS exit animations and mid-exit cancellation under React.StrictMode', async () => {
    vi.spyOn(window, 'getComputedStyle').mockImplementation(
      (element) => (element as HTMLElement).style,
    );

    function Animated({ present }: { present: boolean }) {
      return (
        <Presence present={present}>
          <div data-testid="animated-node" style={{ animationName: present ? 'enter' : 'exit' }} />
        </Presence>
      );
    }

    // 1. Exit animation keeps node mounted until animationend fires (under StrictMode).
    root.render(
      <StrictMode>
        <Animated present={true} />
      </StrictMode>,
    );
    await waitForCondition(() => container.querySelector('[data-testid="animated-node"]') !== null);

    root.render(
      <StrictMode>
        <Animated present={false} />
      </StrictMode>,
    );
    await new Promise((resolve) => setTimeout(resolve, 30));
    const exitingNode = container.querySelector('[data-testid="animated-node"]');
    expect(exitingNode).not.toBeNull();

    exitingNode!.dispatchEvent(Object.assign(new Event('animationend'), { animationName: 'exit' }));
    await waitForCondition(() => container.querySelector('[data-testid="animated-node"]') === null);

    // 2. Becoming present again mid-exit cancels unmount and keeps node mounted.
    root.render(
      <StrictMode>
        <Animated present={true} />
      </StrictMode>,
    );
    await waitForCondition(() => container.querySelector('[data-testid="animated-node"]') !== null);
    root.render(
      <StrictMode>
        <Animated present={false} />
      </StrictMode>,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    root.render(
      <StrictMode>
        <Animated present={true} />
      </StrictMode>,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));

    const reopenedNode = container.querySelector('[data-testid="animated-node"]');
    expect(reopenedNode).not.toBeNull();
    reopenedNode!.dispatchEvent(Object.assign(new Event('animationcancel'), { animationName: 'exit' }));
    reopenedNode!.dispatchEvent(Object.assign(new Event('animationend'), { animationName: 'enter' }));
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(uncaughtErrors).toEqual([]);
    expect(container.querySelector('[data-testid="animated-node"]')).toBe(reopenedNode);
  });

  it('preserves explicit tabIndex on Menubar (asChild RovingFocusGroup)', async () => {
    root.render(
      <Menubar tabIndex={2} data-testid="explicit-tabindex-menubar">
        <MenubarMenu value="file">
          <MenubarTrigger type="button">File</MenubarTrigger>
          <MenubarContent>
            <MenubarItem>Open</MenubarItem>
          </MenubarContent>
        </MenubarMenu>
      </Menubar>,
    );

    await waitForCondition(
      () => container.querySelector('[data-testid="explicit-tabindex-menubar"]') !== null,
    );
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(uncaughtErrors).toEqual([]);
    expect(
      container.querySelector<HTMLElement>('[data-testid="explicit-tabindex-menubar"]')?.tabIndex,
    ).toBe(2);
  });

  it('mounts and remounts RosViewProvider 65 times from effects without commit-phase ref setState (#185)', async () => {
    function RemountingProvider({ total }: { total: number }) {
      const [tick, setTick] = useState(0);
      useEffect(() => {
        if (tick < total) {
          setTick((prev) => prev + 1);
        }
      }, [tick, total]);

      return (
        <div data-provider-tick={tick}>
          <RosViewProvider key={tick} theme="dark" language="en" themeTokens={{ primary: '#123456' }}>
            <Menubar>
              <MenubarMenu value="file">
                <MenubarTrigger type="button">File {tick}</MenubarTrigger>
                <MenubarContent>
                  <MenubarItem>Open</MenubarItem>
                </MenubarContent>
              </MenubarMenu>
            </Menubar>
          </RosViewProvider>
        </div>
      );
    }

    root.render(<RemountingProvider total={65} />);
    await waitForCondition(
      () => uncaughtErrors.length > 0 || container.querySelector('[data-provider-tick="65"]') !== null,
    );

    expect(uncaughtErrors).toEqual([]);
    expect(
      container.querySelector<HTMLElement>('#rosview-root')?.style.getPropertyValue('--primary'),
    ).toBe('#123456');
  });

  it('survives 65 React 19.2+ <Activity> hide/show cycles and still anchors menus afterwards', async () => {
    function ActivityHost({ total, open }: { total: number; open: boolean }) {
      const [cycle, setCycle] = useState(0);
      useEffect(() => {
        if (cycle < total) {
          setCycle((prev) => prev + 1);
        }
      }, [cycle, total]);

      const mode = cycle % 2 === 0 ? 'visible' : 'hidden';
      return (
        <div data-activity-cycle={cycle}>
          <Activity mode={mode}>
            <RosViewProvider theme="dark" language="en" themeTokens={{ primary: '#654321' }}>
              <Menubar value={open ? 'file' : ''} data-testid="activity-menubar">
                <MenubarMenu value="file">
                  <MenubarTrigger type="button" data-testid="activity-menubar-trigger">
                    File
                  </MenubarTrigger>
                  <MenubarContent>
                    <MenubarItem>Activity Open</MenubarItem>
                  </MenubarContent>
                </MenubarMenu>
              </Menubar>
              <DropdownMenu open={open}>
                <DropdownMenuTrigger asChild>
                  <button type="button" data-testid="activity-dropdown-trigger">
                    Actions
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent>
                  <DropdownMenuItem>Activity Copy</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
              <Tabs defaultValue="a">
                <TabsList data-testid="activity-tablist">
                  <TabsTrigger value="a">A</TabsTrigger>
                </TabsList>
                <TabsContent value="a">Body</TabsContent>
              </Tabs>
            </RosViewProvider>
          </Activity>
        </div>
      );
    }

    // Even total (66) finishes in `mode="visible"`.
    root.render(<ActivityHost total={66} open={false} />);
    await waitForCondition(
      () => uncaughtErrors.length > 0 || container.querySelector('[data-activity-cycle="66"]') !== null,
    );

    expect(uncaughtErrors).toEqual([]);
    expect(container.querySelector<HTMLElement>('[data-testid="activity-menubar"]')?.tabIndex).toBe(0);
    expect(container.querySelector<HTMLElement>('[data-testid="activity-tablist"]')?.tabIndex).toBe(0);
    expect(
      container.querySelector<HTMLElement>('#rosview-root')?.style.getPropertyValue('--primary'),
    ).toBe('#654321');

    const menubarTrigger = container.querySelector<HTMLButtonElement>('[data-testid="activity-menubar-trigger"]');
    const dropdownTrigger = container.querySelector<HTMLButtonElement>('[data-testid="activity-dropdown-trigger"]');
    expect(menubarTrigger).not.toBeNull();
    expect(dropdownTrigger).not.toBeNull();

    const menubarRectSpy = vi.spyOn(menubarTrigger!, 'getBoundingClientRect');
    const dropdownRectSpy = vi.spyOn(dropdownTrigger!, 'getBoundingClientRect');

    root.render(<ActivityHost total={66} open={true} />);
    await waitForCondition(
      () =>
        container.textContent.includes('Activity Open') &&
        container.textContent.includes('Activity Copy'),
    );

    expect(uncaughtErrors).toEqual([]);
    expect(menubarRectSpy).toHaveBeenCalled();
    expect(dropdownRectSpy).toHaveBeenCalled();
  });

  it('syncs RovingFocusGroup tabIndex across re-renders, disabled toggling, Shift+Tab, blur, and nested asChild', async () => {
    function DynamicMenubar({ disabled, tick }: { disabled: boolean; tick: number }) {
      return (
        <div data-render-tick={tick}>
          <Menubar data-testid="dynamic-menubar">
            <MenubarMenu value="file">
              <MenubarTrigger type="button" data-testid="dynamic-trigger" disabled={disabled}>
                File {tick}
              </MenubarTrigger>
              <MenubarContent>
                <MenubarItem>Open</MenubarItem>
              </MenubarContent>
            </MenubarMenu>
          </Menubar>
          <Menubar asChild>
            <div tabIndex={3} data-testid="nested-aschild-menubar">
              <MenubarMenu value="nested">
                <MenubarTrigger type="button">Nested</MenubarTrigger>
                <MenubarContent>
                  <MenubarItem>Item</MenubarItem>
                </MenubarContent>
              </MenubarMenu>
            </div>
          </Menubar>
        </div>
      );
    }

    root.render(<DynamicMenubar disabled={false} tick={1} />);
    await waitForCondition(() => container.querySelector('[data-render-tick="1"]') !== null);
    const bar = container.querySelector<HTMLElement>('[data-testid="dynamic-menubar"]')!;
    const trigger = container.querySelector<HTMLButtonElement>('[data-testid="dynamic-trigger"]')!;
    expect(bar.tabIndex).toBe(0);
    expect(
      container.querySelector<HTMLElement>('[data-testid="nested-aschild-menubar"]')?.tabIndex,
    ).toBe(3);

    // Re-render without state change preserves tabIndex = 0.
    root.render(<DynamicMenubar disabled={false} tick={2} />);
    await waitForCondition(() => container.querySelector('[data-render-tick="2"]') !== null);
    expect(bar.tabIndex).toBe(0);

    // Disabling all triggers flips group tabIndex 0 -> -1; re-enabling restores -1 -> 0.
    root.render(<DynamicMenubar disabled={true} tick={3} />);
    await waitForCondition(() => container.querySelector('[data-render-tick="3"]') !== null);
    expect(bar.tabIndex).toBe(-1);

    root.render(<DynamicMenubar disabled={false} tick={4} />);
    await waitForCondition(() => container.querySelector('[data-render-tick="4"]') !== null);
    expect(bar.tabIndex).toBe(0);

    // Shift+Tab (isTabbingBackOut) flips tabIndex to -1; focusout/blur restores 0.
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', shiftKey: true, bubbles: true }));
    await waitForCondition(() => bar.tabIndex === -1);
    bar.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
    await waitForCondition(() => bar.tabIndex === 0);

    expect(uncaughtErrors).toEqual([]);
  });

  it('cleans up Presence listeners and timers cleanly when unmounted mid-exit animation', async () => {
    vi.spyOn(window, 'getComputedStyle').mockImplementation(
      (element) => (element as HTMLElement).style,
    );

    function AnimatedHost({ mounted, present }: { mounted: boolean; present: boolean }) {
      if (!mounted) return <div data-testid="unmounted" />;
      return (
        <Presence present={present}>
          <div data-testid="mid-exit-node" style={{ animationName: present ? 'enter' : 'exit' }} />
        </Presence>
      );
    }

    root.render(<AnimatedHost mounted={true} present={true} />);
    await waitForCondition(() => container.querySelector('[data-testid="mid-exit-node"]') !== null);
    const node = container.querySelector<HTMLElement>('[data-testid="mid-exit-node"]')!;
    const removeListenerSpy = vi.spyOn(node, 'removeEventListener');

    root.render(<AnimatedHost mounted={true} present={false} />);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(container.querySelector('[data-testid="mid-exit-node"]')).toBe(node);

    // Unmount entire Presence subtree mid-exit before animationend fires.
    root.render(<AnimatedHost mounted={false} present={false} />);
    await waitForCondition(() => container.querySelector('[data-testid="unmounted"]') !== null);

    expect(removeListenerSpy).toHaveBeenCalledWith('animationstart', expect.any(Function));
    expect(removeListenerSpy).toHaveBeenCalledWith('animationcancel', expect.any(Function));
    expect(removeListenerSpy).toHaveBeenCalledWith('animationend', expect.any(Function));

    // Late animationend event after unmount must not throw or schedule updates.
    node.dispatchEvent(Object.assign(new Event('animationend'), { animationName: 'exit' }));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(uncaughtErrors).toEqual([]);
  });
});
