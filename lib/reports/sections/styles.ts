/**
 * CSS Styles for HTML Reports
 * Contains all styling for the SEO audit HTML report.
 * References design tokens defined in design-tokens.ts.
 */

import { getDesignTokens } from './design-tokens';
import { getUIComponents } from './ui-components';
import { getPanelStyles } from './report-panel';
import { getHeaderStyles } from './report-header';

/**
 * Generate the CSS styles for the HTML report
 * @returns {string} CSS styles wrapped in style tags
 */
function getStyles() {
  return `
      <style>
          ${getDesignTokens()}
          ${getUIComponents()}
          ${getScoreRulesStyles()}
          * {
              margin: 0;
              padding: 0;
              box-sizing: border-box;
          }

          body {
              font-family: var(--font-family-sans);
              background: var(--color-bg-page);
              color: var(--color-text-primary);
              line-height: var(--line-height-normal);
              padding: 0 var(--space-9) var(--space-6);
              scroll-behavior: smooth;
              color-scheme: dark;
              -webkit-font-smoothing: antialiased;
              font-size: var(--font-size-base);
          }

          .container {
              max-width: 100%;
              margin: 0 auto;
          }

          header {
              background: var(--color-bg-page);
              padding: 0 0 var(--space-8);
              border-bottom: 1px solid var(--color-border-default);
              margin-bottom: var(--space-8);
          }

          .fr-header-bar {
              display: flex;
              align-items: center;
              justify-content: space-between;
              gap: var(--space-5);
              flex-wrap: wrap;
              height: 72px;
              margin-bottom: var(--space-8);
          }

          .fr-wordmark {
              font-family: var(--font-family-sans);
              font-size: 20px;
              font-weight: var(--font-weight-bold);
              letter-spacing: 0.08em;
              text-transform: uppercase;
              color: var(--color-text-primary);
              text-decoration: none;
              white-space: nowrap;
          }

          .fr-wordmark-dot {
              color: var(--color-accent);
          }

          .fr-header-tag {
              font-size: var(--font-size-sm);
              color: var(--color-text-muted);
          }

          h1, h2, h3, h4 {
              font-family: var(--font-family-sans);
              color: var(--color-text-primary);
          }

          h1 {
              font-size: clamp(32px, 5vw, 56px);
              line-height: 1.05;
              font-weight: var(--font-weight-bold);
              letter-spacing: -0.02em;
              margin-bottom: var(--space-4);
          }

          h2 {
              font-weight: var(--font-weight-bold);
              letter-spacing: -0.01em;
          }

          a { color: var(--color-link); }
          a:hover { color: var(--color-link-hover); }

          .section {
              background: var(--color-bg-surface);
              border: 1px solid var(--color-border-default);
              border-radius: var(--radius-card);
              padding: var(--space-8);
              margin-bottom: var(--space-8);
              max-width: 100%;
              overflow-x: auto;
          }

          .fr-btn {
              display: inline-flex;
              align-items: center;
              justify-content: center;
              gap: var(--space-3);
              min-height: 44px;
              padding: 0 24px;
              font-family: var(--font-family-sans);
              font-size: var(--font-size-md);
              font-weight: var(--font-weight-medium);
              line-height: 1;
              border-radius: var(--radius-pill);
              border: 1px solid var(--color-accent);
              background: var(--color-accent);
              color: var(--color-on-accent);
              cursor: pointer;
              transition: background-color var(--transition-fast), transform var(--transition-fast);
          }

          .fr-btn:hover {
              background: var(--color-accent-light);
              border-color: var(--color-accent-light);
              transform: scale(0.98);
          }

          .fr-btn--outline {
              background: transparent;
              color: var(--color-text-primary);
          }

          .fr-btn--outline:hover {
              background: var(--color-accent);
              color: var(--color-on-accent);
          }

          .fr-btn--sm {
              min-height: 32px;
              padding: 0 16px;
              font-size: var(--font-size-sm);
          }

          .export-section {
              margin-top: var(--space-7);
              padding: var(--space-6);
              background: var(--color-bg-surface);
              border: 1px solid var(--color-border-default);
              border-radius: var(--radius-card);
          }

          .export-section-inner {
              display: flex;
              align-items: center;
              justify-content: space-between;
              flex-wrap: wrap;
              gap: var(--space-4);
          }

          .export-section-label {
              font-size: var(--font-size-sm);
              color: var(--color-text-secondary);
          }

          .export-section-actions {
              display: flex;
              gap: var(--space-3);
              flex-wrap: wrap;
          }

          .subtitle {
              color: var(--color-text-muted);
              font-size: var(--font-size-base);
          }

          .stats {
              display: flex;
              gap: var(--space-6);
              margin-top: var(--space-4);
              flex-wrap: wrap;
          }

          .stat {
              font-size: var(--font-size-base);
          }

          .stat-label {
              color: var(--color-text-muted);
          }

          .stat-value {
              font-weight: var(--font-weight-semibold);
              color: var(--color-text-primary);
          }

          .table-container {
              background: var(--color-bg-surface);
              border-radius: var(--radius-lg);
              box-shadow: var(--shadow-sm);
              overflow-x: auto;
              overflow-y: auto;
              max-height: 80vh;
              position: relative;
          }

          .table-container::after {
              content: '';
              position: absolute;
              top: 0;
              right: 0;
              bottom: 0;
              width: 30px;
              background: linear-gradient(to left, rgba(0,0,0,0.9), transparent);
              pointer-events: none;
          }

          .table-container table {
              width: 100%;
              min-width: 4500px;
              border-collapse: collapse;
              font-size: var(--font-size-sm);
          }

          .table-container thead {
              background: var(--color-bg-page);
              position: sticky;
              top: 0;
              z-index: 10;
          }

          .table-container th {
              padding: 12px 8px;
              text-align: left;
              font-weight: var(--font-weight-semibold);
              color: var(--color-text-secondary);
              border-bottom: 2px solid var(--color-border-default);
              white-space: nowrap;
          }

          .table-container th.url-col {
              min-width: 300px;
              max-width: 400px;
          }

          .table-container th .threshold {
              display: block;
              font-size: var(--font-size-xs);
              font-weight: var(--font-weight-medium);
          }

          .table-container th[title] {
              cursor: help;
          }

          .table-container th[title]:hover {
              background: var(--color-bg-surface-alt);
          }

          .learn-more-link {
              display: inline-block;
              margin-left: 4px;
              text-decoration: none;
              color: var(--color-info);
              font-size: var(--font-size-xs);
              opacity: 0.7;
              vertical-align: middle;
          }

          .learn-more-link:hover {
              opacity: 1;
              color: var(--color-link-hover);
              color: var(--color-text-disabled);
              margin-top: 2px;
          }

          .table-container td {
              padding: 10px 8px;
              border-bottom: 1px solid var(--color-border-default);
              color: var(--color-text-muted);
          }

          .table-container tr:hover td {
              background: var(--color-bg-page);
          }

          .table-container tr:hover td:first-child {
              background: var(--color-border-default);
          }

          .table-container tr:last-child td {
              border-bottom: none;
          }

          .table-container tbody tr td:first-child {
              position: sticky;
              left: 0;
              background: var(--color-bg-surface);
              z-index: 5;
              border-right: 1px solid var(--color-border-default);
          }

          .table-container tbody tr:hover td:first-child {
              background: var(--color-border-default);
          }

          .url-link {
              color: var(--color-link);
              text-decoration: none;
              word-break: break-all;
              font-weight: var(--font-weight-medium);
          }

          .url-link:hover {
              text-decoration: underline;
          }

          .source-badge {
              display: inline-block;
              padding: 2px 6px;
              border-radius: var(--radius-sm);
              font-size: var(--font-size-2xs);
              font-weight: var(--font-weight-semibold);
              text-transform: uppercase;
              margin-left: 8px;
              vertical-align: middle;
          }

          .source-sitemap {
              background: var(--blue-100);
              color: var(--blue-800);
          }

          .source-discovered {
              background: var(--amber-100);
              color: var(--color-warning-text);
          }

          .status-badge {
              display: inline-block;
              padding: 3px 8px;
              border-radius: var(--radius-sm);
              font-size: var(--font-size-xs);
              font-weight: var(--font-weight-semibold);
              color: #000;
              text-align: center;
              min-width: 40px;
          }

          .metric-cell {
              font-weight: var(--font-weight-semibold);
              text-align: right;
          }

          .text-cell {
              max-width: 200px;
              overflow: hidden;
              text-overflow: ellipsis;
              white-space: nowrap;
          }

          /* Only the pages table opens a cell on click (scripts.ts), so only it gets the ℹ marker. */
          #pagesTable td[title]:not([title=""]) {
              cursor: pointer;
              position: relative;
          }

          #pagesTable td[title]:not([title=""]):hover {
              background: var(--color-bg-surface-alt);
          }

          #pagesTable td[title]:not([title=""])::after {
              content: 'ℹ';
              position: absolute;
              top: 2px;
              right: 2px;
              font-size: var(--font-size-2xs);
              color: var(--color-text-disabled);
              opacity: 0.5;
              transition: opacity 0.2s;
          }

          #pagesTable td[title]:not([title=""]):hover::after {
              opacity: 1;
              color: var(--color-info);
          }

          /* Incoming links cell styles */
          .incoming-links-cell[data-count]:not([data-count="0"]):hover {
              background: var(--color-bg-surface-alt);
          }

          /* Modal styles */
          .modal-overlay {
              display: none;
              position: fixed;
              top: 0;
              left: 0;
              right: 0;
              bottom: 0;
              background: rgba(0, 0, 0, 0.5);
              z-index: 1000;
              animation: fadeIn 0.2s ease-out;
          }

          .modal-overlay.active {
              display: flex;
              align-items: center;
              justify-content: center;
              padding: 20px;
          }

          .modal-content {
              background: var(--color-bg-surface);
              border-radius: var(--radius-lg);
              box-shadow: var(--shadow-xl);
              max-width: 600px;
              width: 100%;
              max-height: 80vh;
              overflow-y: auto;
              animation: slideUp 0.2s ease-out;
          }

          .modal-header {
              padding: 20px 24px;
              border-bottom: 1px solid var(--color-border-default);
              display: flex;
              align-items: center;
              justify-content: space-between;
          }

          .modal-title {
              font-size: var(--font-size-lg);
              font-weight: var(--font-weight-semibold);
              color: var(--color-text-primary);
              margin: 0;
          }

          .modal-close {
              background: none;
              border: none;
              font-size: var(--font-size-2xl);
              color: var(--color-text-disabled);
              cursor: pointer;
              padding: 0;
              width: 32px;
              height: 32px;
              display: flex;
              align-items: center;
              justify-content: center;
              border-radius: var(--radius-sm);
              transition: all 0.2s;
          }

          .modal-close:hover {
              background: var(--color-bg-surface-alt);
              color: var(--color-text-primary);
          }

          .modal-body {
              padding: 24px;
              color: var(--color-text-secondary);
              line-height: var(--line-height-normal);
              word-wrap: break-word;
          }

          .modal-body.with-html {
              white-space: normal;
          }

          .modal-body.with-html pre {
              white-space: pre-wrap;
              background: var(--color-bg-page);
              padding: 12px;
              border-radius: var(--radius-sm);
              font-size: var(--font-size-sm);
              margin: 12px 0;
          }

          .metric-section {
              margin-bottom: 16px;
              padding-bottom: 16px;
              border-bottom: 1px solid var(--color-border-default);
          }

          .metric-section:last-child {
              border-bottom: none;
              margin-bottom: 0;
              padding-bottom: 0;
          }

          .metric-section h4 {
              font-size: var(--font-size-base);
              font-weight: var(--font-weight-semibold);
              color: var(--color-text-primary);
              margin-bottom: 8px;
          }

          .metric-section p {
              font-size: var(--font-size-sm);
              color: var(--color-text-muted);
              margin: 4px 0;
          }

          .threshold-grid {
              display: grid;
              grid-template-columns: repeat(3, 1fr);
              gap: 8px;
              margin: 12px 0;
          }

          .threshold-item {
              padding: 8px;
              border-radius: var(--radius-sm);
              font-size: var(--font-size-xs);
              text-align: center;
          }

          .threshold-good {
              background: var(--color-success-bg);
              color: var(--color-success-text);
              border: 1px solid var(--color-success-border);
          }

          .threshold-warning {
              background: var(--color-warning-bg);
              color: var(--color-warning-text);
              border: 1px solid var(--color-warning-border);
          }

          .threshold-bad {
              background: var(--color-error-bg);
              color: var(--color-error-text);
              border: 1px solid var(--color-error-border);
          }

          .source-links {
              margin-top: 12px;
          }

          .source-links h4 {
              font-size: var(--font-size-sm);
              font-weight: var(--font-weight-semibold);
              color: var(--color-text-secondary);
              margin-bottom: 8px;
          }

          .source-links a {
              display: block;
              color: var(--color-link);
              text-decoration: none;
              font-size: var(--font-size-sm);
              padding: 6px 0;
              transition: color 0.2s;
          }

          .source-links a:hover {
              color: var(--color-link-hover);
              text-decoration: underline;
          }

          .source-links a::before {
              content: '→ ';
              margin-right: 4px;
          }

          .modal-url {
              font-size: var(--font-size-xs);
              color: var(--color-text-muted);
              background: var(--color-bg-page);
              padding: 8px 12px;
              border-radius: var(--radius-sm);
              word-break: break-all;
              margin-bottom: 16px;
          }

          @keyframes fadeIn {
              from { opacity: 0; }
              to { opacity: 1; }
          }

          @keyframes slideUp {
              from {
                  opacity: 0;
                  transform: translateY(20px);
              }
              to {
                  opacity: 1;
                  transform: translateY(0);
              }
          }

          th.sortable {
              cursor: pointer;
              user-select: none;
              position: relative;
              padding-right: 20px;
          }

          th.sortable:hover {
              background: var(--color-bg-surface-alt);
          }

          th.sortable::after {
              content: '⇅';
              position: absolute;
              right: 8px;
              opacity: 0.3;
              font-size: var(--font-size-xs);
          }

          th.sortable.asc::after {
              content: '↑';
              opacity: 1;
              color: var(--color-info);
          }

          th.sortable.desc::after {
              content: '↓';
              opacity: 1;
              color: var(--color-info);
          }

          footer {
              background: var(--fr-dark);
              background-image: none;
              color: var(--color-text-muted);
              font-size: var(--font-size-sm);
              margin-top: var(--space-10);
              padding: var(--space-9) var(--space-9);
              border-radius: var(--radius-card) var(--radius-card) 0 0;
              border-top: 1px solid var(--color-border-default);
          }

          .fr-footer-inner {
              display: flex;
              justify-content: space-between;
              align-items: center;
              flex-wrap: wrap;
              gap: var(--space-5);
          }

          .fr-footer-meta {
              display: flex;
              flex-direction: column;
              gap: var(--space-1);
          }

          .fr-footer-actions {
              display: flex;
              gap: var(--space-3);
          }

          .good { color: var(--color-success); }
          .warning { color: var(--color-warning); }
          .bad { color: var(--color-error); }
          .neutral { color: var(--color-text-disabled); }

          /* Executive Summary Styles */
          .executive-summary {
              background: var(--gradient-executive);
              padding: 30px;
              border-radius: var(--radius-xl);
              margin: 30px 0;
              color: white;
              box-shadow: none;
              border: 1px solid var(--color-border-default);
          }

          .executive-summary h2 {
              font-size: var(--font-size-2xl);
              font-weight: var(--font-weight-bold);
              margin-bottom: 20px;
              text-align: center;
          }

          .summary-score {
              text-align: center;
              margin-bottom: 30px;
          }

          .score-circle {
              display: inline-block;
              width: 140px;
              height: 140px;
              border-radius: 50%;
              background: rgba(255, 255, 255, 0.2);
              display: flex;
              align-items: center;
              justify-content: center;
              flex-direction: column;
              margin: 0 auto;
              backdrop-filter: blur(10px);
              border: 3px solid rgba(255, 255, 255, 0.3);
          }

          .score-number {
              font-size: var(--font-size-4xl);
              font-weight: var(--font-weight-extrabold);
              line-height: 1;
          }

          /* Score donut ring */
          .score-ring {
              position: absolute;
              top: 0;
              left: 0;
              right: 0;
              bottom: 0;
              border-radius: 50%;
              --score: 0;
              --color: var(--color-error);
              background: conic-gradient(
                  var(--color) calc(var(--score) * 3.6deg),
                  rgba(255,255,255,0.15) 0
              );
              mask: radial-gradient(farthest-side, transparent calc(100% - 6px), black calc(100% - 5px));
              -webkit-mask: radial-gradient(farthest-side, transparent calc(100% - 6px), black calc(100% - 5px));
              animation: scoreRingFill 1s ease-out forwards;
          }

          @keyframes scoreRingFill {
              from { --score: 0; }
          }

          /* Score count-up animation */
          @keyframes scoreCountUp {
              from { opacity: 0; transform: scale(0.5); }
              to { opacity: 1; transform: scale(1); }
          }

          .score-circle {
              animation: scoreCountUp 0.6s ease-out;
          }

          @keyframes scorePulse {
              0%, 100% { box-shadow: 0 0 0 0 rgba(255,255,255,0.4); }
              50% { box-shadow: 0 0 0 12px rgba(255,255,255,0); }
          }

          .score-circle.animated {
              animation: scoreCountUp 0.6s ease-out, scorePulse 1.5s ease-in-out 0.6s;
          }

          .score-label {
              font-size: var(--font-size-xs);
              text-transform: uppercase;
              letter-spacing: 1px;
              opacity: 0.9;
              margin-top: 4px;
          }

          .summary-grid {
              display: grid;
              grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
              gap: 15px;
              margin-top: 20px;
          }

          .summary-card {
              background: rgba(255, 255, 255, 0.15);
              backdrop-filter: blur(10px);
              padding: 16px;
              border-radius: var(--radius-lg);
              text-align: center;
              border: 1px solid rgba(255, 255, 255, 0.2);
          }

          .summary-card-value {
              font-size: var(--font-size-2xl);
              font-weight: var(--font-weight-bold);
              margin-bottom: 4px;
          }

          .summary-card-label {
              font-size: var(--font-size-xs);
              opacity: 0.9;
              text-transform: uppercase;
              letter-spacing: 0.5px;
          }

          .category-scores {
              display: grid;
              grid-template-columns: repeat(auto-fit, minmax(140px, 1fr));
              gap: 12px;
              margin-top: 20px;
          }

          .category-score-item {
              background: rgba(255, 255, 255, 0.1);
              padding: 12px;
              border-radius: var(--radius-md);
              text-align: center;
          }

          .category-score-value {
              font-size: var(--font-size-2xl);
              font-weight: var(--font-weight-bold);
              margin-bottom: 4px;
          }

          .category-score-label {
              font-size: var(--font-size-xs);
              opacity: 0.85;
          }

          /* Quick Wins & Top Issues Styles */
          .quick-wins-section {
              background: var(--gradient-success);
              padding: 30px;
              border-radius: var(--radius-xl);
              margin: 20px 0;
              color: white;
              box-shadow: none;
              border: 1px solid var(--color-border-default);
          }

          .top-issues-section {
              background: var(--gradient-danger);
              padding: 30px;
              border-radius: var(--radius-xl);
              margin: 20px 0;
              color: white;
              box-shadow: none;
              border: 1px solid var(--color-border-default);
          }

          .issues-section {
              background: var(--color-bg-surface);
              padding: 24px;
              border-radius: var(--radius-xl);
              margin: 20px 0;
              border: 1px solid var(--color-border-default);
              overflow-x: auto;
          }

          .severity-filter-bar {
              display: flex;
              gap: 6px;
              flex-wrap: wrap;
          }

          .sev-pill {
              padding: 5px 12px;
              border: 1px solid var(--color-border-strong);
              border-radius: var(--radius-full);
              background: var(--color-bg-surface);
              cursor: pointer;
              font-size: var(--font-size-xs);
              font-weight: var(--font-weight-medium);
              color: var(--color-text-secondary);
              transition: all 0.15s;
              display: inline-flex;
              align-items: center;
              gap: 6px;
          }

          .sev-pill:hover { border-color: var(--color-text-disabled); }
          .sev-pill.active { background: var(--gray-800); color: white; border-color: var(--gray-800); }

          .issues-table { width: 100%; border-collapse: collapse; table-layout: fixed; }
          .issues-table th {
              text-align: left;
              padding: 8px 12px;
              font-size: var(--font-size-xs);
              color: var(--color-text-disabled);
              border-bottom: 2px solid var(--color-border-default);
              font-weight: var(--font-weight-semibold);
              text-transform: uppercase;
              letter-spacing: 0.5px;
          }
          .issues-table-row:hover { background: var(--color-bg-surface-alt); }
          .issues-table-row td {
              padding: 10px 12px;
              border-bottom: 1px solid var(--color-bg-surface-alt);
              font-size: var(--font-size-base);
              vertical-align: middle;
          }

          .issue-sev-pill {
              display: inline-block;
              padding: 2px 8px;
              border-radius: var(--radius-sm);
              font-size: var(--font-size-xs);
              font-weight: var(--font-weight-semibold);
              text-transform: capitalize;
              white-space: nowrap;
          }

          .wins-issues-title {
              font-size: var(--font-size-xl);
              font-weight: var(--font-weight-bold);
              margin-bottom: 20px;
              text-align: center;
              display: flex;
              align-items: center;
              justify-content: center;
              gap: 10px;
          }

          .win-card, .issue-card {
              background: rgba(255, 255, 255, 0.15);
              backdrop-filter: blur(10px);
              padding: 20px;
              border-radius: var(--radius-lg);
              margin-bottom: 15px;
              border: 1px solid rgba(255, 255, 255, 0.2);
              transition: transform 0.2s, box-shadow 0.2s;
          }

          .win-card:hover, .issue-card:hover {
              transform: translateY(-2px);
              box-shadow: 0 6px 12px rgba(0, 0, 0, 0.2);
          }

          .win-header, .issue-header {
              display: flex;
              justify-content: space-between;
              align-items: flex-start;
              margin-bottom: 12px;
              flex-wrap: wrap;
              gap: 10px;
          }

          .win-title, .issue-title {
              font-size: var(--font-size-md);
              font-weight: var(--font-weight-semibold);
              flex: 1;
              min-width: 200px;
          }

          .win-badges, .issue-badges {
              display: flex;
              gap: 8px;
              flex-wrap: wrap;
          }

          .win-badge, .issue-badge-item {
              padding: 4px 10px;
              border-radius: var(--radius-xl);
              font-size: var(--font-size-xs);
              font-weight: var(--font-weight-semibold);
              text-transform: uppercase;
              letter-spacing: 0.5px;
              background: rgba(255, 255, 255, 0.25);
          }

          .fix-content {
              margin: 12px 0;
              padding: 12px;
              background: rgba(0, 0, 0, 0.1);
              border-radius: var(--radius-md);
              font-size: var(--font-size-base);
              line-height: var(--line-height-normal);
          }

          .code-example {
              background: rgba(0, 0, 0, 0.3);
              padding: 12px;
              border-radius: var(--radius-md);
              font-family: 'Courier New', monospace;
              font-size: var(--font-size-xs);
              margin: 8px 0;
              white-space: pre-wrap;
              word-wrap: break-word;
          }

          .affected-pages {
              font-size: var(--font-size-xs);
              opacity: 0.9;
              margin-top: 8px;
          }

          .resource-links {
              margin-top: 10px;
              padding-top: 10px;
              border-top: 1px solid rgba(255, 255, 255, 0.2);
          }

          .resource-link {
              display: inline-block;
              color: rgba(0,0,0,0.9);
              text-decoration: none;
              font-size: var(--font-size-sm);
              margin-right: 15px;
              margin-top: 5px;
              transition: color 0.2s;
          }

          .resource-link:hover {
              color: white;
              text-decoration: underline;
          }

          .resource-link::before {
              content: '📚 ';
          }

          /* CSV Export Button Styles */
          .export-btn {
              background: var(--color-accent);
              color: var(--color-on-accent);
              border: 1px solid var(--color-accent);
              padding: 10px 20px;
              border-radius: var(--radius-pill);
              cursor: pointer;
              font-family: var(--font-family-sans);
              font-size: var(--font-size-sm);
              font-weight: var(--font-weight-medium);
              transition: background-color var(--transition-fast), transform var(--transition-fast);
          }

          .export-btn:hover {
              background: var(--color-accent-light);
              border-color: var(--color-accent-light);
              transform: scale(0.98);
          }

          .export-btn:active {
              transform: translateY(0);
          }

          /* Charts Section Styles */
          .charts-section {
              background: var(--color-bg-surface);
              border-radius: var(--radius-xl);
              padding: 30px;
              margin: 30px auto;
              max-width: 100%;
              overflow-x: auto;
              box-shadow: var(--shadow-md);
          }

          .charts-grid {
              display: grid;
              grid-template-columns: repeat(auto-fit, minmax(400px, 1fr));
              gap: 30px;
              margin-top: 25px;
          }

          .chart-card {
              background: var(--color-bg-page);
              border-radius: var(--radius-lg);
              padding: 20px;
              box-shadow: var(--shadow-sm);
          }

          .chart-card-full-width {
              grid-column: 1 / -1;
          }

          .chart-title {
              font-size: var(--font-size-lg);
              font-weight: var(--font-weight-semibold);
              color: var(--gray-800);
              margin-bottom: 15px;
              text-align: center;
          }

          .chart-container {
              position: relative;
              height: 300px;
              margin: 0 auto;
          }

          #frequencyChart {
              cursor: pointer;
          }

          .no-wins-message {
              text-align: center;
              padding: 40px;
              font-size: var(--font-size-md);
              opacity: 0.9;
          }

          .progress-bar-container {
              background: rgba(0, 0, 0, 0.2);
              border-radius: var(--radius-full);
              height: 20px;
              overflow: hidden;
              margin: 8px 0;
          }

          .progress-bar {
              height: 100%;
              border-radius: var(--radius-full);
              transition: width 0.3s ease;
              display: flex;
              align-items: center;
              justify-content: center;
              font-size: var(--font-size-xs);
              font-weight: var(--font-weight-semibold);
          }

          .progress-good {
              background: linear-gradient(90deg, var(--green-emerald-500), var(--green-emerald-600));
          }

          .progress-warning {
              background: linear-gradient(90deg, var(--amber-500), var(--amber-600));
          }

          .progress-bad {
              background: linear-gradient(90deg, var(--red-500), var(--red-600));
          }

          .info-section {
              background: var(--color-bg-surface);
              padding: 20px 30px;
              border-radius: var(--radius-lg);
              box-shadow: var(--shadow-sm);
              margin-bottom: 20px;
          }

          .info-section h2 {
              font-size: var(--font-size-lg);
              font-weight: var(--font-weight-semibold);
              color: var(--color-text-primary);
              margin-bottom: 16px;
              border-bottom: 2px solid var(--color-border-default);
              padding-bottom: 8px;
          }

          .info-grid {
              display: grid;
              grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
              gap: 20px;
          }

          .info-card {
              background: var(--color-bg-page);
              padding: 16px;
              border-radius: var(--radius-md);
              border-left: 4px solid var(--color-info);
          }

          .info-card.error {
              border-left-color: var(--color-error);
              background: var(--color-error-bg);
          }

          .info-card.warning {
              border-left-color: var(--color-warning);
              background: var(--color-warning-bg);
          }

          .info-card.success {
              border-left-color: var(--color-success);
              background: var(--color-success-bg);
          }

          .info-card h3 {
              font-size: var(--font-size-base);
              font-weight: var(--font-weight-semibold);
              color: var(--color-text-secondary);
              margin-bottom: 8px;
          }

          .info-card p {
              font-size: var(--font-size-sm);
              color: var(--color-text-muted);
              margin: 4px 0;
          }

          .info-card ul {
              margin: 8px 0;
              padding-left: 20px;
          }

          .info-card li {
              font-size: var(--font-size-sm);
              color: var(--color-text-muted);
              margin: 4px 0;
          }

          .info-card .label {
              font-weight: var(--font-weight-semibold);
              color: var(--color-text-secondary);
          }

          .issue-badge {
              display: inline-block;
              padding: 2px 8px;
              border-radius: var(--radius-sm);
              font-size: var(--font-size-xs);
              font-weight: var(--font-weight-semibold);
              margin-right: 4px;
          }

          .issue-badge.critical {
              background: var(--red-200);
              color: var(--color-error-text);
          }

          .issue-badge.high {
              background: var(--orange-200);
              color: var(--orange-800);
          }

          .issue-badge.medium {
              background: var(--amber-100);
              color: var(--color-warning-text);
          }

          .issue-badge.low {
              background: var(--blue-100);
              color: var(--blue-800);
          }

          /* Save to PDF Button */
          .pdf-btn {
              background: var(--color-accent);
              color: var(--color-on-accent);
              border: 1px solid var(--color-accent);
              padding: 10px 20px;
              border-radius: var(--radius-pill);
              cursor: pointer;
              font-family: var(--font-family-sans);
              font-size: var(--font-size-sm);
              font-weight: var(--font-weight-medium);
              transition: background-color var(--transition-fast), transform var(--transition-fast);
          }

          .pdf-btn:hover {
              background: var(--color-accent-light);
              border-color: var(--color-accent-light);
              transform: scale(0.98);
          }

          .pdf-btn:active {
              transform: translateY(0);
          }

          /* Dark Mode */
          /* Sticky navigation sidebar */
          .report-nav {
              position: fixed;
              left: 0;
              top: 50%;
              transform: translateY(-50%);
              z-index: 800;
              display: flex;
              flex-direction: column;
              gap: 2px;
              padding: 8px 0;
              background: var(--color-bg-surface);
              border-radius: 0 8px 8px 0;
              box-shadow: 2px 0 8px rgba(0,0,0,0.1);
          }


          .report-nav a {
              display: flex;
              align-items: center;
              padding: 8px 12px;
              text-decoration: none;
              color: var(--color-text-muted);
              font-size: var(--font-size-lg);
              transition: all 0.2s;
              position: relative;
          }

          .report-nav a:hover {
              background: var(--color-bg-surface-alt);
              color: var(--color-text-primary);
          }


          .report-nav a .nav-label {
              display: none;
              position: absolute;
              left: 100%;
              top: 50%;
              transform: translateY(-50%);
              margin-left: 8px;
              padding: 4px 10px;
              background: var(--gray-900);
              color: #000;
              border-radius: var(--radius-sm);
              font-size: var(--font-size-xs);
              white-space: nowrap;
              pointer-events: none;
          }

          .report-nav a:hover .nav-label {
              display: block;
          }

          .report-nav a.active {
              color: var(--color-info);
              background: var(--blue-50);
          }


          /* Back to top button */
          .back-to-top {
              position: fixed;
              bottom: 30px;
              right: 30px;
              z-index: 900;
              background: var(--gradient-indigo);
              color: white;
              border: none;
              width: 48px;
              height: 48px;
              border-radius: 50%;
              cursor: pointer;
              font-size: var(--font-size-xl);
              display: none;
              align-items: center;
              justify-content: center;
              box-shadow: 0 4px 14px rgba(99, 102, 241, 0.4);
              transition: all 0.3s;
          }

          .back-to-top.visible {
              display: flex;
          }

          .back-to-top:hover {
              transform: scale(1.1);
          }

          /* Collapsible sections */
          .section-header {
              display: flex;
              align-items: center;
              justify-content: space-between;
              cursor: pointer;
              user-select: none;
          }

          .section-toggle {
              background: none;
              border: none;
              font-size: var(--font-size-lg);
              cursor: pointer;
              color: inherit;
              opacity: 0.6;
              transition: transform 0.3s;
              padding: 4px 8px;
          }

          .section-toggle.collapsed {
              transform: rotate(-90deg);
          }

          .section-content {
              overflow: hidden;
              transition: max-height 0.3s ease;
          }

          .section-content.collapsed {
              max-height: 0 !important;
              overflow: hidden;
          }

          /* Column picker */
          .column-picker-btn {
              background: var(--color-bg-surface-alt);
              border: 1px solid var(--color-border-strong);
              border-radius: var(--radius-md);
              padding: 8px 12px;
              cursor: pointer;
              font-size: var(--font-size-base);
              display: flex;
              align-items: center;
              gap: 4px;
          }

          .column-picker-btn:hover {
              background: var(--color-border-default);
          }

          .column-picker-dropdown {
              display: none;
              position: absolute;
              top: 100%;
              right: 0;
              background: var(--color-bg-surface);
              border: 1px solid var(--color-border-strong);
              border-radius: var(--radius-lg);
              box-shadow: 0 10px 25px rgba(0,0,0,0.15);
              padding: 12px;
              z-index: 100;
              max-height: 400px;
              overflow-y: auto;
              min-width: 220px;
          }


          .column-picker-dropdown.visible {
              display: block;
          }

          .column-picker-dropdown label {
              display: flex;
              align-items: center;
              gap: 8px;
              padding: 4px 0;
              font-size: var(--font-size-sm);
              cursor: pointer;
              color: var(--color-text-secondary);
          }


          .column-picker-dropdown .picker-group {
              font-weight: var(--font-weight-semibold);
              font-size: var(--font-size-xs);
              text-transform: uppercase;
              letter-spacing: 0.5px;
              color: var(--color-text-disabled);
              margin-top: 8px;
              margin-bottom: 4px;
              padding-top: 8px;
              border-top: 1px solid var(--color-border-default);
          }

          .column-picker-dropdown .picker-group:first-child {
              margin-top: 0;
              padding-top: 0;
              border-top: none;
          }

          /* Global search */
          .global-search {
              position: fixed;
              top: 20px;
              right: 70px;
              z-index: 900;
              display: none;
          }

          .global-search.visible {
              display: flex;
          }

          .global-search input {
              padding: 8px 14px;
              border: 2px solid var(--color-info);
              border-radius: var(--radius-lg);
              font-size: var(--font-size-base);
              width: 260px;
              outline: none;
              box-shadow: 0 4px 12px rgba(59, 130, 246, 0.2);
          }


          .global-search .search-count {
              position: absolute;
              right: 12px;
              top: 50%;
              transform: translateY(-50%);
              font-size: var(--font-size-xs);
              color: var(--color-text-disabled);
          }

          /* Keyboard shortcut hint */
          .keyboard-hint {
              position: fixed;
              bottom: 30px;
              left: 50%;
              transform: translateX(-50%);
              background: rgba(0,0,0,0.8);
              color: white;
              padding: 8px 16px;
              border-radius: var(--radius-lg);
              font-size: var(--font-size-xs);
              z-index: 1000;
              opacity: 0;
              transition: opacity 0.3s;
              pointer-events: none;
          }

          .keyboard-hint.visible {
              opacity: 1;
          }

          .keyboard-hint kbd {
              background: rgba(255,255,255,0.2);
              padding: 2px 6px;
              border-radius: var(--radius-sm);
              margin: 0 2px;
              font-family: monospace;
          }

          /* Search highlight */
          mark.search-highlight {
              background: var(--amber-200);
              color: var(--color-warning-text);
              padding: 0 2px;
              border-radius: 2px;
          }


          /* Page detail modal enhancements */
          .page-detail-grid {
              display: grid;
              grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
              gap: 12px;
              margin-top: 16px;
          }

          .page-detail-card {
              background: var(--color-bg-page);
              padding: 12px;
              border-radius: var(--radius-md);
              border-left: 3px solid var(--color-info);
          }


          .page-detail-card .detail-label {
              font-size: var(--font-size-xs);
              text-transform: uppercase;
              letter-spacing: 0.5px;
              color: var(--color-text-disabled);
              margin-bottom: 4px;
          }

          .page-detail-card .detail-value {
              font-size: var(--font-size-lg);
              font-weight: var(--font-weight-bold);
              color: var(--color-text-primary);
          }


          .page-detail-card .detail-status {
              font-size: var(--font-size-xs);
              margin-top: 2px;
          }

          /* Section tabs */
          .section-tabs {
              display: flex;
              gap: 0;
              background: var(--color-bg-surface);
              border-radius: var(--radius-lg) 8px 0 0;
              box-shadow: var(--shadow-sm);
              margin: 20px 0 0;
              overflow-x: auto;
              position: sticky;
              top: 0;
              z-index: 50;
          }


          .section-tab {
              padding: 12px 20px;
              border: none;
              background: transparent;
              color: var(--color-text-muted);
              font-size: var(--font-size-sm);
              font-weight: var(--font-weight-medium);
              cursor: pointer;
              border-bottom: 3px solid transparent;
              white-space: nowrap;
              transition: all 0.2s;
          }

          .section-tab:hover {
              color: var(--color-text-primary);
              background: var(--color-bg-page);
          }


          .section-tab.active {
              color: var(--color-info);
              border-bottom-color: var(--color-info);
              font-weight: var(--font-weight-semibold);
          }

          /* Pagination */
          .pagination {
              display: flex;
              justify-content: center;
              align-items: center;
              gap: 8px;
              margin-top: 16px;
              padding: 12px;
          }

          .pagination button {
              padding: 6px 12px;
              border: 1px solid var(--color-border-strong);
              border-radius: var(--radius-md);
              background: var(--color-bg-surface);
              color: var(--color-text-secondary);
              font-size: var(--font-size-sm);
              cursor: pointer;
              transition: all 0.2s;
          }

          .pagination button:hover:not(:disabled) {
              background: var(--color-bg-surface-alt);
          }

          .pagination button:disabled {
              opacity: 0.4;
              cursor: default;
          }

          .pagination button.active {
              background: var(--color-info);
              color: #000;
              border-color: var(--color-info);
          }

          .pagination .page-info {
              font-size: var(--font-size-sm);
              color: var(--color-text-muted);
              margin: 0 8px;
          }



          /* Row selection */
          tr.selected td {
              background: var(--blue-50) !important;
          }


          .selection-bar {
              position: fixed;
              bottom: 0;
              left: 0;
              right: 0;
              background: var(--gray-800);
              color: #000;
              padding: 12px 24px;
              display: none;
              align-items: center;
              justify-content: space-between;
              z-index: 900;
              box-shadow: 0 -4px 12px rgba(0,0,0,0.2);
          }

          .selection-bar.visible {
              display: flex;
          }

          .selection-bar button {
              padding: 6px 14px;
              border: 1px solid var(--gray-600);
              border-radius: var(--radius-md);
              background: transparent;
              color: #000;
              cursor: pointer;
              font-size: var(--font-size-sm);
              margin-left: 8px;
          }

          .selection-bar button:hover {
              background: var(--gray-700);
          }

          /* URL group header row */
          .url-group-row td {
              background: var(--color-bg-surface-alt) !important;
              font-weight: var(--font-weight-semibold);
              color: var(--color-text-secondary);
              padding: 8px 12px !important;
              border-bottom: 2px solid var(--color-border-strong);
              cursor: pointer;
          }


          .url-group-row td .group-count {
              font-weight: var(--font-weight-normal);
              color: var(--color-text-disabled);
              margin-left: 8px;
              font-size: var(--font-size-xs);
          }

          /* Filter preset buttons */
          .filter-presets {
              display: flex;
              gap: 8px;
              flex-wrap: wrap;
              margin-bottom: 12px;
          }

          .filter-preset-btn {
              padding: 5px 12px;
              border: 1px solid var(--color-border-strong);
              border-radius: var(--radius-full);
              background: var(--color-bg-surface);
              color: var(--color-text-secondary);
              font-size: var(--font-size-xs);
              cursor: pointer;
              transition: all 0.2s;
          }

          .filter-preset-btn:hover {
              background: var(--color-bg-surface-alt);
          }

          .filter-preset-btn.active {
              background: var(--color-info);
              color: #000;
              border-color: var(--color-info);
          }



          /* Row hover tooltip */
          .row-tooltip {
              position: fixed;
              z-index: 100;
              background: var(--color-bg-surface-alt);
              color: var(--color-text-primary);
              border: 1px solid var(--color-border-default);
              padding: 10px 14px;
              border-radius: var(--radius-lg);
              font-size: var(--font-size-xs);
              line-height: var(--line-height-normal);
              box-shadow: 0 8px 24px rgba(0,0,0,0.4);
              pointer-events: none;
              opacity: 0;
              transition: opacity 0.15s;
              max-width: min(420px, calc(100vw - 24px));
              white-space: normal;
              overflow-wrap: anywhere;
          }

          .row-tooltip .tt-gap { height: 8px; }
          .row-tooltip .tt-url { color: var(--color-text-muted); }

          .row-tooltip.visible {
              opacity: 1;
          }

          .row-tooltip .tt-label {
              color: var(--color-text-disabled);
              margin-right: 6px;
          }

          .row-tooltip .tt-good { color: var(--green-400); }
          .row-tooltip .tt-warn { color: var(--amber-400); }
          .row-tooltip .tt-bad { color: var(--red-400); }

          /* Horizontal scroll indicator for table */
          .table-scroll-wrapper {
              position: relative;
          }

          .scroll-indicator {
              position: absolute;
              top: 0;
              bottom: 0;
              width: 40px;
              pointer-events: none;
              z-index: 10;
              opacity: 0;
              transition: opacity 0.3s;
          }

          .scroll-indicator.right {
              right: 0;
              background: linear-gradient(to left, rgba(0,0,0,0.08), transparent);
          }

          .scroll-indicator.left {
              left: 0;
              background: linear-gradient(to right, rgba(0,0,0,0.08), transparent);
          }

          .scroll-indicator.visible {
              opacity: 1;
          }



          /* Floating action button */
          .fab-container {
              position: fixed;
              bottom: 30px;
              right: 90px;
              z-index: 900;
          }

          .fab-toggle {
              width: 48px;
              height: 48px;
              border-radius: 50%;
              background: var(--gradient-indigo);
              color: white;
              border: none;
              font-size: var(--font-size-xl);
              cursor: pointer;
              display: flex;
              align-items: center;
              justify-content: center;
              box-shadow: 0 4px 14px rgba(99, 102, 241, 0.4);
              transition: all 0.3s;
          }

          .fab-toggle:hover {
              transform: scale(1.1);
          }

          .fab-toggle.open {
              transform: rotate(45deg);
          }

          .fab-menu {
              position: absolute;
              bottom: 58px;
              right: 0;
              display: none;
              flex-direction: column;
              gap: 6px;
              max-height: 70vh;
              overflow-y: auto;
              padding: 8px 0;
          }

          .fab-menu.visible {
              display: flex;
          }

          .fab-item {
              padding: 8px 14px;
              background: var(--color-bg-surface);
              border: 1px solid var(--color-border-default);
              border-radius: var(--radius-lg);
              font-size: var(--font-size-sm);
              cursor: pointer;
              white-space: nowrap;
              box-shadow: 0 2px 8px rgba(0,0,0,0.1);
              transition: all 0.2s;
              text-align: left;
          }

          .fab-item:hover {
              background: var(--color-bg-surface-alt);
              transform: translateX(-4px);
          }

          .fab-divider {
              height: 1px;
              background: var(--color-border-default);
              margin: 2px 0;
          }


          .fab-label {
              font-size: var(--font-size-2xs);
              font-weight: var(--font-weight-semibold);
              text-transform: uppercase;
              letter-spacing: 0.5px;
              color: var(--color-text-disabled);
              padding: 4px 14px 0;
          }



          /* Copy toast notification */
          .copy-toast {
              position: fixed;
              bottom: 80px;
              left: 50%;
              transform: translateX(-50%) translateY(20px);
              background: var(--gray-900);
              color: #000;
              padding: 8px 16px;
              border-radius: var(--radius-lg);
              font-size: var(--font-size-sm);
              z-index: 1000;
              opacity: 0;
              transition: all 0.3s;
              pointer-events: none;
          }


          .copy-toast.visible {
              opacity: 1;
              transform: translateX(-50%) translateY(0);
          }

          /* Responsive sidebar */
          @media (max-width: 768px) {
              .report-nav {
                  display: none;
              }

              .section-tabs {
                  font-size: var(--font-size-xs);
              }

              .section-tab {
                  padding: 8px 12px;
              }

              .fab-container {
                  right: 20px;
                  bottom: 20px;
              }


              .global-search {
                  right: 52px;
                  top: 10px;
              }

              .global-search input {
                  width: 180px;
                  font-size: var(--font-size-xs);
              }

              header {
                  padding: 16px;
              }

              h1 {
                  font-size: var(--font-size-lg);
              }

              .executive-summary {
                  padding: 16px;
              }

              .score-circle {
                  width: 100px;
                  height: 100px;
              }

              .score-number {
                  font-size: 36px;
              }

              .summary-grid {
                  grid-template-columns: repeat(3, 1fr);
                  gap: 8px;
              }

              .charts-grid {
                  grid-template-columns: 1fr;
              }

              .export-section {
                  display: none;
              }
          }

          /* Performance budget indicator */
          .perf-budget {
              display: inline-flex;
              align-items: center;
              gap: 3px;
              font-size: var(--font-size-xs);
          }

          .perf-budget-bar {
              width: 40px;
              height: 6px;
              background: var(--color-border-default);
              border-radius: var(--radius-sm);
              overflow: hidden;
              display: inline-block;
          }

          .perf-budget-fill {
              height: 100%;
              border-radius: var(--radius-sm);
              transition: width 0.3s;
          }

          /* Reading progress bar */
          .reading-progress {
              position: fixed;
              top: 0;
              left: 0;
              height: 3px;
              background: linear-gradient(90deg, var(--blue-500), var(--purple-500));
              z-index: 9999;
              transition: width 0.1s linear;
              width: 0%;
          }

          /* Skip to content link */
          .skip-link {
              position: absolute;
              top: -40px;
              left: 0;
              background: var(--color-info);
              color: #000;
              padding: 8px 16px;
              z-index: 10000;
              border-radius: 0 0 8px 0;
              font-size: var(--font-size-base);
              transition: top 0.3s;
          }

          .skip-link:focus {
              top: 0;
          }

          /* Reduced motion */
          @media (prefers-reduced-motion: reduce) {
              *, *::before, *::after {
                  animation-duration: 0.01ms !important;
                  transition-duration: 0.01ms !important;
                  scroll-behavior: auto !important;
              }
          }



          /* Focus ring for keyboard navigation */
          :focus-visible {
              outline: 3px solid var(--color-info);
              outline-offset: 2px;
          }





          /* Insight Badges */
          .insight-badge {
              display: inline-block;
              padding: 4px 10px;
              border-radius: var(--radius-xl);
              font-size: var(--font-size-xs);
              font-weight: var(--font-weight-medium);
          }
          .insight-badge.warn {
              background: rgba(251, 191, 36, 0.2);
              color: var(--amber-400);
          }
          .insight-badge.info {
              background: rgba(96, 165, 250, 0.2);
              color: #93c5fd;
          }

          /* Summary Card Urgency Hint */
          .summary-card-hint {
              font-size: var(--font-size-2xs);
              margin-top: 4px;
              opacity: 0.8;
              font-weight: var(--font-weight-semibold);
              letter-spacing: 0.5px;
              text-transform: uppercase;
          }

          /* Section Divider */
          .section-divider {
              height: 1px;
              background: linear-gradient(90deg, transparent, var(--color-border-strong), transparent);
              margin: 30px 0;
          }

          /* Issue Education (Why This Matters) */
          .issue-education {
              margin-top: 10px;
              border-left: 3px solid var(--color-info);
              padding-left: 12px;
          }

          .education-toggle {
              cursor: pointer;
              font-size: var(--font-size-sm);
              font-weight: var(--font-weight-semibold);
              color: var(--color-info);
              user-select: none;
              list-style: none;
          }

          .education-toggle::-webkit-details-marker { display: none; }
          .education-toggle::before {
              content: '▶ ';
              font-size: var(--font-size-2xs);
              transition: transform 0.2s;
              display: inline-block;
          }
          details[open] > .education-toggle::before {
              transform: rotate(90deg);
          }

          .education-text {
              margin: 8px 0 4px;
              font-size: var(--font-size-sm);
              line-height: var(--line-height-normal);
              opacity: 0.9;
          }

          .education-link {
              font-size: var(--font-size-xs);
              color: var(--color-info);
              text-decoration: none;
          }
          .education-link:hover {
              text-decoration: underline;
          }


          /* Sticky Table Header */
          .table-container thead th {
              position: sticky;
              top: 0;
              z-index: 10;
              background: var(--color-bg-page);
              box-shadow: 0 2px 4px rgba(0,0,0,0.08);
          }


          /* Table Zebra Striping */
          #pagesTable tbody tr:nth-child(even) {
              background: rgba(0,0,0,0.02);
          }

          /* Table Row Hover */
          #pagesTable tbody tr:hover {
              background: rgba(59, 130, 246, 0.06) !important;
          }

          /* Keyboard Focus Row */
          #pagesTable tbody tr.keyboard-focus {
              outline: 2px solid var(--color-info);
              outline-offset: -2px;
              background: rgba(59, 130, 246, 0.08) !important;
          }

          /* Smooth Anchor Scroll Offset */
          [id] {
              scroll-margin-top: 20px;
          }

          /* Score Badge (for inline use) */
          .score-badge {
              display: inline-flex;
              align-items: center;
              justify-content: center;
              width: 36px;
              height: 36px;
              border-radius: 50%;
              font-weight: var(--font-weight-bold);
              font-size: var(--font-size-xs);
              color: white;
          }
          .score-badge.good { background: var(--color-success); }
          .score-badge.warning { background: var(--color-warning); }
          .score-badge.bad { background: var(--color-error); }

          /* Issue Count Badges on Section Tabs */
          .section-tab .tab-badge {
              display: inline-flex;
              align-items: center;
              justify-content: center;
              min-width: 20px;
              height: 20px;
              padding: 0 6px;
              border-radius: var(--radius-full);
              background: var(--color-error);
              color: #000;
              font-size: var(--font-size-xs);
              font-weight: var(--font-weight-semibold);
              margin-left: 6px;
              vertical-align: middle;
          }

          .section-tab .tab-badge.zero {
              background: var(--color-success);
          }

          /* Expandable Examples in Issue Cards */
          .affected-pages {
              font-size: var(--font-size-xs);
              margin-top: 8px;
          }

          .issue-example-item {
              padding: 6px 10px;
              margin: 3px 0;
              background: rgba(0, 0, 0, 0.05);
              border-radius: var(--radius-sm);
              border-left: 3px solid rgba(255, 255, 255, 0.3);
              word-break: break-word;
              line-height: var(--line-height-normal);
          }

          .issue-example-item a {
              color: var(--blue-400);
              text-decoration: underline;
              word-break: break-all;
          }

          .issue-example-item a:hover {
              color: #93c5fd;
          }

          .issue-toggle-btn {
              background: none;
              border: none;
              color: var(--blue-400);
              font-size: var(--font-size-xs);
              cursor: pointer;
              padding: 4px 0;
              text-decoration: underline;
              margin-top: 4px;
          }

          .issue-toggle-btn:hover {
              color: #93c5fd;
          }

          .show-more-btn {
              background: none;
              border: none;
              color: var(--color-info);
              font-size: var(--font-size-xs);
              cursor: pointer;
              padding: 4px 0;
              text-decoration: underline;
          }

          /* Table Filter Count */
          #filterCount {
              font-size: var(--font-size-sm);
              color: var(--color-text-muted);
              margin-left: 12px;
              font-style: italic;
          }

          /* Loading Skeleton */
          .skeleton {
              background: linear-gradient(90deg, var(--color-bg-surface-alt) 25%, var(--color-border-default) 50%, var(--color-bg-surface-alt) 75%);
              background-size: 200% 100%;
              animation: skeleton-shimmer 1.5s infinite;
              border-radius: var(--radius-sm);
          }
          @keyframes skeleton-shimmer {
              0% { background-position: 200% 0; }
              100% { background-position: -200% 0; }
          }

          /* Empty State */
          .empty-state {
              text-align: center;
              padding: 40px 20px;
              color: var(--color-text-disabled);
          }
          .empty-state-icon {
              font-size: var(--font-size-4xl);
              margin-bottom: 12px;
              opacity: 0.5;
          }
          .empty-state-text {
              font-size: var(--font-size-md);
              margin-bottom: 4px;
          }
          .empty-state-subtext {
              font-size: var(--font-size-sm);
              opacity: 0.7;
          }

          /* Animated Score Counter */
          .score-number {
              transition: color 0.3s;
          }

          /* Deep Link Hash Highlight */
          :target {
              animation: highlight-pulse 1s ease-out;
          }
          @keyframes highlight-pulse {
              0% { outline: 3px solid var(--color-info); outline-offset: 4px; }
              100% { outline: 3px solid transparent; outline-offset: 4px; }
          }

          /* Table Column Resize Handle */
          th.sortable {
              position: relative;
          }

          /* Tooltip for Category Scores */
          .category-tooltip {
              position: absolute;
              background: var(--gray-800);
              color: #000;
              padding: 8px 12px;
              border-radius: var(--radius-md);
              font-size: var(--font-size-xs);
              max-width: 250px;
              z-index: 100;
              pointer-events: none;
              opacity: 0;
              transition: opacity 0.2s;
              box-shadow: 0 4px 12px rgba(0,0,0,0.2);
          }
          .category-tooltip.visible { opacity: 1; }

          /* Notification Toast (improved) */
          .notification-toast {
              position: fixed;
              bottom: 30px;
              left: 50%;
              transform: translateX(-50%) translateY(20px);
              background: var(--gray-800);
              color: #000;
              padding: 12px 24px;
              border-radius: var(--radius-lg);
              font-size: var(--font-size-base);
              z-index: 2000;
              opacity: 0;
              transition: opacity 0.3s, transform 0.3s;
              box-shadow: 0 4px 12px rgba(0,0,0,0.3);
              pointer-events: none;
          }
          .notification-toast.visible {
              opacity: 1;
              transform: translateX(-50%) translateY(0);
          }

          /* Timeline/Phase Visualization */
          .phase-timeline {
              display: flex;
              gap: 0;
              margin: 16px 0;
              height: 8px;
              border-radius: var(--radius-sm);
              overflow: hidden;
          }
          .phase-bar {
              height: 100%;
              transition: width 0.3s;
              position: relative;
          }
          .phase-bar:hover::after {
              content: attr(data-label);
              position: absolute;
              bottom: 14px;
              left: 50%;
              transform: translateX(-50%);
              background: var(--gray-800);
              color: #000;
              padding: 4px 8px;
              border-radius: var(--radius-sm);
              font-size: var(--font-size-xs);
              white-space: nowrap;
          }

          /* Performance Budget Bars */
          .perf-budget-row {
              display: flex;
              align-items: center;
              gap: 12px;
              padding: 8px 0;
              border-bottom: 1px solid var(--color-bg-surface-alt);
          }
          .perf-budget-label {
              width: 80px;
              font-size: var(--font-size-sm);
              font-weight: var(--font-weight-semibold);
              color: var(--color-text-secondary);
          }
          .perf-budget-bar-container {
              flex: 1;
              height: 12px;
              background: var(--color-bg-surface-alt);
              border-radius: var(--radius-md);
              overflow: hidden;
              position: relative;
          }
          .perf-budget-bar {
              height: 100%;
              border-radius: var(--radius-md);
              transition: width 0.6s ease-out;
          }
          .perf-budget-bar.good { background: linear-gradient(90deg, var(--green-emerald-500), var(--green-400)); }
          .perf-budget-bar.warning { background: linear-gradient(90deg, var(--amber-500), var(--amber-400)); }
          .perf-budget-bar.bad { background: linear-gradient(90deg, var(--red-500), var(--red-400)); }
          .perf-budget-threshold {
              position: absolute;
              top: 0;
              bottom: 0;
              width: 2px;
              background: var(--gray-800);
              opacity: 0.5;
          }
          .perf-budget-value {
              width: 80px;
              text-align: right;
              font-size: var(--font-size-sm);
              font-weight: var(--font-weight-semibold);
          }


          /* Responsive table improvements */
          @media (max-width: 768px) {
              body { padding: 10px; }
              header { padding: 16px; }
              h1 { font-size: var(--font-size-xl); }
              .stats { flex-direction: column; gap: 8px; }
              .summary-grid { grid-template-columns: repeat(2, 1fr); }
              .executive-summary { padding: 20px; }
              .report-nav { display: none; }
              .fab-container { bottom: 15px; right: 15px; }
              .section-tabs { flex-wrap: wrap; }
              .section-tab { font-size: var(--font-size-xs); padding: 6px 10px; }
              .filter-presets { flex-wrap: wrap; gap: 4px; }
              .filter-preset-btn { font-size: var(--font-size-xs); padding: 4px 8px; }
              .export-section { display: none; }
              .win-card, .issue-card { padding: 12px; }
              .global-search input { width: 250px; }
          }

          @media (max-width: 480px) {
              .summary-grid { grid-template-columns: 1fr; }
              .charts-grid { grid-template-columns: 1fr !important; }
              .fab-menu { right: 0; }
          }

          /* Print / PDF Export Styles */
          @media print {
              @page {
                  size: A4 landscape;
                  margin: 12mm;
              }

              * {
                  -webkit-print-color-adjust: exact !important;
                  print-color-adjust: exact !important;
                  color-adjust: exact !important;
              }

              :root {
                  --color-bg-page: #fff;
                  --color-bg-surface: #fff;
                  --color-bg-surface-alt: #f5f5f5;
                  --color-bg-hover: #f5f5f5;
                  --color-text-primary: #000;
                  --color-text-secondary: #000;
                  --color-text-muted: #333;
                  --color-text-disabled: #555;
                  --color-border-default: #ccc;
                  --color-border-subtle: #e5e5e5;
                  --color-link: #000;
                  /* The screen theme is dark: its scales run dark-to-light. Paper gets a light palette. */
                  --fr-black: #fff; --fr-dark: #fff; --fr-grey-100: #f5f5f5; --fr-grey-120: #f0f0f0; --fr-grey-200: #ddd;
                  --fr-text-soft: #555; --fr-white: #111;
                  --gray-50: #fafafa; --gray-100: #f5f5f5; --gray-200: #e5e5e5; --gray-300: #d4d4d4; --gray-400: #737373;
                  --gray-500: #737373; --gray-600: #525252; --gray-700: #404040; --gray-800: #262626; --gray-900: #111;
                  --red-50: #fef2f2; --red-100: #fee2e2; --red-200: #fecaca; --red-400: #f87171; --red-500: #ef4444; --red-600: #dc2626; --red-700: #b91c1c; --red-800: #991b1b; --red-900: #7f1d1d;
                  --green-50: #f0fdf4; --green-100: #dcfce7; --green-200: #bbf7d0; --green-400: #22c55e; --green-500: #16a34a; --green-600: #16a34a; --green-700: #15803d; --green-800: #166534;
                  --green-emerald-500: #10b981; --green-emerald-600: #059669; --green-emerald-700: #047857;
                  --amber-50: #fffbeb; --amber-100: #fef3c7; --amber-200: #fde68a; --amber-400: #f59e0b; --amber-500: #d97706; --amber-600: #d97706; --amber-700: #b45309; --amber-800: #92400e;
                  --orange-50: #fff7ed; --orange-100: #ffedd5; --orange-200: #fed7aa; --orange-500: #ea580c; --orange-700: #c2410c; --orange-800: #9a3412;
                  --blue-50: #eff6ff; --blue-100: #dbeafe; --blue-200: #bfdbfe; --blue-400: #60a5fa; --blue-500: #3b82f6; --blue-600: #2563eb; --blue-700: #1d4ed8; --blue-800: #1e40af;
                  --purple-400: #a78bfa; --purple-500: #8b5cf6; --purple-600: #7c3aed; --purple-700: #6d28d9;
                  --color-severity-critical-text: #b91c1c; --color-severity-high-text: #c2410c;
              }

              /* How scores are calculated is screen help, not part of the client PDF */
              .score-rules, .score-rules-link { display: none !important; }

              /* The print palette keeps --gray-800/900 dark for headings, so boxes painted with them need paper colours */
              .sev-pill.active, .fix-example, .report-nav a .nav-label, .selection-bar, .copy-toast, .category-tooltip, .notification-toast {
                  background: #f5f5f5 !important;
                  color: #000 !important;
                  border-color: #ccc !important;
              }

              body {
                  background: #fff !important;
                  color: #000 !important;
                  padding: 0 !important;
                  font-size: 11px !important;
              }

              .section, .card, header, footer, .table-container,
              .executive-summary, .info-section, .ui-card, .stat {
                  background: #fff !important;
                  background-image: none !important;
                  color: #000 !important;
                  border-color: #ccc !important;
                  box-shadow: none !important;
              }

              h1, h2, h3, h4, p, span, td, th, li, a, a:visited { color: #000 !important; }

              .container {
                  max-width: 100% !important;
                  display: flex !important;
                  flex-direction: column !important;
              }

              /* The PDF holds four panels, in this order whatever the screen order */
              .report-panel:not([data-panel="executive-summary"]):not([data-panel="performance"]):not([data-panel="charts"]):not([data-panel="content-insights"]) {
                  display: none !important;
              }
              .report-panel[data-panel="executive-summary"] { order: 1; }
              .report-panel[data-panel="performance"] { order: 2; }
              .report-panel[data-panel="charts"] { order: 3; }
              .report-panel[data-panel="content-insights"] { order: 4; }
              .container > footer { order: 5; }
              /* Trailing padding past a full page would print a blank page before the next panel */
              .report-panel { margin-bottom: 0 !important; }
              .report-panel__body { padding-bottom: 0 !important; }
              .report-panel__body > :last-child, .report-panel__body > :last-child > :last-child { margin-bottom: 0 !important; padding-bottom: 0 !important; }
              .report-panel.pdf-page-break {
                  page-break-before: always;
                  break-before: page;
              }

              /* Hide all interactive / navigation elements */
              .export-btn,
              .fr-btn,
              footer button,
              #issueFilterModal,
              .modal-overlay,
              .modal-content,
              .issue-toggle-btn,
              .pagination-controls,
              .table-pagination,
              .fab-container,
              .back-to-top,
              .report-nav,
              .column-picker-btn,
              .learn-more-link,
              .resource-link,
              .show-more-btn,
              .section-tabs,
              .global-search,
              .keyboard-hint,
              .reading-progress,
              .skip-link,
              .selection-bar,
              th.sortable::after {
                  display: none !important;
              }

              /* Expand all collapsed content */
              .section-content,
              .section-content.collapsed {
                  max-height: none !important;
                  overflow: visible !important;
              }

              /* Show all hidden examples and issue details */
              [id^="issue-more-"],
              .issue-detail-row {
                  display: table-row !important;
              }

              /* Hide filter pills and chevrons in print */
              .severity-filter-bar,
              .row-chevron {
                  display: none !important;
              }

              /* === Header === */
              header {
                  page-break-after: avoid;
                  margin-bottom: 10px !important;
                  padding: 15px 20px !important;
                  box-shadow: none !important;
              }

              h1 { font-size: 22px !important; }
              h2 { font-size: 16px !important; }
              h3 { font-size: 13px !important; }

              /* === Executive Summary — flatten gradient for reliable PDF rendering === */
              .executive-summary {
                  padding: 20px !important;
                  margin: 10px 0 !important;
                  border-radius: 8px !important;
                  box-shadow: none !important;
              }

              .score-circle {
                  width: 90px !important;
                  height: 90px !important;
                  background: rgba(255, 255, 255, 0.2) !important;
                  backdrop-filter: none !important;
                  -webkit-backdrop-filter: none !important;
              }

              .score-number {
                  font-size: 32px !important;
              }

              .score-ring {
                  display: none !important;
              }

              .summary-grid {
                  grid-template-columns: repeat(4, 1fr) !important;
                  gap: 10px !important;
              }

              .summary-card {
                  background: rgba(255, 255, 255, 0.15) !important;
                  backdrop-filter: none !important;
                  -webkit-backdrop-filter: none !important;
                  padding: 10px !important;
              }

              /* Category score items — ensure visible in print */
              .category-score-item {
                  page-break-inside: avoid;
              }

              .progress-bar {
                  -webkit-print-color-adjust: exact !important;
                  print-color-adjust: exact !important;
              }

              /* === Charts — use static images, hide canvases === */
              .charts-section {
                  padding: 15px !important;
                  margin: 10px 0 !important;
                  box-shadow: none !important;
              }

              /* Grid rows split badly across pages: lay cards out as inline blocks, three to a row */
              .charts-grid {
                  display: block !important;
                  font-size: 0;
              }

              .chart-card {
                  display: inline-block !important;
                  vertical-align: top;
                  width: calc(33.333% - 8px) !important;
                  margin: 0 4px 8px !important;
                  font-size: 11px;
                  break-inside: avoid;
                  page-break-inside: avoid;
                  box-shadow: none !important;
                  border: 1px solid var(--color-border-default) !important;
              }

              .chart-container {
                  height: auto !important;
                  min-height: 0 !important;
                  overflow: visible !important;
              }

              /* Static chart images rendered from canvas */
              .chart-card.chart-card-full-width { width: calc(100% - 8px) !important; }

              .pdf-chart-img {
                  max-height: 200px !important;
                  width: 100% !important;
                  object-fit: contain;
              }

              /* Hide canvas when image replacement is present */
              canvas {
                  display: none !important;
              }

              /* === Quick Wins & Issues === */
              .quick-wins-section,
              .top-issues-section {
                  padding: 15px !important;
                  margin: 10px 0 !important;
                  box-shadow: none !important;
              }

              .win-card,
              .issue-card {
                  padding: 10px !important;
                  margin-bottom: 8px !important;
                  page-break-inside: avoid;
                  box-shadow: none !important;
                  border: 1px solid var(--color-border-default) !important;
              }

              /* Status and severity badges */
              .status-badge,
              .source-badge,
              .issue-badge,
              .severity-critical,
              .severity-high,
              .severity-medium,
              .severity-low {
                  -webkit-print-color-adjust: exact !important;
                  print-color-adjust: exact !important;
              }

              /* === Tables === */
              .table-container {
                  overflow: visible !important;
                  box-shadow: none !important;
                  border: 1px solid var(--color-border-default) !important;
              }

              .table-container::after {
                  display: none !important;
              }

              table {
                  min-width: 100% !important;
                  font-size: 8px !important;
                  border-collapse: collapse !important;
              }

              th, td {
                  padding: 4px 3px !important;
                  border: 1px solid var(--color-border-default) !important;
              }

              th {
                  background: var(--color-bg-surface-alt) !important;
                  font-weight: 600 !important;
              }

              thead {
                  display: table-header-group;
              }

              tbody tr {
                  page-break-inside: avoid;
              }

              tbody tr td:first-child {
                  position: static !important;
                  border-right: 1px solid var(--color-border-default) !important;
              }

              th.url-col {
                  min-width: 120px !important;
                  max-width: 180px !important;
              }

              .url-link {
                  font-size: 7px !important;
                  word-break: break-all;
              }

              /* === Info sections / Config === */
              .info-section {
                  padding: 15px !important;
                  margin-bottom: 10px !important;
                  page-break-inside: avoid;
                  box-shadow: none !important;
              }

              .info-card {
                  box-shadow: none !important;
                  border: 1px solid var(--color-border-default) !important;
              }

              /* === Footer === */
              footer {
                  margin-top: 10px !important;
                  padding: 10px !important;
                  font-size: 10px !important;
                  page-break-before: avoid;
              }

              footer::after {
                  content: " | Printed: " attr(data-print-date);
              }

              /* === Info grid === */
              .info-grid {
                  grid-template-columns: repeat(2, 1fr) !important;
                  gap: 10px !important;
              }

              /* Remove all animations */
              *, *::before, *::after {
                  animation: none !important;
                  transition: none !important;
              }

              /* Prevent links from adding URL text after them */
              a[href]::after {
                  content: none !important;
              }
          }

          /* ── Comparison / Dual-Origin Styles ─────────────────────────── */

          .comparison-header {
              background: linear-gradient(135deg, #1e3a5f 0%, #2d5a87 100%);
              color: white;
              padding: 16px 24px;
              border-radius: var(--radius-xl);
              margin-bottom: 24px;
              display: flex;
              justify-content: space-between;
              align-items: center;
              flex-wrap: wrap;
              gap: 12px;
          }
          .comparison-header-sites {
              display: flex;
              align-items: center;
              gap: 12px;
              font-size: var(--font-size-md);
              font-weight: var(--font-weight-semibold);
          }
          .comparison-origin-badge {
              background: rgba(59, 130, 246, 0.3);
              border: 1px solid rgba(59, 130, 246, 0.5);
              padding: 4px 12px;
              border-radius: var(--radius-md);
          }
          .comparison-compare-badge {
              background: rgba(168, 85, 247, 0.3);
              border: 1px solid rgba(168, 85, 247, 0.5);
              padding: 4px 12px;
              border-radius: var(--radius-md);
          }
          .comparison-vs {
              opacity: 0.7;
              font-weight: var(--font-weight-normal);
              font-size: var(--font-size-base);
          }
          .comparison-header-stats {
              display: flex;
              gap: 16px;
              font-size: var(--font-size-sm);
              opacity: 0.9;
          }
          .comparison-stat-origin { color: #93c5fd; }
          .comparison-stat-compare { color: #c4b5fd; }

          .dual-value {
              display: flex;
              align-items: center;
              gap: 8px;
              flex-wrap: wrap;
          }
          .dual-value-item {
              display: flex;
              flex-direction: column;
              align-items: center;
              min-width: 60px;
          }
          .dual-label {
              font-size: var(--font-size-2xs);
              font-weight: var(--font-weight-semibold);
              text-transform: uppercase;
              letter-spacing: 0.5px;
              margin-bottom: 2px;
          }
          .origin-label { color: var(--color-info); }
          .compare-label { color: var(--purple-400); }
          .dual-val { font-weight: var(--font-weight-semibold); }
          .dual-delta {
              font-size: var(--font-size-xs);
              font-weight: var(--font-weight-semibold);
          }

          .delta-badge {
              font-size: var(--font-size-xs);
              font-weight: var(--font-weight-semibold);
              padding: 1px 6px;
              border-radius: var(--radius-sm);
              white-space: nowrap;
          }
          .delta-badge.neutral { color: var(--color-text-muted); }

          .dual-score {
              display: flex;
              align-items: center;
              gap: 16px;
              justify-content: center;
          }
          .dual-score-item {
              display: flex;
              flex-direction: column;
              align-items: center;
          }
          .dual-score-val {
              font-size: var(--font-size-4xl);
              font-weight: var(--font-weight-extrabold);
              line-height: 1;
          }
          .dual-score-delta {
              font-size: var(--font-size-lg);
              font-weight: var(--font-weight-bold);
          }

          .dual-stat-card {
              display: grid;
              grid-template-columns: 1fr auto 1fr;
              gap: 12px;
              align-items: start;
          }
          .dual-stat-side {
              display: grid;
              grid-template-columns: 1fr 1fr;
              gap: 8px;
              font-size: var(--font-size-xs);
          }
          .dual-stat-divider {
              width: 1px;
              background: rgba(255,255,255,0.3);
              align-self: stretch;
          }

          .comparison-summary-grid {
              display: grid;
              grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
              gap: 16px;
              margin: 20px 0;
          }

          /* Origin/Compare row styling in pages table */
          .page-row-origin { background: rgba(59, 130, 246, 0.03); }
          .page-row-compare { background: rgba(168, 85, 247, 0.03); }
          .page-row-origin-only { background: rgba(59, 130, 246, 0.06); }
          .page-row-compare-only { background: rgba(168, 85, 247, 0.06); }

          .site-badge {
              display: inline-block;
              padding: 1px 6px;
              border-radius: var(--radius-sm);
              font-size: var(--font-size-2xs);
              font-weight: var(--font-weight-semibold);
              text-transform: uppercase;
          }
          .site-badge-origin {
              background: var(--blue-100);
              color: var(--color-link-hover);
          }
          .site-badge-compare {
              background: var(--color-bg-surface-alt);
              color: var(--purple-700);
          }

          @media (max-width: 768px) {
              .dual-value {
                  flex-direction: column;
                  gap: 4px;
              }
              .dual-score {
                  flex-direction: column;
                  gap: 8px;
              }
              .dual-score-val {
                  font-size: 32px;
              }
              .comparison-header {
                  flex-direction: column;
                  text-align: center;
              }
              .dual-stat-card {
                  grid-template-columns: 1fr;
              }
              .dual-stat-divider {
                  width: 100%;
                  height: 1px;
              }
          }
          ${getHeaderStyles()}
          ${getPanelStyles()}
      </style>`;
}

/** Styles for the expandable "How is this score calculated?" block and its ⓘ links. */
function getScoreRulesStyles() {
  return `
          .score-rules {
              margin-top: var(--space-6);
              padding: var(--space-4) var(--space-5);
              border: 1px solid var(--color-border-default);
              border-radius: var(--radius-md);
              text-align: left;
              font-size: var(--font-size-sm);
          }
          .score-rules summary {
              cursor: pointer;
              font-weight: var(--font-weight-semibold);
          }
          .score-rules-body p {
              margin-top: var(--space-3);
              line-height: 1.5;
          }
          .score-rules-table {
              width: 100%;
              margin-top: var(--space-3);
              border-collapse: collapse;
          }
          .score-rules-table th,
          .score-rules-table td {
              padding: var(--space-2);
              border-bottom: 1px solid var(--color-border-default);
              text-align: left;
              vertical-align: top;
          }
          .score-rules-link {
              color: inherit;
              opacity: 0.7;
              text-decoration: none;
              font-size: 0.85em;
          }
          .score-rules-link:hover {
              opacity: 1;
          }
  `;
}

export { getStyles, getScoreRulesStyles };
