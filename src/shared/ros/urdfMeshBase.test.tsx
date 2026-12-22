/**
 * @vitest-environment happy-dom
 */
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import {
  normalizeUrdfMeshBaseUrl,
  resolveEffectiveUrdfMeshBaseUrl,
  resolveUrdfMeshUrl,
  UrdfMeshBaseProvider,
  useUrdfMeshBaseUrl,
} from './urdfMeshBase';

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe('normalizeUrdfMeshBaseUrl', () => {
  it('accepts http, https, and same-origin root-relative paths while stripping trailing slashes', () => {
    expect(normalizeUrdfMeshBaseUrl('https://assets.example.com/resources/')).toBe(
      'https://assets.example.com/resources',
    );
    expect(normalizeUrdfMeshBaseUrl('  http://192.0.2.10:9000/meshes///  ')).toBe(
      'http://192.0.2.10:9000/meshes',
    );
    expect(normalizeUrdfMeshBaseUrl('/urdf-meshes/')).toBe('/urdf-meshes');
  });

  it('rejects empty, protocol-relative, and unsupported schemes', () => {
    expect(normalizeUrdfMeshBaseUrl(undefined)).toBe('');
    expect(normalizeUrdfMeshBaseUrl('')).toBe('');
    expect(normalizeUrdfMeshBaseUrl('   ')).toBe('');
    expect(normalizeUrdfMeshBaseUrl('//evil.example.com/meshes')).toBe('');
    expect(normalizeUrdfMeshBaseUrl('ftp://example.com/meshes')).toBe('');
    expect(normalizeUrdfMeshBaseUrl('javascript:alert(1)')).toBe('');
    expect(normalizeUrdfMeshBaseUrl('not-a-url')).toBe('');
  });
});

