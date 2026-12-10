/**
 * Vite / Rolldown build plugin that backports upstream React 19 commit-phase
 * update fixes for bundled `@radix-ui/*` primitives (radix-ui/primitives#4339,
 * PRs #4340, #4341, #4344, plus RovingFocusGroup / Collapsible guards).
 *
 * Why this exists (ioai-tech/rosview#126):
 * Under React 19, every commit that leaves Sync / InputContinuous / Default
 * work pending increments `nestedUpdateCount` and flushes passive effects
 * synchronously; crossing 50 nested updates throws minified React error #185
 * ("Maximum update depth exceeded") inside `PopperAnchor`'s ref callback
 * (`setRef` -> `Array.map` -> `onAnchorChange` / `setAnchor`).
 *
 * The bundled Radix primitives schedule redundant commit-phase state updates
 * even when menus/popovers/dropdowns/collapsibles are closed:
 * 1. `@radix-ui/react-popper`: `PopperAnchor` calls `setAnchor(node)` on mount
 *    even when no `PopperContent` is open.
 * 2. `@radix-ui/react-id`: `useId` calls `setId(...)` inside `useLayoutEffect`
 *    even when `React.useId()` already initialized the id, leaving a SyncLane
 *    update queued on the hook.
 * 3. `@radix-ui/react-presence`: `usePresence` dispatches `"ANIMATION_END"` via
 *    `useReducer` (which never bails out eagerly) when already `"unmounted"`,
 *    and stores `node` in state on render-function children.
 * 4. `@radix-ui/react-roving-focus`: every `RovingFocusGroupItem` increments
 *    `focusableItemsCount` state on mount even though it is only read to toggle
 *    the group element's `tabIndex` (`-1` vs `0`). Syncing `ref.current.tabIndex`
 *    directly removes commit-phase state updates for both `<Menubar>` and `<Tabs>`.
 * 5. `@radix-ui/react-collapsible`: `CollapsibleContentImpl` calls
 *    `setIsPresent(present)` in a layout effect even when unchanged.
 * 6. `@radix-ui/react-use-size`: `useSize(null)` calls `setSize(void 0)` in a
 *    layout effect even when `size` is already `undefined` (e.g. `PopperContent`
 *    without an arrow).
 *
 * Each patch checks whether an upstream Radix upgrade already contains the fix
 * and becomes a no-op if so; otherwise it verifies exact replacement so silent
 * drift fails loudly at build time.
 */
import type { Plugin } from 'vite';

function replaceExact(code: string, target: string, replacement: string, label: string): string {
  if (!code.includes(target)) {
    throw new Error(
      `[radix-react19-compat] Failed to patch ${label}: expected snippet not found. ` +
        'Check whether the bundled @radix-ui version changed and update scripts/radix-react19-compat.ts.',
    );
  }
  return code.replace(target, () => replacement);
}

