import React, { createContext, useContext } from 'react';

export interface UrdfMeshGlobalConfig {
  __ROSVIEW_URDF_PACKAGE_BASE__?: string;
  __ROSVIEW_URDF_PACKAGE_BASES__?: Record<string, string>;
  /** @deprecated Use `__ROSVIEW_URDF_PACKAGE_BASE__` */
  __ROS_STUDIO_URDF_PACKAGE_BASE__?: string;
  /** @deprecated Use `__ROSVIEW_URDF_PACKAGE_BASES__` */
  __ROS_STUDIO_URDF_PACKAGE_BASES__?: Record<string, string>;
}

export interface UrdfMeshBaseResolveOptions {
  /** Per-panel user setting from 3D panel settings (highest precedence). */
  panelMeshBaseUrl?: string;
  /** Host React integration prop (`<RosViewer urdfMeshBaseUrl={...} />`). */
  propMeshBaseUrl?: string;
  /** Build-time environment override (defaults to `import.meta.env`). */
  envMeshBaseUrl?: string;
  /** Runtime window override (defaults to `window` when available). */
  globalConfig?: UrdfMeshGlobalConfig;
}

/**
 * Normalizes a URDF mesh base URL.
 * Accepts `http://`, `https://`, or same-origin root-relative `/...` paths
 * (excluding protocol-relative `//...`). Returns `''` when unset or invalid.
 */
export function normalizeUrdfMeshBaseUrl(input: unknown): string {
  if (typeof input !== 'string') return '';
  const trimmed = input.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (/^https?:\/\/.+/i.test(trimmed)) {
    return trimmed;
  }
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    return trimmed;
  }
  return '';
}

export function dedupeResourcesPrefix(base: string, rawRelativePath: string): string {
  const baseHasResourcesSuffix = /\/resources\/?$/i.test(base);
  if (!baseHasResourcesSuffix) {
    return rawRelativePath;
  }
  return rawRelativePath.replace(/^resources\/+/i, '');
}

export function getEnvUrdfMeshBaseUrl(): string {
  const env = import.meta.env;
  return (
    normalizeUrdfMeshBaseUrl(env.VITE_ROSVIEW_URDF_MESH_BASE_URL) ||
    normalizeUrdfMeshBaseUrl(env.VITE_ROSVIEW_URDF_PACKAGE_BASE) ||
    normalizeUrdfMeshBaseUrl(env.VITE_ROS_STUDIO_URDF_PACKAGE_BASE)
  );
}

export function getGlobalUrdfMeshConfig(): UrdfMeshGlobalConfig | undefined {
  if (typeof window === 'undefined') return undefined;
  return window as Window & UrdfMeshGlobalConfig;
}

/**
 * Computes the effective URDF mesh base URL according to precedence:
 *   panel user setting > React prop > runtime global > build-time env > empty (disabled).
 */
export function resolveEffectiveUrdfMeshBaseUrl(options?: UrdfMeshBaseResolveOptions): string {
  const panelBase = normalizeUrdfMeshBaseUrl(options?.panelMeshBaseUrl);
  if (panelBase) return panelBase;

  const propBase = normalizeUrdfMeshBaseUrl(options?.propMeshBaseUrl);
  if (propBase) return propBase;

  const globalConfig = options?.globalConfig !== undefined ? options.globalConfig : getGlobalUrdfMeshConfig();
  const globalBase =
    normalizeUrdfMeshBaseUrl(globalConfig?.__ROSVIEW_URDF_PACKAGE_BASE__) ||
    normalizeUrdfMeshBaseUrl(globalConfig?.__ROS_STUDIO_URDF_PACKAGE_BASE__);
  if (globalBase) return globalBase;

  const envBase =
    options?.envMeshBaseUrl !== undefined
      ? normalizeUrdfMeshBaseUrl(options.envMeshBaseUrl)
      : getEnvUrdfMeshBaseUrl();
  return envBase;
}

/**
 * Resolves a URDF `<mesh filename="...">` path into a fetchable URL.
 *
 * When no mesh base URL is configured across any channel (panel setting, React prop,
 * runtime global, or build-time env), `package://`, root-relative `/...`, and bare
 * relative mesh paths resolve to `''` so callers skip them without making any external
 * network requests or emitting 404 console errors.
 */
export function resolveUrdfMeshUrl(rawPath: string, options?: UrdfMeshBaseResolveOptions): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  if (/^(?:https?:|blob:)/i.test(trimmed)) return trimmed;

  const explicitBase =
    normalizeUrdfMeshBaseUrl(options?.panelMeshBaseUrl) ||
    normalizeUrdfMeshBaseUrl(options?.propMeshBaseUrl);
  const globalConfig = options?.globalConfig !== undefined ? options.globalConfig : getGlobalUrdfMeshConfig();
  const fallbackBase =
    normalizeUrdfMeshBaseUrl(globalConfig?.__ROSVIEW_URDF_PACKAGE_BASE__) ||
    normalizeUrdfMeshBaseUrl(globalConfig?.__ROS_STUDIO_URDF_PACKAGE_BASE__) ||
    (options?.envMeshBaseUrl !== undefined
      ? normalizeUrdfMeshBaseUrl(options.envMeshBaseUrl)
      : getEnvUrdfMeshBaseUrl());

  if (trimmed.startsWith('/')) {
    const base = explicitBase || fallbackBase;
    if (!base) return '';
    const absolutePath = trimmed.replace(/^\/+/, '');
    const normalizedPath = dedupeResourcesPrefix(base, absolutePath);
    return normalizedPath ? `${base}/${normalizedPath}` : base;
  }

  if (trimmed.startsWith('package://')) {
    const packagePath = trimmed.slice('package://'.length);
    const firstSlash = packagePath.indexOf('/');
    const packageName = firstSlash >= 0 ? packagePath.slice(0, firstSlash) : packagePath;
    const insidePackagePath = firstSlash >= 0 ? packagePath.slice(firstSlash + 1) : '';

    if (explicitBase) {
      const normalizedPath = dedupeResourcesPrefix(explicitBase, packagePath);
      return normalizedPath ? `${explicitBase}/${normalizedPath}` : explicitBase;
    }

    const packageBase = normalizeUrdfMeshBaseUrl(
      globalConfig?.__ROSVIEW_URDF_PACKAGE_BASES__?.[packageName] ??
        globalConfig?.__ROS_STUDIO_URDF_PACKAGE_BASES__?.[packageName],
    );
    if (packageBase) {
      return insidePackagePath ? `${packageBase}/${insidePackagePath}` : packageBase;
    }

    if (!fallbackBase) return '';
    const normalizedPath = dedupeResourcesPrefix(fallbackBase, packagePath);
    return normalizedPath ? `${fallbackBase}/${normalizedPath}` : fallbackBase;
  }

  const base = explicitBase || fallbackBase;
  if (!base) return '';
  const normalizedPath = dedupeResourcesPrefix(base, trimmed);
  return normalizedPath ? `${base}/${normalizedPath}` : base;
}

const UrdfMeshBaseContext = createContext<string>('');

export function UrdfMeshBaseProvider({
  baseUrl,
  children,
}: {
  baseUrl: string | undefined;
  children: React.ReactNode;
}) {
  const normalized = normalizeUrdfMeshBaseUrl(baseUrl);
  return <UrdfMeshBaseContext.Provider value={normalized}>{children}</UrdfMeshBaseContext.Provider>;
}

/** Normalized host-supplied URDF mesh base URL from `RosViewerProps.urdfMeshBaseUrl`, or `''`. */
export function useUrdfMeshBaseUrl(): string {
  return useContext(UrdfMeshBaseContext);
}
