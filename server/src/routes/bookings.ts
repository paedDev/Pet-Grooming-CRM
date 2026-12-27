import { Router } from "express";
import { desc, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/index.js";
import { bookings, pets, services, user } from "../db/schema.js";
import { requireAuth } from "../middleware/auth.js";
import { calculatePriceCentavos, formatPhp } from "../lib/pricing.js";
import { getAvailableSlots } from "../lib/slots.js";
import { getPetWarnings } from "./pets.js";

const router = Router();
const uuidSchema = z.string().uuid("Invalid booking ID");
const dateQuerySchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Date must be in YYYY-MM-DD format");

const BOOKING_STATUSES = [
  "pending",
  "confirmed",
  "in_progress",
  "completed",
  "cancelled",
] as const;
type BookingStatus = (typeof BOOKING_STATUSES)[number];

// Enforces valid booking lifecycle transitions
const ALLOWED_TRANSITIONS: Record<BookingStatus, BookingStatus[]> = {
  pending: ["confirmed", "cancelled"],
  confirmed: ["in_progress", "cancelled"],
  in_progress: ["completed", "cancelled"],
  completed: [],
  cancelled: [],
};

const updateBookingStatusSchema = z.object({
  status: z.enum(BOOKING_STATUSES).optional(),
  groomerId: z.string().min(1).nullable().optional(),
  groomerRemarks: z.string().trim().max(1000).nullable().optional(),
});
const createBookingSchema = z.object({
  petId: z.string().uuid("Invalid pet ID"),
  serviceId: z.string().uuid("Invalid service ID"),
  // Accepts ISO strings like "2026-12-28T10:00:00+08:00"
  scheduledAt: z.coerce.date(),
  // Optional: omit or pass null for "Any available" groomer
  groomerId: z.string().min(1).nullable().optional(),
  customerNotes: z.string().trim().max(500).nullable().optional(),
});

router.get("/groomers", requireAuth, async (_req, res) => {
  try {
    const groomers = await db.query.user.findMany({
      where: eq(user.role, "groomer"),
      columns: { id: true, name: true, email: true, phone: true },
    });

    res.status(200).json({ groomers });
  } catch (error) {
    console.error("GET /api/bookings/groomers error:", error);
    res.status(500).json({ error: "Failed to load groomers." });
  }
});

// GET /api/bookings/slots?date=YYYY-MM-DD&groomerId=... — Live available time slots
router.get("/slots", requireAuth, async (req, res) => {
  const dateParsed = dateQuerySchema.safeParse(req.query.date);
  if (!dateParsed.success) {
    res.status(400).json({
      error: "Please pass a valid date query param (YYYY-MM-DD).",
    });
    return;
  }

  const groomerId =
    typeof req.query.groomerId === "string" && req.query.groomerId.length > 0
      ? req.query.groomerId
      : null;

  try {
    const slots = await getAvailableSlots(dateParsed.data, groomerId);
    res.status(200).json({ date: dateParsed.data, slots });
  } catch (error) {
    console.error("GET /api/bookings/slots error:", error);
    res.status(500).json({ error: "Failed to check available slots." });
  }
});
router.get("/", requireAuth, async (req, res) => {
  const currentUser = req.user;
  if (!currentUser) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  try {
    const isStaff =
      currentUser.role === "admin" || currentUser.role === "groomer";

    // Look how clean your 4-table Drizzle relations() make this query!
    const rows = await db.query.bookings.findMany({
      where: isStaff ? undefined : eq(bookings.customerId, currentUser.id),
      orderBy: [desc(bookings.scheduledAt)],
      with: {
        pet: true,
        service: true,
        customer: {
          columns: { id: true, name: true, email: true, phone: true },
        },
        groomer: {
          columns: { id: true, name: true, email: true, phone: true },
        },
      },
    });

    const formatted = rows.map((booking) => ({
      ...booking,
      totalPriceFormatted: formatPhp(booking.totalPriceCentavos),
      petWarnings: getPetWarnings(booking.pet),
    }));

    res.status(200).json({ bookings: formatted });
  } catch (error) {
    console.error("GET /api/bookings error:", error);
    res.status(500).json({ error: "Failed to load bookings." });
  }
});
// POST /api/bookings — Creates a booking with server-calculated PHP ₱ pricing
router.post("/", requireAuth, async (req, res) => {
  const currentUser = req.user;
  if (!currentUser) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const parsed = createBookingSchema.safeParse(req.body);
  if (!parsed.success) {
    res
      .status(400)
      .json({ error: "Validation failed", details: parsed.error.issues });
    return;
  }

  try {
    // 1. Verify pet exists (and customer owns it)
    const pet = await db.query.pets.findFirst({
      where: eq(pets.id, parsed.data.petId),
    });

    if (!pet) {
      res.status(404).json({ error: "Pet not found." });
      return;
    }

    if (currentUser.role === "customer" && pet.ownerId !== currentUser.id) {
      res
        .status(403)
        .json({ error: "Forbidden: you can only book your own pets." });
      return;
    }

    // 2. Verify grooming service exists & is active
    const service = await db.query.services.findFirst({
      where: eq(services.id, parsed.data.serviceId),
    });

    if (!service || !service.isActive) {
      res.status(404).json({ error: "Active grooming service not found." });
      return;
    }

    // 3. If customer chose a preferred groomer, verify that user is a groomer
    const groomerId = parsed.data.groomerId ?? null;
    if (groomerId) {
      const groomer = await db.query.user.findFirst({
        where: eq(user.id, groomerId),
      });
      if (!groomer || groomer.role !== "groomer") {
        res.status(400).json({ error: "Selected groomer is not valid." });
        return;
      }
    }

    // 4. Calculate trustworthy PHP ₱ price on the server using dog-size multiplier!
    const totalPriceCentavos = calculatePriceCentavos(
      service.basePriceCentavos,
      pet.size,
    );

    // 5. Insert booking into Neon (always starts as "pending")
    const rows = await db
      .insert(bookings)
      .values({
        customerId: pet.ownerId,
        petId: pet.id,
        serviceId: service.id,
        groomerId,
        scheduledAt: parsed.data.scheduledAt,
        durationMinutes: service.durationMinutes,
        totalPriceCentavos,
        status: "pending",
        customerNotes: parsed.data.customerNotes ?? null,
      })
      .returning();

    const created = rows[0];
    if (!created) {
      res.status(500).json({ error: "Failed to create booking." });
      return;
    }

    res.status(201).json({
      booking: {
        ...created,
        totalPriceFormatted: formatPhp(created.totalPriceCentavos),
        petWarnings: getPetWarnings(pet),
      },
    });
  } catch (error) {
    console.error("POST /api/bookings error:", error);
    res.status(500).json({ error: "Failed to create booking." });
  }
});

// PATCH /api/bookings/:id/status — Advances booking lifecycle, assigns groomer, or saves groomer remarks
router.patch("/:id/status", requireAuth, async (req, res) => {
  const currentUser = req.user;
  if (!currentUser) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const idParsed = uuidSchema.safeParse(req.params.id);
  if (!idParsed.success) {
    res.status(400).json({ error: "Invalid booking ID." });
    return;
  }

  const bodyParsed = updateBookingStatusSchema.safeParse(req.body);
  if (!bodyParsed.success) {
    res
      .status(400)
      .json({ error: "Validation failed", details: bodyParsed.error.issues });
    return;
  }

  try {
    const existing = await db.query.bookings.findFirst({
      where: eq(bookings.id, idParsed.data),
      with: { pet: true },
    });

    if (!existing) {
      res.status(404).json({ error: "Booking not found." });
      return;
    }

    const isStaff =
      currentUser.role === "admin" || currentUser.role === "groomer";
    const nextStatus = bodyParsed.data.status;

    // Customers can ONLY cancel their own pending/confirmed booking
    if (!isStaff) {
      if (existing.customerId !== currentUser.id) {
        res.status(403).json({ error: "Forbidden: not your booking." });
        return;
      }
      if (
        nextStatus !== "cancelled" ||
        bodyParsed.data.groomerRemarks !== undefined ||
        bodyParsed.data.groomerId !== undefined
      ) {
        res.status(403).json({
          error: "Forbidden: customers can only cancel their own bookings.",
        });
        return;
      }
      if (existing.status !== "pending" && existing.status !== "confirmed") {
        res.status(400).json({
          error: `Cannot cancel a booking that is already ${existing.status}.`,
        });
        return;
      }
    }

    // Validate lifecycle transition when a status change is requested
    if (nextStatus && nextStatus !== existing.status) {
      const allowed = ALLOWED_TRANSITIONS[existing.status as BookingStatus];
      if (!allowed.includes(nextStatus)) {
        res.status(400).json({
          error: `Invalid status transition: ${existing.status} -> ${nextStatus}.`,
        });
        return;
      }
    }

    // Determine groomer assignment (if a groomer confirms/starts an unassigned booking, auto-assign them)
    let nextGroomerId = existing.groomerId;
    if (isStaff && bodyParsed.data.groomerId !== undefined) {
      if (bodyParsed.data.groomerId !== null) {
        const groomer = await db.query.user.findFirst({
          where: eq(user.id, bodyParsed.data.groomerId),
        });
        if (!groomer || groomer.role !== "groomer") {
          res.status(400).json({ error: "Selected groomer is not valid." });
          return;
        }
      }
      nextGroomerId = bodyParsed.data.groomerId;
    } else if (
      currentUser.role === "groomer" &&
      !existing.groomerId &&
      (nextStatus === "confirmed" || nextStatus === "in_progress")
    ) {
      nextGroomerId = currentUser.id;
    }

    const rows = await db
      .update(bookings)
      .set({
        status: nextStatus ?? existing.status,
        groomerId: nextGroomerId,
        groomerRemarks:
          isStaff && bodyParsed.data.groomerRemarks !== undefined
            ? bodyParsed.data.groomerRemarks
            : existing.groomerRemarks,
        updatedAt: new Date(),
      })
      .where(eq(bookings.id, idParsed.data))
      .returning();

    const updated = rows[0];
    if (!updated) {
      res.status(500).json({ error: "Failed to update booking." });
      return;
    }

    res.status(200).json({
      booking: {
        ...updated,
        totalPriceFormatted: formatPhp(updated.totalPriceCentavos),
        petWarnings: getPetWarnings(existing.pet),
      },
    });
  } catch (error) {
    console.error("PATCH /api/bookings/:id/status error:", error);
    res.status(500).json({ error: "Failed to update booking status." });
  }
});

export default router;
