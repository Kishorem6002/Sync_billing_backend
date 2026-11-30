import type { AuthenticatedIntegration } from "../modules/integrations/integration.types";
import type { AdminPrincipal } from "../modules/auth/auth.service";

declare global {
  namespace Express {
    interface Request {
      requestId: string;
      integration?: AuthenticatedIntegration & { status: string };
      admin?: AdminPrincipal;
      /** Set by requireAdmin from the verified access JWT. */
      adminAuth?: { familyId: string; tokenId: string };
    }
  }
}

export {};
