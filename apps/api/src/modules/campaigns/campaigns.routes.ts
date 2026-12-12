import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { CampaignSchema } from "@kaiju/schema";
import { authenticate, requireRole } from "../../shared/auth.js";
import { one } from "../../shared/db.js";
import { badRequest, notFound, parseBody } from "../../shared/errors.js";
import {
  createCampaign,
  getCampaignDetail,
  listCampaigns,
  stopCampaign,
} from "./campaigns.service.js";

const listQuerySchema = z.object({
  q: z.string().trim().max(200).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});

function hasPagingQuery(raw: unknown): boolean {
  if (!raw || typeof raw !== "object") return false;
  const query = raw as Record<string, unknown>;
  return query.limit !== undefined || query.offset !== undefined || query.q !== undefined;
}

export async function registerCampaignRoutes(app: FastifyInstance): Promise<void> {
  app.get("/api/campaigns", { preHandler: authenticate }, async (request) => {
    const projectId = request.auth!.projectId;
    if (!hasPagingQuery(request.query)) return { items: await listCampaigns(projectId) };
    const query = listQuerySchema.safeParse(request.query);
    if (!query.success) throw badRequest("Invalid query", query.error.issues);
    const limit = query.data.limit ?? 25;
    const offset = query.data.offset ?? 0;
    const all = await listCampaigns(projectId);
    const needle = query.data.q?.toLowerCase();
    const filtered = needle
      ? all.filter((campaign) =>
          [campaign.name, campaign.planName].some((value) => (value ?? "").toLowerCase().includes(needle)),
        )
      : all;
    const sorted = [...filtered].sort(
      (a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
    );
    return {
      items: sorted.slice(offset, offset + limit),
      total: sorted.length,
      limit,
      offset,
    };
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

  app.delete("/api/campaigns/:id", { preHandler: [authenticate, requireRole("admin")] }, async (request) => {
    const { id } = request.params as { id: string };
    const row = await one(
      "delete from campaigns where id = $1 and project_id = $2 returning id",
      [id, request.auth!.projectId],
    );
    if (!row) throw notFound("Campaign not found");
    return { ok: true };
  });
}