export function patchRadixPopper(code: string): string | null {
  if (code.includes('subscribeToAnchorChange')) {
    return null;
  }

  let out = replaceExact(
    code,
    `var Popper = /* @__PURE__ */ __name((props) => {
  const { __scopePopper, children } = props;
  const [anchor, setAnchor] = React.useState(null);
  const [placementState, setPlacementState] = React.useState(void 0);
  return /* @__PURE__ */ jsx(
    PopperProvider,
    {
      scope: __scopePopper,
      anchor,
      onAnchorChange: setAnchor,
      placementState,
      setPlacementState,
      children
    }
  );
}, "Popper");`,
    `var Popper = /* @__PURE__ */ __name((props) => {
  const { __scopePopper, children } = props;
  const anchorRef = React.useRef(null);
  const [anchorChangeListeners] = React.useState(() => /* @__PURE__ */ new Set());
  const [placementState, setPlacementState] = React.useState(void 0);
  const onAnchorChange = React.useCallback(
    (anchor) => {
      if (anchorRef.current === anchor) return;
      anchorRef.current = anchor;
      for (const listener of anchorChangeListeners) {
        listener(anchor);
      }
    },
    [anchorChangeListeners]
  );
  const subscribeToAnchorChange = React.useCallback(
    (listener) => {
      anchorChangeListeners.add(listener);
      return () => {
        anchorChangeListeners.delete(listener);
      };
    },
    [anchorChangeListeners]
  );
  return /* @__PURE__ */ jsx(
    PopperProvider,
    {
      scope: __scopePopper,
      anchorRef,
      onAnchorChange,
      subscribeToAnchorChange,
      placementState,
      setPlacementState,
      children
    }
  );
}, "Popper");`,
    '@radix-ui/react-popper Popper',
  );

  out = replaceExact(
    out,
    `    const context = usePopperContext(CONTENT_NAME, __scopePopper);
    const [content, setContent] = React.useState(null);`,
    `    const context = usePopperContext(CONTENT_NAME, __scopePopper);
    const [anchor, setAnchor] = React.useState(null);
    const anchorStateRef = React.useRef(anchor);
    anchorStateRef.current = anchor;
    const { anchorRef, subscribeToAnchorChange } = context;
    useLayoutEffect(() => {
      const updateAnchor = (nextAnchor) => {
        if (anchorStateRef.current !== nextAnchor) {
          anchorStateRef.current = nextAnchor;
          setAnchor(nextAnchor);
        }
      };
      updateAnchor(anchorRef.current);
      return subscribeToAnchorChange(updateAnchor);
    }, [anchorRef, subscribeToAnchorChange]);
    const [content, setContent] = React.useState(null);`,
    '@radix-ui/react-popper PopperContent anchor subscription',
  );

  out = replaceExact(
    out,
    `      elements: {
        reference: context.anchor
      },`,
    `      elements: {
        reference: anchor
      },`,
    '@radix-ui/react-popper PopperContent useFloating reference',
  );

  return out;
}

export function patchRadixId(code: string): string | null {
  if (code.includes('useIdModern')) {
    return null;
  }

  return replaceExact(
    code,
    `var useReactId = React[" useId ".trim().toString()] || (() => void 0);
var count = 0;
function useId(deterministicId) {
  const [id, setId] = React.useState(useReactId());
  useLayoutEffect(() => {
    if (!deterministicId) setId((reactId) => reactId ?? String(count++));
  }, [deterministicId]);
  return deterministicId || (id ? \`radix-\${id}\` : "");
}
__name(useId, "useId");`,
    `var useReactId = React[" useId ".trim().toString()];
var count = 0;
function useIdModern(deterministicId) {
  const id = useReactId();
  return deterministicId || \`radix-\${id}\`;
}
__name(useIdModern, "useIdModern");
function useIdLegacy(deterministicId) {
  const [id, setId] = React.useState(void 0);
  useLayoutEffect(() => {
    if (!deterministicId) setId((reactId) => reactId ?? String(count++));
  }, [deterministicId]);
  return deterministicId || (id ? \`radix-\${id}\` : "");
}
__name(useIdLegacy, "useIdLegacy");
var useId = typeof useReactId === "function" ? useIdModern : useIdLegacy;`,
    '@radix-ui/react-id useId',
  );
}

