import { createHash, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';

const MAX_JSON_BODY_BYTES = 512 * 1024;
const LOOPBACK_HOST = '127.0.0.1';

const SHELL_CSS = String.raw`
html {
  color-scheme: light dark;
}

html,
body {
  margin: 0;
  min-height: 100%;
}

body {
  background: var(--background, #f5f6f8);
  color: var(--foreground, #17191c);
  font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
}

* {
  box-sizing: border-box;
}

.ptmod-codebuddy-shell {
  --ptmod-codebuddy-background: var(--background, #f5f6f8);
  --ptmod-codebuddy-card: var(--card, #ffffff);
  --ptmod-codebuddy-sidebar: var(--sidebar, #eef0f3);
  --ptmod-codebuddy-border: var(--border, #d8dce2);
  --ptmod-codebuddy-foreground: var(--foreground, #17191c);
  --ptmod-codebuddy-secondary: var(--secondary, #e9ecf0);
  --ptmod-codebuddy-secondary-foreground: var(--secondary-foreground, #22262c);
  --ptmod-codebuddy-muted-foreground: var(--muted-foreground, #667085);
  --ptmod-codebuddy-primary: var(--primary, #2563eb);
  --ptmod-codebuddy-success: var(--success, #15803d);
  --ptmod-codebuddy-warning: var(--warning, #b45309);
  --ptmod-codebuddy-error: var(--error, #dc2626);
  --ptmod-codebuddy-fw-normal: var(--agy-fw-normal, 400);
  --ptmod-codebuddy-fw-medium: var(--agy-fw-medium, 500);
  --ptmod-codebuddy-fw-semibold: var(--agy-fw-semibold, 600);
  --ptmod-codebuddy-radius: 14px;
  --ptmod-codebuddy-shadow: 0 1px 2px rgba(16, 24, 40, 0.04), 0 8px 24px rgba(16, 24, 40, 0.06);
  min-height: 100vh;
  background: var(--ptmod-codebuddy-background);
  color: var(--ptmod-codebuddy-foreground);
  font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  font-size: 13px;
  font-weight: var(--ptmod-codebuddy-fw-normal);
  line-height: 1.45;
}

@media (prefers-color-scheme: dark) {
  .ptmod-codebuddy-shell {
    --ptmod-codebuddy-background: var(--background, #0f1115);
    --ptmod-codebuddy-card: var(--card, #171a20);
    --ptmod-codebuddy-sidebar: var(--sidebar, #12151a);
    --ptmod-codebuddy-border: var(--border, #2b303a);
    --ptmod-codebuddy-foreground: var(--foreground, #eef1f5);
    --ptmod-codebuddy-secondary: var(--secondary, #242933);
    --ptmod-codebuddy-secondary-foreground: var(--secondary-foreground, #f0f3f7);
    --ptmod-codebuddy-muted-foreground: var(--muted-foreground, #98a2b3);
    --ptmod-codebuddy-primary: var(--primary, #6ea0ff);
    --ptmod-codebuddy-success: var(--success, #4ade80);
    --ptmod-codebuddy-warning: var(--warning, #fbbf24);
    --ptmod-codebuddy-error: var(--error, #f87171);
    --ptmod-codebuddy-fw-normal: var(--agy-fw-normal, 400);
    --ptmod-codebuddy-fw-medium: var(--agy-fw-medium, 500);
    --ptmod-codebuddy-fw-semibold: var(--agy-fw-semibold, 600);
    --ptmod-codebuddy-shadow: 0 1px 2px rgba(0, 0, 0, 0.35), 0 14px 30px rgba(0, 0, 0, 0.25);
  }
}

.ptmod-codebuddy-shell *,
.ptmod-codebuddy-shell *::before,
.ptmod-codebuddy-shell *::after {
  box-sizing: border-box;
}

.ptmod-codebuddy-shell button,
.ptmod-codebuddy-shell input,
.ptmod-codebuddy-shell select,
.ptmod-codebuddy-shell textarea {
  font: inherit;
}

.ptmod-codebuddy-shell button {
  color: inherit;
}

.ptmod-codebuddy-shell :focus-visible {
  outline: 2px solid var(--ptmod-codebuddy-primary);
  outline-offset: 2px;
}

.ptmod-codebuddy-pin-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  border: 1px solid var(--ptmod-codebuddy-border);
  border-radius: 10px;
  background: var(--ptmod-codebuddy-sidebar);
}

.ptmod-codebuddy-tabs {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 6px;
  padding: 4px;
  border: 1px solid var(--ptmod-codebuddy-border);
  border-radius: 10px;
  background: var(--ptmod-codebuddy-sidebar);
}

.ptmod-codebuddy-main {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.ptmod-codebuddy-card-body {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.ptmod-codebuddy-cli-card {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.ptmod-codebuddy-tab {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 7px 10px;
  border: 1px solid transparent;
  border-radius: 8px;
  background: transparent;
  color: var(--ptmod-codebuddy-muted-foreground);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;
  transition: background 0.14s ease, color 0.14s ease, border-color 0.14s ease;
}

.ptmod-codebuddy-tab:hover {
  color: var(--ptmod-codebuddy-foreground);
  background: color-mix(in srgb, var(--ptmod-codebuddy-foreground) 5%, transparent);
}

.ptmod-codebuddy-tab[aria-selected="true"] {
  background: var(--ptmod-codebuddy-card);
  color: var(--ptmod-codebuddy-foreground);
  border-color: var(--ptmod-codebuddy-border);
  font-weight: 600;
}

.ptmod-codebuddy-usage-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}

.ptmod-codebuddy-usage-stat {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 9px 11px;
  border: 1px solid var(--ptmod-codebuddy-border);
  border-radius: 9px;
  background: var(--ptmod-codebuddy-sidebar);
}

.ptmod-codebuddy-usage-stat-val {
  font-size: 15px;
  font-weight: 650;
  font-variant-numeric: tabular-nums;
  color: var(--ptmod-codebuddy-foreground);
}

.ptmod-codebuddy-switch {
  position: relative;
  display: inline-block;
  width: 38px;
  height: 22px;
  flex-shrink: 0;
}

.ptmod-codebuddy-switch input {
  opacity: 0;
  width: 0;
  height: 0;
}

.ptmod-codebuddy-slider {
  position: absolute;
  inset: 0;
  border-radius: 999px;
  background: var(--ptmod-codebuddy-border);
  transition: background 0.18s ease;
  cursor: pointer;
}

.ptmod-codebuddy-slider::before {
  content: "";
  position: absolute;
  left: 3px;
  top: 3px;
  width: 16px;
  height: 16px;
  border-radius: 50%;
  background: #ffffff;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.25);
  transition: transform 0.18s ease;
}

.ptmod-codebuddy-switch input:checked + .ptmod-codebuddy-slider {
  background: var(--ptmod-codebuddy-primary);
}

.ptmod-codebuddy-switch input:checked + .ptmod-codebuddy-slider::before {
  transform: translateX(16px);
}

.ptmod-codebuddy-header {
  position: sticky;
  top: 0;
  z-index: 10;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-height: 64px;
  padding: 11px 18px;
  border-bottom: 1px solid var(--ptmod-codebuddy-border);
  background: var(--ptmod-codebuddy-background);
}

.ptmod-codebuddy-brand {
  display: flex;
  align-items: center;
  gap: 11px;
  min-width: 0;
}

.ptmod-codebuddy-brand-mark {
  display: grid;
  flex: 0 0 auto;
  place-items: center;
  width: 34px;
  height: 34px;
  overflow: hidden;
  padding: 0;
  border: none;
  border-radius: 10px;
  background: transparent;
}

.ptmod-codebuddy-brand-mark img {
  display: block;
  width: 34px;
  height: 34px;
  object-fit: cover;
  border-radius: 10px;
}

.ptmod-codebuddy-brand-copy {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 1px;
}

.ptmod-codebuddy-brand-title {
  overflow: hidden;
  font-size: 15px;
  font-weight: var(--ptmod-codebuddy-fw-semibold);
  line-height: 1.2;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ptmod-codebuddy-brand-subtitle {
  overflow: hidden;
  color: var(--ptmod-codebuddy-muted-foreground);
  font-size: 11px;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ptmod-codebuddy-header-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.ptmod-codebuddy-cli-pill,
.ptmod-codebuddy-count-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 28px;
  padding: 4px 9px;
  border: 1px solid var(--ptmod-codebuddy-border);
  border-radius: 999px;
  background: var(--ptmod-codebuddy-card);
  color: var(--ptmod-codebuddy-muted-foreground);
  font-size: 11px;
  font-weight: var(--ptmod-codebuddy-fw-medium);
  white-space: nowrap;
}

.ptmod-codebuddy-cli-pill[data-tone="success"] {
  border-color: color-mix(in srgb, var(--ptmod-codebuddy-success) 42%, var(--ptmod-codebuddy-border));
  color: var(--ptmod-codebuddy-success);
}

.ptmod-codebuddy-cli-pill[data-tone="warning"] {
  border-color: color-mix(in srgb, var(--ptmod-codebuddy-warning) 42%, var(--ptmod-codebuddy-border));
  color: var(--ptmod-codebuddy-warning);
}

.ptmod-codebuddy-status-dot {
  display: inline-block;
  flex: 0 0 auto;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--ptmod-codebuddy-muted-foreground);
}

.ptmod-codebuddy-status-dot[data-tone="active"],
.ptmod-codebuddy-status-dot[data-tone="success"] {
  background: var(--ptmod-codebuddy-success);
}

.ptmod-codebuddy-status-dot[data-tone="running"] {
  background: var(--ptmod-codebuddy-primary);
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--ptmod-codebuddy-primary) 18%, transparent);
}

.ptmod-codebuddy-status-dot[data-tone="warning"] {
  background: var(--ptmod-codebuddy-warning);
}

.ptmod-codebuddy-status-dot[data-tone="error"] {
  background: var(--ptmod-codebuddy-error);
}

.ptmod-codebuddy-controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.ptmod-codebuddy-language-toggle {
  display: inline-flex;
  padding: 2px;
  border: 1px solid var(--ptmod-codebuddy-border);
  border-radius: 9px;
  background: var(--ptmod-codebuddy-card);
}

.ptmod-codebuddy-language-button {
  min-width: 48px;
  padding: 4px 8px;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--ptmod-codebuddy-muted-foreground);
  cursor: pointer;
  font-size: 11px;
  font-weight: var(--ptmod-codebuddy-fw-medium);
}

.ptmod-codebuddy-language-button[aria-pressed="true"] {
  background: var(--ptmod-codebuddy-secondary);
  color: var(--ptmod-codebuddy-secondary-foreground);
}

.ptmod-codebuddy-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 30px;
  padding: 5px 10px;
  border: 1px solid var(--ptmod-codebuddy-border);
  border-radius: 8px;
  background: var(--ptmod-codebuddy-card);
  color: var(--ptmod-codebuddy-foreground);
  cursor: pointer;
  font-size: 12px;
  font-weight: var(--ptmod-codebuddy-fw-medium);
  transition: background 120ms ease, border-color 120ms ease, opacity 120ms ease;
}

.ptmod-codebuddy-button:hover:not(:disabled) {
  background: var(--ptmod-codebuddy-secondary);
}

.ptmod-codebuddy-button:disabled {
  cursor: not-allowed;
  opacity: 0.5;
}

.ptmod-codebuddy-button[data-variant="primary"] {
  border-color: var(--ptmod-codebuddy-primary);
  background: var(--ptmod-codebuddy-primary);
  color: #ffffff;
}

.ptmod-codebuddy-button[data-variant="primary"]:hover:not(:disabled) {
  filter: brightness(1.06);
}

.ptmod-codebuddy-button[data-variant="danger"] {
  border-color: color-mix(in srgb, var(--ptmod-codebuddy-error) 50%, var(--ptmod-codebuddy-border));
  color: var(--ptmod-codebuddy-error);
}

.ptmod-codebuddy-button[data-variant="ghost"] {
  border-color: transparent;
  background: transparent;
  color: var(--ptmod-codebuddy-muted-foreground);
}

.ptmod-codebuddy-button[data-variant="ghost"]:hover:not(:disabled) {
  background: var(--ptmod-codebuddy-secondary);
  color: var(--ptmod-codebuddy-secondary-foreground);
}

.ptmod-codebuddy-main {
  display: grid;
  width: 100%;
  max-width: 1180px;
  margin: 0 auto;
  padding: 16px;
  gap: 14px;
}

.ptmod-codebuddy-card {
  overflow: hidden;
  border: 1px solid var(--ptmod-codebuddy-border);
  border-radius: var(--ptmod-codebuddy-radius);
  background: var(--ptmod-codebuddy-card);
  box-shadow: var(--ptmod-codebuddy-shadow);
}

.ptmod-codebuddy-card-header {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  padding: 13px 15px;
  border-bottom: 1px solid var(--ptmod-codebuddy-border);
}

.ptmod-codebuddy-card-heading {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 2px;
}

.ptmod-codebuddy-card-title {
  margin: 0;
  font-size: 13px;
  font-weight: var(--ptmod-codebuddy-fw-semibold);
  line-height: 1.3;
}

.ptmod-codebuddy-card-description {
  color: var(--ptmod-codebuddy-muted-foreground);
  font-size: 11px;
}

.ptmod-codebuddy-card-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.ptmod-codebuddy-card-body {
  padding: 15px;
}

.ptmod-codebuddy-alert-stack {
  display: grid;
  gap: 8px;
}

.ptmod-codebuddy-alert {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 12px;
  border: 1px solid var(--ptmod-codebuddy-border);
  border-radius: 10px;
  background: var(--ptmod-codebuddy-card);
  color: var(--ptmod-codebuddy-foreground);
  font-size: 12px;
}

.ptmod-codebuddy-alert[data-tone="error"] {
  border-color: color-mix(in srgb, var(--ptmod-codebuddy-error) 45%, var(--ptmod-codebuddy-border));
  background: color-mix(in srgb, var(--ptmod-codebuddy-error) 8%, var(--ptmod-codebuddy-card));
}

.ptmod-codebuddy-alert[data-tone="success"] {
  border-color: color-mix(in srgb, var(--ptmod-codebuddy-success) 45%, var(--ptmod-codebuddy-border));
  background: color-mix(in srgb, var(--ptmod-codebuddy-success) 8%, var(--ptmod-codebuddy-card));
}

.ptmod-codebuddy-alert-text {
  flex: 1 1 auto;
}

.ptmod-codebuddy-credit-layout {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(220px, 0.72fr);
  gap: 16px;
}

.ptmod-codebuddy-credit-metrics {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 8px;
}

.ptmod-codebuddy-metric {
  min-width: 0;
  padding: 10px;
  border: 1px solid var(--ptmod-codebuddy-border);
  border-radius: 10px;
  background: var(--ptmod-codebuddy-background);
}

.ptmod-codebuddy-metric-label {
  color: var(--ptmod-codebuddy-muted-foreground);
  font-size: 10px;
  font-weight: var(--ptmod-codebuddy-fw-medium);
  letter-spacing: 0.02em;
  text-transform: uppercase;
}

.ptmod-codebuddy-metric-value {
  overflow: hidden;
  margin-top: 4px;
  font-size: 20px;
  font-weight: var(--ptmod-codebuddy-fw-semibold);
  letter-spacing: -0.02em;
  line-height: 1.15;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ptmod-codebuddy-metric-detail {
  margin-top: 3px;
  color: var(--ptmod-codebuddy-muted-foreground);
  font-size: 10px;
}

.ptmod-codebuddy-credit-reset {
  display: flex;
  min-width: 0;
  flex-direction: column;
  justify-content: center;
  gap: 7px;
  padding: 11px;
  border: 1px solid var(--ptmod-codebuddy-border);
  border-radius: 10px;
  background: var(--ptmod-codebuddy-sidebar);
}

.ptmod-codebuddy-credit-reset-value {
  font-size: 17px;
  font-weight: var(--ptmod-codebuddy-fw-semibold);
}

.ptmod-codebuddy-credit-reset-label,
.ptmod-codebuddy-credit-reset-day {
  color: var(--ptmod-codebuddy-muted-foreground);
  font-size: 11px;
}

.ptmod-codebuddy-progress-wrap {
  display: grid;
  gap: 5px;
  margin-top: 12px;
}

.ptmod-codebuddy-progress {
  width: 100%;
  height: 8px;
  overflow: hidden;
  border: 0;
  border-radius: 999px;
  background: var(--ptmod-codebuddy-secondary);
  appearance: none;
}

.ptmod-codebuddy-progress::-webkit-progress-bar {
  border-radius: 999px;
  background: var(--ptmod-codebuddy-secondary);
}

.ptmod-codebuddy-progress::-webkit-progress-value {
  border-radius: 999px;
  background: var(--ptmod-codebuddy-primary);
}

.ptmod-codebuddy-progress::-moz-progress-bar {
  border-radius: 999px;
  background: var(--ptmod-codebuddy-primary);
}

.ptmod-codebuddy-progress-caption {
  display: flex;
  justify-content: space-between;
  gap: 8px;
  color: var(--ptmod-codebuddy-muted-foreground);
  font-size: 10px;
}

.ptmod-codebuddy-workspace {
  display: grid;
  grid-template-columns: minmax(220px, 318px) minmax(0, 1fr);
  min-height: 470px;
}

.ptmod-codebuddy-session-sidebar {
  min-width: 0;
  border-right: 1px solid var(--ptmod-codebuddy-border);
  background: var(--ptmod-codebuddy-sidebar);
}

.ptmod-codebuddy-session-list {
  display: flex;
  max-height: 610px;
  flex-direction: column;
  gap: 5px;
  overflow: auto;
  padding: 9px;
}

.ptmod-codebuddy-session-button {
  display: flex;
  width: 100%;
  min-width: 0;
  flex-direction: column;
  gap: 4px;
  padding: 9px;
  border: 1px solid transparent;
  border-radius: 9px;
  background: transparent;
  color: var(--ptmod-codebuddy-foreground);
  cursor: pointer;
  text-align: left;
}

.ptmod-codebuddy-session-button:hover {
  background: color-mix(in srgb, var(--ptmod-codebuddy-card) 70%, transparent);
}

.ptmod-codebuddy-session-button[aria-current="true"] {
  border-color: var(--ptmod-codebuddy-border);
  background: var(--ptmod-codebuddy-card);
  box-shadow: 0 1px 2px rgba(16, 24, 40, 0.08);
}

.ptmod-codebuddy-session-topline,
.ptmod-codebuddy-session-subline,
.ptmod-codebuddy-detail-title-row,
.ptmod-codebuddy-inline-meta {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: 6px;
}

.ptmod-codebuddy-session-topline {
  justify-content: space-between;
}

.ptmod-codebuddy-session-title {
  overflow: hidden;
  min-width: 0;
  flex: 1 1 auto;
  font-size: 12px;
  font-weight: var(--ptmod-codebuddy-fw-medium);
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ptmod-codebuddy-session-subline {
  flex-wrap: wrap;
  color: var(--ptmod-codebuddy-muted-foreground);
  font-size: 10px;
}

.ptmod-codebuddy-session-meta {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.ptmod-codebuddy-status-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: 0 0 auto;
  padding: 2px 6px;
  border-radius: 999px;
  background: var(--ptmod-codebuddy-secondary);
  color: var(--ptmod-codebuddy-muted-foreground);
  font-size: 9px;
  font-weight: var(--ptmod-codebuddy-fw-semibold);
  letter-spacing: 0.02em;
  text-transform: uppercase;
}

.ptmod-codebuddy-status-badge[data-tone="running"] {
  background: color-mix(in srgb, var(--ptmod-codebuddy-primary) 14%, var(--ptmod-codebuddy-card));
  color: var(--ptmod-codebuddy-primary);
}

.ptmod-codebuddy-status-badge[data-tone="success"] {
  background: color-mix(in srgb, var(--ptmod-codebuddy-success) 13%, var(--ptmod-codebuddy-card));
  color: var(--ptmod-codebuddy-success);
}

.ptmod-codebuddy-status-badge[data-tone="warning"] {
  background: color-mix(in srgb, var(--ptmod-codebuddy-warning) 14%, var(--ptmod-codebuddy-card));
  color: var(--ptmod-codebuddy-warning);
}

.ptmod-codebuddy-status-badge[data-tone="error"] {
  background: color-mix(in srgb, var(--ptmod-codebuddy-error) 13%, var(--ptmod-codebuddy-card));
  color: var(--ptmod-codebuddy-error);
}

.ptmod-codebuddy-detail {
  display: flex;
  min-width: 0;
  flex-direction: column;
}

.ptmod-codebuddy-detail-header {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  justify-content: space-between;
  gap: 10px;
  padding: 14px 15px;
  border-bottom: 1px solid var(--ptmod-codebuddy-border);
}

.ptmod-codebuddy-detail-title-row {
  flex-wrap: wrap;
}

.ptmod-codebuddy-detail-title {
  margin: 0;
  font-size: 15px;
  font-weight: var(--ptmod-codebuddy-fw-semibold);
  line-height: 1.25;
  overflow-wrap: anywhere;
}

.ptmod-codebuddy-detail-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 5px 10px;
  margin-top: 5px;
  color: var(--ptmod-codebuddy-muted-foreground);
  font-size: 10px;
}

.ptmod-codebuddy-detail-actions {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.ptmod-codebuddy-detail-scroll {
  display: flex;
  min-height: 0;
  flex: 1 1 auto;
  flex-direction: column;
  gap: 12px;
  padding: 13px 15px;
}

.ptmod-codebuddy-detail-section {
  min-width: 0;
}

.ptmod-codebuddy-section-heading {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
}

.ptmod-codebuddy-section-title {
  margin: 0;
  color: var(--ptmod-codebuddy-muted-foreground);
  font-size: 10px;
  font-weight: var(--ptmod-codebuddy-fw-semibold);
  letter-spacing: 0.05em;
  text-transform: uppercase;
}

.ptmod-codebuddy-section-count {
  color: var(--ptmod-codebuddy-muted-foreground);
  font-size: 10px;
}

.ptmod-codebuddy-pre {
  max-height: 240px;
  margin: 0;
  overflow: auto;
  padding: 10px;
  border: 1px solid var(--ptmod-codebuddy-border);
  border-radius: 9px;
  background: var(--ptmod-codebuddy-sidebar);
  color: var(--ptmod-codebuddy-foreground);
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
  font-size: 11px;
  line-height: 1.5;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.ptmod-codebuddy-pre[data-kind="output"] {
  max-height: 330px;
}

.ptmod-codebuddy-empty-inline {
  padding: 9px 10px;
  border: 1px dashed var(--ptmod-codebuddy-border);
  border-radius: 9px;
  color: var(--ptmod-codebuddy-muted-foreground);
  font-size: 11px;
}

.ptmod-codebuddy-tool-list,
.ptmod-codebuddy-touched-list {
  display: grid;
  gap: 5px;
}

.ptmod-codebuddy-tool,
.ptmod-codebuddy-touched-row {
  display: flex;
  min-width: 0;
  align-items: flex-start;
  justify-content: space-between;
  gap: 9px;
  padding: 7px 9px;
  border: 1px solid var(--ptmod-codebuddy-border);
  border-radius: 8px;
  background: var(--ptmod-codebuddy-background);
  font-size: 11px;
}

.ptmod-codebuddy-tool-main,
.ptmod-codebuddy-touched-main {
  display: flex;
  min-width: 0;
  flex: 1 1 auto;
  flex-direction: column;
  gap: 2px;
}

.ptmod-codebuddy-tool-name,
.ptmod-codebuddy-file-path {
  overflow-wrap: anywhere;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
  font-size: 11px;
  font-weight: var(--ptmod-codebuddy-fw-medium);
}

.ptmod-codebuddy-tool-detail {
  color: var(--ptmod-codebuddy-muted-foreground);
  font-size: 10px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}

.ptmod-codebuddy-diff {
  display: inline-flex;
  flex: 0 0 auto;
  align-items: center;
  gap: 5px;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
  font-size: 10px;
}

.ptmod-codebuddy-diff-add {
  color: var(--ptmod-codebuddy-success);
}

.ptmod-codebuddy-diff-remove {
  color: var(--ptmod-codebuddy-error);
}

.ptmod-codebuddy-composer {
  display: grid;
  gap: 7px;
  margin-top: auto;
  padding-top: 4px;
}

.ptmod-codebuddy-textarea,
.ptmod-codebuddy-input,
.ptmod-codebuddy-select {
  width: 100%;
  min-height: 32px;
  padding: 7px 9px;
  border: 1px solid var(--ptmod-codebuddy-border);
  border-radius: 8px;
  background: var(--ptmod-codebuddy-card);
  color: var(--ptmod-codebuddy-foreground);
}

.ptmod-codebuddy-textarea {
  min-height: 72px;
  resize: vertical;
}

.ptmod-codebuddy-input::placeholder,
.ptmod-codebuddy-textarea::placeholder {
  color: var(--ptmod-codebuddy-muted-foreground);
}

.ptmod-codebuddy-composer-footer {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.ptmod-codebuddy-composer-hint {
  color: var(--ptmod-codebuddy-muted-foreground);
  font-size: 10px;
}

.ptmod-codebuddy-detail-empty {
  display: grid;
  min-height: 330px;
  place-items: center;
  padding: 24px;
  color: var(--ptmod-codebuddy-muted-foreground);
  text-align: center;
}

.ptmod-codebuddy-empty-state {
  display: grid;
  gap: 5px;
  padding: 26px 16px;
  color: var(--ptmod-codebuddy-muted-foreground);
  text-align: center;
}

.ptmod-codebuddy-empty-title {
  color: var(--ptmod-codebuddy-foreground);
  font-size: 12px;
  font-weight: var(--ptmod-codebuddy-fw-medium);
}

.ptmod-codebuddy-empty-copy {
  font-size: 11px;
}

.ptmod-codebuddy-settings-layout {
  display: grid;
  grid-template-columns: minmax(0, 1.15fr) minmax(260px, 0.85fr);
  gap: 16px;
}

.ptmod-codebuddy-settings-form {
  display: grid;
  gap: 13px;
}

.ptmod-codebuddy-toggle-row {
  display: flex;
  align-items: flex-start;
  gap: 9px;
  padding: 10px;
  border: 1px solid var(--ptmod-codebuddy-border);
  border-radius: 9px;
  background: var(--ptmod-codebuddy-background);
}

.ptmod-codebuddy-checkbox {
  width: 15px;
  height: 15px;
  margin: 1px 0 0;
  accent-color: var(--ptmod-codebuddy-primary);
}

.ptmod-codebuddy-toggle-copy {
  display: grid;
  gap: 2px;
}

.ptmod-codebuddy-field-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px;
}

.ptmod-codebuddy-field {
  display: grid;
  min-width: 0;
  gap: 4px;
}

.ptmod-codebuddy-field[data-span="full"] {
  grid-column: 1 / -1;
}

.ptmod-codebuddy-label {
  color: var(--ptmod-codebuddy-muted-foreground);
  font-size: 10px;
  font-weight: var(--ptmod-codebuddy-fw-medium);
}

.ptmod-codebuddy-field-hint {
  color: var(--ptmod-codebuddy-muted-foreground);
  font-size: 10px;
}

.ptmod-codebuddy-cli-panel {
  display: grid;
  align-content: start;
  gap: 10px;
  padding: 11px;
  border: 1px solid var(--ptmod-codebuddy-border);
  border-radius: 10px;
  background: var(--ptmod-codebuddy-sidebar);
}

.ptmod-codebuddy-cli-panel-title {
  margin: 0;
  font-size: 11px;
  font-weight: var(--ptmod-codebuddy-fw-semibold);
}

.ptmod-codebuddy-credit-settings {
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px solid var(--ptmod-codebuddy-border);
}

.ptmod-codebuddy-cli-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
  gap: 10px;
}

.ptmod-codebuddy-cli-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 10px;
  border: 1px solid var(--ptmod-codebuddy-border);
  border-radius: 8px;
  background: var(--ptmod-codebuddy-background);
}

.ptmod-codebuddy-kv {
  display: grid;
  gap: 2px;
}

.ptmod-codebuddy-kv-key {
  color: var(--ptmod-codebuddy-muted-foreground);
  font-size: 10px;
}

.ptmod-codebuddy-kv-value {
  overflow-wrap: anywhere;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
  font-size: 10px;
}

.ptmod-codebuddy-form-actions {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}

.ptmod-codebuddy-update-box {
  display: grid;
  gap: 6px;
  padding-top: 10px;
  border-top: 1px solid var(--ptmod-codebuddy-border);
}

.ptmod-codebuddy-link {
  color: var(--ptmod-codebuddy-primary);
  font-size: 12px;
  font-weight: var(--ptmod-codebuddy-fw-medium);
  text-decoration: none;
}

.ptmod-codebuddy-link:hover {
  text-decoration: underline;
}

.ptmod-codebuddy-loading {
  opacity: 0.65;
}

.ptmod-codebuddy-spin {
  display: inline-block;
  animation: ptmod-codebuddy-spin 800ms linear infinite;
}

@keyframes ptmod-codebuddy-spin {
  to {
    transform: rotate(360deg);
  }
}

@media (max-width: 820px) {
  .ptmod-codebuddy-credit-layout,
  .ptmod-codebuddy-settings-layout {
    grid-template-columns: minmax(0, 1fr);
  }

  .ptmod-codebuddy-workspace {
    grid-template-columns: minmax(0, 1fr);
  }

  .ptmod-codebuddy-session-sidebar {
    border-right: 0;
    border-bottom: 1px solid var(--ptmod-codebuddy-border);
  }

  .ptmod-codebuddy-session-list {
    max-height: 230px;
  }
}

@media (max-width: 560px) {
  .ptmod-codebuddy-header,
  .ptmod-codebuddy-main {
    padding-right: 10px;
    padding-left: 10px;
  }

  .ptmod-codebuddy-credit-metrics,
  .ptmod-codebuddy-field-grid {
    grid-template-columns: minmax(0, 1fr);
  }

  .ptmod-codebuddy-metric-value {
    font-size: 18px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .ptmod-codebuddy-shell *,
  .ptmod-codebuddy-shell *::before,
  .ptmod-codebuddy-shell *::after {
    scroll-behavior: auto !important;
    transition-duration: 0.01ms !important;
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
  }
}
`;

const FRONTEND_SCRIPT = String.raw`
(function () {
  'use strict';

  var root = document.getElementById('ptmod-codebuddy-root');
  if (!root) return;

  var STRINGS = {
    'zh-CN': {
      appTitle: 'Buddy Bridge',
      appSubtitle: 'CodeBuddy / OpenCode Aux-Pane',
      cliLabel: 'CodeBuddy CLI',
      cliChecking: '正在检测 CLI…',
      cliReady: 'CodeBuddy 已就绪',
      cliMissing: '未检测到 CodeBuddy',
      opencodeLabel: 'OpenCode CLI',
      opencodeReady: 'OpenCode 已就绪',
      opencodeMissing: '未检测到 OpenCode',
      refresh: '刷新',
      refreshing: '刷新中…',
      language: '语言',
      creditsTitle: 'CodeBuddy 积分与额度',
      creditsDescription: '根据本地 CodeBuddy 记录统计，不读取云端凭据；额度设置保存在本地插件数据目录。',
      today: '今日',
      month: '本周期',
      remaining: '剩余',
      creditsSuffix: '积分',
      noMonthlyCap: '未设置月度上限',
      usedPercent: '已使用 {percent}%',
      resetIn: '{duration} 后重置',
      resetDay: '每月 {day} 日重置',
      resetSoon: '即将重置',
      resetUnknown: '重置时间未知',
      durationDays: '{days} 天 {hours} 小时',
      durationHours: '{hours} 小时 {minutes} 分钟',
      durationMinutes: '{minutes} 分钟',
      workers: '工作线程',
      workersSummary: '{active} 个运行中 · 共 {total} 个',
      clearFinished: '清除已结束',
      clearConfirm: '确定清除所有已结束的工作线程吗？',
      cleared: '已清除结束的工作线程。',
      workersEmpty: '还没有工作线程',
      workersEmptyCopy: '从 Powertools 原生子智能体或 Aux-Pane 启动 CodeBuddy 任务后会显示在这里。',
      noSelection: '选择一个工作线程',
      noSelectionCopy: '查看思考过程、工具调用、输出、变更文件与恢复命令。',
      loading: '正在载入…',
      thinking: '思考',
      tools: '工具',
      output: '输出',
      touchedFiles: '变更文件',
      noThinking: '暂无思考内容',
      noTools: '暂无工具调用',
      noOutput: '暂无输出',
      noTouchedFiles: '没有文件变更',
      stop: '停止',
      stopping: '正在停止…',
      stopRequested: '已请求停止工作线程。',
      followup: '继续对话',
      followupPlaceholder: '向这个工作线程发送后续指令…',
      send: '发送',
      sending: '发送中…',
      followupSent: '后续指令已发送。',
      copyResume: '复制恢复命令',
      copy: '复制',
      copied: '已复制到剪贴板。',
      copyFailed: '复制失败，请手动选择命令。',
      resumeUnavailable: '没有可用的恢复命令',
      session: '会话',
      model: '模型',
      effort: '推理强度',
      permission: '权限',
      step: '步骤 {index}',
      updated: '更新于 {time}',
      started: '开始于 {time}',
      phase: '阶段',
      settings: '插件设置',
      settingsTab: '设置',
      languageLabel: '界面语言',
      languageHint: '切换面板显示语言',
      quotaSettingsTitle: '额度设置',
      quotaSettingsDesc: '配置 CodeBuddy 月度积分上限与账期重置日。',
      settingsDescription: '管理界面语言、顶栏快捷入口、侧栏缓存温态着色及插件版本更新。',
      dshLabel: 'DSH CLI',
      dshReady: 'DSH 已就绪',
      dshMissing: '未检测到 DSH CLI',
      opencodeUsageTitle: 'OpenCode 本地用量',
      opencodeUsageDesc: '只读统计本机 opencode.db 近 30 天记录，无需云端凭据。',
      opencodeNoData: '暂未检测到本机 opencode.db 用量记录。',
      dshUsageTitle: 'DSH (DeepSeek Harness) 用量',
      dshUsageDesc: '统计通过 Buddy Bridge 派发的 DSH 调用记录（使用本机 DSH CLI / API Key）。',
      todayTokens: '今日 Token',
      monthTokens: '近 30 天 Token',
      todayCalls: '今日调用',
      totalCalls: '累计调用',
      monthSessions: '近 30 天会话',
      estimatedCost: '记录费用',
      totalTokens: '累计 Token',
      lastModel: '最近模型',
      pluginVersion: '插件版本',
      checkUpdates: '检查更新',
      checkingUpdates: '正在检查…',
      upToDate: '已是最新版本（v{version}）',
      updateAvailable: '发现新版本：v{version}',
      openRelease: '前往 GitHub Release 下载',
      updateCheckFailed: '检查更新失败。',
      cliDetect: 'CLI 检测与模型目录',
      cliPath: '可执行文件',
      cliVersion: '版本',
      catalogSource: '目录来源',
      catalogCount: '{count} 个模型',
      detectRefresh: '检测 CLI 并刷新目录',
      detecting: '正在检测…',
      catalogRefreshed: 'CLI 状态与模型目录已刷新。',
      monthlyCredits: '月度积分上限',
      monthlyCreditsHint: '设为 0 可隐藏剩余积分进度。',
      resetDayLabel: '积分重置日',
      resetDayHint: '每月 1 到 31 日；短月份会使用当月最后一天。',
      pinTopBarLabel: '固定到对话顶栏右上角',
      pinTopBarHint: '在对话页右上角显示快捷入口',
      pinTopBarOn: '已开启',
      pinTopBarOff: '已关闭',
      sidebarCacheTintLabel: '侧栏对话缓存温态着色',
      sidebarCacheTintHint: '按 ≤5m 绿 / ≤15m 橙 / ≤30m 红给侧栏对话时间着色',
      save: '保存设置',
      saving: '正在保存…',
      saved: '设置已保存。',
      saveFailed: '设置保存失败。',
      loadingFailed: '无法载入 Sidecar 数据。',
      unauthorized: 'Sidecar 令牌无效或缺失，请使用有效的 ?token= 重新打开页面。',
      requestFailed: '请求失败。',
      networkError: '无法连接到本地 Sidecar。',
      retry: '重试',
      statusStarting: '启动中',
      statusRunning: '运行中',
      statusThinking: '思考中',
      statusWorking: '工作中',
      statusQueued: '排队中',
      statusStopping: '停止中',
      statusStopped: '已停止',
      statusFinished: '已结束',
      statusCompleted: '已完成',
      statusInterrupted: '已中断',
      statusTimeout: '超时',
      statusSucceeded: '已成功',
      statusFailed: '失败',
      statusCancelled: '已取消',
      statusError: '错误',
      statusUnknown: '未知',
      statusActive: '活动',
      statusFinishedShort: '结束',
      updatedJustNow: '刚刚',
      updatedMinutes: '{count} 分钟前',
      updatedHours: '{count} 小时前',
      updatedDays: '{count} 天前',
      selectAria: '选择工作线程',
      addCount: '+{count}',
      removeCount: '-{count}',
      filesCount: '{count} 个文件',
      retryLoad: '重试',
      ctrlEnterHint: 'Ctrl/⌘ + Enter 发送',
      actionsBusy: '正在处理…',
      inactiveWorker: '该工作线程当前未运行。',
      workerBusyHint: '工作线程运行中，结束后可继续对话。',
      noResumeCommand: '此工作线程没有恢复命令。',
      unknownModel: '默认模型',
      refreshAria: '刷新 Buddy Bridge Sidecar 数据',
      languageAria: '切换界面语言',
      clearAria: '清除所有已结束的工作线程',
      stopAria: '停止所选工作线程',
      copyAria: '复制恢复命令',
      settingsSaveAria: '保存 CodeBuddy 额度设置',
      catalogAria: '检测 CodeBuddy 与 OpenCode CLI 并刷新模型目录',
      sessionDetailLoading: '正在载入工作线程详情…',
      schemaAgo: '{time}'
    },
    en: {
      appTitle: 'Buddy Bridge',
      appSubtitle: 'CodeBuddy / OpenCode Aux-Pane',
      cliLabel: 'CodeBuddy CLI',
      cliChecking: 'Detecting CLI…',
      cliReady: 'CodeBuddy ready',
      cliMissing: 'CodeBuddy not detected',
      opencodeLabel: 'OpenCode CLI',
      opencodeReady: 'OpenCode ready',
      opencodeMissing: 'OpenCode not detected',
      refresh: 'Refresh',
      refreshing: 'Refreshing…',
      language: 'Language',
      creditsTitle: 'CodeBuddy Credits & Quota',
      creditsDescription: 'Calculated from local CodeBuddy records without cloud credentials; quota settings are stored locally.',
      today: 'Today',
      month: 'This cycle',
      remaining: 'Remaining',
      creditsSuffix: 'credits',
      noMonthlyCap: 'No monthly cap',
      usedPercent: '{percent}% used',
      resetIn: 'Resets in {duration}',
      resetDay: 'Resets on day {day}',
      resetSoon: 'Resetting soon',
      resetUnknown: 'Reset schedule unavailable',
      durationDays: '{days}d {hours}h',
      durationHours: '{hours}h {minutes}m',
      durationMinutes: '{minutes}m',
      workers: 'Workers',
      workersSummary: '{active} active · {total} total',
      clearFinished: 'Clear finished',
      clearConfirm: 'Clear all finished workers?',
      cleared: 'Finished workers cleared.',
      workersEmpty: 'No workers yet',
      workersEmptyCopy: 'Start a CodeBuddy subagent from Powertools native subagents or the Aux-Pane to see it here.',
      noSelection: 'Select a worker',
      noSelectionCopy: 'Inspect thinking, tool calls, output, touched files, and the resume command.',
      loading: 'Loading…',
      thinking: 'Thinking',
      tools: 'Tools',
      output: 'Output',
      touchedFiles: 'Touched files',
      noThinking: 'No thinking captured',
      noTools: 'No tool calls',
      noOutput: 'No output yet',
      noTouchedFiles: 'No files touched',
      stop: 'Stop',
      stopping: 'Stopping…',
      stopRequested: 'Stop requested.',
      followup: 'Follow-up',
      followupPlaceholder: 'Send another instruction to this worker…',
      send: 'Send',
      sending: 'Sending…',
      followupSent: 'Follow-up sent.',
      copyResume: 'Copy resume command',
      copy: 'Copy',
      copied: 'Copied to clipboard.',
      copyFailed: 'Copy failed. Select the command manually.',
      resumeUnavailable: 'Resume command unavailable',
      session: 'Session',
      model: 'Model',
      effort: 'Effort',
      permission: 'Permission',
      step: 'Step {index}',
      updated: 'Updated {time}',
      started: 'Started {time}',
      phase: 'Phase',
      settings: 'Plugin Settings',
      settingsTab: 'Settings',
      languageLabel: 'Language',
      languageHint: 'Switch panel display language',
      quotaSettingsTitle: 'Quota Settings',
      quotaSettingsDesc: 'Configure CodeBuddy monthly credit cap and billing reset day.',
      settingsDescription: 'Manage language, top-bar pin, sidebar cache warmth tint, and plugin updates.',
      dshLabel: 'DSH CLI',
      dshReady: 'DSH ready',
      dshMissing: 'DSH CLI not found',
      opencodeUsageTitle: 'OpenCode Local Usage',
      opencodeUsageDesc: 'Read-only stats from local opencode.db (last 30 days), no cloud credentials.',
      opencodeNoData: 'No local opencode.db usage records found yet.',
      dshUsageTitle: 'DSH (DeepSeek Harness) Usage',
      dshUsageDesc: 'Tracks DSH dispatches routed through Buddy Bridge (uses local DSH CLI / API key).',
      todayTokens: 'Today Tokens',
      monthTokens: '30d Tokens',
      todayCalls: 'Today Calls',
      totalCalls: 'Total Calls',
      monthSessions: '30d Sessions',
      estimatedCost: 'Recorded Cost',
      totalTokens: 'Total Tokens',
      lastModel: 'Last Model',
      pluginVersion: 'Plugin version',
      checkUpdates: 'Check updates',
      checkingUpdates: 'Checking…',
      upToDate: 'Up to date (v{version})',
      updateAvailable: 'Update available: v{version}',
      openRelease: 'Open GitHub Release',
      updateCheckFailed: 'Could not check for updates.',
      cliDetect: 'CLI detection & model catalog',
      cliPath: 'Executable',
      cliVersion: 'Version',
      catalogSource: 'Catalog source',
      catalogCount: '{count} models',
      detectRefresh: 'Detect CLI & refresh catalog',
      detecting: 'Detecting…',
      catalogRefreshed: 'CLI status and model catalog refreshed.',
      monthlyCredits: 'Monthly credit limit',
      monthlyCreditsHint: 'Set to 0 to hide the remaining-credit progress.',
      resetDayLabel: 'Credit reset day',
      resetDayHint: 'Day 1–31 each month; shorter months use their last day.',
      pinTopBarLabel: 'Pin to chat top-right bar',
      pinTopBarHint: 'Show quick button in chat header',
      pinTopBarOn: 'On',
      pinTopBarOff: 'Off',
      sidebarCacheTintLabel: 'Sidebar cache warmth tint',
      sidebarCacheTintHint: 'Tint sidebar conversation time (<=5m green, <=15m orange, <=30m red)',
      save: 'Save settings',
      saving: 'Saving…',
      saved: 'Settings saved.',
      saveFailed: 'Could not save settings.',
      loadingFailed: 'Could not load sidecar data.',
      unauthorized: 'The sidecar token is missing or invalid. Reopen with a valid ?token= value.',
      requestFailed: 'Request failed.',
      networkError: 'Could not reach the local sidecar.',
      retry: 'Retry',
      statusStarting: 'Starting',
      statusRunning: 'Running',
      statusThinking: 'Thinking',
      statusWorking: 'Working',
      statusQueued: 'Queued',
      statusStopping: 'Stopping',
      statusStopped: 'Stopped',
      statusFinished: 'Finished',
      statusCompleted: 'Completed',
      statusInterrupted: 'Interrupted',
      statusTimeout: 'Timeout',
      statusSucceeded: 'Succeeded',
      statusFailed: 'Failed',
      statusCancelled: 'Cancelled',
      statusError: 'Error',
      statusUnknown: 'Unknown',
      statusActive: 'Active',
      statusFinishedShort: 'Finished',
      updatedJustNow: 'just now',
      updatedMinutes: '{count}m ago',
      updatedHours: '{count}h ago',
      updatedDays: '{count}d ago',
      selectAria: 'Select worker',
      addCount: '+{count}',
      removeCount: '-{count}',
      filesCount: '{count} files',
      retryLoad: 'Retry',
      ctrlEnterHint: 'Ctrl/⌘ + Enter to send',
      actionsBusy: 'Working…',
      inactiveWorker: 'This worker is not currently running.',
      workerBusyHint: 'Wait for this worker to finish before sending a follow-up.',
      noResumeCommand: 'No resume command is available for this worker.',
      unknownModel: 'Default model',
      refreshAria: 'Refresh Buddy Bridge sidecar data',
      languageAria: 'Switch interface language',
      clearAria: 'Clear all finished workers',
      stopAria: 'Stop the selected worker',
      copyAria: 'Copy resume command',
      settingsSaveAria: 'Save CodeBuddy quota settings',
      catalogAria: 'Detect CodeBuddy & OpenCode CLIs and refresh model catalogs',
      sessionDetailLoading: 'Loading worker details…',
      schemaAgo: '{time}'
    }
  };

  var EFFORT_OPTIONS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
  var PERMISSION_OPTIONS = ['read-only', 'workspace-write', 'workspace-exec', 'full-access'];
  var ACTIVE_STATUSES = {
    starting: true,
    running: true,
    thinking: true,
    working: true,
    queued: true,
    stopping: true,
    active: true,
    'in-progress': true,
    in_progress: true,
    busy: true
  };
  var FINISHED_STATUSES = {
    finished: true,
    completed: true,
    complete: true,
    succeeded: true,
    success: true,
    failed: true,
    error: true,
    stopped: true,
    interrupted: true,
    timeout: true,
    cancelled: true,
    canceled: true,
    aborted: true,
    done: true
  };

  function readStoredLanguage() {
    try {
      var saved = window.localStorage.getItem('ptmod-codebuddy-language');
      if (saved === 'zh-CN' || saved === 'en') return saved;
    } catch (_) {}
    return '';
  }

  function readUrlToken() {
    try {
      return new URLSearchParams(window.location.search).get('token') || '';
    } catch (_) {
      return '';
    }
  }

  function readSavedHarness() {
    try {
      var saved = window.localStorage.getItem('ptmod-codebuddy-harness-tab');
      if (saved === 'codebuddy' || saved === 'opencode' || saved === 'dsh' || saved === 'settings') return saved;
    } catch (_) {}
    return 'codebuddy';
  }

  var state = {
    lang: root.dataset.language === 'en' ? 'en' : 'zh-CN',
    activeHarness: readSavedHarness(),
    version: root.dataset.version || '',
    statusRaw: null,
    cli: null,
    catalog: { models: [], source: '', refreshedAt: 0 },
    opencodeCli: null,
    opencodeCatalog: { models: [], source: '', refreshedAt: 0 },
    dshCli: null,
    dshCatalog: { models: [], source: '', refreshedAt: 0 },
    opencodeUsage: { available: false, todayCalls: 0, todayTokens: 0, todayCost: 0, monthCalls: 0, monthTokens: 0, monthCost: 0, sessions: 0 },
    dshUsage: { todayCalls: 0, totalCalls: 0, totalTokens: 0, lastModel: '' },
    lastRenderKey: '',
    settings: {
      monthlyCredits: 0,
      resetDay: 1
    },
    settingsDirty: false,
    credits: {
      today: 0,
      month: 0,
      limit: 0,
      resetsAt: 0,
      resetDay: 1
    },
    sessions: [],
    selectedId: '',
    detailRaw: null,
    detailId: '',
    detailLoading: false,
    followup: '',
    action: '',
    updateStatus: null,
    updateChecking: false,
    updateError: '',
    refreshing: false,
    loading: true,
    error: '',
    actionError: '',
    notice: ''
  };

  var urlToken = readUrlToken();
  var refreshInFlight = null;
  var noticeTimer = 0;
  var hasExplicitLanguage = false;

  try {
    hasExplicitLanguage = new URLSearchParams(window.location.search).has('lang');
  } catch (_) {}

  if (!hasExplicitLanguage) {
    var storedLanguage = readStoredLanguage();
    if (storedLanguage) state.lang = storedLanguage;
  }

  function textFor(key, values) {
    var dictionary = STRINGS[state.lang] || STRINGS['zh-CN'];
    var value = dictionary[key] || STRINGS['zh-CN'][key] || key;
    if (!values) return value;
    return String(value).replace(/\{([a-zA-Z0-9_]+)\}/g, function (match, name) {
      return Object.prototype.hasOwnProperty.call(values, name) ? String(values[name]) : match;
    });
  }

  function setDocumentLanguage() {
    document.documentElement.lang = state.lang;
    document.title = textFor('appTitle');
  }

  function isPlainObject(value) {
    return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  }

  function asObject(value) {
    return isPlainObject(value) ? value : {};
  }

  function unwrapPayload(payload) {
    if (
      isPlainObject(payload) &&
      Object.prototype.hasOwnProperty.call(payload, 'data') &&
      (payload.ok === true || payload.success === true)
    ) {
      return payload.data;
    }
    return payload;
  }

  function valueAt(object, keys, fallback) {
    for (var i = 0; i < keys.length; i += 1) {
      var current = object;
      var parts = keys[i].split('.');
      var found = true;
      for (var j = 0; j < parts.length; j += 1) {
        if (current === null || current === undefined || !Object.prototype.hasOwnProperty.call(Object(current), parts[j])) {
          found = false;
          break;
        }
        current = current[parts[j]];
      }
      if (found && current !== undefined && current !== null) return current;
    }
    return fallback;
  }

  function numberValue(value, fallback) {
    var num = Number(value);
    return Number.isFinite(num) ? num : fallback;
  }

  function clampNumber(value, minimum, maximum) {
    return Math.min(maximum, Math.max(minimum, value));
  }

  function booleanValue(value, fallback) {
    if (value === undefined || value === null) return fallback;
    if (typeof value === 'string') {
      var normalized = value.trim().toLowerCase();
      if (normalized === 'false' || normalized === '0' || normalized === 'no' || normalized === 'off') return false;
      if (normalized === 'true' || normalized === '1' || normalized === 'yes' || normalized === 'on') return true;
    }
    return Boolean(value);
  }

  function nonEmptyString(value) {
    return typeof value === 'string' && value.trim() ? value.trim() : '';
  }

  function timestampMs(value) {
    if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
      return value > 100000000000 ? value : value * 1000;
    }
    if (typeof value === 'string' && value.trim()) {
      var asNumber = Number(value);
      if (Number.isFinite(asNumber) && asNumber > 0) return timestampMs(asNumber);
      var parsed = Date.parse(value);
      if (Number.isFinite(parsed)) return parsed;
    }
    return 0;
  }

  function formatNumber(value) {
    try {
      return new Intl.NumberFormat(state.lang === 'en' ? 'en-US' : 'zh-CN', {
        maximumFractionDigits: 2
      }).format(value);
    } catch (_) {
      return String(value);
    }
  }

  function formatClock(value) {
    var timestamp = timestampMs(value);
    if (!timestamp) return '—';
    try {
      return new Intl.DateTimeFormat(state.lang === 'en' ? 'en-US' : 'zh-CN', {
        month: 'short',
        day: 'numeric',
        hour: '2-digit',
        minute: '2-digit'
      }).format(new Date(timestamp));
    } catch (_) {
      return new Date(timestamp).toLocaleString();
    }
  }

  function relativeTime(value) {
    var timestamp = timestampMs(value);
    if (!timestamp) return '';
    var diff = Date.now() - timestamp;
    if (diff < 60000) return textFor('updatedJustNow');
    if (diff < 3600000) return textFor('updatedMinutes', { count: Math.floor(diff / 60000) });
    if (diff < 86400000) return textFor('updatedHours', { count: Math.floor(diff / 3600000) });
    return textFor('updatedDays', { count: Math.floor(diff / 86400000) });
  }

  function createElement(tag, className) {
    var element = document.createElement(tag);
    if (className) element.className = className;
    return element;
  }

  function elementWithText(tag, className, text) {
    var element = createElement(tag, className);
    if (text !== undefined && text !== null) element.textContent = String(text);
    return element;
  }

  function appendChildren(parent) {
    for (var i = 1; i < arguments.length; i += 1) {
      var child = arguments[i];
      if (child) parent.appendChild(child);
    }
    return parent;
  }

  function makeButton(label, className, variant) {
    var button = elementWithText('button', className, label);
    button.type = 'button';
    if (variant) button.dataset.variant = variant;
    return button;
  }

  function setNotice(message) {
    state.notice = message || '';
    if (noticeTimer) window.clearTimeout(noticeTimer);
    if (message) {
      noticeTimer = window.setTimeout(function () {
        state.notice = '';
        render();
      }, 4200);
    }
    render();
  }

  function setActionError(message) {
    state.actionError = message || '';
    render();
  }

  function toggleLanguage(language) {
    if (language !== 'zh-CN' && language !== 'en') return;
    state.lang = language;
    try {
      window.localStorage.setItem('ptmod-codebuddy-language', language);
    } catch (_) {}
    setDocumentLanguage();
    render();
  }

  async function api(pathname, options) {
    var init = Object.assign({ method: 'GET' }, options || {});
    var headers = Object.assign({ Accept: 'application/json' }, init.headers || {});
    if (urlToken) headers['x-sidecar-token'] = urlToken;
    if (init.body !== undefined && init.body !== null && typeof init.body !== 'string') {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(init.body);
    }
    init.headers = headers;

    var fetcher = window.fetch;
    if (window.sidecar && typeof window.sidecar.fetch === 'function') {
      fetcher = window.sidecar.fetch.bind(window.sidecar);
    }

    var response;
    try {
      response = await fetcher(pathname, init);
    } catch (_) {
      throw new Error(textFor('networkError'));
    }

    var payload = null;
    if (response.status !== 204) {
      try {
        payload = await response.json();
      } catch (_) {
        payload = null;
      }
    }

    if (!response.ok) {
      var apiMessage = payload && payload.error;
      if (apiMessage && typeof apiMessage === 'object') apiMessage = apiMessage.message;
      var message = response.status === 401
        ? textFor('unauthorized')
        : (typeof apiMessage === 'string' && apiMessage ? apiMessage : textFor('requestFailed'));
      var error = new Error(message);
      error.status = response.status;
      throw error;
    }

    return payload;
  }

  function normalizeCli(statusData) {
    var cli = asObject(valueAt(statusData, ['cli', 'codebuddyCli', 'cliStatus', 'binary'], {}));
    var catalog = asObject(valueAt(statusData, ['catalog', 'modelCatalog'], {}));
    var path = nonEmptyString(valueAt(
      cli,
      ['path', 'binPath', 'binaryPath', 'executable'],
      valueAt(catalog, ['path', 'binPath', 'binaryPath'], '')
    ));
    var cliVersion = nonEmptyString(valueAt(
      cli,
      ['version', 'cliVersion', 'codebuddyVersion'],
      valueAt(catalog, ['version', 'cliVersion'], '')
    ));
    var installedValue = valueAt(cli, ['installed', 'detected', 'available', 'ok'], undefined);
    if (installedValue === undefined) {
      installedValue = valueAt(catalog, ['available', 'installed', 'detected'], undefined);
    }
    if (installedValue === undefined) {
      installedValue = valueAt(statusData, ['cliAvailable', 'codebuddyAvailable'], undefined);
    }
    var installed = installedValue === undefined
      ? Boolean(path || cliVersion)
      : booleanValue(installedValue, false);
    return {
      installed: installed,
      path: path,
      version: cliVersion,
      error: nonEmptyString(valueAt(cli, ['error', 'message'], valueAt(catalog, ['error', 'message'], '')))
    };
  }

  function normalizeCatalog(rawCatalog, statusData) {
    var source = rawCatalog;
    if (isPlainObject(source)) {
      source = valueAt(source, ['models', 'items', 'catalog', 'list'], source);
    }
    if (!Array.isArray(source)) {
      source = valueAt(statusData, ['models', 'modelCatalog'], []);
    }
    var models = [];
    var seen = {};
    if (Array.isArray(source)) {
      for (var i = 0; i < source.length; i += 1) {
        var item = source[i];
        var id = typeof item === 'string'
          ? item
          : nonEmptyString(valueAt(asObject(item), ['id', 'slug', 'model', 'name'], ''));
        if (!id || seen[id]) continue;
        seen[id] = true;
        models.push({
          id: id,
          label: typeof item === 'string' ? id : nonEmptyString(valueAt(asObject(item), ['label', 'title', 'name'], id)),
          credits: typeof item === 'object' && item ? valueAt(item, ['credits', 'cost'], '') : ''
        });
      }
    }

    var catalogWrapper = isPlainObject(rawCatalog) ? rawCatalog : {};
    return {
      models: models,
      source: nonEmptyString(valueAt(catalogWrapper, ['source', 'catalogSource'], valueAt(statusData, ['catalogSource'], ''))),
      refreshedAt: timestampMs(valueAt(catalogWrapper, ['refreshedAt', 'updatedAt', 'observedAt'], 0))
    };
  }

  function normalizeOpencode(statusData) {
    var raw = asObject(valueAt(statusData, ['opencode', 'opencodeCatalog'], {}));
    var path = nonEmptyString(valueAt(raw, ['path', 'binPath', 'binaryPath', 'executable'], ''));
    var version = nonEmptyString(valueAt(raw, ['version', 'cliVersion'], ''));
    var availableVal = valueAt(raw, ['available', 'installed', 'detected'], undefined);
    var installed = availableVal === undefined ? Boolean(path || version) : booleanValue(availableVal, false);
    var catalog = normalizeCatalog(raw, raw);
    return {
      cli: {
        installed: installed,
        path: path,
        version: version,
        error: nonEmptyString(valueAt(raw, ['error', 'message'], ''))
      },
      catalog: catalog
    };
  }

  function normalizeSettings(rawSettings, statusData) {
    var source = asObject(rawSettings);
    var merged = Object.assign({}, asObject(statusData), source);
    var resetDay = Math.round(numberValue(valueAt(merged, ['resetDay', 'creditResetDay'], 1), 1));
    var pinTopBar = typeof merged.pinTopBar === 'boolean' ? merged.pinTopBar : true;
    var sidebarCacheTint = typeof merged.sidebarCacheTint === 'boolean' ? merged.sidebarCacheTint : true;
    return {
      monthlyCredits: Math.max(0, numberValue(valueAt(merged, ['monthlyCredits', 'monthlyCreditLimit', 'creditLimit'], 0), 0)),
      resetDay: clampNumber(resetDay, 1, 31),
      pinTopBar: pinTopBar,
      sidebarCacheTint: sidebarCacheTint
    };
  }

  function normalizeCredits(payload) {
    var unwrapped = asObject(unwrapPayload(payload));
    var source = asObject(
      valueAt(unwrapped, ['credits', 'quota', 'usage'], unwrapped)
    );
    var today = Math.max(0, numberValue(valueAt(source, ['todayCredits', 'today', 'todayUsage'], 0), 0));
    var month = Math.max(0, numberValue(valueAt(source, ['monthCredits', 'month', 'cycleCredits', 'monthlyUsed', 'used'], 0), 0));
    var limit = Math.max(0, numberValue(
      valueAt(source, ['monthlyCredits', 'monthlyLimit', 'creditLimit', 'limit'], state.settings.monthlyCredits),
      0
    ));
    var resetsAt = timestampMs(valueAt(source, ['resetsAt', 'resetAt', 'resetTime', 'nextResetAt'], 0));
    var resetDay = Math.round(numberValue(
      valueAt(source, ['resetDay', 'creditResetDay'], state.settings.resetDay),
      state.settings.resetDay
    ));
    return {
      today: today,
      month: month,
      limit: limit,
      resetsAt: resetsAt,
      resetDay: clampNumber(resetDay, 1, 31)
    };
  }

  function normalizeTouchedFiles(rawFiles) {
    var source = rawFiles;
    if (isPlainObject(source)) {
      source = valueAt(source, ['files', 'items', 'touchedFiles'], source);
    }
    var entries = [];
    if (Array.isArray(source)) {
      for (var i = 0; i < source.length; i += 1) {
        var item = source[i];
        if (typeof item === 'string') {
          entries.push({ path: item, added: 0, removed: 0 });
          continue;
        }
        if (!isPlainObject(item)) continue;
        var filePath = nonEmptyString(valueAt(item, ['path', 'file', 'name', 'relativePath'], ''));
        if (!filePath) continue;
        entries.push({
          path: filePath,
          added: Math.max(0, numberValue(valueAt(item, ['added', 'additions', 'insertions'], 0), 0)),
          removed: Math.max(0, numberValue(valueAt(item, ['removed', 'deletions', 'removals'], 0), 0))
        });
      }
    } else if (isPlainObject(source)) {
      Object.keys(source).forEach(function (filePath) {
        var item = asObject(source[filePath]);
        entries.push({
          path: filePath,
          added: Math.max(0, numberValue(valueAt(item, ['added', 'additions', 'insertions'], 0), 0)),
          removed: Math.max(0, numberValue(valueAt(item, ['removed', 'deletions', 'removals'], 0), 0))
        });
      });
    }
    return entries;
  }

  function normalizeSession(rawSession, fallbackId) {
    var raw = asObject(rawSession);
    var id = nonEmptyString(valueAt(raw, ['id', 'sessionId', 'codebuddySessionId'], fallbackId || ''));
    var status = nonEmptyString(valueAt(raw, ['status', 'state', 'phase'], '')).toLowerCase();
    if (!status) {
      if (raw.isRunning === true) status = 'running';
      else if (raw.finishedAt || raw.endedAt) status = 'finished';
      else status = 'unknown';
    }
    var prompt = nonEmptyString(valueAt(raw, ['prompt', 'input', 'instruction', 'title'], ''));
    var title = nonEmptyString(valueAt(raw, ['title', 'name', 'label'], ''));
    if (!title) {
      title = prompt.split(/\r?\n/)[0].slice(0, 110) || id || textFor('statusUnknown');
    }
    var touchedFiles = normalizeTouchedFiles(valueAt(raw, ['touchedFiles', 'files', 'changedFiles'], []));
    var totalAdded = numberValue(valueAt(raw, ['totalAdded', 'added', 'additions'], 0), 0);
    var totalRemoved = numberValue(valueAt(raw, ['totalRemoved', 'removed', 'deletions'], 0), 0);
    if (!totalAdded && !totalRemoved && touchedFiles.length) {
      touchedFiles.forEach(function (entry) {
        totalAdded += entry.added;
        totalRemoved += entry.removed;
      });
    }
    return {
      raw: raw,
      id: id,
      status: status,
      title: title,
      prompt: prompt,
      model: nonEmptyString(valueAt(raw, ['resolvedModel', 'model', 'defaultModel'], '')),
      effort: nonEmptyString(valueAt(raw, ['reasoningEffort', 'effort', 'defaultEffort'], '')),
      permission: nonEmptyString(valueAt(raw, ['permission', 'permissionCeiling'], '')),
      startedAt: timestampMs(valueAt(raw, ['startedAt', 'createdAt', 'startTime'], 0)),
      updatedAt: timestampMs(valueAt(raw, ['updatedAt', 'finishedAt', 'endedAt', 'lastActivityAt', 'createdAt'], 0)),
      resumeCommand: nonEmptyString(valueAt(raw, ['resumeCommand', 'resume', 'command'], '')),
      touchedFiles: touchedFiles,
      totalAdded: totalAdded,
      totalRemoved: totalRemoved
    };
  }

  function normalizeSessions(payload) {
    var data = unwrapPayload(payload);
    var list = Array.isArray(data)
      ? data
      : valueAt(asObject(data), ['sessions', 'items', 'workers', 'list'], []);
    if (!Array.isArray(list)) return [];
    var sessions = [];
    list.forEach(function (item, index) {
      var session = normalizeSession(item, '');
      if (!session.id) session.id = 'session-' + index;
      sessions.push(session);
    });
    sessions.sort(function (left, right) {
      var leftActive = isActive(left) ? 0 : 1;
      var rightActive = isActive(right) ? 0 : 1;
      if (leftActive !== rightActive) return leftActive - rightActive;
      return (right.updatedAt || right.startedAt) - (left.updatedAt || left.startedAt);
    });
    return sessions;
  }

  function isActive(session) {
    return Boolean(session && ACTIVE_STATUSES[session.status]);
  }

  function isFinished(session) {
    return Boolean(session && FINISHED_STATUSES[session.status]);
  }

  function statusTone(status) {
    if (status === 'running' || status === 'thinking' || status === 'working' || status === 'active' || status === 'in-progress' || status === 'in_progress' || status === 'busy') return 'running';
    if (status === 'starting' || status === 'queued' || status === 'stopping' || status === 'interrupted') return 'warning';
    if (status === 'success' || status === 'succeeded' || status === 'completed' || status === 'finished' || status === 'done') return 'success';
    if (status === 'failed' || status === 'error' || status === 'aborted' || status === 'timeout') return 'error';
    return 'muted';
  }

  function statusLabel(status) {
    var normalized = String(status || 'unknown');
    var aliases = {
      'in-progress': 'statusRunning',
      in_progress: 'statusRunning',
      busy: 'statusWorking',
      pending: 'statusQueued',
      complete: 'statusCompleted',
      success: 'statusSucceeded',
      done: 'statusCompleted',
      canceled: 'statusCancelled',
      aborted: 'statusCancelled'
    };
    var key = aliases[normalized]
      || ('status' + normalized.charAt(0).toUpperCase() + normalized.slice(1));
    var value = textFor(key);
    return value === key ? textFor('statusUnknown') : value;
  }

  function selectedSession() {
    var summary = null;
    for (var i = 0; i < state.sessions.length; i += 1) {
      if (state.sessions[i].id === state.selectedId) {
        summary = state.sessions[i];
        break;
      }
    }
    if (summary && state.detailRaw && state.detailId === state.selectedId) {
      return normalizeSession(Object.assign({}, summary.raw, asObject(state.detailRaw)), state.selectedId);
    }
    return summary;
  }

  function mergeStatus(payload) {
    var data = asObject(unwrapPayload(payload));
    state.statusRaw = data;
    state.cli = normalizeCli(data);
    var settingsRaw = valueAt(data, ['settings', 'config', 'preferences'], {});
    if (!state.settingsDirty) state.settings = normalizeSettings(settingsRaw, data);
    state.catalog = normalizeCatalog(
      valueAt(data, ['catalog', 'modelCatalog', 'models'], {}),
      data
    );
    var oc = normalizeOpencode(data);
    state.opencodeCli = oc.cli;
    state.opencodeCatalog = oc.catalog;
    var dshRaw = asObject(valueAt(data, ['dsh'], {}));
    state.dshCli = {
      installed: Boolean(dshRaw.available),
      path: nonEmptyString(dshRaw.path, ''),
      version: nonEmptyString(dshRaw.version, ''),
      error: nonEmptyString(dshRaw.error, '')
    };
    state.dshCatalog = {
      models: Array.isArray(dshRaw.models) ? dshRaw.models : [],
      source: nonEmptyString(dshRaw.source, ''),
      refreshedAt: 0
    };
    if (data.opencodeUsage && typeof data.opencodeUsage === 'object') {
      state.opencodeUsage = Object.assign({
        available: false, todayCalls: 0, todayTokens: 0, todayCost: 0,
        monthCalls: 0, monthTokens: 0, monthCost: 0, sessions: 0
      }, data.opencodeUsage);
    }
    if (data.dshUsage && typeof data.dshUsage === 'object') {
      state.dshUsage = Object.assign({
        todayCalls: 0, totalCalls: 0, totalTokens: 0, lastModel: ''
      }, data.dshUsage);
    }
  }

  function chooseSelectedSession() {
    if (!state.sessions.length) {
      state.selectedId = '';
      state.detailRaw = null;
      state.detailId = '';
      return;
    }
    var stillExists = false;
    for (var i = 0; i < state.sessions.length; i += 1) {
      if (state.sessions[i].id === state.selectedId) {
        stillExists = true;
        break;
      }
    }
    if (!stillExists) {
      var next = state.sessions.find(isActive) || state.sessions[0];
      state.selectedId = next.id;
      state.detailRaw = null;
      state.detailId = '';
      state.followup = '';
    }
  }

  function computeRenderKey() {
    try {
      return JSON.stringify([
        state.lang,
        state.activeHarness,
        state.version,
        state.loading,
        state.refreshing,
        state.action,
        state.error,
        state.actionError,
        state.notice,
        state.settings,
        state.credits,
        state.cli,
        state.catalog,
        state.opencodeCli,
        state.opencodeCatalog,
        state.dshCli,
        state.dshCatalog,
        state.opencodeUsage,
        state.dshUsage,
        state.updateChecking,
        state.updateError,
        state.updateStatus
      ]);
    } catch (_) {
      return String(Date.now());
    }
  }

  function refreshData(options) {
    if (refreshInFlight) return refreshInFlight;
    var silent = Boolean(options && options.silent);
    if (!silent) {
      state.refreshing = true;
      state.actionError = '';
      render();
    }

    refreshInFlight = (async function () {
      var results = await Promise.allSettled([
        api('/api/status'),
        api('/api/credits')
      ]);
      var errors = [];

      if (results[0].status === 'fulfilled') {
        mergeStatus(results[0].value);
      } else {
        errors.push(results[0].reason);
      }

      if (results[1].status === 'fulfilled') {
        state.credits = normalizeCredits(results[1].value);
      } else {
        errors.push(results[1].reason);
      }

      state.loading = false;
      state.error = errors.length ? (errors[0] && errors[0].message) || textFor('loadingFailed') : '';
      state.refreshing = false;
      var nextKey = computeRenderKey();
      if (!silent || nextKey !== state.lastRenderKey) {
        render();
      }
    })();

    return refreshInFlight.finally(function () {
      refreshInFlight = null;
      if (state.refreshing) {
        state.refreshing = false;
        render();
      }
    });
  }

  async function selectSession(id) {
    if (!id) return;
    state.selectedId = id;
    state.detailRaw = null;
    state.detailId = '';
    state.detailLoading = true;
    state.followup = '';
    state.actionError = '';
    render();
    try {
      var payload = await api('/api/sessions/' + encodeURIComponent(id));
      if (state.selectedId === id) {
        var data = unwrapPayload(payload);
        state.detailRaw = asObject(valueAt(asObject(data), ['session', 'worker'], data));
        state.detailId = id;
      }
    } catch (error) {
      if (state.selectedId === id) state.actionError = error.message;
    } finally {
      if (state.selectedId === id) state.detailLoading = false;
      render();
    }
  }

  async function stopSelectedWorker() {
    var session = selectedSession();
    if (!session || state.action || !isActive(session)) return;
    state.action = 'stop';
    render();
    try {
      await api('/api/sessions/' + encodeURIComponent(session.id) + '/stop', {
        method: 'POST',
        body: {}
      });
      setNotice(textFor('stopRequested'));
      await refreshData();
    } catch (error) {
      setActionError(error.message);
    } finally {
      state.action = '';
      render();
    }
  }

  async function sendFollowup() {
    var session = selectedSession();
    var prompt = state.followup.trim();
    if (!session || !prompt || state.action || isActive(session)) return;
    state.action = 'followup';
    render();
    try {
      var payload = await api('/api/sessions/' + encodeURIComponent(session.id) + '/followup', {
        method: 'POST',
        body: { prompt: prompt }
      });
      var data = unwrapPayload(payload);
      var nextId = nonEmptyString(valueAt(asObject(data), ['id', 'sessionId'], ''));
      state.followup = '';
      if (nextId && nextId !== session.id) {
        state.selectedId = nextId;
        state.detailRaw = null;
        state.detailId = '';
      }
      setNotice(textFor('followupSent'));
      await refreshData();
    } catch (error) {
      setActionError(error.message);
    } finally {
      state.action = '';
      render();
    }
  }

  async function clearFinishedWorkers() {
    if (state.action || !state.sessions.some(isFinished)) return;
    var confirmed = true;
    try {
      confirmed = window.confirm(textFor('clearConfirm'));
    } catch (_) {}
    if (!confirmed) return;
    state.action = 'clear';
    render();
    try {
      await api('/api/sessions/clear', {
        method: 'POST',
        body: { scope: 'finished' }
      });
      state.selectedId = '';
      state.detailRaw = null;
      state.detailId = '';
      setNotice(textFor('cleared'));
      await refreshData();
    } catch (error) {
      setActionError(error.message);
    } finally {
      state.action = '';
      render();
    }
  }

  async function copyText(value) {
    if (!value) return false;
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(value);
        return true;
      } catch (_) {}
    }
    try {
      var textarea = createElement('textarea', 'ptmod-codebuddy-textarea');
      textarea.value = value;
      textarea.setAttribute('readonly', 'readonly');
      textarea.style.position = 'fixed';
      textarea.style.opacity = '0';
      document.body.appendChild(textarea);
      textarea.select();
      var copied = document.execCommand('copy');
      textarea.remove();
      return copied;
    } catch (_) {
      return false;
    }
  }

  async function copyResumeCommand() {
    var session = selectedSession();
    if (!session || !session.resumeCommand) {
      setActionError(textFor('noResumeCommand'));
      return;
    }
    var copied = await copyText(session.resumeCommand);
    if (copied) setNotice(textFor('copied'));
    else setActionError(textFor('copyFailed'));
  }

  async function refreshCatalog() {
    if (state.action) return;
    state.action = 'catalog';
    render();
    try {
      var payload = await api('/api/catalog/refresh', {
        method: 'POST',
        body: {}
      });
      var data = unwrapPayload(payload);
      if (isPlainObject(data)) {
        var catalogRaw = valueAt(data, ['catalog', 'modelCatalog', 'models'], null);
        if (catalogRaw) state.catalog = normalizeCatalog(catalogRaw, data);
        var cliRaw = valueAt(data, ['cli', 'codebuddyCli', 'cliStatus', 'binary'], null);
        if (cliRaw) state.cli = normalizeCli({ cli: cliRaw });
        if (valueAt(data, ['opencode', 'opencodeCatalog'], null)) {
          var ocRefreshed = normalizeOpencode(data);
          state.opencodeCli = ocRefreshed.cli;
          state.opencodeCatalog = ocRefreshed.catalog;
        }
        if (!state.settingsDirty && valueAt(data, ['settings', 'config'], null)) {
          state.settings = normalizeSettings(valueAt(data, ['settings', 'config'], {}), data);
        }
      }
      setNotice(textFor('catalogRefreshed'));
      await refreshData();
    } catch (error) {
      setActionError(error.message);
    } finally {
      state.action = '';
      render();
    }
  }

  async function checkUpdates() {
    if (state.updateChecking || state.action) return;
    state.updateChecking = true;
    state.updateError = '';
    render();
    try {
      var payload = await api('/api/update/check');
      var data = unwrapPayload(payload);
      if (data && data.ok === false) {
        state.updateStatus = null;
        state.updateError = data.error || textFor('updateCheckFailed');
      } else {
        state.updateStatus = data || null;
      }
    } catch (error) {
      state.updateStatus = null;
      state.updateError = (error && error.message) || textFor('updateCheckFailed');
    } finally {
      state.updateChecking = false;
      render();
    }
  }

  async function togglePinTopBar() {
    if (state.action) return;
    var nextVal = state.settings.pinTopBar === false;
    state.settings.pinTopBar = nextVal;
    state.action = 'settings';
    render();
    try {
      await api('/api/settings', {
        method: 'POST',
        body: { pinTopBar: nextVal }
      });
      setNotice(textFor('saved'));
      await refreshData();
    } catch (error) {
      setActionError(error.message);
    } finally {
      state.action = '';
      render();
    }
  }

  async function toggleSidebarCacheTint() {
    if (state.action) return;
    var nextVal = state.settings.sidebarCacheTint === false;
    state.settings.sidebarCacheTint = nextVal;
    state.action = 'settings';
    render();
    try {
      await api('/api/settings', {
        method: 'POST',
        body: { sidebarCacheTint: nextVal }
      });
      setNotice(textFor('saved'));
      await refreshData();
    } catch (error) {
      setActionError(error.message);
    } finally {
      state.action = '';
      render();
    }
  }

  async function saveSettings() {
    if (state.action) return;
    var settings = {
      monthlyCredits: Math.max(0, numberValue(state.settings.monthlyCredits, 0)),
      resetDay: Math.round(clampNumber(numberValue(state.settings.resetDay, 1), 1, 31)),
      pinTopBar: state.settings.pinTopBar !== false,
      sidebarCacheTint: state.settings.sidebarCacheTint !== false
    };
    state.settings = settings;
    state.action = 'settings';
    render();
    try {
      var payload = await api('/api/settings', {
        method: 'POST',
        body: {
          monthlyCredits: settings.monthlyCredits,
          resetDay: settings.resetDay,
          language: state.lang
        }
      });
      var data = unwrapPayload(payload);
      if (isPlainObject(data)) {
        var returnedSettings = valueAt(data, ['settings', 'config'], data);
        var settingKeys = ['monthlyCredits', 'resetDay'];
        var hasSettings = isPlainObject(returnedSettings) && settingKeys.some(function (key) {
          return Object.prototype.hasOwnProperty.call(returnedSettings, key);
        });
        if (hasSettings) {
          state.settings = normalizeSettings(returnedSettings, state.statusRaw || {});
        }
      }
      state.settingsDirty = false;
      setNotice(textFor('saved'));
      await refreshData();
    } catch (error) {
      setActionError(error.message);
    } finally {
      state.action = '';
      render();
    }
  }

  function computeNextReset(resetDay) {
    var now = new Date();
    var day = clampNumber(Math.round(numberValue(resetDay, 1)), 1, 31);
    function boundary(year, month) {
      var lastDay = new Date(year, month + 1, 0).getDate();
      return new Date(year, month, Math.min(day, lastDay), 0, 0, 0, 0).getTime();
    }
    var current = boundary(now.getFullYear(), now.getMonth());
    return now.getTime() >= current ? boundary(now.getFullYear(), now.getMonth() + 1) : current;
  }

  function resetDuration() {
    var now = Date.now();
    var target = state.credits.resetsAt;
    if (!target || target <= now) target = computeNextReset(state.credits.resetDay);
    var diff = Math.max(0, target - now);
    var days = Math.floor(diff / 86400000);
    var hours = Math.floor((diff % 86400000) / 3600000);
    var minutes = Math.floor((diff % 3600000) / 60000);
    if (diff <= 0) return textFor('resetSoon');
    if (days > 0) return textFor('durationDays', { days: days, hours: hours });
    if (hours > 0) return textFor('durationHours', { hours: hours, minutes: minutes });
    return textFor('durationMinutes', { minutes: minutes });
  }

  function makeStatusBadge(status) {
    var badge = elementWithText('span', 'ptmod-codebuddy-status-badge', statusLabel(status));
    badge.dataset.tone = statusTone(status);
    return badge;
  }

  function cleanCliVersion(version) {
    return String(version || '').replace(/^opencode\s+/i, '').replace(/^v/i, '').trim();
  }

  function makeStatusPill(cliObj, readyKey, missingKey) {
    var pill = createElement('span', 'ptmod-codebuddy-cli-pill');
    var dot = createElement('span', 'ptmod-codebuddy-status-dot');
    var label = elementWithText('span', '');
    var ver = cleanCliVersion(cliObj && cliObj.version);
    if (!state.statusRaw) {
      pill.dataset.tone = 'muted';
      label.textContent = textFor('cliChecking');
    } else if (cliObj && cliObj.installed) {
      pill.dataset.tone = 'success';
      dot.dataset.tone = 'active';
      label.textContent = textFor(readyKey) + (ver ? ' · v' + ver : '');
    } else {
      pill.dataset.tone = 'warning';
      dot.dataset.tone = 'warning';
      label.textContent = textFor(missingKey);
    }
    appendChildren(pill, dot, label);
    return pill;
  }

  function makeCliPill() {
    return makeStatusPill(state.cli, 'cliReady', 'cliMissing');
  }

  function makeOpencodePill() {
    return makeStatusPill(state.opencodeCli, 'opencodeReady', 'opencodeMissing');
  }

  function createBrandMark() {
    var mark = createElement('span', 'ptmod-codebuddy-brand-mark');
    mark.setAttribute('aria-hidden', 'true');
    var img = createElement('img');
    img.src = '/logo.svg';
    img.alt = '';
    img.width = 34;
    img.height = 34;
    mark.appendChild(img);
    return mark;
  }

  function renderHeader() {
    var header = createElement('header', 'ptmod-codebuddy-header');
    var brand = createElement('div', 'ptmod-codebuddy-brand');
    var mark = createBrandMark();
    var copy = createElement('div', 'ptmod-codebuddy-brand-copy');
    var title = elementWithText('div', 'ptmod-codebuddy-brand-title', textFor('appTitle'));
    var subtitle = elementWithText(
      'div',
      'ptmod-codebuddy-brand-subtitle',
      textFor('appSubtitle') + (state.version ? ' · v' + state.version : '')
    );
    appendChildren(copy, title, subtitle);
    appendChildren(brand, mark, copy);

    var meta = createElement('div', 'ptmod-codebuddy-header-meta');
    var controls = createElement('div', 'ptmod-codebuddy-controls');

    var refreshButton = makeButton(
      (state.refreshing ? '↻ ' : '↻ ') + (state.refreshing ? textFor('refreshing') : textFor('refresh')),
      'ptmod-codebuddy-button'
    );
    refreshButton.setAttribute('aria-label', textFor('refreshAria'));
    refreshButton.disabled = Boolean(state.refreshing || state.action);
    if (state.refreshing) {
      var spinner = elementWithText('span', 'ptmod-codebuddy-spin', '↻');
      refreshButton.replaceChildren(spinner, elementWithText('span', '', ' ' + textFor('refreshing')));
    }
    refreshButton.addEventListener('click', function () {
      refreshData();
    });

    appendChildren(controls, refreshButton);
    appendChildren(meta, controls);
    appendChildren(header, brand, meta);
    return header;
  }

  function renderAlerts() {
    if (!state.error && !state.actionError && !state.notice && !state.loading) return null;
    var stack = createElement('div', 'ptmod-codebuddy-alert-stack');
    if (state.loading) {
      var loading = elementWithText('div', 'ptmod-codebuddy-alert', textFor('loading'));
      loading.dataset.tone = 'neutral';
      stack.appendChild(loading);
    }
    if (state.error) {
      var errorAlert = createElement('div', 'ptmod-codebuddy-alert');
      errorAlert.dataset.tone = 'error';
      errorAlert.setAttribute('role', 'alert');
      var errorText = elementWithText('span', 'ptmod-codebuddy-alert-text', state.error);
      var retry = makeButton(textFor('retry'), 'ptmod-codebuddy-button');
      retry.addEventListener('click', function () {
        state.error = '';
        refreshData();
      });
      appendChildren(errorAlert, errorText, retry);
      stack.appendChild(errorAlert);
    } else if (state.actionError) {
      var actionAlert = createElement('div', 'ptmod-codebuddy-alert');
      actionAlert.dataset.tone = 'error';
      actionAlert.setAttribute('role', 'alert');
      appendChildren(
        actionAlert,
        elementWithText('span', 'ptmod-codebuddy-alert-text', state.actionError),
        makeButton('×', 'ptmod-codebuddy-button', 'ghost')
      );
      actionAlert.lastChild.addEventListener('click', function () {
        state.actionError = '';
        render();
      });
      stack.appendChild(actionAlert);
    }
    if (state.notice) {
      var notice = elementWithText('div', 'ptmod-codebuddy-alert', state.notice);
      notice.dataset.tone = 'success';
      stack.appendChild(notice);
    }
    return stack;
  }

  function renderCreditsCard() {
    var card = createElement('section', 'ptmod-codebuddy-card');
    var header = createElement('div', 'ptmod-codebuddy-card-header');
    var heading = createElement('div', 'ptmod-codebuddy-card-heading');
    appendChildren(
      heading,
      elementWithText('h2', 'ptmod-codebuddy-card-title', textFor('creditsTitle')),
      elementWithText('div', 'ptmod-codebuddy-card-description', textFor('creditsDescription'))
    );
    var cyclePill = elementWithText(
      'span',
      'ptmod-codebuddy-count-pill',
      textFor('resetDay', { day: state.credits.resetDay })
    );
    appendChildren(header, heading, cyclePill);

    var body = createElement('div', 'ptmod-codebuddy-card-body');
    var grid = createElement('div', 'ptmod-codebuddy-usage-grid');
    var limit = state.credits.limit;
    var remaining = limit > 0 ? Math.max(0, limit - state.credits.month) : null;

    [
      { label: textFor('today'), value: formatNumber(state.credits.today) },
      { label: textFor('month'), value: formatNumber(state.credits.month) + (limit > 0 ? ' / ' + formatNumber(limit) : '') },
      { label: textFor('remaining'), value: remaining === null ? textFor('noMonthlyCap') : formatNumber(remaining) },
      { label: textFor('resetDay', { day: state.credits.resetDay }), value: resetDuration() }
    ].forEach(function (item) {
      var box = createElement('div', 'ptmod-codebuddy-usage-stat');
      appendChildren(
        box,
        elementWithText('span', 'ptmod-codebuddy-kv-key', item.label),
        elementWithText('span', 'ptmod-codebuddy-usage-stat-val', item.value)
      );
      grid.appendChild(box);
    });

    body.appendChild(grid);
    appendChildren(card, header, body);
    return card;
  }

  function renderQuotaSettingsCard() {
    var card = createElement('section', 'ptmod-codebuddy-card');
    var header = createElement('div', 'ptmod-codebuddy-card-header');
    var heading = createElement('div', 'ptmod-codebuddy-card-heading');
    appendChildren(
      heading,
      elementWithText('h2', 'ptmod-codebuddy-card-title', textFor('quotaSettingsTitle')),
      elementWithText('div', 'ptmod-codebuddy-card-description', textFor('quotaSettingsDesc'))
    );
    header.appendChild(heading);

    var body = createElement('div', 'ptmod-codebuddy-card-body');
    var form = createElement('form', 'ptmod-codebuddy-settings-form');
    form.addEventListener('submit', function (event) {
      event.preventDefault();
      saveSettings();
    });

    var fields = createElement('div', 'ptmod-codebuddy-field-grid');

    var creditsField = createElement('div', 'ptmod-codebuddy-field');
    var creditsInput = createElement('input', 'ptmod-codebuddy-input');
    creditsInput.id = 'ptmod-codebuddy-monthly-credits';
    creditsInput.type = 'number';
    creditsInput.min = '0';
    creditsInput.step = '1';
    creditsInput.value = String(state.settings.monthlyCredits);
    creditsInput.addEventListener('input', function () {
      state.settings.monthlyCredits = numberValue(creditsInput.value, 0);
      state.settingsDirty = true;
    });
    appendChildren(
      creditsField,
      fieldLabel(textFor('monthlyCredits'), creditsInput.id),
      creditsInput,
      elementWithText('span', 'ptmod-codebuddy-field-hint', textFor('monthlyCreditsHint'))
    );

    var resetField = createElement('div', 'ptmod-codebuddy-field');
    var resetInput = createElement('input', 'ptmod-codebuddy-input');
    resetInput.id = 'ptmod-codebuddy-reset-day';
    resetInput.type = 'number';
    resetInput.min = '1';
    resetInput.max = '31';
    resetInput.step = '1';
    resetInput.value = String(state.settings.resetDay);
    resetInput.addEventListener('input', function () {
      state.settings.resetDay = numberValue(resetInput.value, 1);
      state.settingsDirty = true;
    });
    appendChildren(
      resetField,
      fieldLabel(textFor('resetDayLabel'), resetInput.id),
      resetInput,
      elementWithText('span', 'ptmod-codebuddy-field-hint', textFor('resetDayHint'))
    );

    appendChildren(fields, creditsField, resetField);
    var formActions = createElement('div', 'ptmod-codebuddy-form-actions');
    var saveButton = makeButton(
      state.action === 'settings' ? textFor('saving') : textFor('save'),
      'ptmod-codebuddy-button',
      'primary'
    );
    saveButton.type = 'submit';
    saveButton.setAttribute('aria-label', textFor('settingsSaveAria'));
    saveButton.disabled = Boolean(state.action);
    formActions.appendChild(saveButton);
    appendChildren(form, fields, formActions);
    body.appendChild(form);

    appendChildren(card, header, body);
    return card;
  }

  function toolText(value) {
    if (typeof value === 'string') return value;
    if (!value) return '';
    try {
      return JSON.stringify(value, null, 2);
    } catch (_) {
      return '';
    }
  }

  function normalizeToolCall(rawTool) {
    var tool = asObject(rawTool);
    return {
      name: nonEmptyString(valueAt(tool, ['name', 'tool', 'toolName', 'title'], 'tool')),
      status: nonEmptyString(valueAt(tool, ['status', 'state', 'phase'], '')),
      args: toolText(valueAt(tool, ['args', 'input', 'arguments', 'parameters'], '')),
      output: toolText(valueAt(tool, ['output', 'result', 'content', 'response'], ''))
    };
  }

  function collectSessionView(session) {
    var raw = asObject(session && session.raw);
    var steps = Array.isArray(raw.steps) ? raw.steps : [];
    if (!steps.length && Array.isArray(raw.messages)) steps = raw.messages;
    var thinking = [];
    var tools = [];
    var outputParts = [];

    steps.forEach(function (rawStep, index) {
      var step = asObject(rawStep);
      var stepThinking = valueAt(step, ['thinking', 'reasoning'], '');
      if (Array.isArray(stepThinking)) stepThinking = stepThinking.join('\n\n');
      if (typeof stepThinking === 'string' && stepThinking.trim()) {
        thinking.push({
          index: index + 1,
          text: stepThinking.trim()
        });
      }
      var stepOutput = valueAt(step, ['text', 'output', 'content'], '');
      if (typeof stepOutput === 'string' && stepOutput.trim()) outputParts.push(stepOutput.trim());
      var calls = valueAt(step, ['toolCalls', 'tools', 'tool_calls'], []);
      if (Array.isArray(calls)) {
        calls.forEach(function (call) {
          tools.push(normalizeToolCall(call));
        });
      }
    });

    if (!thinking.length) {
      var rawThinking = valueAt(raw, ['thinking', 'reasoning'], '');
      if (Array.isArray(rawThinking)) rawThinking = rawThinking.join('\n\n');
      if (typeof rawThinking === 'string' && rawThinking.trim()) {
        thinking.push({ index: 1, text: rawThinking.trim() });
      }
    }

    if (!tools.length) {
      var rawTools = valueAt(raw, ['toolCalls', 'tools', 'tool_calls'], []);
      if (Array.isArray(rawTools)) {
        rawTools.forEach(function (call) {
          tools.push(normalizeToolCall(call));
        });
      }
    }

    var output = nonEmptyString(valueAt(raw, ['finalText', 'output', 'result', 'text'], ''));
    if (!output && outputParts.length) output = outputParts.join('\n\n');
    var touchedFiles = normalizeTouchedFiles(valueAt(raw, ['touchedFiles', 'files', 'changedFiles'], session ? session.touchedFiles : []));

    return {
      thinking: thinking,
      tools: tools,
      output: output,
      touchedFiles: touchedFiles
    };
  }

  function renderDiff(added, removed) {
    var wrap = createElement('span', 'ptmod-codebuddy-diff');
    appendChildren(
      wrap,
      elementWithText('span', 'ptmod-codebuddy-diff-add', textFor('addCount', { count: added || 0 })),
      elementWithText('span', 'ptmod-codebuddy-diff-remove', textFor('removeCount', { count: removed || 0 }))
    );
    return wrap;
  }

  function renderSectionHeading(title, extra) {
    var heading = createElement('div', 'ptmod-codebuddy-section-heading');
    heading.appendChild(elementWithText('h3', 'ptmod-codebuddy-section-title', title));
    if (extra) heading.appendChild(extra);
    return heading;
  }

  function renderThinkingSection(view) {
    var section = createElement('section', 'ptmod-codebuddy-detail-section ptmod-codebuddy-thinking');
    var count = elementWithText('span', 'ptmod-codebuddy-section-count', String(view.thinking.length));
    section.appendChild(renderSectionHeading(textFor('thinking'), count));
    if (!view.thinking.length) {
      section.appendChild(elementWithText('div', 'ptmod-codebuddy-empty-inline', textFor('noThinking')));
      return section;
    }
    view.thinking.forEach(function (entry) {
      var detail = document.createElement('details');
      detail.className = 'ptmod-codebuddy-detail-section';
      detail.open = true;
      var summary = elementWithText('summary', 'ptmod-codebuddy-section-count', textFor('step', { index: entry.index }));
      var pre = elementWithText('pre', 'ptmod-codebuddy-pre', entry.text);
      appendChildren(detail, summary, pre);
      section.appendChild(detail);
    });
    return section;
  }

  function renderToolsSection(view) {
    var section = createElement('section', 'ptmod-codebuddy-detail-section ptmod-codebuddy-tools');
    var count = elementWithText('span', 'ptmod-codebuddy-section-count', String(view.tools.length));
    section.appendChild(renderSectionHeading(textFor('tools'), count));
    if (!view.tools.length) {
      section.appendChild(elementWithText('div', 'ptmod-codebuddy-empty-inline', textFor('noTools')));
      return section;
    }
    var list = createElement('div', 'ptmod-codebuddy-tool-list');
    view.tools.forEach(function (tool) {
      var row = createElement('div', 'ptmod-codebuddy-tool');
      var main = createElement('div', 'ptmod-codebuddy-tool-main');
      main.appendChild(elementWithText('div', 'ptmod-codebuddy-tool-name', tool.name));
      if (tool.args) main.appendChild(elementWithText('div', 'ptmod-codebuddy-tool-detail', tool.args.slice(0, 1200)));
      if (tool.output) main.appendChild(elementWithText('div', 'ptmod-codebuddy-tool-detail', tool.output.slice(0, 2400)));
      row.appendChild(main);
      if (tool.status) row.appendChild(makeStatusBadge(tool.status));
      list.appendChild(row);
    });
    section.appendChild(list);
    return section;
  }

  function renderOutputSection(view) {
    var section = createElement('section', 'ptmod-codebuddy-detail-section ptmod-codebuddy-output');
    section.appendChild(renderSectionHeading(textFor('output')));
    if (!view.output) {
      section.appendChild(elementWithText('div', 'ptmod-codebuddy-empty-inline', textFor('noOutput')));
    } else {
      var pre = elementWithText('pre', 'ptmod-codebuddy-pre', view.output);
      pre.dataset.kind = 'output';
      section.appendChild(pre);
    }
    return section;
  }

  function renderTouchedSection(session, view) {
    var section = createElement('section', 'ptmod-codebuddy-detail-section ptmod-codebuddy-touched-files');
    var added = view.touchedFiles.reduce(function (sum, entry) { return sum + entry.added; }, 0);
    var removed = view.touchedFiles.reduce(function (sum, entry) { return sum + entry.removed; }, 0);
    if (!added && !removed) {
      added = session.totalAdded || 0;
      removed = session.totalRemoved || 0;
    }
    var heading = renderSectionHeading(
      textFor('touchedFiles') + ' ' + textFor('filesCount', { count: view.touchedFiles.length }),
      renderDiff(added, removed)
    );
    section.appendChild(heading);
    if (!view.touchedFiles.length) {
      section.appendChild(elementWithText('div', 'ptmod-codebuddy-empty-inline', textFor('noTouchedFiles')));
      return section;
    }
    var list = createElement('div', 'ptmod-codebuddy-touched-list');
    view.touchedFiles.forEach(function (entry) {
      var row = createElement('div', 'ptmod-codebuddy-touched-row');
      var main = createElement('div', 'ptmod-codebuddy-touched-main');
      var path = elementWithText('span', 'ptmod-codebuddy-file-path', entry.path);
      path.title = entry.path;
      main.appendChild(path);
      row.appendChild(main);
      row.appendChild(renderDiff(entry.added, entry.removed));
      list.appendChild(row);
    });
    section.appendChild(list);
    return section;
  }

  function renderComposer(session) {
    var composer = createElement('div', 'ptmod-codebuddy-composer');
    var workerActive = isActive(session);
    composer.appendChild(renderSectionHeading(textFor('followup')));
    var textarea = createElement('textarea', 'ptmod-codebuddy-textarea');
    textarea.id = 'ptmod-codebuddy-followup';
    textarea.placeholder = textFor('followupPlaceholder');
    textarea.value = state.followup;
    textarea.disabled = workerActive;
    var footer = createElement('div', 'ptmod-codebuddy-composer-footer');
    var hint = elementWithText(
      'span',
      'ptmod-codebuddy-composer-hint',
      workerActive ? textFor('workerBusyHint') : textFor('ctrlEnterHint')
    );
    var send = makeButton(
      state.action === 'followup' ? textFor('sending') : textFor('send'),
      'ptmod-codebuddy-button',
      'primary'
    );
    send.disabled = workerActive || Boolean(state.action) || !state.followup.trim();
    textarea.addEventListener('input', function () {
      state.followup = textarea.value;
      send.disabled = workerActive || Boolean(state.action) || !state.followup.trim();
    });
    textarea.addEventListener('keydown', function (event) {
      if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        sendFollowup();
      }
    });
    send.addEventListener('click', sendFollowup);
    appendChildren(footer, hint, send);
    appendChildren(composer, textarea, footer);
    return composer;
  }

  function renderDetail() {
    var detail = createElement('div', 'ptmod-codebuddy-detail');
    var session = selectedSession();
    if (!session) {
      var empty = createElement('div', 'ptmod-codebuddy-detail-empty');
      var emptyInner = createElement('div', '');
      appendChildren(
        emptyInner,
        elementWithText('div', 'ptmod-codebuddy-empty-title', textFor('noSelection')),
        elementWithText('div', 'ptmod-codebuddy-empty-copy', textFor('noSelectionCopy'))
      );
      empty.appendChild(emptyInner);
      detail.appendChild(empty);
      return detail;
    }

    var view = collectSessionView(session);
    var header = createElement('div', 'ptmod-codebuddy-detail-header');
    var headingWrap = createElement('div', '');
    var titleRow = createElement('div', 'ptmod-codebuddy-detail-title-row');
    appendChildren(
      titleRow,
      elementWithText('h2', 'ptmod-codebuddy-detail-title', session.title),
      makeStatusBadge(session.status)
    );
    var meta = createElement('div', 'ptmod-codebuddy-detail-meta');
    appendChildren(
      meta,
      elementWithText('span', '', textFor('session') + ': ' + (session.id || '—')),
      elementWithText('span', '', textFor('model') + ': ' + (session.model || textFor('unknownModel'))),
      session.effort ? elementWithText('span', '', textFor('effort') + ': ' + session.effort) : null,
      session.updatedAt ? elementWithText('span', '', textFor('updated', { time: relativeTime(session.updatedAt) })) : null
    );
    appendChildren(headingWrap, titleRow, meta);

    var actions = createElement('div', 'ptmod-codebuddy-detail-actions');
    var copyButton = makeButton(
      textFor('copyResume'),
      'ptmod-codebuddy-button'
    );
    copyButton.setAttribute('aria-label', textFor('copyAria'));
    copyButton.disabled = !session.resumeCommand;
    copyButton.title = session.resumeCommand || textFor('resumeUnavailable');
    copyButton.addEventListener('click', copyResumeCommand);

    var stopButton = makeButton(
      state.action === 'stop' ? textFor('stopping') : textFor('stop'),
      'ptmod-codebuddy-button',
      'danger'
    );
    stopButton.setAttribute('aria-label', textFor('stopAria'));
    stopButton.disabled = Boolean(state.action) || !isActive(session);
    stopButton.addEventListener('click', stopSelectedWorker);
    appendChildren(actions, copyButton, stopButton);
    appendChildren(header, headingWrap, actions);

    var scroll = createElement('div', 'ptmod-codebuddy-detail-scroll');
    if (state.detailLoading) {
      scroll.appendChild(elementWithText('div', 'ptmod-codebuddy-empty-inline', textFor('sessionDetailLoading')));
    }
    appendChildren(
      scroll,
      renderThinkingSection(view),
      renderToolsSection(view),
      renderOutputSection(view),
      renderTouchedSection(session, view),
      renderComposer(session)
    );

    appendChildren(detail, header, scroll);
    return detail;
  }

  function renderWorkersCard() {
    var card = createElement('section', 'ptmod-codebuddy-card');
    var header = createElement('div', 'ptmod-codebuddy-card-header');
    var heading = createElement('div', 'ptmod-codebuddy-card-heading');
    var activeCount = state.sessions.filter(isActive).length;
    appendChildren(
      heading,
      elementWithText('h2', 'ptmod-codebuddy-card-title', textFor('workers')),
      elementWithText(
        'div',
        'ptmod-codebuddy-card-description',
        textFor('workersSummary', { active: activeCount, total: state.sessions.length })
      )
    );
    var clearButton = makeButton(
      state.action === 'clear' ? textFor('actionsBusy') : textFor('clearFinished'),
      'ptmod-codebuddy-button'
    );
    clearButton.setAttribute('aria-label', textFor('clearAria'));
    clearButton.disabled = Boolean(state.action) || !state.sessions.some(isFinished);
    clearButton.addEventListener('click', clearFinishedWorkers);
    var actions = createElement('div', 'ptmod-codebuddy-card-actions');
    actions.appendChild(clearButton);
    appendChildren(header, heading, actions);

    var workspace = createElement('div', 'ptmod-codebuddy-workspace');
    var sidebar = createElement('div', 'ptmod-codebuddy-session-sidebar');
    var list = createElement('div', 'ptmod-codebuddy-session-list');
    if (!state.sessions.length) {
      var empty = createElement('div', 'ptmod-codebuddy-empty-state');
      appendChildren(
        empty,
        elementWithText('div', 'ptmod-codebuddy-empty-title', textFor('workersEmpty')),
        elementWithText('div', 'ptmod-codebuddy-empty-copy', textFor('workersEmptyCopy'))
      );
      list.appendChild(empty);
    }

    state.sessions.forEach(function (session) {
      var button = createElement('button', 'ptmod-codebuddy-session-button');
      button.type = 'button';
      button.setAttribute('aria-label', textFor('selectAria') + ': ' + session.title);
      button.setAttribute('aria-current', state.selectedId === session.id ? 'true' : 'false');
      button.addEventListener('click', function () {
        selectSession(session.id);
      });
      var topLine = createElement('span', 'ptmod-codebuddy-session-topline');
      topLine.appendChild(elementWithText('span', 'ptmod-codebuddy-session-title', session.title));
      topLine.appendChild(makeStatusBadge(session.status));
      var subline = createElement('span', 'ptmod-codebuddy-session-subline');
      var model = session.model || textFor('unknownModel');
      subline.appendChild(elementWithText('span', 'ptmod-codebuddy-session-meta', model));
      if (session.updatedAt) {
        subline.appendChild(elementWithText('span', 'ptmod-codebuddy-session-meta', relativeTime(session.updatedAt)));
      }
      if (session.totalAdded || session.totalRemoved) {
        subline.appendChild(renderDiff(session.totalAdded, session.totalRemoved));
      }
      appendChildren(button, topLine, subline);
      list.appendChild(button);
    });
    sidebar.appendChild(list);
    appendChildren(workspace, sidebar, renderDetail());
    appendChildren(card, header, workspace);
    return card;
  }

  function fieldLabel(text, inputId) {
    var label = elementWithText('label', 'ptmod-codebuddy-label', text);
    label.htmlFor = inputId;
    return label;
  }

  function renderSettingsCard() {
    var card = createElement('section', 'ptmod-codebuddy-card');
    var header = createElement('div', 'ptmod-codebuddy-card-header');
    var heading = createElement('div', 'ptmod-codebuddy-card-heading');
    appendChildren(
      heading,
      elementWithText('h2', 'ptmod-codebuddy-card-title', textFor('settings')),
      elementWithText('div', 'ptmod-codebuddy-card-description', textFor('settingsDescription'))
    );
    header.appendChild(heading);

    var body = createElement('div', 'ptmod-codebuddy-card-body');

    function formatCompactTokens(n) {
      var num = Number(n) || 0;
      if (num >= 1000000) return (num / 1000000).toFixed(1) + 'M';
      if (num >= 1000) return (num / 1000).toFixed(1) + 'k';
      return String(Math.round(num));
    }

    function makeStatBox(labelText, valueText) {
      var box = createElement('div', 'ptmod-codebuddy-usage-stat');
      appendChildren(
        box,
        elementWithText('span', 'ptmod-codebuddy-kv-key', labelText),
        elementWithText('span', 'ptmod-codebuddy-usage-stat-val', valueText)
      );
      return box;
    }

    function renderCliSection(labelText, cliObj, catalogObj, readyKey, missingKey) {
      var section = createElement('div', 'ptmod-codebuddy-cli-card');
      var statusRow = createElement('div', 'ptmod-codebuddy-inline-meta');
      var dot = createElement('span', 'ptmod-codebuddy-status-dot');
      dot.dataset.tone = cliObj && cliObj.installed ? 'active' : 'warning';
      statusRow.appendChild(dot);
      statusRow.appendChild(elementWithText(
        'span',
        'ptmod-codebuddy-field-hint',
        state.statusRaw
          ? (cliObj && cliObj.installed ? textFor(readyKey) : textFor(missingKey))
          : (labelText + ' · ' + textFor('cliChecking'))
      ));
      section.appendChild(statusRow);

      if (cliObj && cliObj.path) {
        var pathBlock = createElement('div', 'ptmod-codebuddy-kv');
        appendChildren(
          pathBlock,
          elementWithText('span', 'ptmod-codebuddy-kv-key', textFor('cliPath')),
          elementWithText('span', 'ptmod-codebuddy-kv-value', cliObj.path)
        );
        section.appendChild(pathBlock);
      }
      if (cliObj && cliObj.version) {
        var cleanVer = cleanCliVersion(cliObj.version) || cliObj.version;
        var versionBlock = createElement('div', 'ptmod-codebuddy-kv');
        appendChildren(
          versionBlock,
          elementWithText('span', 'ptmod-codebuddy-kv-key', textFor('cliVersion')),
          elementWithText('span', 'ptmod-codebuddy-kv-value', cleanVer)
        );
        section.appendChild(versionBlock);
      }
      if (cliObj && cliObj.error) {
        section.appendChild(elementWithText('div', 'ptmod-codebuddy-field-hint', cliObj.error));
      }
      var cat = catalogObj || { models: [], source: '' };
      var catalogBlock = createElement('div', 'ptmod-codebuddy-kv');
      appendChildren(
        catalogBlock,
        elementWithText('span', 'ptmod-codebuddy-kv-key', textFor('catalogSource')),
        elementWithText(
          'span',
          'ptmod-codebuddy-kv-value',
          (cat.source || '—') + ' · ' + textFor('catalogCount', { count: cat.models.length })
        )
      );
      section.appendChild(catalogBlock);
      var catalogButton = makeButton(
        state.action === 'catalog' ? textFor('detecting') : textFor('detectRefresh'),
        'ptmod-codebuddy-button'
      );
      catalogButton.setAttribute('aria-label', textFor('catalogAria'));
      catalogButton.disabled = Boolean(state.action);
      catalogButton.addEventListener('click', refreshCatalog);
      section.appendChild(catalogButton);
      return section;
    }

    function renderHarnessTabs() {
      var bar = createElement('div', 'ptmod-codebuddy-tabs');
      bar.setAttribute('role', 'tablist');
      var defs = [
        { id: 'codebuddy', label: 'CodeBuddy', ready: Boolean(state.cli && state.cli.installed), hasDot: true },
        { id: 'opencode', label: 'OpenCode', ready: Boolean(state.opencodeCli && state.opencodeCli.installed), hasDot: true },
        { id: 'dsh', label: 'DSH', ready: Boolean(state.dshCli && state.dshCli.installed), hasDot: true },
        { id: 'settings', label: textFor('settingsTab'), hasDot: false }
      ];
      defs.forEach(function (item) {
        var btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'ptmod-codebuddy-tab';
        btn.setAttribute('role', 'tab');
        btn.setAttribute('aria-selected', String(state.activeHarness === item.id));
        if (item.hasDot) {
          var dot = createElement('span', 'ptmod-codebuddy-status-dot');
          dot.dataset.tone = item.ready ? 'active' : 'warning';
          btn.appendChild(dot);
        }
        btn.appendChild(document.createTextNode(item.label));
        btn.addEventListener('click', function () {
          if (state.activeHarness === item.id) return;
          state.activeHarness = item.id;
          try { window.localStorage.setItem('ptmod-codebuddy-harness-tab', item.id); } catch (_) {}
          render();
        });
        bar.appendChild(btn);
      });
      return bar;
    }

    function renderOpencodeUsageCard() {
      var c = createElement('section', 'ptmod-codebuddy-card');
      var h = createElement('div', 'ptmod-codebuddy-card-header');
      var hd = createElement('div', 'ptmod-codebuddy-card-heading');
      appendChildren(
        hd,
        elementWithText('h2', 'ptmod-codebuddy-card-title', textFor('opencodeUsageTitle')),
        elementWithText('div', 'ptmod-codebuddy-card-description', textFor('opencodeUsageDesc'))
      );
      h.appendChild(hd);
      var b = createElement('div', 'ptmod-codebuddy-card-body');
      var u = state.opencodeUsage || {};
      if (!u.available) {
        b.appendChild(elementWithText('div', 'ptmod-codebuddy-field-hint', textFor('opencodeNoData')));
      } else {
        var grid = createElement('div', 'ptmod-codebuddy-usage-grid');
        appendChildren(
          grid,
          makeStatBox(textFor('todayTokens'), formatCompactTokens(u.todayTokens) + ' (' + (u.todayCalls || 0) + ')'),
          makeStatBox(textFor('monthTokens'), formatCompactTokens(u.monthTokens) + ' (' + (u.monthCalls || 0) + ')'),
          makeStatBox(textFor('monthSessions'), String(u.sessions || 0)),
          makeStatBox(textFor('estimatedCost'), '$' + Number(u.monthCost || 0).toFixed(2))
        );
        b.appendChild(grid);
      }
      b.appendChild(renderCliSection(textFor('opencodeLabel'), state.opencodeCli, state.opencodeCatalog, 'opencodeReady', 'opencodeMissing'));
      appendChildren(c, h, b);
      return c;
    }

    function renderDshUsageCard() {
      var c = createElement('section', 'ptmod-codebuddy-card');
      var h = createElement('div', 'ptmod-codebuddy-card-header');
      var hd = createElement('div', 'ptmod-codebuddy-card-heading');
      appendChildren(
        hd,
        elementWithText('h2', 'ptmod-codebuddy-card-title', textFor('dshUsageTitle')),
        elementWithText('div', 'ptmod-codebuddy-card-description', textFor('dshUsageDesc'))
      );
      h.appendChild(hd);
      var b = createElement('div', 'ptmod-codebuddy-card-body');
      var u = state.dshUsage || {};
      var grid = createElement('div', 'ptmod-codebuddy-usage-grid');
      appendChildren(
        grid,
        makeStatBox(textFor('todayCalls'), String(u.todayCalls || 0)),
        makeStatBox(textFor('totalCalls'), String(u.totalCalls || 0)),
        makeStatBox(textFor('totalTokens'), formatCompactTokens(u.totalTokens || 0)),
        makeStatBox(textFor('lastModel'), u.lastModel || '—')
      );
      b.appendChild(grid);
      b.appendChild(renderCliSection(textFor('dshLabel'), state.dshCli, state.dshCatalog, 'dshReady', 'dshMissing'));
      appendChildren(c, h, b);
      return c;
    }

    var langRow = createElement('div', 'ptmod-codebuddy-pin-row');
    var langKv = createElement('div', 'ptmod-codebuddy-kv');
    appendChildren(
      langKv,
      elementWithText('span', 'ptmod-codebuddy-kv-key', textFor('languageLabel')),
      elementWithText('span', 'ptmod-codebuddy-field-hint', textFor('languageHint'))
    );
    var languageToggle = createElement('div', 'ptmod-codebuddy-language-toggle');
    languageToggle.setAttribute('role', 'group');
    languageToggle.setAttribute('aria-label', textFor('languageAria'));
    ['zh-CN', 'en'].forEach(function (language) {
      var button = makeButton(language, 'ptmod-codebuddy-language-button');
      button.setAttribute('aria-pressed', state.lang === language ? 'true' : 'false');
      button.addEventListener('click', function () {
        toggleLanguage(language);
      });
      languageToggle.appendChild(button);
    });
    appendChildren(langRow, langKv, languageToggle);
    body.appendChild(langRow);

    var pinRow = createElement('div', 'ptmod-codebuddy-pin-row');
    var pinKv = createElement('div', 'ptmod-codebuddy-kv');
    appendChildren(
      pinKv,
      elementWithText('span', 'ptmod-codebuddy-kv-key', textFor('pinTopBarLabel')),
      elementWithText('span', 'ptmod-codebuddy-field-hint', textFor('pinTopBarHint'))
    );
    var pinSwitch = createElement('label', 'ptmod-codebuddy-switch');
    var pinInput = document.createElement('input');
    pinInput.id = 'ptmod-codebuddy-pin-topbar';
    pinInput.type = 'checkbox';
    pinInput.checked = state.settings.pinTopBar !== false;
    pinInput.disabled = Boolean(state.action);
    pinInput.addEventListener('change', togglePinTopBar);
    var pinSlider = createElement('span', 'ptmod-codebuddy-slider');
    appendChildren(pinSwitch, pinInput, pinSlider);
    appendChildren(pinRow, pinKv, pinSwitch);
    body.appendChild(pinRow);

    var cacheTintRow = createElement('div', 'ptmod-codebuddy-pin-row');
    var cacheTintKv = createElement('div', 'ptmod-codebuddy-kv');
    appendChildren(
      cacheTintKv,
      elementWithText('span', 'ptmod-codebuddy-kv-key', textFor('sidebarCacheTintLabel')),
      elementWithText('span', 'ptmod-codebuddy-field-hint', textFor('sidebarCacheTintHint'))
    );
    var cacheTintSwitch = createElement('label', 'ptmod-codebuddy-switch');
    var cacheTintInput = document.createElement('input');
    cacheTintInput.id = 'ptmod-codebuddy-sidebar-cache-tint';
    cacheTintInput.type = 'checkbox';
    cacheTintInput.checked = state.settings.sidebarCacheTint !== false;
    cacheTintInput.disabled = Boolean(state.action);
    cacheTintInput.addEventListener('change', toggleSidebarCacheTint);
    var cacheTintSlider = createElement('span', 'ptmod-codebuddy-slider');
    appendChildren(cacheTintSwitch, cacheTintInput, cacheTintSlider);
    appendChildren(cacheTintRow, cacheTintKv, cacheTintSwitch);
    body.appendChild(cacheTintRow);

    var updateBox = createElement('div', 'ptmod-codebuddy-update-box');
    var versionBlock = createElement('div', 'ptmod-codebuddy-kv');
    appendChildren(
      versionBlock,
      elementWithText('span', 'ptmod-codebuddy-kv-key', textFor('pluginVersion')),
      elementWithText('span', 'ptmod-codebuddy-kv-value', state.version ? 'v' + state.version : '—')
    );
    updateBox.appendChild(versionBlock);

    var updateButton = makeButton(
      state.updateChecking ? textFor('checkingUpdates') : textFor('checkUpdates'),
      'ptmod-codebuddy-button'
    );
    updateButton.id = 'ptmod-codebuddy-check-updates';
    updateButton.disabled = Boolean(state.updateChecking || state.action);
    updateButton.addEventListener('click', checkUpdates);
    updateBox.appendChild(updateButton);

    if (state.updateError) {
      updateBox.appendChild(elementWithText('div', 'ptmod-codebuddy-field-hint', state.updateError));
    } else if (state.updateStatus) {
      var upText = state.updateStatus.hasUpdate
        ? textFor('updateAvailable', { version: state.updateStatus.latestVersion || '' })
        : textFor('upToDate', { version: state.updateStatus.latestVersion || state.version || '' });
      updateBox.appendChild(elementWithText('div', 'ptmod-codebuddy-field-hint', upText));
      if (state.updateStatus.hasUpdate && state.updateStatus.releaseUrl) {
        var releaseLink = document.createElement('a');
        releaseLink.className = 'ptmod-codebuddy-link';
        releaseLink.href = state.updateStatus.releaseUrl;
        releaseLink.target = '_blank';
        releaseLink.rel = 'noopener noreferrer';
        releaseLink.textContent = textFor('openRelease');
        updateBox.appendChild(releaseLink);
      }
    }
    body.appendChild(updateBox);
    appendChildren(card, header, body);
    return {
      tabs: renderHarnessTabs(),
      codebuddyCli: renderCliSection(textFor('cliLabel'), state.cli, state.catalog, 'cliReady', 'cliMissing'),
      opencodeCard: renderOpencodeUsageCard(),
      dshCard: renderDshUsageCard(),
      settingsCard: card
    };
  }

  function captureFocus() {
    var active = document.activeElement;
    if (!active || active === document.body || !root.contains(active) || !active.id) return null;
    var snapshot = { id: active.id };
    try {
      if (typeof active.selectionStart === 'number') {
        snapshot.start = active.selectionStart;
        snapshot.end = active.selectionEnd;
      }
    } catch (_) {}
    return snapshot;
  }

  function restoreFocus(snapshot) {
    if (!snapshot) return;
    var active = document.getElementById(snapshot.id);
    if (!active) return;
    try {
      active.focus({ preventScroll: true });
      if (typeof snapshot.start === 'number' && typeof active.setSelectionRange === 'function') {
        active.setSelectionRange(snapshot.start, snapshot.end);
      }
    } catch (_) {}
  }

  function render() {
    var focus = captureFocus();
    var scrollY = window.scrollY || document.documentElement.scrollTop || 0;
    state.lastRenderKey = computeRenderKey();
    root.replaceChildren();
    root.dataset.language = state.lang;
    root.appendChild(renderHeader());
    var main = createElement('main', 'ptmod-codebuddy-main');
    if (state.loading) main.classList.add('ptmod-codebuddy-loading');
    var alerts = renderAlerts();
    if (alerts) main.appendChild(alerts);
    var bundle = renderSettingsCard();
    main.appendChild(bundle.tabs);
    if (state.activeHarness === 'opencode') {
      main.appendChild(bundle.opencodeCard);
    } else if (state.activeHarness === 'dsh') {
      main.appendChild(bundle.dshCard);
    } else if (state.activeHarness === 'settings') {
      main.appendChild(bundle.settingsCard);
    } else {
      var creditsCard = renderCreditsCard();
      var creditsBody = creditsCard.querySelector('.ptmod-codebuddy-card-body');
      if (creditsBody) creditsBody.appendChild(bundle.codebuddyCli);
      main.appendChild(creditsCard);
      main.appendChild(renderQuotaSettingsCard());
    }
    root.appendChild(main);
    restoreFocus(focus);
    if (scrollY) window.scrollTo(0, scrollY);
  }

  setDocumentLanguage();
  render();
  refreshData().catch(function (error) {
    state.loading = false;
    state.error = error && error.message ? error.message : textFor('loadingFailed');
    render();
  });

  window.setInterval(function () {
    if (document.hidden) return;
    refreshData({ silent: true }).catch(function () {});
  }, 5000);

  document.addEventListener('visibilitychange', function () {
    if (!document.hidden) refreshData({ silent: true }).catch(function () {});
  });
})();
`;

function escapeAttribute(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('"', '&quot;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll("'", '&#39;');
}

function normalizeLanguage(language) {
  return String(language || '').toLowerCase().startsWith('en') ? 'en' : 'zh-CN';
}

export function renderAuxPaneHtml({ version, language } = {}) {
  const initialLanguage = normalizeLanguage(language);
  const safeVersion = escapeAttribute(version || '');
  return `<!doctype html>
<html lang="${initialLanguage}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>Buddy Bridge</title>
  <style>${SHELL_CSS}</style>
</head>
<body>
  <div id="ptmod-codebuddy-root" class="ptmod-codebuddy-shell" data-version="${safeVersion}" data-language="${initialLanguage}"></div>
  <script src="/preload.js"></script>
  <script>${FRONTEND_SCRIPT}</script>
</body>
</html>`;
}

function digestToken(token) {
  return createHash('sha256').update(String(token), 'utf8').digest();
}

function resolveExpectedToken({ token, env }) {
  if (token !== undefined && token !== null) return String(token);
  return [
    env?.ANTIGRAVITY_SIDECAR_UI_TOKEN,
    env?.SIDECAR_UI_TOKEN,
    env?.AGY_SIDECAR_UI_TOKEN,
    env?.SIDECAR_TOKEN
  ].find(value => typeof value === 'string' && value) || '';
}

function resolvePort({ port, env }) {
  if (port !== undefined && port !== null && port !== '') {
    const parsed = Number(port);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
      throw new RangeError('Sidecar port must be an integer from 0 to 65535');
    }
    return parsed;
  }
  const raw = [
    env?.ANTIGRAVITY_SIDECAR_WEB_PORT,
    env?.SIDECAR_WEB_PORT,
    env?.AGY_SIDECAR_WEB_PORT,
    env?.PORT
  ].find(value => typeof value === 'string' && value.trim());
  if (!raw) return 0;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new RangeError('Sidecar port from the environment is invalid');
  }
  return parsed;
}

