import "dotenv/config";
import { eq } from "drizzle-orm";
import { db } from "./index.js";
import { bookings, pets, services, user } from "./schema.js";
import { auth, type UserRole } from "../lib/auth.js";
import { calculatePriceCentavos } from "../lib/pricing.js";

const DEMO_PASSWORD = "Password123!";

async function ensureUser(params: {
  name: string;
  email: string;
  phone: string;
  role: UserRole;
}) {
  const existing = await db.query.user.findFirst({
    where: eq(user.email, params.email),
  });
  if (existing) {
    const [updated] = await db
      .update(user)
      .set({
        role: params.role,
        phone: params.phone,
      })
      .where(eq(user.id, existing.id))
      .returning();
    return updated!;
  }

  const created = await auth.api.signUpEmail({
    body: {
      name: params.name,
      email: params.email,
      password: DEMO_PASSWORD,
      phone: params.phone,
    },
  });
  const [updated] = await db
    .update(user)
    .set({ role: params.role })
    .where(eq(user.id, created.user.id))
    .returning();
  return updated!;
}

async function seed() {
  console.log("Seeding PawCraft CRM database...");
  const adminUser = await ensureUser({
    name: "Elena Cruz",
    email: "admin@pawcraft.ph",
    phone: "+63 917 100 0001",
    role: "admin",
  });
  const groomerUser = await ensureUser({
    name: "Marco Reyes",
    email: "groomer@pawcraft.ph",
    phone: "+63 917 100 0002",
    role: "groomer",
  });
  const customerUser = await ensureUser({
    name: "Sofia Villanueva",
    email: "customer@pawcraft.ph",
    phone: "+63 917 100 0003",
    role: "customer",
  });
  console.log("Demo accounts ready:", {
    admin: adminUser.email,
    groomer: groomerUser.email,
    customer: customerUser.email,
    password: DEMO_PASSWORD,
  });
  await db
    .insert(services)
    .values([
      {
        name: "Bath & Brush",
        description:
          "Warm hypoallergenic bath, blow-dry, brush-out, ear cleaning, and cologne spritz.",
        basePriceCentavos: 45000,
        durationMinutes: 45,
      },
      {
        name: "Full Groom & Style",
        description:
          "Bath & brush plus breed-standard or custom haircut, sanitary trim, and nail clip.",
        basePriceCentavos: 65000,
        durationMinutes: 90,
      },
      {
        name: "Puppy First Groom",
        description:
          "Gentle introduction to grooming for puppies under 6 months with tear-free shampoo.",
        basePriceCentavos: 50000,
        durationMinutes: 60,
      },
      {
        name: "De-Shedding Treatment",
        description:
          "Deep coat conditioning and undercoat removal to reduce shedding up to 80%.",
        basePriceCentavos: 55000,
        durationMinutes: 60,
      },
      {
        name: "Nail Trim & Paw Spa",
        description:
          "Nail clipping, filing, paw pad trim, and organic moisturizing paw balm.",
        basePriceCentavos: 25000,
        durationMinutes: 30,
      },
    ])
    .onConflictDoNothing({ target: services.name });

  let customerPets = await db.query.pets.findMany({
    where: eq(pets.ownerId, customerUser.id),
  });
  if (customerPets.length === 0) {
    customerPets = await db
      .insert(pets)
      .values([
        {
          ownerId: customerUser.id,
          name: "Mochi",
          breed: "Shih Tzu",
          size: "small",
          ageYears: 3,
          weightKg: 5.4,
          allergies: "Sensitive to scented oatmeal shampoo",
          vaccinationStatus: "due_soon",
          temperament: "Sweet and calm, slightly shy around loud dryers",
          groomingNotes: "Keep teddy-bear face trim; short sanitary cut.",
        },
        {
          ownerId: customerUser.id,
          name: "Bruno",
          breed: "Golden Retriever",
          size: "large",
          ageYears: 5,
          weightKg: 31.2,
          allergies: null,
          vaccinationStatus: "expired",
          temperament: "Friendly and energetic, loves belly rubs",
          groomingNotes:
            "Focus on feathering trim and thorough undercoat brush.",
        },
      ])
      .returning();
  }

  // 4. Seed 1 sample booking using your pricing helper (only if none exist yet)
  const existingBookings = await db.query.bookings.findMany({
    where: eq(bookings.customerId, customerUser.id),
  });

  const fullGroom = await db.query.services.findFirst({
    where: eq(services.name, "Full Groom & Style"),
  });
  const firstPet = customerPets[0];

  if (existingBookings.length === 0 && fullGroom && firstPet) {
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    tomorrow.setHours(10, 0, 0, 0);

    await db.insert(bookings).values({
      customerId: customerUser.id,
      petId: firstPet.id,
      serviceId: fullGroom.id,
      groomerId: groomerUser.id,
      scheduledAt: tomorrow,
      durationMinutes: fullGroom.durationMinutes,
      totalPriceCentavos: calculatePriceCentavos(
        fullGroom.basePriceCentavos,
        firstPet.size,
      ),
      status: "confirmed",
      customerNotes: "Please use fragrance-free shampoo for Mochi.",
    });
  }

  console.log("Seed completed successfully!");
}

seed()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error("Seed failed:", err);
    process.exit(1);
  });
