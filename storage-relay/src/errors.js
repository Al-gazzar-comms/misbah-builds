'use strict';

class AppError extends Error {
  constructor(status, code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.detail = detail || null;
  }
}

const badRequest = (code, detail) => new AppError(400, code, detail);
const unauthorized = (code = 'unauthenticated') => new AppError(401, code);
const notFound = (code = 'not_found') => new AppError(404, code);
const conflict = (code, detail) => new AppError(409, code, detail);
const tooLarge = (maxBytes) => new AppError(413, 'too_large', `max ${maxBytes} bytes`);
const unprocessable = (code, detail) => new AppError(422, code, detail);
const upstream = (code, detail) => new AppError(502, code, detail);

module.exports = { AppError, badRequest, unauthorized, notFound, conflict, tooLarge, unprocessable, upstream };