function getRequestTokens(req, url) {
  const tokens = [];
  const header = req.headers['x-sidecar-token'];
  if (Array.isArray(header)) {
    for (const value of header) {
      if (typeof value === 'string') tokens.push(value);
    }
  } else if (typeof header === 'string') {
    tokens.push(header);
  }
  for (const value of url.searchParams.getAll('token')) tokens.push(value);
  return tokens;
}

function isAuthorized(req, url, expectedDigest) {
  if (!expectedDigest) return false;
  const candidates = getRequestTokens(req, url);
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate && timingSafeEqual(digestToken(candidate), expectedDigest)) {
      return true;
    }
  }
  return false;
}

function setCommonHeaders(res) {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
}

function sendJson(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload, (_key, value) => (
    typeof value === 'bigint' ? value.toString() : value
  ));
  setCommonHeaders(res);
  for (const [key, value] of Object.entries(extraHeaders)) res.setHeader(key, value);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(body);
}

function sendText(res, statusCode, body, contentType = 'text/plain; charset=utf-8') {
  setCommonHeaders(res);
  res.statusCode = statusCode;
  res.setHeader('Content-Type', contentType);
  res.end(String(body || ''));
}

function sendMethodNotAllowed(res, allowed) {
  setCommonHeaders(res);
  res.setHeader('Allow', allowed);
  sendJson(res, 405, { error: 'Method not allowed' }, { Allow: allowed });
}

