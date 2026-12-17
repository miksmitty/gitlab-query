// Turn socket and TLS failures into a cause and a next step for a company network.
const CERT_CODES = new Set([
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'SELF_SIGNED_CERT_IN_CHAIN',
  'DEPTH_ZERO_SELF_SIGNED_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
  'UNABLE_TO_GET_ISSUER_CERT',
  'CERT_UNTRUSTED',
  'CERT_HAS_EXPIRED',
  'CERT_NOT_YET_VALID',
  'CERT_REVOKED',
  'ERR_TLS_CERT_ALTNAME_INVALID',
]);

function isCertError(err) {
  if (!err) return false;
  if (CERT_CODES.has(err.code) || CERT_CODES.has(err.reason)) return true;
  return /certificate|altname|hostname\/ip does not match/i.test(err.message || '');
}

function unwrap(err) {
  if (err && Array.isArray(err.errors) && err.errors[0]) return unwrap(err.errors[0]);
  if (err && err.cause && (err.cause.code || isCertError(err.cause))) return unwrap(err.cause);
  return err;
}

function explainNetworkError(err, targetUrl, via) {
  err = unwrap(err) || new Error('Unknown network error');
  let host = 'the GitLab server';
  try { host = new URL(targetUrl).host; } catch { /* keep the fallback */ }
  const code = err.code || err.reason || '';
  const proxyLabel = (via && via.proxy) || (err.stage === 'proxy' ? err.peer : '') || '';
  const through = proxyLabel ? ` through ${proxyLabel}` : '';
  if (code === 'CA_FILE' || code === 'PROXY_SOCKS' || code === 'PROXY_URL' || code === 'DESTINATION') {
    const fix = code === 'CA_FILE'
      ? 'Paste the PEM text (it starts with -----BEGIN CERTIFICATE-----), or put the file in the certs folder and enter only its name.'
      : code === 'DESTINATION'
        ? 'Use the GitLab site address, for example https://gitlab.mycompany.com.'
        : err.message;
    return { title: 'Settings need a change', detail: err.message, fix };
  }
  if (code === 'PROXY_AUTH') {
    return { title: 'The proxy wants a username and password', detail: err.message, fix: 'Put them in the proxy URL, for example http://user:password@proxy.company.com:8080. The password stays in the private .env file.' };
  }
  if (code === 'PROXY_TUNNEL') {
    return { title: 'The proxy refused the connection', detail: err.message, fix: 'Check the proxy address and port. If GitLab is internal, it may need to be listed in NO_PROXY, or you can choose “Connect directly” while on the VPN.' };
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    const who = err.stage === 'proxy' ? `the proxy ${err.peer || proxyLabel}` : host;
    return {
      title: `Couldn't find ${who}`,
      detail: `DNS lookup failed${err.stage === 'proxy' ? '' : through} (${code}).`,
      fix: err.stage === 'proxy'
        ? 'Check the proxy hostname. If you are on the VPN and do not need a proxy for GitLab, choose “Connect directly”.'
        : 'Check the spelling of the GitLab address. On a company network this name often resolves only on the VPN — connect it and test again.',
    };
  }
  if (code === 'ECONNREFUSED') {
    return {
      title: err.stage === 'proxy' ? 'The proxy refused the connection' : `Nothing accepted a connection to ${host}`,
      detail: `The connection was refused${through} (${code}).`,
      fix: err.stage === 'proxy'
        ? 'Check the proxy address and port.'
        : 'Check the address and port. If GitLab is only reachable through a company proxy, set that proxy under Company network and test again.',
    };
  }
  if (code === 'ETIMEDOUT' || code === 'EHOSTUNREACH' || code === 'ENETUNREACH' || /timed out/i.test(err.message || '')) {
    return {
      title: `Timed out reaching ${err.stage === 'proxy' ? 'the proxy' : host}`,
      detail: `${err.message || 'No response in time'}${through}.`,
      fix: 'Connect the VPN if this GitLab is internal. If your network requires a proxy, set it under Company network. A firewall that drops packets looks like a timeout.',
    };
  }
  if (code === 'ECONNRESET' || code === 'EPIPE') {
    return {
      title: `The connection to ${host} was closed`,
      detail: `The other side reset the connection${through} (${code}).`,
      fix: 'A firewall, proxy, or TLS inspection often does this. Connect the VPN, or add the company CA certificate under Company network.',
    };
  }
  if (code === 'EPROTO' || code === 'ERR_SSL_WRONG_VERSION_NUMBER' || code === 'ERR_SSL_PACKET_LENGTH_TOO_LONG') {
    return {
      title: `Couldn't speak HTTPS to ${host}`,
      detail: `${err.message} (${code}).`,
      fix: 'The server may be plain HTTP, or a proxy answered instead of GitLab. Try the https:// address GitLab shows in the browser, and put any proxy in the proxy field rather than in the GitLab URL.',
    };
  }
  if (code === 'CERT_HAS_EXPIRED' || err.reason === 'CERT_HAS_EXPIRED') {
    return { title: `The certificate for ${host} has expired`, detail: `${err.message} (${code}).`, fix: 'If this is a company server, IT needs to renew the certificate. Also check that this computer’s clock is correct.' };
  }
  if (code === 'ERR_TLS_CERT_ALTNAME_INVALID' || /altname|hostname\/ip does not match/i.test(err.message || '')) {
    return { title: `The certificate is not for ${host}`, detail: err.message, fix: 'Use the hostname you see in the browser address bar. A short name or alias often is not listed on the certificate.' };
  }
  if (isCertError(err) || /certificate/i.test(err.message || '')) {
    return {
      title: `The certificate for ${host} is not trusted`,
      detail: `${err.message}${code ? ` (${code})` : ''}.`,
      fix: 'Company networks often replace certificates with their own. Ask IT for the company CA and paste it under Company network (the text starts with -----BEGIN CERTIFICATE-----). You can also restart with NODE_EXTRA_CA_CERTS set to that file.',
    };
  }
  return {
    title: `Couldn't reach ${host}`,
    detail: `${err.message || 'Network error'}${code ? ` (${code})` : ''}${through}.`,
    fix: 'Check the address, the VPN, and whether a proxy or company CA is required. Both can be set under Company network.',
  };
}

module.exports = { explainNetworkError, isCertError };
