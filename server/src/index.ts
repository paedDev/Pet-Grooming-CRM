import "dotenv/config";
import express from "express";
import cors from "cors";
import helmet from "helmet";
import morgan from "morgan";
import rateLimit from "express-rate-limit";
import { db } from "./db/index.js";
import { sql } from "drizzle-orm";
import { toNodeHandler } from "better-auth/node";
import { auth } from "./lib/auth.js";
import { requireAuth, requireRole } from "./middleware/auth.js";
import servicesRouter from "./routes/services.js";
import petsRouter from "./routes/pets.js";
import bookingsRouter from "./routes/bookings.js";
import teamRouter from "./routes/team.js";
import aiRouter from "./routes/ai.js";
const app = express();
const port = process.env.PORT || 5000;
const CLIENT_URL = process.env.CLIENT_URL || "http://localhost:5173";

app.use(helmet());
app.use(
  cors({
    origin: CLIENT_URL,
    credentials: true,
  }),
);
app.use(morgan(process.env.NODE_ENV === "production" ? "combined" : "dev"));
app.use(
  rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutes
    max: 100,
    standardHeaders: true,
    legacyHeaders: false,
  }),
);
app.all("/api/auth/*", toNodeHandler(auth));
app.use(express.json());
app.use("/api/bookings", bookingsRouter);
app.use("/api/pets", petsRouter);
app.use("/api/services", servicesRouter);
app.use("/api/team", teamRouter);
app.use("/api/ai", aiRouter);
app.get("/api/health", async (_req, res) => {
  try {
    await db.execute(sql`SELECT 1`);
    res.status(200).json({
      status: "ok",
      service: "pawcraft-crm-api",
      database: "connected",
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    console.error("Health check failed:", error);

    res.status(500).json({
      status: "error",
      service: "pawcraft-crm-api",
      database: "disconnected",
    });
  }
});

app.get("/api/me", requireAuth, (req, res) => {
  res.status(200).json({
    user: req.user,
  });
});
app.get("/api/admin/ping", requireAuth, requireRole("admin"), (req, res) => {
  res.status(200).json({
    message: "Welcome, Admin!",
    email: req.user?.email,
  });
});

app.listen(port, () => {
  console.log(`PawCraft CRM API running on http://localhost:${port}`);
});
