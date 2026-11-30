import type { AuthenticatedIntegration } from "../modules/integrations/integration.types";
import type { AdminPrincipal } from "../modules/auth/auth.service";

declare global {
  namespace Express {
    interface Request {
      requestId: string;
      integration?: AuthenticatedIntegration & { status: string };
      admin?: AdminPrincipal;
    }
  }
}

declare module "express-session" {
  interface SessionData {
    adminId?: string;
    csrf?: string;
    createdAt?: number;
  }
}

export {};
