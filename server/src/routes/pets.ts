import { Router } from "express";
import { desc, eq } from "drizzle-orm";
import { db } from "../db/index.js";
import { pets } from "../db/schema.js";
import { requireAuth } from "../middleware/auth.js";
import { z } from "zod";
const router = Router();
const uuidSchema = z.string().uuid();

const petFieldsSchema = z.object({
  name: z.string().trim().min(1).max(100),
  breed: z.string().trim().min(1).max(100),
  size: z.enum(["small", "medium", "large", "xl"]),
  ageYears: z.number().min(0).max(30).nullable().optional(),
  weightKg: z.number().positive().max(120).nullable().optional(),
  allergies: z.string().trim().max(300).nullable().optional(),
  vaccinationStatus: z.enum(["up_to_date", "due_soon", "expired"]).optional(),
  // z.coerce.date() accepts strings like "2027-06-01" and turns them into a JS Date
  vaccinationExpiryDate: z.coerce.date().nullable().optional(),
  temperament: z.string().trim().max(300).nullable().optional(),
  groomingNotes: z.string().trim().max(500).nullable().optional(),
});

// Admins can optionally pass ownerId when creating a pet for a customer
const createPetSchema = petFieldsSchema.extend({
  ownerId: z.string().min(1).optional(),
});

// All fields optional on PATCH (and ownerId cannot be changed via PATCH)
const updatePetSchema = petFieldsSchema.partial();
export interface PetWarning {
  type: "allergy" | "vaccination";
  severity: "warning" | "danger";
  message: string;
}
export function getPetWarnings(pet: {
  allergies: string | null;
  vaccinationStatus: string;
}): PetWarning[] {
  const warnings: PetWarning[] = [];

  if (pet.allergies && pet.allergies.trim().length > 0) {
    warnings.push({
      type: "allergy",
      severity: "warning",
      message: `Allergy: ${pet.allergies.trim()}`,
    });
  }

  if (pet.vaccinationStatus === "due_soon") {
    warnings.push({
      type: "vaccination",
      severity: "warning",
      message: "Vaccination is due soon",
    });
  } else if (pet.vaccinationStatus === "expired") {
    warnings.push({
      type: "vaccination",
      severity: "danger",
      message: "Vaccination is expired",
    });
  }

  return warnings;
}
router.get("/", requireAuth, async (req, res) => {
  const currentUser = req.user;
  if (!currentUser) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  try {
    const isStaff =
      currentUser.role === "admin" || currentUser.role === "groomer";

    const rows = await db.query.pets.findMany({
      where: isStaff ? undefined : eq(pets.ownerId, currentUser.id),
      orderBy: [desc(pets.createdAt)],
      with: {
        owner: {
          columns: { id: true, name: true, email: true, phone: true },
        },
      },
    });

    const formatted = rows.map((pet) => ({
      ...pet,
      warnings: getPetWarnings(pet),
    }));

    res.status(200).json({ pets: formatted });
  } catch (error) {
    console.error("GET /api/pets error:", error);
    res.status(500).json({ error: "Failed to load pets." });
  }
});
// POST /api/pets — Add a new dog profile
router.post("/", requireAuth, async (req, res) => {
  const currentUser = req.user;
  if (!currentUser) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const parsed = createPetSchema.safeParse(req.body);
  if (!parsed.success) {
    res
      .status(400)
      .json({ error: "Validation failed", details: parsed.error.issues });
    return;
  }

  // Customers always own the dog they create; only Admins can specify another ownerId
  const ownerId =
    currentUser.role === "admin" && parsed.data.ownerId
      ? parsed.data.ownerId
      : currentUser.id;

  try {
    const rows = await db
      .insert(pets)
      .values({
        ...parsed.data,
        ownerId,
      })
      .returning();

    const created = rows[0];
    if (!created) {
      res.status(500).json({ error: "Failed to create pet." });
      return;
    }

    res.status(201).json({
      pet: { ...created, warnings: getPetWarnings(created) },
    });
  } catch (error) {
    console.error("POST /api/pets error:", error);
    res.status(500).json({ error: "Failed to create pet." });
  }
});
router.patch("/:id", requireAuth, async (req, res) => {
  const currentUser = req.user;
  if (!currentUser) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const idParsed = uuidSchema.safeParse(req.params.id);
  if (!idParsed.success) {
    res.status(400).json({ error: "Invalid pet ID." });
    return;
  }

  const bodyParsed = updatePetSchema.safeParse(req.body);
  if (!bodyParsed.success) {
    res
      .status(400)
      .json({ error: "Validation failed", details: bodyParsed.error.issues });
    return;
  }

  try {
    const existing = await db.query.pets.findFirst({
      where: eq(pets.id, idParsed.data),
    });

    if (!existing) {
      res.status(404).json({ error: "Pet not found." });
      return;
    }

    // Ownership guard!
    if (existing.ownerId !== currentUser.id && currentUser.role !== "admin") {
      res
        .status(403)
        .json({ error: "Forbidden: you can only edit your own pets." });
      return;
    }

    const rows = await db
      .update(pets)
      .set({ ...bodyParsed.data, updatedAt: new Date() })
      .where(eq(pets.id, idParsed.data))
      .returning();

    const updated = rows[0];
    if (!updated) {
      res.status(500).json({ error: "Failed to update pet." });
      return;
    }

    res.status(200).json({
      pet: { ...updated, warnings: getPetWarnings(updated) },
    });
  } catch (error) {
    console.error("PATCH /api/pets/:id error:", error);
    res.status(500).json({ error: "Failed to update pet." });
  }
});
router.delete("/:id", requireAuth, async (req, res) => {
  const currentUser = req.user;
  if (!currentUser) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const idParsed = uuidSchema.safeParse(req.params.id);
  if (!idParsed.success) {
    res.status(400).json({ error: "Invalid pet ID." });
    return;
  }

  try {
    const existing = await db.query.pets.findFirst({
      where: eq(pets.id, idParsed.data),
    });

    if (!existing) {
      res.status(404).json({ error: "Pet not found." });
      return;
    }

    // Ownership guard!
    if (existing.ownerId !== currentUser.id && currentUser.role !== "admin") {
      res
        .status(403)
        .json({ error: "Forbidden: you can only delete your own pets." });
      return;
    }

    await db.delete(pets).where(eq(pets.id, idParsed.data));

    res.status(200).json({ message: "Pet deleted successfully." });
  } catch (error) {
    console.error("DELETE /api/pets/:id error:", error);
    res.status(500).json({ error: "Failed to delete pet." });
  }
});
export default router;