export function patchRadixPresence(code: string): string | null {
  if (code.includes('PRESENCE_MACHINE')) {
    return null;
  }

  let out = replaceExact(
    code,
    `function useStateMachine(initialState, machine) {
  return React.useReducer((state, event) => {
    const nextState = machine[state][event];
    return nextState ?? state;
  }, initialState);
}`,
    `var PRESENCE_MACHINE = {
  mounted: {
    UNMOUNT: "unmounted",
    ANIMATION_OUT: "unmountSuspended"
  },
  unmountSuspended: {
    MOUNT: "mounted",
    ANIMATION_END: "unmounted"
  },
  unmounted: {
    MOUNT: "mounted"
  }
};
function useStateMachine(initialState, machine) {
  const [state, setState] = React.useState(initialState);
  const stateRef = React.useRef(state);
  const send = React.useCallback(
    (event) => {
      const nextState = machine[stateRef.current][event];
      if (nextState !== void 0) {
        stateRef.current = nextState;
        setState(nextState);
      }
    },
    [machine]
  );
  return [state, send];
}`,
    '@radix-ui/react-presence useStateMachine',
  );

  out = replaceExact(
    out,
    `function usePresence(present) {
  const [node, setNode] = React2.useState();
  const stylesRef = React2.useRef(null);
  const prevPresentRef = React2.useRef(present);
  const prevAnimationNameRef = React2.useRef("none");
  const mountAnimationNameRef = React2.useRef(void 0);
  const initialState = present ? "mounted" : "unmounted";
  const [state, send] = useStateMachine(initialState, {
    mounted: {
      UNMOUNT: "unmounted",
      ANIMATION_OUT: "unmountSuspended"
    },
    unmountSuspended: {
      MOUNT: "mounted",
      ANIMATION_END: "unmounted"
    },
    unmounted: {
      MOUNT: "mounted"
    }
  });`,
    `function usePresence(present) {
  const cleanupRef = React2.useRef(null);
  const stylesRef = React2.useRef(null);
  const prevPresentRef = React2.useRef(present);
  const prevAnimationNameRef = React2.useRef("none");
  const mountAnimationNameRef = React2.useRef(void 0);
  const initialState = present ? "mounted" : "unmounted";
  const [state, send] = useStateMachine(initialState, PRESENCE_MACHINE);`,
    '@radix-ui/react-presence usePresence state',
  );

  out = replaceExact(
    out,
    `  useLayoutEffect(() => {
    if (node) {
      let timeoutId;
      const ownerWindow = node.ownerDocument.defaultView ?? window;
      const handleAnimationEnd = /* @__PURE__ */ __name((event) => {
        const currentAnimationName = getAnimationName(stylesRef.current);
        const isCurrentAnimation = currentAnimationName.includes(CSS.escape(event.animationName));
        if (event.target === node && isCurrentAnimation) {
          send("ANIMATION_END");
          if (!prevPresentRef.current) {
            const currentFillMode = node.style.animationFillMode;
            node.style.animationFillMode = "forwards";
            timeoutId = ownerWindow.setTimeout(() => {
              if (node.style.animationFillMode === "forwards") {
                node.style.animationFillMode = currentFillMode;
              }
            });
          }
        }
      }, "handleAnimationEnd");
      const handleAnimationStart = /* @__PURE__ */ __name((event) => {
        if (event.target === node) {
          prevAnimationNameRef.current = getAnimationName(stylesRef.current);
        }
      }, "handleAnimationStart");
      node.addEventListener("animationstart", handleAnimationStart);
      node.addEventListener("animationcancel", handleAnimationEnd);
      node.addEventListener("animationend", handleAnimationEnd);
      return () => {
        ownerWindow.clearTimeout(timeoutId);
        node.removeEventListener("animationstart", handleAnimationStart);
        node.removeEventListener("animationcancel", handleAnimationEnd);
        node.removeEventListener("animationend", handleAnimationEnd);
      };
    } else {
      send("ANIMATION_END");
    }
  }, [node, send]);
  return {
    isPresent: ["mounted", "unmountSuspended"].includes(state),
    ref: React2.useCallback((node2) => {
      if (node2) {
        const styles = getComputedStyle(node2);
        stylesRef.current = styles;
        mountAnimationNameRef.current = getAnimationName(styles);
      } else {
        stylesRef.current = null;
      }
      setNode(node2);
    }, [])
  };`,
    `  return {
    isPresent: ["mounted", "unmountSuspended"].includes(state),
    ref: React2.useCallback((node2) => {
      cleanupRef.current?.();
      cleanupRef.current = null;
      if (node2) {
        const styles = getComputedStyle(node2);
        stylesRef.current = styles;
        mountAnimationNameRef.current = getAnimationName(styles);
        let timeoutId;
        const ownerWindow = node2.ownerDocument.defaultView ?? window;
        const handleAnimationEnd = /* @__PURE__ */ __name((event) => {
          const currentAnimationName = getAnimationName(stylesRef.current);
          const isCurrentAnimation = currentAnimationName.includes(CSS.escape(event.animationName));
          if (event.target === node2 && isCurrentAnimation) {
            send("ANIMATION_END");
            if (!prevPresentRef.current) {
              const currentFillMode = node2.style.animationFillMode;
              node2.style.animationFillMode = "forwards";
              timeoutId = ownerWindow.setTimeout(() => {
                if (node2.style.animationFillMode === "forwards") {
                  node2.style.animationFillMode = currentFillMode;
                }
              });
            }
          }
        }, "handleAnimationEnd");
        const handleAnimationStart = /* @__PURE__ */ __name((event) => {
          if (event.target === node2) {
            prevAnimationNameRef.current = getAnimationName(stylesRef.current);
          }
        }, "handleAnimationStart");
        node2.addEventListener("animationstart", handleAnimationStart);
        node2.addEventListener("animationcancel", handleAnimationEnd);
        node2.addEventListener("animationend", handleAnimationEnd);
        cleanupRef.current = () => {
          ownerWindow.clearTimeout(timeoutId);
          node2.removeEventListener("animationstart", handleAnimationStart);
          node2.removeEventListener("animationcancel", handleAnimationEnd);
          node2.removeEventListener("animationend", handleAnimationEnd);
        };
      } else {
        stylesRef.current = null;
        send("ANIMATION_END");
      }
    }, [send])
  };`,
    '@radix-ui/react-presence usePresence ref listeners',
  );

  return out;
}

