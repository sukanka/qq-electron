'use strict';

const { URL } = require('node:url');
const installedShells = new WeakSet();

function externalTarget(uri) {
  const page = URL.parse(uri);
  if (
    !page ||
    !['https:', 'http:'].includes(page.protocol) ||
    page.host !== 'c.pc.qq.com' ||
    page.pathname !== '/middlect.html'
  )
    return uri;

  const target = page.searchParams.get('pfurl');
  if (
    !target ||
    !/^https?:\/\//i.test(target) ||
    /[\x00-\x1f\x7f]/.test(target)
  )
    return uri;
  return URL.parse(target)?.href ?? uri;
}

function installPortalShell(shell, loadPortal = () => require('./portal-open-uri.node')) {
  if (installedShells.has(shell)) return false;

  let portal;
  // QQ's native atfork callback can crash before Electron execs xdg-open.
  // Send the request over D-Bus in this process, including in Node preloads.
  // Linux ignores openExternal's macOS/Windows-specific options.
  shell.openExternal = async function openExternal(url) {
    if (typeof url !== 'string' || !/^[a-z][a-z0-9+.-]*:/i.test(url) || url.includes('\0')) {
      throw new TypeError('openExternal requires an absolute URI without NUL bytes');
    }

    portal ??= loadPortal();
    await portal.openURI(externalTarget(url));
  };

  installedShells.add(shell);
  return true;
}

module.exports = { installPortalShell };