async function readJsonBody(req) {
  const contentLength = Number(req.headers['content-length']);
  if (Number.isFinite(contentLength) && contentLength > MAX_JSON_BODY_BYTES) {
    throw Object.assign(new Error('Request body is too large'), { statusCode: 413 });
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_JSON_BODY_BYTES) {
      throw Object.assign(new Error('Request body is too large'), { statusCode: 413 });
    }
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw.trim()) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    throw Object.assign(new Error('Request body must be valid JSON'), { statusCode: 400 });
  }
}

function findServiceFunction(service, names) {
  if (!service || (typeof service !== 'object' && typeof service !== 'function')) return null;
  for (const name of names) {
    if (typeof service[name] === 'function') return service[name].bind(service);
    for (const containerName of ['sessions', 'workers', 'settings']) {
      const container = service[containerName];
      if (!container || typeof container !== 'object') continue;
      if (typeof container[name] === 'function') return container[name].bind(container);
    }
  }
  return null;
}

async function callService(service, names, ...args) {
  const fn = findServiceFunction(service, names);
  if (!fn) {
    throw Object.assign(new Error('Sidecar service endpoint is unavailable'), { statusCode: 503 });
  }
  return await fn(...args);
}

async function serviceStatus(service) {
  const payload = await callService(service, ['getStatus', 'status', 'readStatus']);
  if (
    payload &&
    typeof payload === 'object' &&
    !Array.isArray(payload) &&
    payload.settings === undefined &&
    payload.config === undefined
  ) {
    const getSettings = findServiceFunction(service, ['getSettings', 'readSettings']);
    if (getSettings) {
      try {
        const settings = await getSettings();
        if (settings !== undefined) return { ...payload, settings };
      } catch {}
    }
  }
  return payload;
}

