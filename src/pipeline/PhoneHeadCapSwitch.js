/**
 * Default-off phone-head concurrency override.
 * Shipping Process paths leave the historical constrained?2:4 formula
 * unchanged unless localStorage vip-phone-head-cap-switch === '1'.
 * Randy's S24 verdict is required before any default change.
 */
'use strict';

export const PHONE_HEAD_CAP_SWITCH_KEY = 'vip-phone-head-cap-switch';
export const PHONE_HEAD_CONCURRENCY_KEY = 'vip-phone-head-concurrency';

export function phoneHeadCapSwitchEnabled(env = globalThis) {
  try {
    return env.localStorage?.getItem?.(PHONE_HEAD_CAP_SWITCH_KEY) === '1';
  } catch {
    return false;
  }
}

export function phoneHeadConcurrencyOverride(env = globalThis) {
  if (!phoneHeadCapSwitchEnabled(env)) return null;
  try {
    const n = Number(env.localStorage?.getItem?.(PHONE_HEAD_CONCURRENCY_KEY));
    if (Number.isInteger(n) && n >= 1 && n <= 4) return n;
  } catch { /* keep worker fallback */ }
  return null;
}

export function applyPhoneHeadCapSwitch(processingConfig, env = globalThis) {
  if (!phoneHeadCapSwitchEnabled(env)) return processingConfig;
  const next = processingConfig && typeof processingConfig === 'object'
    ? { ...processingConfig }
    : {};
  next.phoneHeadCapSwitch = true;
  const override = phoneHeadConcurrencyOverride(env);
  if (override != null) next.phoneHeadConcurrency = override;
  return next;
}

export function phoneHeadCacheSuffix(env = globalThis) {
  if (!phoneHeadCapSwitchEnabled(env)) return '';
  const override = phoneHeadConcurrencyOverride(env);
  return `|phoneHead:${override == null ? 'on' : override}`;
}
