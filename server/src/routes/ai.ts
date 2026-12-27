import { Router } from "express";
import { asc, eq } from "drizzle-orm";
import { z } from "zod";
import {
  GoogleGenAI,
  Type,
  type Content,
  type FunctionDeclaration,
} from "@google/genai";
import { db } from "../db/index.js";
import { bookings, pets, services } from "../db/schema.js";
import { requireAuth } from "../middleware/auth.js";
import { calculatePriceCentavos, formatPhp } from "../lib/pricing.js";
import { getAvailableSlots } from "../lib/slots.js";
import { getPetWarnings } from "./pets.js";

const router = Router();

const chatBodySchema = z.object({
  message: z.string().trim().min(1).max(1000),
  history: z
    .array(
      z.object({
        role: z.enum(["user", "model"]),
        text: z.string().max(4000),
      }),
    )
    .max(20)
    .optional(),
});

interface PendingDraft {
  petId: string;
  petName: string;
  petSize: "small" | "medium" | "large" | "xl";
  serviceId: string;
  serviceName: string;
  durationMinutes: number;
  totalPriceCentavos: number;
  scheduledAt: string;
  slotLabel: string;
  dateStr: string;
}

// ponytail: in-memory draft map for local demo fallback; move to Redis/DB if running multiple server instances
const pendingDrafts = new Map<string, PendingDraft>();

function getManilaDateStr(daysFromNow = 0): string {
  const target = new Date(Date.now() + daysFromNow * 24 * 60 * 60 * 1000);
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Manila" }).format(
    target,
  );
}

function hasRealGeminiKey(): boolean {
  const key = process.env.GEMINI_API_KEY?.trim();
  return Boolean(key && key.length > 10 && !key.includes("your-gemini-api-key"));
}

// Shared DB helpers used by BOTH Gemini tool calls and local DB fallback
async function loadUserPets(userId: string, role: string | null | undefined) {
  const isStaff = role === "admin" || role === "groomer";
  const rows = await db.query.pets.findMany({
    where: isStaff ? undefined : eq(pets.ownerId, userId),
  });
  return rows.map((p) => ({
    id: p.id,
    ownerId: p.ownerId,
    name: p.name,
    breed: p.breed,
    size: p.size,
    warnings: getPetWarnings(p),
  }));
}

async function loadActiveServices() {
  const rows = await db
    .select()
    .from(services)
    .where(eq(services.isActive, true))
    .orderBy(asc(services.basePriceCentavos));

  return rows.map((s) => ({
    id: s.id,
    name: s.name,
    description: s.description,
    durationMinutes: s.durationMinutes,
    basePriceCentavos: s.basePriceCentavos,
    pricesBySize: {
      small: formatPhp(calculatePriceCentavos(s.basePriceCentavos, "small")),
      medium: formatPhp(calculatePriceCentavos(s.basePriceCentavos, "medium")),
      large: formatPhp(calculatePriceCentavos(s.basePriceCentavos, "large")),
      xl: formatPhp(calculatePriceCentavos(s.basePriceCentavos, "xl")),
    },
  }));
}

async function insertBookingForUser(params: {
  userId: string;
  role: string | null | undefined;
  petId: string;
  serviceId: string;
  scheduledAt: string;
  customerNotes?: string;
}) {
  const pet = await db.query.pets.findFirst({
    where: eq(pets.id, params.petId),
  });
  if (!pet) return { error: "Pet not found." };
  if (params.role === "customer" && pet.ownerId !== params.userId) {
    return { error: "Forbidden: you can only book your own pets." };
  }

  const service = await db.query.services.findFirst({
    where: eq(services.id, params.serviceId),
  });
  if (!service || !service.isActive) {
    return { error: "Active service not found." };
  }

  const totalPriceCentavos = calculatePriceCentavos(
    service.basePriceCentavos,
    pet.size,
  );

  const rows = await db
    .insert(bookings)
    .values({
      customerId: pet.ownerId,
      petId: pet.id,
      serviceId: service.id,
      groomerId: null,
      scheduledAt: new Date(params.scheduledAt),
      durationMinutes: service.durationMinutes,
      totalPriceCentavos,
      status: "pending",
      customerNotes: params.customerNotes ?? "Booked via PawCraft AI Assistant",
    })
    .returning();

  const created = rows[0];
  if (!created) return { error: "Failed to save booking." };

  return {
    booking: {
      ...created,
      petName: pet.name,
      serviceName: service.name,
      totalPriceFormatted: formatPhp(created.totalPriceCentavos),
      petWarnings: getPetWarnings(pet),
    },
  };
}