export function patchRadixRovingFocus(code: string): string | null {
  if (code.includes('syncTabIndex')) {
    return null;
  }

  let out = replaceExact(
    code,
    `  const ref = React.useRef(null);
  const composedRefs = useComposedRefs(forwardedRef, ref);`,
    `  const ref = React.useRef(null);`,
    '@radix-ui/react-roving-focus ref',
  );

  out = replaceExact(
    out,
    `  const [focusableItemsCount, setFocusableItemsCount] = React.useState(0);`,
    `  let explicitTabIndex = groupProps.tabIndex;
  let tabIndexChild = groupProps.asChild ? groupProps.children : null;
  while (explicitTabIndex === void 0 && React.isValidElement(tabIndexChild)) {
    const childProps = tabIndexChild.props;
    if (childProps?.tabIndex !== void 0) {
      explicitTabIndex = childProps.tabIndex;
      break;
    }
    tabIndexChild = childProps?.asChild ? childProps.children : null;
  }
  const focusableItemsCountRef = React.useRef(0);
  const isTabbingBackOutRef = React.useRef(isTabbingBackOut);
  isTabbingBackOutRef.current = isTabbingBackOut;
  const explicitTabIndexRef = React.useRef(explicitTabIndex);
  explicitTabIndexRef.current = explicitTabIndex;
  const syncTabIndex = React.useCallback(() => {
    const node = ref.current;
    if (!node || explicitTabIndexRef.current !== void 0) return;
    node.tabIndex = isTabbingBackOutRef.current || focusableItemsCountRef.current === 0 ? -1 : 0;
  }, []);
  const setNodeRef = React.useCallback(
    (node) => {
      ref.current = node;
      if (node) syncTabIndex();
    },
    [syncTabIndex]
  );
  const composedRefs = useComposedRefs(forwardedRef, setNodeRef);
  useLayoutEffect(() => {
    syncTabIndex();
  }, [isTabbingBackOut, explicitTabIndex, syncTabIndex]);`,
    '@radix-ui/react-roving-focus focusableItemsCount state',
  );

  out = replaceExact(
    out,
    `      onFocusableItemAdd: React.useCallback(
        () => setFocusableItemsCount((prevCount) => prevCount + 1),
        []
      ),
      onFocusableItemRemove: React.useCallback(
        () => setFocusableItemsCount((prevCount) => prevCount - 1),
        []
      ),
      children: /* @__PURE__ */ jsx(
        Primitive.div,
        {
          tabIndex: isTabbingBackOut || focusableItemsCount === 0 ? -1 : 0,`,
    `      onFocusableItemAdd: React.useCallback(() => {
        focusableItemsCountRef.current += 1;
        syncTabIndex();
      }, [syncTabIndex]),
      onFocusableItemRemove: React.useCallback(() => {
        focusableItemsCountRef.current = Math.max(0, focusableItemsCountRef.current - 1);
        syncTabIndex();
      }, [syncTabIndex]),
      children: /* @__PURE__ */ jsx(
        Primitive.div,
        {
          tabIndex: groupProps.tabIndex ?? -1,`,
    '@radix-ui/react-roving-focus focusableItemsCount callbacks',
  );

  return out;
}

