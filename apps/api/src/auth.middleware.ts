import { Injectable, type NestMiddleware } from "@nestjs/common";
import type { NextFunction, Request, Response } from "express";
import { AuthService, type AuthenticatedRequest } from "./auth.js";
import { DomainError } from "@nodera/core";

@Injectable()
export class AuthMiddleware implements NestMiddleware {
  constructor(private readonly auth: AuthService) {}

  async use(
    request: AuthenticatedRequest,
    response: Response,
    next: NextFunction,
  ) {
    try {
      const authenticated = await this.auth.authenticate(request);
      response.setHeader("Cache-Control", "private, no-store");
      request.actor = authenticated.actor;
      request.csrf = authenticated.csrf;
      request.sessionAuthenticated = authenticated.sessionAuthenticated;
      if (
        authenticated.sessionAuthenticated &&
        !["GET", "HEAD", "OPTIONS"].includes(request.method)
      ) {
        if (
          !request.headers["x-csrf-token"] ||
          request.headers["x-csrf-token"] !== authenticated.csrf
        ) {
          throw DomainError.forbidden(
            "The CSRF token is missing or invalid. Reload and try again.",
          );
        }
      }
      next();
    } catch (error) {
      if (error instanceof DomainError) {
        if (error.status === 401)
          response.setHeader(
            "WWW-Authenticate",
            `Bearer resource_metadata="${this.auth.resourceMetadataUrl()}", error="invalid_token"`,
          );
        response.status(error.status).json({
          error: {
            code: error.code,
            message: error.message,
            retryable: error.retryable,
          },
        });
        return;
      }
      next(error);
    }
  }
}

export type { Request };
