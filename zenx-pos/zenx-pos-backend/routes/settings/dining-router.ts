import { Router, type ErrorRequestHandler } from "express";
import type { PrismaClient } from "@prisma/client";
import { authenticate, type AuthenticatedLocals } from "../../middlewares/auth/authenticate.ts";
import type { AuthStore } from "../../models/auth/contracts.ts";
import { lockDining } from "../../models/kot/dining-lock.ts";
import { diningPolicySchema, readDiningPolicy } from "../../models/kot/dining-policy.ts";
import { ApiError, type AuthService } from "../auth/service.ts";

export function createDiningSettingsRouter(auth: AuthService, accounts: AuthStore, db: PrismaClient) {
  const router = Router();
  const authenticated = authenticate(auth);
  async function authorize({ account }: AuthenticatedLocals, operation: "view" | "edit") {
    const grants = await accounts.listPermissions(account.client.id, account.user.roleId);
    if (!grants.some(grant => grant[operation] === 1 &&
      (/^(businesssettings?|businessprofile)$/.test((grant.subFeature ?? grant.feature).toLowerCase().replace(/[^a-z]/g, "")) ||
       (grant.subFeature === null && grant.feature.toLowerCase().trim() === "settings")))) {
      throw new ApiError(403, "You do not have permission to perform this action.");
    }
    return account.client.id;
  }
  router.get("/getReservationDiningSettings", authenticated, async (_req, res) => {
    const clientId = await authorize(res.locals as AuthenticatedLocals, "view");
    res.json({ success: true, data: await readDiningPolicy(db, clientId) });
  });
  router.post("/saveReservationDiningSettings", authenticated, async (req, res) => {
    const clientId = await authorize(res.locals as AuthenticatedLocals, "edit");
    const parsed = diningPolicySchema.safeParse(req.body);
    if (!parsed.success) throw new ApiError(422, "Invalid reservation and dining settings.");
    const policy = parsed.data;
    await db.$transaction(async tx => {
      await lockDining(tx, clientId);
      await tx.reservationDiningSettings.upsert({
        where: { client_id: clientId },
        create: { client_id: clientId, policy },
        update: { policy },
      });
    }, { isolationLevel: "ReadCommitted" });
    res.json({ success: true, data: policy });
  });
  const handleError: ErrorRequestHandler = (error, _req, res, next) => {
    if (error instanceof ApiError) {
      res.status(error.status).json({ errors: error.message });
      return;
    }
    next(error);
  };
  router.use(handleError);
  return router;
}