// Gemini function declarations (Confirm-then-Book)
const GEMINI_TOOLS: FunctionDeclaration[] = [
  {
    name: "get_user_pets",
    description:
      "Fetch the signed-in user's dog profiles (or all dogs for staff), including size and allergy/vaccination warnings.",
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: "get_services",
    description:
      "List active PawCraft grooming services with duration and PHP (₱) prices for small, medium, large, and xl dogs.",
    parameters: { type: Type.OBJECT, properties: {} },
  },
  {
    name: "check_slots",
    description: "Check live available grooming time slots for a date (YYYY-MM-DD).",
    parameters: {
      type: Type.OBJECT,
      properties: {
        date: { type: Type.STRING, description: "Date in YYYY-MM-DD format" },
      },
      required: ["date"],
    },
  },
  {
    name: "create_booking",
    description:
      "Create a pending grooming booking in Neon Postgres. ONLY call this AFTER summarizing dog, service, date/time, exact PHP price, and warnings, AND receiving explicit confirmation ('yes') from the user.",
    parameters: {
      type: Type.OBJECT,
      properties: {
        petId: { type: Type.STRING, description: "UUID of the pet" },
        serviceId: { type: Type.STRING, description: "UUID of the service" },
        scheduledAt: {
          type: Type.STRING,
          description: "ISO timestamp with +08:00 offset from check_slots",
        },
        customerNotes: {
          type: Type.STRING,
          description: "Optional customer notes",
        },
      },
      required: ["petId", "serviceId", "scheduledAt"],
    },
  },
];

