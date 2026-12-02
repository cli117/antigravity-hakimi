'use strict';

const { loadModulesConfig, saveModulesConfig } = require('./modules-config');

const ENV_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy', 'NO_PROXY', 'no_proxy'];
const ORIGINAL_ENV = 'HAKIMI_NETWORK_ORIGINAL_ENV';
let active = { enabled: false, url: '' };

function normalizeProxy(config) {
  const enabled = config.enabled === true;
  const url = String(config.url || '').trim();
  if (url) {
    const parsed = new URL(url);
    if (parsed.protocol !== 'http:' || parsed.username || parsed.password ||
        parsed.pathname !== '/' || parsed.search || parsed.hash) {
      throw new Error('请填写无用户名密码的 HTTP 代理地址，例如 http://127.0.0.1:7897');
    }
  }
  if (enabled && !url) throw new Error('请填写代理服务器地址');
  return { enabled, url: url ? new URL(url).origin : '' };
}

// Preserve the launcher's environment across app.relaunch and detached cold restarts.
// The snapshot travels only with the process environment, never in saved settings.
function applyProxyEnvironment(config, env = process.env) {
  const original = env[ORIGINAL_ENV]
    ? JSON.parse(env[ORIGINAL_ENV])
    : Object.fromEntries(ENV_KEYS.filter(key => env[key] !== undefined).map(key => [key, env[key]]));
  for (const key of ENV_KEYS) {
    if (original[key] === undefined) delete env[key];
    else env[key] = original[key];
  }
  delete env[ORIGINAL_ENV];
  if (!config.enabled) return;

  env[ORIGINAL_ENV] = JSON.stringify(original);
  for (const key of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) env[key] = config.url;
  const bypass = [...new Set([
    ...(original.NO_PROXY || '').split(','),
    ...(original.no_proxy || '').split(','),
    'localhost', '127.0.0.1', '::1'
  ].filter(Boolean))].join(',');
  env.NO_PROXY = env.no_proxy = bypass;
}

function configureProxySession(ses) {
  if (!active.enabled) return Promise.resolve();
  return ses.setProxy({
    mode: 'fixed_servers',
    proxyRules: active.url,
    proxyBypassRules: '<local>'
  });
}

function initializeNetwork(electron = require('electron')) {
  active = normalizeProxy(loadModulesConfig().networkProxy);
  applyProxyEnvironment(active);
  if (active.enabled) {
    electron.app.whenReady().then(() => configureProxySession(electron.session.defaultSession));
  }
}

function getNetworkSettings() {
  const config = loadModulesConfig().networkProxy;
  return {
    ...config,
    restartRequired: config.enabled !== active.enabled || (config.enabled && config.url !== active.url)
  };
}

function saveNetworkSettings(input) {
  const config = loadModulesConfig();
  config.networkProxy = normalizeProxy(input);
  saveModulesConfig(config);
  return getNetworkSettings();
}

module.exports = {
  normalizeProxy, applyProxyEnvironment, configureProxySession, initializeNetwork,
  getNetworkSettings, saveNetworkSettings
};