function servicePostResult(result) {
  return result === undefined ? { ok: true } : result;
}

async function serviceUpdateSettings(service, body) {
  const direct = findServiceFunction(service, ['updateSettings', 'setSettings', 'saveSettings', 'applySettings']);
  if (direct) return await direct(body);
  const store = service?.settings;
  if (store && typeof store === 'object') {
    for (const name of ['update', 'patch', 'set', 'save']) {
      if (typeof store[name] === 'function') return await store[name].call(store, body);
    }
  }
  throw Object.assign(new Error('Sidecar settings endpoint is unavailable'), { statusCode: 503 });
}

async function serviceRefreshCatalog(service) {
  const direct = findServiceFunction(service, ['refreshCatalog', 'refreshModels', 'refreshModelCatalog']);
  if (direct) return await direct();
  const getCatalog = findServiceFunction(service, ['getCatalog', 'listModels', 'listCodebuddyModels']);
  if (getCatalog) return await getCatalog({ force: true });
  throw Object.assign(new Error('Sidecar catalog endpoint is unavailable'), { statusCode: 503 });
}

async function serviceGetSession(service, id) {
  const fn = findServiceFunction(service, ['getSession', 'readSession', 'session', 'getSessionDetail']);
  return fn ? await fn(id) : null;
}

