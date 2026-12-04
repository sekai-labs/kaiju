import type { FastifyInstance } from "fastify";
import { CampaignSchema } from "@kaiju/schema";
import { authenticate, requireRole } from "../auth.js";
import { parseBody } from "../errors.js";
import {
  createCampaign,
  getCampaignDetail,
  listCampaigns,
  stopCampaign,
} from "../services/campaigns.js";

export async function registerCampaignRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/campaigns", { preHandler: authenticate }, async (request) => {
    return { items: await listCampaigns(request.auth!.projectId) };
  });

  app.post(
    "/api/campaigns",
    { preHandler: [authenticate, requireRole("admin", "member")] },
    async (request, reply) => {
      const input = parseBody(CampaignSchema, request.body);
      const campaign = await createCampaign(
        request.auth!.projectId,
        request.auth!.userId,
        input,
        request.auth!.role,
      );
      reply.code(201);
      return campaign;
    },
  );

  app.get("/api/campaigns/:id", { preHandler: authenticate }, async (request) => {
    const { id } = request.params as { id: string };
    return getCampaignDetail(request.auth!.projectId, id);
  });

  app.post("/api/campaigns/:id/stop", { preHandler: [authenticate, requireRole("admin", "member")] }, async (request) => {
    const { id } = request.params as { id: string };
    return stopCampaign(request.auth!.projectId, id);
  });
}
