'use strict';

class ProxyError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'ProxyError';
    this.status = status;
    this.code = code;
    this.expose = true;
  }
}

function proxyError(status, code, message) {
  return new ProxyError(status, code, message);
}

// Keep the public `code` backward compatible with deployed frontends. The new
// `classifiedCode` distinguishes the actual connection phase without exposing
// private addresses or raw socket details in user-facing messages.
var LEGACY_CLASSIFICATION = {
  DNS_TIMEOUT: 'DNS_LOOKUP_FAILED',
  CONNECT_TIMEOUT: 'TCP_CONNECT_TIMEOUT',
  TLS_TIMEOUT: 'TLS_HANDSHAKE_TIMEOUT',
  UPSTREAM_TIMEOUT: 'UPSTREAM_HEADERS_TIMEOUT'
};

var RETRYABLE_CODES = {
  DNS_FAILURE: true,
  DNS_TIMEOUT: true,
  DNS_LOOKUP_FAILED: true,
  CONNECT_TIMEOUT: true,
  TCP_CONNECT_TIMEOUT: true,
  TCP_CONNECTION_RESET: true,
  TCP_CONNECT_FAILED: true,
  TLS_TIMEOUT: true,
  TLS_HANDSHAKE_TIMEOUT: true,
  TLS_HANDSHAKE_FAILED: true,
  UPSTREAM_TIMEOUT: true,
  UPSTREAM_HEADERS_TIMEOUT: true,
  UPSTREAM_UNREACHABLE: true
};

function retryCode(error) {
  if (!error) return '';
  return String(error.classifiedCode || error.legacyCode || error.code || '');
}

function classifyError(error, classifiedCode, socketCode) {
  if (!error) return error;
  error.legacyCode = error.legacyCode || error.code || classifiedCode;
  error.classifiedCode = classifiedCode || error.classifiedCode || error.code;
  error.socketCode = socketCode || null;
  error.retryable = !error.noRetry && !!RETRYABLE_CODES[error.classifiedCode];
  return error;
}

function isRetryableError(error) {
  return !!error && !error.noRetry && error.retryable !== false &&
    !!RETRYABLE_CODES[retryCode(error)];
}

module.exports = {
  ProxyError,
  proxyError,
  classifyError,
  isRetryableError,
  LEGACY_CLASSIFICATION,
  RETRYABLE_CODES
};