async function serviceFollowUp(service, id, prompt, body) {
  const direct = findServiceFunction(
    service,
    ['followUp', 'followup', 'followUpSession', 'followupSession', 'sendFollowUp', 'resumeSession']
  );
  if (direct) return await direct(id, prompt, body);

  const startWorker = findServiceFunction(service, ['startWorker', 'startBackgroundWorker']);
  if (startWorker) {
    let parent = null;
    try {
      parent = await serviceGetSession(service, id);
    } catch {}
    const options = {
      ...body,
      prompt,
      sessionId: id,
      requireSession: true
    };
    if (parent && typeof parent === 'object') {
      if (options.cwd === undefined && parent.cwd) options.cwd = parent.cwd;
      if (options.model === undefined) options.model = parent.resolvedModel || parent.model || '';
      if (options.effort === undefined) options.effort = parent.effort || '';
      if (options.permission === undefined) options.permission = parent.permission || 'read-only';
      if (options.conversationId === undefined && parent.conversationId) options.conversationId = parent.conversationId;
      if (options.codebuddySessionId === undefined && parent.codebuddySessionId) {
        options.codebuddySessionId = parent.codebuddySessionId;
      }
    }
    delete options.id;
    return await startWorker(options);
  }

  const ask = findServiceFunction(service, ['ask', 'run']);
  if (ask) return await ask({ ...body, prompt, sessionId: id, requireSession: true });

  throw Object.assign(new Error('Sidecar follow-up endpoint is unavailable'), { statusCode: 503 });
}

