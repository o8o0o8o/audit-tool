/**
 * Permissions-Policy Analyzer
 * Checks for Permissions-Policy (and legacy Feature-Policy) header
 * and evaluates policy quality
 */

import { SEVERITY } from '../../constants';
import { getHeader } from '../../utils';
import type { Issue, PageInfo } from '../../types';

// Sensitive features that should be restricted
const SENSITIVE_FEATURES = [
  'camera',
  'microphone',
  'geolocation',
  'payment',
  'usb',
  'bluetooth',
  'serial',
  'hid',
  'midi',
  'magnetometer',
  'gyroscope',
  'accelerometer',
];

/** Misspellings of Permissions-Policy seen on live sites (all ignored by browsers). */
const MISSPELLED_PERMISSIONS_POLICY = [
  'permission-policy',
  'permissions-policies',
  'permission-policies',
  'permissions_policy',
];

class PermissionsPolicyAnalyzer {
  static analyze(pageData: PageInfo, _url: string) {
    const issues: Issue[] = [];
    const warnings: Issue[] = [];
    const info: {
      hasPermissionsPolicy: boolean;
      hasFeaturePolicy: boolean;
      directives: Record<string, string>;
      overpermissive: string[];
      restricted: string[];
    } = {
      hasPermissionsPolicy: false,
      hasFeaturePolicy: false,
      directives: {},
      overpermissive: [],
      restricted: [],
    };

    const headers = pageData.responseHeaders ?? {};

    // Check both Permissions-Policy and legacy Feature-Policy
    const ppHeader = getHeader(headers, 'permissions-policy') ?? '';
    const fpHeader = getHeader(headers, 'feature-policy') ?? '';

    info.hasPermissionsPolicy = ppHeader.length > 0;
    info.hasFeaturePolicy = fpHeader.length > 0;

    if (!info.hasPermissionsPolicy && !info.hasFeaturePolicy) {
      // A misspelled name ("Permission-Policy") is sent by real sites; browsers ignore it.
      const misspelled = MISSPELLED_PERMISSIONS_POLICY.find((name) => (getHeader(headers, name) ?? '').length > 0);
      issues.push({
        message: 'Missing Permissions-Policy header',
        detail: misspelled
          ? `The page sends a "${misspelled}" header, which is not a real header name: browsers ignore it, so no Permissions-Policy is in force. Rename it to "Permissions-Policy" (plural) and keep its value.`
          : 'No Permissions-Policy header found. This header controls which browser features (camera, microphone, geolocation, payment) the page can use. Add it to restrict unnecessary API access.',
        severity: SEVERITY.MEDIUM,
      });
      return { issues, warnings, info };
    }

    // Parse Permissions-Policy (format: feature=(allowlist), feature=())
    const policyString = ppHeader || fpHeader;
    const directives = this.parsePolicy(policyString, info.hasPermissionsPolicy);
    info.directives = directives;

    // Check for overpermissive directives
    for (const feature of SENSITIVE_FEATURES) {
      const value = directives[feature];
      if (value === '*' || value === undefined) {
        // Feature either explicitly allows all or isn't restricted
        if (value === '*') {
          info.overpermissive.push(feature);
        }
      } else if (value === '()' || value === "'none'" || value === 'none') {
        info.restricted.push(feature);
      }
    }

    if (info.overpermissive.length > 0) {
      warnings.push({
        message: 'Overpermissive Permissions-Policy directives',
        detail: `${info.overpermissive.length} sensitive features allow all origins: ${info.overpermissive.join(', ')}. Consider restricting to self or specific origins.`,
        severity: SEVERITY.LOW,
      });
    }

    return { issues, warnings, info };
  }

  private static parsePolicy(header: string, isPermissionsPolicy: boolean): Record<string, string> {
    const directives: Record<string, string> = {};

    if (isPermissionsPolicy) {
      // Permissions-Policy format: camera=(), geolocation=(self), payment=*
      const parts = header.split(',').map((p) => p.trim());
      for (const part of parts) {
        const eqIndex = part.indexOf('=');
        if (eqIndex > -1) {
          const feature = part.substring(0, eqIndex).trim();
          const value = part.substring(eqIndex + 1).trim();
          directives[feature] = value;
        }
      }
    } else {
      // Feature-Policy format: camera 'none'; geolocation 'self'
      const parts = header.split(';').map((p) => p.trim());
      for (const part of parts) {
        const [feature, ...valueParts] = part.split(/\s+/);
        if (feature) {
          directives[feature] = valueParts.join(' ') || '*';
        }
      }
    }

    return directives;
  }
}

export { PermissionsPolicyAnalyzer };