export function patchRadixCollapsible(code: string): string | null {
  if (code.includes('isPresentRef.current !== present')) {
    return null;
  }

  let out = replaceExact(
    code,
    `  const [isPresent, setIsPresent] = React.useState(present);`,
    `  const [isPresent, setIsPresent] = React.useState(present);
  const isPresentRef = React.useRef(isPresent);
  isPresentRef.current = isPresent;`,
    '@radix-ui/react-collapsible isPresentRef',
  );

  out = replaceExact(
    out,
    `      setIsPresent(present);`,
    `      if (isPresentRef.current !== present) setIsPresent(present);`,
    '@radix-ui/react-collapsible setIsPresent guard',
  );

  return out;
}

export function patchRadixUseSize(code: string): string | null {
  if (code.includes('sizeRef.current !== void 0')) {
    return null;
  }

  let out = replaceExact(
    code,
    `  const [size, setSize] = React.useState(void 0);`,
    `  const [size, setSize] = React.useState(void 0);
  const sizeRef = React.useRef(size);
  sizeRef.current = size;`,
    '@radix-ui/react-use-size sizeRef',
  );

  out = replaceExact(
    out,
    `    } else {
      setSize(void 0);
    }`,
    `    } else {
      if (sizeRef.current !== void 0) setSize(void 0);
    }`,
    '@radix-ui/react-use-size clear guard',
  );

  return out;
}

export function transformRadixModule(id: string, code: string): string | null {
  const normalized = id.split('?')[0].replace(/\\/g, '/');
  if (!normalized.includes('/@radix-ui/')) {
    return null;
  }
  if (normalized.endsWith('/@radix-ui/react-popper/dist/index.mjs')) {
    return patchRadixPopper(code);
  }
  if (normalized.endsWith('/@radix-ui/react-id/dist/index.mjs')) {
    return patchRadixId(code);
  }
  if (normalized.endsWith('/@radix-ui/react-presence/dist/index.mjs')) {
    return patchRadixPresence(code);
  }
  if (normalized.endsWith('/@radix-ui/react-roving-focus/dist/index.mjs')) {
    return patchRadixRovingFocus(code);
  }
  if (normalized.endsWith('/@radix-ui/react-collapsible/dist/index.mjs')) {
    return patchRadixCollapsible(code);
  }
  if (normalized.endsWith('/@radix-ui/react-use-size/dist/index.mjs')) {
    return patchRadixUseSize(code);
  }
  return null;
}

export function radixReact19CompatPlugin(): Plugin {
  return {
    name: 'rosview-radix-react19-compat',
    enforce: 'pre',
    transform(code, id) {
      const patched = transformRadixModule(id, code);
      if (patched === null) {
        return null;
      }
      return { code: patched, map: null };
    },
  };
}