async function serviceClearFinished(service, body) {
  const clearFinished = findServiceFunction(
    service,
    ['clearFinished', 'clearFinishedSessions', 'clearSessions', 'clear']
  );
  if (!clearFinished) {
    throw Object.assign(new Error('Sidecar clear endpoint is unavailable'), { statusCode: 503 });
  }
  return await clearFinished(body);
}

function resolveHomeFromEnv(env) {
  const candidates = [
    env?.HOME,
    env?.USERPROFILE,
    env?.HOMEDRIVE && env?.HOMEPATH ? `${env.HOMEDRIVE}${env.HOMEPATH}` : ''
  ];
  return candidates.find(value => typeof value === 'string' && value.trim()) || homedir();
}

function resolvePreloadPath(env) {
  const override = [
    env?.AGY_SIDECAR_PRELOAD_JS,
    env?.ANTIGRAVITY_SIDECAR_PRELOAD_JS,
    env?.SIDECAR_PRELOAD_PATH
  ].find(value => typeof value === 'string' && value.trim());
  if (override) return override;
  return join(resolveHomeFromEnv(env), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'preload.js');
}

async function servePreload(res, env) {
  try {
    const source = await readFile(resolvePreloadPath(env));
    setCommonHeaders(res);
    res.statusCode = 200;
    res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
    res.end(source);
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR' || error?.code === 'EISDIR') {
      sendText(res, 404, 'Not found');
      return;
    }
    sendText(res, 500, 'Unable to read preload script');
  }
}

