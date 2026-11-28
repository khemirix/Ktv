'use strict';

const { ProxyError, isRetryableError } = require('../utils/errors');

function sendJson(res, status, body) {
  if (res.headersSent) return;
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

function sendError(res, status, code, message, extra) {
  var body = {
    ok: false,
    error: { code: code || 'REQUEST_FAILED', message: message || 'The request failed.' }
  };
  if (extra && typeof extra === 'object') Object.assign(body, extra);
  sendJson(res, status, body);
}

function sendRouteError(res, err) {
  if (err instanceof ProxyError && err.expose) {
    sendJson(res, err.status || 500, {
      ok: false,
      error: {
        code: err.code,
        classifiedCode: err.classifiedCode || err.code,
        legacyCode: err.legacyCode || err.code,
        retryable: typeof err.retryable === 'boolean'
          ? err.retryable : isRetryableError(err),
        noRetry: err.noRetry === true,
        message: err.message,
        details: err.details || [],
        diagnostics: err.diagnostics || null
      }
    });
    return;
  }
  sendError(res, 500, 'INTERNAL_ERROR', 'The proxy could not complete the request.');
}

module.exports = { sendJson, sendError, sendRouteError };
