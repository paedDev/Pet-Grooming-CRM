import { Router } from "express";
import { services } from "../db/schema.js";
import { db } from "../db/index.js";
import { asc, eq } from "drizzle-orm";
import { z } from "zod";
import { requireAuth, requireRole } from "../middleware/auth.js";
import { calculatePriceCentavos, formatPhp } from "../lib/pricing.js";
const createServiceSchema = z.object({
  name: z.string().trim().min(2).max(100),
  description: z.string().trim().min(5).max(500),
  basePriceCentavos: z.number().int().positive(), // eg. 65000 = 650
  durationMinutes: z.number().int().min(15).max(360),
  isActive: z.boolean().optional(),
});
const uuidSchema = z.string().uuid();
const updateServiceSchema = createServiceSchema.partial();
function formatService(service: typeof services.$inferSelect) {
  return {
    ...service,
    basePriceFormatted: formatPhp(service.basePriceCentavos),
    priceBySize: {
      small: formatPhp(
        calculatePriceCentavos(service.basePriceCentavos, "small"),
      ),
      medium: formatPhp(
        calculatePriceCentavos(service.basePriceCentavos, "medium"),
      ),
      large: formatPhp(
        calculatePriceCentavos(service.basePriceCentavos, "large"),
      ),
      xl: formatPhp(calculatePriceCentavos(service.basePriceCentavos, "xl")),
    },
  };
}
const router = Router();

router.get("/", async (_req, res) => {
  try {
    const rows = await db
      .select()
      .from(services)
      .where(eq(services.isActive, true))
      .orderBy(asc(services.basePriceCentavos));
    res.status(200).json({ services: rows.map(formatService) });
  } catch (error) {
    console.error("GET /api/services error:", error);
    res.status(500).json({ error: "Failed to load services." });
  }
});
router.post("/", requireAuth, requireRole("admin"), async (req, res) => {
  const parsed = createServiceSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({
      error: "Validation failed",
      details: parsed.error.issues,
    });
    return;
  }

  try {
    const [created] = await db.insert(services).values(parsed.data).returning();

    if (!created) {
      res.status(500).json({ error: "Failed to create service." });
      return;
    }

    res.status(201).json({ service: formatService(created) });
  } catch (error) {
    console.error("POST /api/services error:", error);
    res.status(500).json({ error: "Failed to create service." });
  }
});

router.put("/:id", requireAuth, requireRole("admin"), async (req, res) => {
  const idParsed = uuidSchema.safeParse(req.params.id);
  if (!idParsed.success) {
    res.status(400).json({
      error: "Invalid service ID.",
    });
    return;
  }
  const bodyParsed = updateServiceSchema.safeParse(req.body);
  if (!bodyParsed.success) {
    res.status(400).json({
      error: "Validation failed",
      details: bodyParsed.error.issues,
    });
    return;
  }
  try {
    const [updated] = await db
      .update(services)
      .set({
        ...bodyParsed.data,
        updatedAt: new Date(),
      })
      .where(eq(services.id, idParsed.data))
      .returning();
    if (!updated) {
      res.status(404).json({
        error: "Service not found",
      });
      return;
    }
    res.status(200).json({
      service: formatService(updated),
    });
  } catch (error) {
    console.error("PATCH /api/services/:id error:", error);
    res.status(500).json({ error: "Failed to update service." });
  }
});
router.delete("/:id", requireAuth, requireRole("admin"), async (req, res) => {
  const idParsed = uuidSchema.safeParse(req.params.id);
  if (!idParsed.success) {
    res.status(400).json({ error: "Invalid service ID." });
    return;
  }

  try {
    const [archived] = await db
      .update(services)
      .set({ isActive: false, updatedAt: new Date() })
      .where(eq(services.id, idParsed.data))
      .returning();

    if (!archived) {
      res.status(404).json({ error: "Service not found." });
      return;
    }

    res.status(200).json({
      message: "Service archived.",
      service: formatService(archived),
    });
  } catch (error) {
    console.error("DELETE /api/services/:id error:", error);
    res.status(500).json({ error: "Failed to archive service." });
  }
});
export default router;