function apiErrorStatus(error) {
  const statusCode = Number(error?.statusCode);
  if (Number.isInteger(statusCode) && statusCode >= 400 && statusCode <= 599) return statusCode;
  const knownCodes = {
    'prompt-required': 400,
    'invalid-permission': 400,
    'invalid-reasoning-effort': 400,
    'permission-ceiling-exceeded': 403,
    'session-not-found': 404,
    'plugin-disabled': 409,
    'codebuddy-unavailable': 503
  };
  return knownCodes[error?.code] || 500;
}

function apiErrorMessage(error, statusCode) {
  const message = typeof error?.message === 'string' ? error.message : 'Request failed';
  if (statusCode >= 500 && !error?.code) return 'Sidecar request failed';
  return message.slice(0, 500);
}

function decodeSessionId(encodedId) {
  let id = '';
  try {
    id = decodeURIComponent(encodedId);
  } catch {
    throw Object.assign(new Error('Invalid session identifier'), { statusCode: 400 });
  }
  if (!id || id.length > 512) {
    throw Object.assign(new Error('Invalid session identifier'), { statusCode: 400 });
  }
  return id;
}

const GITHUB_RELEASES_API = 'https://api.github.com/repos/alexzhong233/agy-powertools-mods-buddy-bridge/releases/latest';
const GITHUB_RELEASES_PAGE = 'https://github.com/alexzhong233/agy-powertools-mods-buddy-bridge/releases';