// Local DB-backed demo fallback (runs when GEMINI_API_KEY is blank/placeholder)
async function runLocalFallback(
  userId: string,
  role: string | null | undefined,
  message: string,
) {
  const lower = message.toLowerCase().trim();
  const [userPets, activeServices] = await Promise.all([
    loadUserPets(userId, role),
    loadActiveServices(),
  ]);

  // 1. Handle confirmation of an existing pending draft
  const draft = pendingDrafts.get(userId);
  if (draft) {
    if (/^(yes|y|confirm|go ahead|book it|sure|ok|okay)\b/.test(lower)) {
      pendingDrafts.delete(userId);
      const result = await insertBookingForUser({
        userId,
        role,
        petId: draft.petId,
        serviceId: draft.serviceId,
        scheduledAt: draft.scheduledAt,
      });

      if ("error" in result) {
        return { reply: `Could not complete booking: ${result.error}`, bookingCreated: false };
      }

      return {
        reply: `Booked! ${draft.petName} is scheduled for **${draft.serviceName}** on **${draft.dateStr} at ${draft.slotLabel}** (${formatPhp(draft.totalPriceCentavos)} — status: pending).`,
        bookingCreated: true,
        booking: result.booking,
      };
    }

    if (/^(no|n|cancel|nevermind|stop)\b/.test(lower)) {
      pendingDrafts.delete(userId);
      return {
        reply: "Booking draft cancelled. Let me know if you want a different service or time!",
        bookingCreated: false,
      };
    }
  }

  // 2. Price / service list query
  if (
    (lower.includes("price") || lower.includes("service") || lower.includes("menu")) &&
    !lower.includes("book")
  ) {
    const lines = activeServices.map(
      (s) =>
        `• **${s.name}** (${s.durationMinutes} min): Small ${s.pricesBySize.small} | Medium ${s.pricesBySize.medium} | Large ${s.pricesBySize.large} | XL ${s.pricesBySize.xl}`,
    );
    return {
      reply: `Here are PawCraft's current PHP (₱) grooming services:\n${lines.join("\n")}\n\nSay something like *"Book Mochi for Full Groom tomorrow at 10am"* to start a booking!`,
      bookingCreated: false,
    };
  }

  // 3. Pet list query
  if (lower.includes("my pet") || lower.includes("my dog") || lower === "pets") {
    if (userPets.length === 0) {
      return {
        reply: "You don't have any dog profiles yet. Add your dog on the **Pets** page first!",
        bookingCreated: false,
      };
    }
    const lines = userPets.map((p) => {
      const warn =
        p.warnings.length > 0
          ? ` ⚠️ (${p.warnings.map((w) => w.message).join("; ")})`
          : "";
      return `• **${p.name}** — ${p.breed} (${p.size})${warn}`;
    });
    return {
      reply: `Your dogs on file:\n${lines.join("\n")}`,
      bookingCreated: false,
    };
  }

  // 4. Slot availability query (without booking)
  const dateMatch = message.match(/\b(\d{4}-\d{2}-\d{2})\b/);
  const dateStr = dateMatch?.[1]
    ? dateMatch[1]
    : lower.includes("today")
      ? getManilaDateStr(0)
      : getManilaDateStr(1);

  if (lower.includes("slot") || lower.includes("available") || lower.includes("open")) {
    const slots = await getAvailableSlots(dateStr);
    const open = slots.filter((s) => s.available).map((s) => s.label);
    return {
      reply:
        open.length > 0
          ? `Open grooming slots on **${dateStr}**: ${open.join(", ")}.`
          : `No open slots left on **${dateStr}**. Try another date!`,
      bookingCreated: false,
    };
  }

  // 5. Booking intent -> Confirm-then-Book draft
  if (lower.includes("book") || lower.includes("schedule") || lower.includes("appointment")) {
    if (userPets.length === 0) {
      return {
        reply: "Please add a dog profile on the **Pets** page before booking.",
        bookingCreated: false,
      };
    }

    const matchedPet =
      userPets.find((p) => lower.includes(p.name.toLowerCase())) ?? userPets[0]!;
    const matchedService =
      activeServices.find((s) =>
        s.name
          .toLowerCase()
          .split(/\s+/)
          .some((word) => word.length > 3 && lower.includes(word)),
      ) ?? activeServices[0];

    if (!matchedService) {
      return { reply: "No active grooming services found.", bookingCreated: false };
    }

    const slots = await getAvailableSlots(dateStr);
    const timeMatch = lower.match(/\b(1[0-2]|[1-9])\s*(am|pm)\b/);
    let requestedHour: number | null = null;
    if (timeMatch?.[1] && timeMatch[2]) {
      const h = Number(timeMatch[1]);
      requestedHour =
        timeMatch[2] === "pm" ? (h === 12 ? 12 : h + 12) : h === 12 ? 0 : h;
    }

    const chosenSlot =
      (requestedHour !== null
        ? slots.find(
            (s) => s.available && s.time === `${String(requestedHour).padStart(2, "0")}:00`,
          )
        : undefined) ?? slots.find((s) => s.available);

    if (!chosenSlot) {
      return {
        reply: `All slots on **${dateStr}** are booked. Try a different date!`,
        bookingCreated: false,
      };
    }

    const totalCentavos = calculatePriceCentavos(
      matchedService.basePriceCentavos,
      matchedPet.size,
    );

    pendingDrafts.set(userId, {
      petId: matchedPet.id,
      petName: matchedPet.name,
      petSize: matchedPet.size,
      serviceId: matchedService.id,
      serviceName: matchedService.name,
      durationMinutes: matchedService.durationMinutes,
      totalPriceCentavos: totalCentavos,
      scheduledAt: chosenSlot.scheduledAt,
      slotLabel: chosenSlot.label,
      dateStr,
    });

    const warnLine =
      matchedPet.warnings.length > 0
        ? `\n• **Safety Notes:** ${matchedPet.warnings.map((w) => w.message).join(" | ")}`
        : "";

    return {
      reply: `Here's your booking summary:\n• **Dog:** ${matchedPet.name} (${matchedPet.size})\n• **Service:** ${matchedService.name} (${matchedService.durationMinutes} min)\n• **When:** ${dateStr} at ${chosenSlot.label} (Any available groomer)\n• **Total:** ${formatPhp(totalCentavos)}${warnLine}\n\nReply **yes** to confirm or **cancel** to discard.`,
      bookingCreated: false,
    };
  }

  // Default help message
  return {
    reply: `Hi! I'm PawCraft Assistant *(local DB demo mode)*. Ask me about:\n• **"services & prices"** (PHP ₱ rates by dog size)\n• **"available slots tomorrow"**\n• **"book ${userPets[0]?.name ?? "my dog"} for Full Groom tomorrow at 10am"**`,
    bookingCreated: false,
  };
}