describe('resolveUrdfMeshUrl', () => {
  const emptyGlobal = {};

  it('defaults to empty (zero external requests) when all channels are unset', () => {
    const opts = {
      panelMeshBaseUrl: '',
      propMeshBaseUrl: '',
      envMeshBaseUrl: '',
      globalConfig: emptyGlobal,
    };

    expect(resolveEffectiveUrdfMeshBaseUrl(opts)).toBe('');
    expect(resolveUrdfMeshUrl('package://yam_linear_4310_ros2/model/meshes/gripper.stl', opts)).toBe('');
    expect(resolveUrdfMeshUrl('/resources/Unitree_G1/meshes/pelvis.STL', opts)).toBe('');
    expect(resolveUrdfMeshUrl('meshes/gripper.stl', opts)).toBe('');
  });

  it('preserves explicit http(s) and blob URLs inside the URDF without a configured base', () => {
    const opts = {
      panelMeshBaseUrl: '',
      propMeshBaseUrl: '',
      envMeshBaseUrl: '',
      globalConfig: emptyGlobal,
    };

    expect(resolveUrdfMeshUrl('https://cdn.example.com/arm/link.stl', opts)).toBe(
      'https://cdn.example.com/arm/link.stl',
    );
    expect(resolveUrdfMeshUrl('blob:https://local/abc-123', opts)).toBe('blob:https://local/abc-123');
  });

  it('enforces precedence: panel setting > React prop > runtime global > build-time env', () => {
    const raw = 'package://robot_pkg/meshes/base.stl';

    // 1. Panel setting wins over all others (including per-package runtime global)
    expect(
      resolveUrdfMeshUrl(raw, {
        panelMeshBaseUrl: 'https://panel.example.com/resources/',
        propMeshBaseUrl: 'https://prop.example.com/resources',
        envMeshBaseUrl: 'https://env.example.com/resources',
        globalConfig: {
          __ROSVIEW_URDF_PACKAGE_BASE__: 'https://global.example.com/resources',
          __ROSVIEW_URDF_PACKAGE_BASES__: { robot_pkg: 'https://pkg-global.example.com/robot_pkg' },
        },
      }),
    ).toBe('https://panel.example.com/resources/robot_pkg/meshes/base.stl');

    // 2. React prop wins over runtime global and build-time env
    expect(
      resolveUrdfMeshUrl(raw, {
        panelMeshBaseUrl: '',
        propMeshBaseUrl: 'https://prop.example.com/resources/',
        envMeshBaseUrl: 'https://env.example.com/resources',
        globalConfig: {
          __ROSVIEW_URDF_PACKAGE_BASE__: 'https://global.example.com/resources',
          __ROSVIEW_URDF_PACKAGE_BASES__: { robot_pkg: 'https://pkg-global.example.com/robot_pkg' },
        },
      }),
    ).toBe('https://prop.example.com/resources/robot_pkg/meshes/base.stl');

    // 3. Per-package runtime global wins over base runtime global and env
    expect(
      resolveUrdfMeshUrl(raw, {
        panelMeshBaseUrl: '',
        propMeshBaseUrl: '',
        envMeshBaseUrl: 'https://env.example.com/resources',
        globalConfig: {
          __ROSVIEW_URDF_PACKAGE_BASE__: 'https://global.example.com/resources',
          __ROSVIEW_URDF_PACKAGE_BASES__: { robot_pkg: 'https://pkg-global.example.com/robot_pkg/' },
        },
      }),
    ).toBe('https://pkg-global.example.com/robot_pkg/meshes/base.stl');

    // 4. Runtime global wins over build-time env
    expect(
      resolveUrdfMeshUrl(raw, {
        panelMeshBaseUrl: '',
        propMeshBaseUrl: '',
        envMeshBaseUrl: 'https://env.example.com/resources',
        globalConfig: {
          __ROSVIEW_URDF_PACKAGE_BASE__: 'https://global.example.com/resources',
        },
      }),
    ).toBe('https://global.example.com/resources/robot_pkg/meshes/base.stl');

    // 5. Build-time env applies when higher channels are unset
    expect(
      resolveUrdfMeshUrl(raw, {
        panelMeshBaseUrl: '',
        propMeshBaseUrl: '',
        envMeshBaseUrl: 'https://env.example.com/resources/',
        globalConfig: emptyGlobal,
      }),
    ).toBe('https://env.example.com/resources/robot_pkg/meshes/base.stl');
  });

  it('deduplicates /resources prefix and supports same-origin root-relative bases', () => {
    expect(
      resolveUrdfMeshUrl('/resources/Unitree_G1/meshes/pelvis.STL', {
        propMeshBaseUrl: 'https://internal.example.com/resources/',
        envMeshBaseUrl: '',
        globalConfig: emptyGlobal,
      }),
    ).toBe('https://internal.example.com/resources/Unitree_G1/meshes/pelvis.STL');

    expect(
      resolveUrdfMeshUrl('package://robot_pkg/meshes/gripper.stl', {
        propMeshBaseUrl: '/static/urdf/',
        envMeshBaseUrl: '',
        globalConfig: emptyGlobal,
      }),
    ).toBe('/static/urdf/robot_pkg/meshes/gripper.stl');
  });
});

describe('UrdfMeshBaseProvider', () => {
  it('provides normalized base URL to descendants and defaults to empty', () => {
    const seen: string[] = [];
    const Probe: React.FC = () => {
      seen.push(useUrdfMeshBaseUrl());
      return null;
    };

    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    try {
      act(() => {
        root.render(
          <UrdfMeshBaseProvider baseUrl={undefined}>
            <Probe />
          </UrdfMeshBaseProvider>,
        );
      });
      expect(seen.at(-1)).toBe('');

      act(() => {
        root.render(
          <UrdfMeshBaseProvider baseUrl="https://my-host.local/resources/">
            <Probe />
          </UrdfMeshBaseProvider>,
        );
      });
      expect(seen.at(-1)).toBe('https://my-host.local/resources');
    } finally {
      act(() => {
        root.unmount();
      });
      container.remove();
    }
  });
});
