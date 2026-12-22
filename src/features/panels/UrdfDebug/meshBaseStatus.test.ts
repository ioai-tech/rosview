import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildMeshReferenceStatuses,
  dedupeMeshReferences,
  extractPackageNameFromUrdf,
  inferProbeStatusBeforeFetch,
  normalizeRemoteBaseUrl,
  summarizeMeshStatuses,
} from './meshBaseStatus';
import { createMeshResolver } from './meshResolver';

describe('meshBaseStatus', () => {
  it('normalizes remote base URL', () => {
    expect(normalizeRemoteBaseUrl('https://example.com/meshes/')).toBe('https://example.com/meshes');
    expect(normalizeRemoteBaseUrl('ftp://x.com')).toBeNull();
    expect(normalizeRemoteBaseUrl('  ')).toBeNull();
  });

  it('extracts package name from URDF', () => {
    const urdf = '<mesh filename="package://xArm7/meshes/link1.stl"/>';
    expect(extractPackageNameFromUrdf(urdf)).toBe('xArm7');
  });

  it('dedupes mesh references', () => {
    expect(dedupeMeshReferences(['a.stl', 'a.stl', ''])).toEqual(['a.stl']);
  });

  it('marks missing local files', () => {
    const inferred = inferProbeStatusBeforeFetch(
      'package://Robot/meshes/base.stl',
      'package://Robot/meshes/base.stl',
      'localUpload',
    );
    expect(inferred.status).toBe('missing');
  });

  it('resolves remote URLs and reports pending probe', async () => {
    const resolver = createMeshResolver({
      strategy: 'packageBaseUrl',
      packageBaseUrl: 'https://cdn.example.com/xArm7/meshes',
      localUrls: new Map(),
    });
    const statuses = await buildMeshReferenceStatuses({
      meshReferences: ['package://xArm7/meshes/base.stl'],
      resolveMeshUrl: resolver,
      strategy: 'packageBaseUrl',
    });
    expect(statuses[0]?.resolvedUrl).toBe('https://cdn.example.com/xArm7/meshes/meshes/base.stl');
    expect(['pending', 'ok', 'error', 'cors']).toContain(statuses[0]?.status);
  });

  it('summarizes mesh statuses', () => {
    const summary = summarizeMeshStatuses([
      { rawPath: 'a', resolvedUrl: 'blob:x', status: 'local' },
      { rawPath: 'b', resolvedUrl: 'https://x', status: 'error' },
    ]);
    expect(summary).toEqual({ ok: 1, failed: 1, total: 2 });
  });

  it('never falls back to an external CDN and skips network fetches when unset', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    try {
      const localResolver = createMeshResolver({
        strategy: 'localUpload',
        localUrls: new Map(),
      });
      expect(localResolver('package://yam_linear_4310_ros2/model/meshes/gripper.stl')).toBe(
        'package://yam_linear_4310_ros2/model/meshes/gripper.stl',
      );
      expect(localResolver('/resources/Unitree_G1/meshes/pelvis.STL')).toBe(
        '/resources/Unitree_G1/meshes/pelvis.STL',
      );

      const statuses = await buildMeshReferenceStatuses({
        meshReferences: ['package://yam_linear_4310_ros2/model/meshes/gripper.stl'],
        resolveMeshUrl: localResolver,
        strategy: 'localUpload',
      });
      expect(statuses[0]?.status).toBe('missing');
      expect(fetchMock).not.toHaveBeenCalled();

      const explicitDefaultResolver = createMeshResolver({
        strategy: 'localUpload',
        localUrls: new Map(),
        defaultRemoteBase: 'https://internal.example.com/resources/',
      });
      expect(explicitDefaultResolver('package://xArm7/meshes/base.stl')).toBe(
        'https://internal.example.com/resources/xArm7/meshes/base.stl',
      );
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});