// POST /api/ai/chat — Gemini 2.5 Flash function calling + automatic local DB fallback
router.post("/chat", requireAuth, async (req, res) => {
  const currentUser = req.user;
  if (!currentUser) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }

  const parsed = chatBodySchema.safeParse(req.body);
  if (!parsed.success) {
    res
      .status(400)
      .json({ error: "Validation failed", details: parsed.error.issues });
    return;
  }

  const { message, history = [] } = parsed.data;

  // Use local DB-backed fallback immediately when no real Gemini key is configured
  if (!hasRealGeminiKey()) {
    try {
      const result = await runLocalFallback(
        currentUser.id,
        currentUser.role,
        message,
      );
      res.status(200).json({ mode: "demo", ...result });
    } catch (error) {
      console.error("AI fallback error:", error);
      res.status(500).json({ error: "Assistant failed to respond." });
    }
    return;
  }

  // Live Gemini 2.5 Flash multi-turn function calling
  try {
    const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY! });
    const todayStr = getManilaDateStr(0);
    const tomorrowStr = getManilaDateStr(1);

    const systemInstruction = [
      `You are PawCraft Assistant, a helpful boutique dog-grooming booking assistant in the Philippines (currency: PHP ₱, timezone: Asia/Manila +08:00).`,
      `Today is ${todayStr}; tomorrow is ${tomorrowStr}. Signed-in user: ${currentUser.name} (role: ${currentUser.role}).`,
      `Always use tools to check live pets, services/prices, and slots before answering.`,
      `CRITICAL CONFIRM-THEN-BOOK RULE: Never call create_booking until you have shown the user a clear summary (dog, service, date/time, exact PHP ₱ price, and any allergy/vaccination warnings) AND the user has explicitly replied "yes" / confirmed.`,
      `Keep replies concise and friendly.`,
    ].join("\n");

    const contents: Content[] = [
      ...history.map((h) => ({ role: h.role, parts: [{ text: h.text }] })),
      { role: "user", parts: [{ text: message }] },
    ];

    let bookingCreated = false;
    let createdBooking: unknown = undefined;

    for (let step = 0; step < 5; step++) {
      const response = await ai.models.generateContent({
        model: "gemini-2.5-flash",
        contents,
        config: {
          systemInstruction,
          tools: [{ functionDeclarations: GEMINI_TOOLS }],
        },
      });

      const calls = response.functionCalls;
      if (!calls || calls.length === 0) {
        res.status(200).json({
          mode: "gemini",
          reply: response.text ?? "Sorry, I couldn't generate a response.",
          bookingCreated,
          booking: createdBooking,
        });
        return;
      }

      const modelContent = response.candidates?.[0]?.content;
      if (modelContent) contents.push(modelContent);

      const responseParts = [];
      for (const call of calls) {
        const args = (call.args ?? {}) as Record<string, unknown>;
        let toolOutput: Record<string, unknown>;

        if (call.name === "get_user_pets") {
          toolOutput = {
            pets: await loadUserPets(currentUser.id, currentUser.role),
          };
        } else if (call.name === "get_services") {
          toolOutput = { services: await loadActiveServices() };
        } else if (call.name === "check_slots") {
          const date =
            typeof args.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(args.date)
              ? args.date
              : tomorrowStr;
          toolOutput = { date, slots: await getAvailableSlots(date) };
        } else if (call.name === "create_booking") {
          const inserted = await insertBookingForUser({
            userId: currentUser.id,
            role: currentUser.role,
            petId: String(args.petId ?? ""),
            serviceId: String(args.serviceId ?? ""),
            scheduledAt: String(args.scheduledAt ?? ""),
            customerNotes:
              typeof args.customerNotes === "string"
                ? args.customerNotes
                : undefined,
          });
          if ("booking" in inserted) {
            bookingCreated = true;
            createdBooking = inserted.booking;
          }
          toolOutput = inserted;
        } else {
          toolOutput = { error: `Unknown tool: ${call.name}` };
        }

        responseParts.push({
          functionResponse: {
            name: call.name ?? "unknown",
            response: toolOutput,
          },
        });
      }

      contents.push({ role: "user", parts: responseParts });
    }

    res.status(200).json({
      mode: "gemini",
      reply: "I ran into too many steps — please try rephrasing your request.",
      bookingCreated,
      booking: createdBooking,
    });
  } catch (error) {
    console.error("Gemini API error, falling back to local DB demo:", error);
    // Graceful fallback if Gemini key is invalid or quota exceeded
    const fallback = await runLocalFallback(
      currentUser.id,
      currentUser.role,
      message,
    );
    res.status(200).json({ mode: "demo", ...fallback });
  }
});

export default router;
