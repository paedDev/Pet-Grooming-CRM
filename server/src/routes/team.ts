import { Router } from "express";
import { desc, eq } from "drizzle-orm";
import { z } from "zod";
import { db } from "../db/index.js";
import { user } from "../db/schema.js";
import { auth, USER_ROLES } from "../lib/auth.js";
import { requireAuth, requireRole } from "../middleware/auth.js";

const router = Router();

// Every route in this router requires a signed-in Admin
router.use(requireAuth, requireRole("admin"));

const createStaffSchema = z.object({
  name: z.string().trim().min(2, "Name must be at least 2 characters").max(100),
  email: z.string().trim().email("Invalid email address"),
  password: z.string().min(8, "Password must be at least 8 characters").max(128),
  phone: z.string().trim().max(30).optional(),
  role: z.enum(["admin", "groomer"]),
});

const updateRoleSchema = z.object({
  role: z.enum(USER_ROLES),
});

// GET /api/team — Lists all users with role breakdown counts
router.get("/", async (_req, res) => {
  try {
    const members = await db.query.user.findMany({
      orderBy: [desc(user.createdAt)],
      columns: {
        id: true,
        name: true,
        email: true,
        phone: true,
        role: true,
        banned: true,
        createdAt: true,
      },
    });

    const summary = {
      total: members.length,
      admins: members.filter((m) => m.role === "admin").length,
      groomers: members.filter((m) => m.role === "groomer").length,
      customers: members.filter((m) => m.role === "customer").length,
    };

    res.status(200).json({ members, summary });
  } catch (error) {
    console.error("GET /api/team error:", error);
    res.status(500).json({ error: "Failed to load team members." });
  }
});

// POST /api/team — Admin directly creates a new Groomer or Admin account
router.post("/", async (req, res) => {
  const parsed = createStaffSchema.safeParse(req.body);
  if (!parsed.success) {
    res
      .status(400)
      .json({ error: "Validation failed", details: parsed.error.issues });
    return;
  }

  try {
    const existing = await db.query.user.findFirst({
      where: eq(user.email, parsed.data.email),
    });
    if (existing) {
      res.status(409).json({ error: "An account with this email already exists." });
      return;
    }

    // Create credentials via Better Auth so password is scrypt-hashed properly
    const created = await auth.api.signUpEmail({
      body: {
        name: parsed.data.name,
        email: parsed.data.email,
        password: parsed.data.password,
        phone: parsed.data.phone,
      },
    });

    // Assign the requested staff role ("groomer" or "admin")
    const rows = await db
      .update(user)
      .set({ role: parsed.data.role, updatedAt: new Date() })
      .where(eq(user.id, created.user.id))
      .returning({
        id: user.id,
        name: user.name,
        email: user.email,
        phone: user.phone,
        role: user.role,
        banned: user.banned,
        createdAt: user.createdAt,
      });

    const member = rows[0];
    if (!member) {
      res.status(500).json({ error: "Failed to create team member." });
      return;
    }

    res.status(201).json({ member });
  } catch (error) {
    console.error("POST /api/team error:", error);
    res.status(500).json({ error: "Failed to create staff account." });
  }
});

// PATCH /api/team/:id/role — Admin promotes or changes any user's role
router.patch("/:id/role", async (req, res) => {
  const currentUser = req.user;
  const targetUserId = String(req.params.id);

  const parsed = updateRoleSchema.safeParse(req.body);
  if (!parsed.success) {
    res
      .status(400)
      .json({ error: "Validation failed", details: parsed.error.issues });
    return;
  }

  // Prevent an admin from accidentally locking themselves out
  if (currentUser && currentUser.id === targetUserId && parsed.data.role !== "admin") {
    res.status(400).json({
      error: "You cannot demote your own admin account.",
    });
    return;
  }

  try {
    const rows = await db
      .update(user)
      .set({ role: parsed.data.role, updatedAt: new Date() })
      .where(eq(user.id, targetUserId))
      .returning({
        id: user.id,
        name: user.name,
        email: user.email,
        phone: user.phone,
        role: user.role,
        banned: user.banned,
        createdAt: user.createdAt,
      });

    const member = rows[0];
    if (!member) {
      res.status(404).json({ error: "User not found." });
      return;
    }

    res.status(200).json({ member });
  } catch (error) {
    console.error("PATCH /api/team/:id/role error:", error);
    res.status(500).json({ error: "Failed to update user role." });
  }
});

export default router;
