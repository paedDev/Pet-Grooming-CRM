import type { NextFunction, Request, Response } from "express";
import { fromNodeHeaders } from "better-auth/node";
import { auth, type UserRole } from "../lib/auth.js";

type AuthSession = typeof auth.$Infer.Session;

declare global {
  namespace Express {
    interface Request {
      user?: AuthSession["user"];
      session: AuthSession["session"];
    }
  }
}

export async function requireAuth(
  req: Request,
  res: Response,
  next: NextFunction,
) {
  try {
    const session = await auth.api.getSession({
      headers: fromNodeHeaders(req.headers),
    });
    if (!session) {
      res.status(401).json({
        error: "Unauthorized please sign in.",
      });
      return;
    }
    req.user = session.user;
    req.session = session.session;
    next();
  } catch (error) {
    console.error("Auth middleware error:", error);
    res.status(500).json({ error: "Authentication check failed." });
  }
}

export function requireRole(...allowedRoles: UserRole[]) {
  return (req: Request, res: Response, next: NextFunction) => {
    if (!req.user) {
      res.status(401).json({
        error: "Unauthorized: please sign in",
      });
      return;
    }
    const userRole = req.user.role as UserRole | undefined;
    if (!userRole || !allowedRoles.includes(userRole)) {
      res.status(403).json({
        error: "Forbidden: you do not have permission to access this resource.",
      });
      return;
    }

    next();
  };
}