function parseSemverParts(version) {
  const clean = String(version ?? '').trim().replace(/^v/i, '').split('-')[0];
  if (!/^\d+(?:\.\d+)*$/.test(clean)) return [0, 0, 0];
  const parts = clean.split('.').map(n => Number(n) || 0);
  return [parts[0] || 0, parts[1] || 0, parts[2] || 0];
}

export function compareSemver(a, b) {
  const pa = parseSemverParts(a);
  const pb = parseSemverParts(b);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] > pb[i]) return 1;
    if (pa[i] < pb[i]) return -1;
  }
  return 0;
}

function sanitizeReleaseUrl(rawUrl) {
  const candidate = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  return candidate.startsWith('https://github.com/alexzhong233/agy-powertools-mods-buddy-bridge/')
    ? candidate
    : GITHUB_RELEASES_PAGE;
}

export async function checkPluginUpdate({ currentVersion = '0.0.0', fetchFn = fetch } = {}) {
  const cleanCurrent = String(currentVersion || '0.0.0').trim().replace(/^v/i, '');
  try {
    const response = await fetchFn(GITHUB_RELEASES_API, {
      method: 'GET',
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': `agy-powertools-mods-buddy-bridge/${cleanCurrent}`
      },
      signal: AbortSignal.timeout(8000)
    });
    if (!response.ok) {
      return {
        ok: false,
        currentVersion: cleanCurrent,
        releaseUrl: GITHUB_RELEASES_PAGE,
        error: `GitHub API returned HTTP ${response.status}`
      };
    }
    const data = await response.json();
    const rawTag = typeof data?.tag_name === 'string' ? data.tag_name : '';
    const latestVersion = rawTag.trim().replace(/^v/i, '');
    if (!latestVersion) {
      return {
        ok: false,
        currentVersion: cleanCurrent,
        releaseUrl: GITHUB_RELEASES_PAGE,
        error: 'Release tag missing from GitHub response'
      };
    }
    return {
      ok: true,
      currentVersion: cleanCurrent,
      latestVersion,
      hasUpdate: compareSemver(latestVersion, cleanCurrent) > 0,
      releaseUrl: sanitizeReleaseUrl(data?.html_url),
      publishedAt: typeof data?.published_at === 'string' ? data.published_at : ''
    };
  } catch (error) {
    return {
      ok: false,
      currentVersion: cleanCurrent,
      releaseUrl: GITHUB_RELEASES_PAGE,
      error: error?.message || 'Failed to check for updates'
    };
  }
}

async function handleApiRequest(req, res, url, service, context = {}) {
  const method = req.method || 'GET';
  const pathname = url.pathname;

  if (pathname === '/api/update/check') {
    if (method !== 'GET') return sendMethodNotAllowed(res, 'GET');
    const fn = typeof context.checkUpdate === 'function' ? context.checkUpdate : checkPluginUpdate;
    const payload = await fn({ currentVersion: context.version || '0.0.0' });
    return sendJson(res, 200, payload ?? {});
  }

  if (pathname === '/api/status') {
    if (method !== 'GET') return sendMethodNotAllowed(res, 'GET');
    const payload = await serviceStatus(service);
    return sendJson(res, 200, payload ?? {});
  }

  if (pathname === '/api/credits') {
    if (method !== 'GET') return sendMethodNotAllowed(res, 'GET');
    const payload = await callService(service, ['getCredits', 'credits', 'readCredits', 'getQuota']);
    return sendJson(res, 200, payload ?? {});
  }

  if (pathname === '/api/sessions') {
    if (method !== 'GET') return sendMethodNotAllowed(res, 'GET');
    const payload = await callService(service, ['listSessions', 'getSessions', 'sessions']);
    return sendJson(res, 200, payload ?? []);
  }

  if (pathname === '/api/sessions/clear') {
    if (method !== 'POST') return sendMethodNotAllowed(res, 'POST');
    const body = await readJsonBody(req);
    const payload = await serviceClearFinished(service, body);
    return sendJson(res, 200, servicePostResult(payload));
  }

  const followupMatch = /^\/api\/sessions\/([^/]+)\/followup$/.exec(pathname);
  if (followupMatch) {
    if (method !== 'POST') return sendMethodNotAllowed(res, 'POST');
    const id = decodeSessionId(followupMatch[1]);
    const body = await readJsonBody(req);
    const prompt = typeof body.prompt === 'string'
      ? body.prompt
      : typeof body.message === 'string'
        ? body.message
        : typeof body.text === 'string'
          ? body.text
          : '';
    if (!prompt.trim()) {
      return sendJson(res, 400, { error: 'A non-empty prompt is required' });
    }
    const payload = await serviceFollowUp(service, id, prompt, body);
    return sendJson(res, 200, servicePostResult(payload));
  }

  const stopMatch = /^\/api\/sessions\/([^/]+)\/stop$/.exec(pathname);
  if (stopMatch) {
    if (method !== 'POST') return sendMethodNotAllowed(res, 'POST');
    const id = decodeSessionId(stopMatch[1]);
    const payload = await callService(
      service,
      ['stopSession', 'stopWorker', 'cancelSession', 'interruptSession', 'stop'],
      id
    );
    return sendJson(res, 200, servicePostResult(payload));
  }

  const sessionMatch = /^\/api\/sessions\/([^/]+)$/.exec(pathname);
  if (sessionMatch) {
    if (method !== 'GET') return sendMethodNotAllowed(res, 'GET');
    const id = decodeSessionId(sessionMatch[1]);
    const payload = await callService(
      service,
      ['getSession', 'readSession', 'session', 'getSessionDetail'],
      id
    );
    return sendJson(res, 200, payload ?? {});
  }

  if (pathname === '/api/settings') {
    if (method !== 'POST') return sendMethodNotAllowed(res, 'POST');
    const body = await readJsonBody(req);
    const payload = await serviceUpdateSettings(service, body);
    return sendJson(res, 200, servicePostResult(payload));
  }

  if (pathname === '/api/catalog/refresh') {
    if (method !== 'POST') return sendMethodNotAllowed(res, 'POST');
    const payload = await serviceRefreshCatalog(service);
    return sendJson(res, 200, servicePostResult(payload));
  }

  sendJson(res, 404, { error: 'Not found' });
}

async function handleRequest(req, res, context) {
  const { expectedTokenDigest, version, service, env } = context;
  let url;
  try {
    url = new URL(req.url || '/', 'http://127.0.0.1');
  } catch {
    sendText(res, 400, 'Bad request');
    return;
  }

  if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
    if (!isAuthorized(req, url, expectedTokenDigest)) {
      sendJson(res, 401, { error: 'Unauthorized' });
      return;
    }
    try {
      await handleApiRequest(req, res, url, service, context);
    } catch (error) {
      if (res.headersSent) {
        res.end();
        return;
      }
      const statusCode = apiErrorStatus(error);
      sendJson(res, statusCode, { error: apiErrorMessage(error, statusCode) });
    }
    return;
  }

  const method = req.method || 'GET';
  if (url.pathname === '/preload.js') {
    if (method !== 'GET') return sendMethodNotAllowed(res, 'GET');
    await servePreload(res, env);
    return;
  }

  if (url.pathname === '/logo.svg') {
    if (method !== 'GET') return sendMethodNotAllowed(res, 'GET');
    try {
      const svgBuffer = await readFile(new URL('../assets/logo.svg', import.meta.url));
      setCommonHeaders(res);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
      res.end(svgBuffer);
    } catch {
      sendText(res, 404, 'Not found');
    }
    return;
  }

  if (url.pathname === '/') {
    if (method !== 'GET') return sendMethodNotAllowed(res, 'GET');
    const language = normalizeLanguage(url.searchParams.get('lang') || env?.AGY_SIDECAR_LANGUAGE || 'zh-CN');
    setCommonHeaders(res);
    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors *"
    );
    res.end(renderAuxPaneHtml({ version, language }));
    return;
  }

  sendText(res, 404, 'Not found');
}

export async function startSidecarWebUi({ port, token, version, service, env, checkUpdate } = {}) {
  const runtimeEnv = env && typeof env === 'object' ? env : process.env;
  const expectedToken = resolveExpectedToken({ token, env: runtimeEnv });
  const expectedTokenDigest = expectedToken ? digestToken(expectedToken) : null;
  const listenPort = resolvePort({ port, env: runtimeEnv });
  const runtimeVersion = version || runtimeEnv.AGY_CODEBUDDY_MOD_VERSION || 'dev';
  const context = {
    expectedTokenDigest,
    version: runtimeVersion,
    service,
    env: runtimeEnv,
    checkUpdate
  };

  const server = createServer((req, res) => {
    Promise.resolve(handleRequest(req, res, context)).catch(() => {
      if (!res.headersSent) sendJson(res, 500, { error: 'Sidecar request failed' });
      else res.end();
    });
  });

  server.on('clientError', (error, socket) => {
    if (!socket.writable || error?.code === 'ECONNRESET') return;
    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  server.keepAliveTimeout = 5_000;

  await new Promise((resolve, reject) => {
    const onError = error => {
      server.removeListener('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(listenPort, LOOPBACK_HOST);
  });

  return server;
}
