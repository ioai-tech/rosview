/**
 * Waiver and severity logic for `check-audit.mjs`, kept pure so it can be unit tested.
 */

/** Severities that never block. Anything else (high, critical, unknown, missing) does. */
const NON_BLOCKING = new Set(['info', 'low', 'moderate']);

export function isBlockingSeverity(severity) {
  return !NON_BLOCKING.has(String(severity ?? '').toLowerCase());
}

/** Advisory key of a `via` entry: the GHSA id, or null when there is none. */
export function advisoryId(viaEntry) {
  const url = typeof viaEntry === 'object' ? viaEntry.url ?? '' : '';
  return url.match(/GHSA-[0-9a-z-]+/i)?.[0].toUpperCase() ?? null;
}

/**
 * Parses `npm audit --json` output. A failed audit (registry unreachable, `{"error": ...}`, no
 * output, not an audit report) throws: it must never read as "zero advisories".
 */
export function parseAuditReport(text) {
  let report;
  try {
    report = JSON.parse(text);
  } catch {
    throw new Error('npm audit did not produce JSON (registry unreachable or npm failed)');
  }
  if (report == null || typeof report !== 'object') throw new Error('npm audit output is not a report');
  if (report.error) {
    throw new Error(`npm audit failed: ${report.error.summary ?? report.error.code ?? JSON.stringify(report.error)}`);
  }
  if (typeof report.vulnerabilities !== 'object' || report.vulnerabilities === null || report.metadata == null) {
    throw new Error('npm audit output has no vulnerability data (not an audit report)');
  }
  return report;
}

/** Advisories reachable from a node through `via`, including through dependency cycles. */
function reachableAdvisories(vulnerabilities, start) {
  const seen = new Set();
  const advisories = [];
  const stack = [start];
  while (stack.length > 0) {
    const name = stack.pop();
    if (seen.has(name)) continue;
    seen.add(name);
    for (const entry of vulnerabilities[name]?.via ?? []) {
      if (typeof entry === 'string') stack.push(entry);
      else advisories.push({ id: advisoryId(entry), severity: entry.severity });
    }
  }
  return advisories;
}

/**
 * Decides every package. A package blocks when its own severity or any advisory under it is
 * blocking (high, critical, unknown, missing). It is waived only when it reaches at least one
 * waived blocking advisory and no unwaived advisory of any severity; a dependency cycle is
 * therefore waived only when every advisory reachable in it is.
 *
 * @param {Record<string, {severity?: string, via?: Array<string | {url?: string, severity?: string}>}>} vulnerabilities
 * @param {Set<string>} waivers upper-case GHSA ids
 * @returns {Map<string, {blocking: boolean, waived: boolean, failing: boolean}>}
 */
export function evaluateAudit(vulnerabilities, waivers) {
  const result = new Map();
  for (const name of Object.keys(vulnerabilities)) {
    const reach = reachableAdvisories(vulnerabilities, name);
    const isWaived = (a) => a.id !== null && waivers.has(a.id);
    const unwaived = reach.some((a) => !isWaived(a));
    const waivedBlocking = reach.some((a) => isWaived(a) && isBlockingSeverity(a.severity));
    const blocking = isBlockingSeverity(vulnerabilities[name].severity) || reach.some((a) => isBlockingSeverity(a.severity));
    const waived = !unwaived && waivedBlocking;
    result.set(name, { blocking, waived, failing: blocking && !waived });
  }
  return result;
}

/** Waived advisory ids that appear in the production dependency graph (`npm audit --omit=dev`). */
export function waivedInProduction(productionVulnerabilities, waivers) {
  const found = new Set();
  for (const node of Object.values(productionVulnerabilities)) {
    for (const entry of node.via ?? []) {
      const id = typeof entry === 'string' ? null : advisoryId(entry);
      if (id && waivers.has(id)) found.add(id);
    }
  }
  return [...found];
}

/** Simple wildcard match (`*` matches any substring) used for Dependabot group patterns. */
export function matchPackagePattern(name, pattern) {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`).test(name);
}

/**
 * Extract the `patterns` list of a named Dependabot group from `.github/dependabot.yml`.
 */
export function parseDependabotGroupPatterns(yamlText, groupName) {
  const lines = yamlText.split(/\r?\n/);
  const groupRe = new RegExp(`^(\\s*)${groupName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:\\s*$`);
  let groupIndent = -1;
  let inPatterns = false;
  let patternsIndent = -1;
  const patterns = [];

  for (const raw of lines) {
    const line = raw.replace(/#.*$/, '');
    if (!line.trim()) continue;
    const indent = line.match(/^(\s*)/)[1].length;
    if (groupIndent === -1) {
      const m = line.match(groupRe);
      if (m) groupIndent = m[1].length;
      continue;
    }
    if (indent <= groupIndent) break;
    if (!inPatterns) {
      if (line.trim() === 'patterns:') {
        inPatterns = true;
        patternsIndent = indent;
      }
      continue;
    }
    if (indent <= patternsIndent) break;
    const item = line.trim().match(/^-\s*["']?([^"'\s]+)["']?\s*$/);
    if (item) patterns.push(item[1]);
  }
  return patterns;
}

/** Resolve a package name from a lockfile package key using Node's nested node_modules lookup. */
function resolveLockfilePackageKey(packages, fromKey, depName) {
  let base = fromKey;
  while (true) {
    const candidate = base ? `${base}/node_modules/${depName}` : `node_modules/${depName}`;
    if (Object.hasOwn(packages, candidate)) return candidate;
    if (!base) return null;
    const idx = base.lastIndexOf('/node_modules/');
    base = idx === -1 ? '' : base.slice(0, idx);
  }
}

/** Package name for a lockfile key like `node_modules/a/node_modules/@scope/b`. */
function packageNameFromLockfileKey(key) {
  const idx = key.lastIndexOf('node_modules/');
  return idx === -1 ? key : key.slice(idx + 'node_modules/'.length);
}

/**
 * Collect all package names reachable in `package-lock.json` (`packages` map) starting from `rootNames`.
 */
export function collectReachablePackages(lockfilePackages, rootNames) {
  const visitedKeys = new Set();
  const names = new Set();
  const stack = [];
  for (const name of rootNames) {
    const key = resolveLockfilePackageKey(lockfilePackages, '', name);
    if (key) stack.push(key);
  }
  while (stack.length > 0) {
    const key = stack.pop();
    if (visitedKeys.has(key)) continue;
    visitedKeys.add(key);
    names.add(packageNameFromLockfileKey(key));
    const entry = lockfilePackages[key];
    if (!entry) continue;
    for (const deps of [entry.dependencies, entry.optionalDependencies]) {
      if (!deps) continue;
      for (const depName of Object.keys(deps)) {
        const nextKey = resolveLockfilePackageKey(lockfilePackages, key, depName);
        if (nextKey && !visitedKeys.has(nextKey)) stack.push(nextKey);
      }
    }
  }
  return names;
}

/** Waived advisory ids reachable from any package in `bundledPackages`. */
export function waivedInBundledRuntime(vulnerabilities, waivers, bundledPackages) {
  const found = new Set();
  for (const name of Object.keys(vulnerabilities)) {
    if (!bundledPackages.has(name)) continue;
    for (const adv of reachableAdvisories(vulnerabilities, name)) {
      if (adv.id && waivers.has(adv.id)) found.add(adv.id);
    }
  }
  return [...found];
}
